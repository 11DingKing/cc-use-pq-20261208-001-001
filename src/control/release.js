import { write, installedConfig } from '../storage.js';
import { assertReceivingWindow, parseDispatch, WIRE_VERSION } from '../wire/messages.js';
import { fingerprint, signBody, signer } from '../wire/signing.js';
import { requireThat, utc } from '../wire/values.js';
import { resolveAudience } from './directory.js';
import { decideVersion } from './lifecycle.js';

function previousRequest(db, requestId, digest) {
  const row = db.prepare(`
    SELECT topic, sequence, request_digest FROM releases WHERE request_id = ?
  `).get(requestId);
  if (!row) {
    return null;
  }
  requireThat(row.request_digest === digest, 'request_conflict',
    `Request ${requestId} is already bound to different content`);
  const { recipients } = db.prepare(`
    SELECT count(*) AS recipients FROM deliveries WHERE topic = ? AND sequence = ?
  `).get(row.topic, row.sequence);
  return { topic: row.topic, sequence: row.sequence, recipients, replayed: true };
}

function recordRelease(db, command, sequence, digest) {
  db.prepare(`
    INSERT INTO topics VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(topic) DO UPDATE SET head_sequence = excluded.head_sequence,
      head_issued = excluded.head_issued, head_action = excluded.head_action
  `).run(command.topic, command.issuer, command.audience.kind, command.audience.id,
    sequence, command.issuedAt, command.action);
  db.prepare(`
    INSERT INTO releases (topic, sequence, request_id, request_digest, issued_at, expires_at, action)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `).run(
    command.topic, sequence, command.requestId, digest, command.issuedAt, command.expiresAt, command.action
  );
}

function queueDeliveries(db, command, sequence, target, key) {
  const insert = db.prepare(`
    INSERT INTO deliveries(topic, sequence, station, envelope_digest, envelope) VALUES (?, ?, ?, ?, ?)
  `);
  for (const station of target.stations) {
    const envelope = signBody('notice', {
      version: WIRE_VERSION,
      issuer: command.issuer,
      audience: command.audience,
      station: station.id,
      segment: target.segment,
      topic: command.topic,
      sequence,
      issuedAt: command.issuedAt,
      expiresAt: command.expiresAt,
      action: command.action,
      notice: command.notice
    }, key);
    insert.run(command.topic, sequence, station.id, fingerprint(envelope), JSON.stringify(envelope));
  }
}

export function publishRelease(db, value, privateKey, now) {
  const command = parseDispatch(value);
  utc(now, 'now');
  const directory = installedConfig(db);
  const target = resolveAudience(directory, command.issuer, command.audience);
  const key = signer(privateKey, target.issuer.publicKey);
  const digest = fingerprint(command);
  return write(db, () => {
    const existing = previousRequest(db, command.requestId, digest);
    if (existing) {
      return existing;
    }
    assertReceivingWindow(command, now);
    const sequence = decideVersion(db, command);
    recordRelease(db, command, sequence, digest);
    queueDeliveries(db, command, sequence, target, key);
    return { topic: command.topic, sequence, recipients: target.stations.length, replayed: false };
  });
}
