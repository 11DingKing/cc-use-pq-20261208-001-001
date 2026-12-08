import { installedConfig, write } from '../storage.js';
import { readHandover } from '../wire/messages.js';
import { fingerprint, signer, verifySigned } from '../wire/signing.js';
import { requireThat, utc } from '../wire/values.js';
import { advanceClock } from './clock.js';

// The panel accepts a handover mandate only when it is signed by a pinned
// issuer (the original topic grantor) and names this station with a role.
// The mandate then supplies the topic-scoped public key of the successor.
export function receiveHandover(db, input, privateKey, now) {
  utc(now, 'now');
  const document = readHandover(input);
  const body = document.body;
  const config = installedConfig(db);
  const stationId = config.station.id;
  const roleEntry = Object.entries(body.scope).find(([, stations]) => stations.includes(stationId));
  requireThat(roleEntry, 'handover_not_for_station',
    `Handover ${body.handoverId} does not name station ${stationId}`);
  const myRole = roleEntry[0];
  const grantor = config.issuers.find(issuer => issuer.id === body.grantor);
  requireThat(grantor, 'untrusted_issuer',
    `The panel has no pinned public key for handover grantor ${body.grantor}`);
  verifySigned('handover', document, grantor.publicKey);
  // Holding the station private key proves the operator controls this panel.
  signer(privateKey, config.station.publicKey);
  const digest = fingerprint(document);

  return write(db, () => {
    advanceClock(db, now);
    const existing = db.prepare('SELECT digest FROM handovers WHERE handover_id = ?').get(body.handoverId);
    if (existing) {
      requireThat(existing.digest === digest, 'handover_conflict',
        `Handover ${body.handoverId} was already stored with different authorization`);
      return {
        handoverId: body.handoverId,
        topic: body.topic,
        grantor: body.grantor,
        successor: body.successor,
        role: myRole,
        expiresAt: body.expiresAt,
        replayed: true
      };
    }
    const duplicate = db.prepare('SELECT handover_id FROM handovers WHERE digest = ?').get(digest);
    requireThat(!duplicate, 'handover_conflict', 'This handover document is already stored under another id');
    db.prepare(`
      INSERT INTO handovers (
        handover_id, topic, grantor, successor, successor_public_key, role, scope,
        granted_at, expires_at, document, digest, received_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(body.handoverId, body.topic, body.grantor, body.successor, body.successorPublicKey,
      myRole, JSON.stringify(body.scope), body.grantedAt, body.expiresAt,
      JSON.stringify(document), digest, now);
    return {
      handoverId: body.handoverId,
      topic: body.topic,
      grantor: body.grantor,
      successor: body.successor,
      role: myRole,
      expiresAt: body.expiresAt,
      replayed: false
    };
  });
}
