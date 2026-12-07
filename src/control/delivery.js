import { installedConfig } from '../storage.js';
import { count, id, requireThat, utc } from '../wire/values.js';
import { findStation } from './directory.js';

export function pendingDeliveries(db, station, now, { after = 0, limit = 50 } = {}) {
  utc(now, 'now');
  count(after, 'after', 0);
  count(limit, 'limit', 1, 256);
  findStation(installedConfig(db), station);
  const rows = db.prepare(`
    SELECT d.ordinal, d.envelope FROM deliveries d
    JOIN releases r ON d.topic = r.topic AND d.sequence = r.sequence
    LEFT JOIN receipts a ON a.delivery = d.ordinal
    WHERE d.station = ? AND d.ordinal > ? AND a.delivery IS NULL
      AND r.issued_at <= ? AND ? < r.expires_at
    ORDER BY d.ordinal LIMIT ?
  `).all(station, after, now, now, limit + 1);
  const page = rows.slice(0, limit);
  return {
    station,
    items: page.map(row => ({ cursor: row.ordinal, envelope: JSON.parse(row.envelope) })),
    next: rows.length > limit ? page.at(-1).ordinal : null
  };
}

function deliveryState(row, now) {
  if (row.received_at && row.received_at <= now) {
    return row.outcome;
  }
  return row.expires_at <= now ? 'expired' : 'pending';
}

function summarize(rows, now) {
  const counts = { pending: 0, expired: 0, applied: 0, superseded: 0 };
  const stations = rows.map(row => {
    const state = deliveryState(row, now);
    counts[state] += 1;
    const confirmed = state === 'applied' || state === 'superseded';
    return {
      station: row.station,
      digest: row.envelope_digest,
      state,
      observedAt: confirmed ? row.observed_at : null,
      receivedAt: confirmed ? row.received_at : null,
      headSequence: confirmed ? row.head_sequence : null
    };
  });
  return { counts, stations };
}

export function releaseStatus(db, topic, sequence, now) {
  id(topic, 'topic');
  count(sequence, 'sequence', 1);
  utc(now, 'now');
  installedConfig(db);
  const rows = db.prepare(`
    SELECT r.sequence, r.action, r.issued_at, r.expires_at, t.issuer,
      t.audience_kind, t.audience_id, d.station, d.envelope_digest,
      a.outcome, a.observed_at, a.received_at, a.head_sequence
    FROM releases r
    JOIN topics t ON t.topic = r.topic
    JOIN deliveries d ON d.topic = r.topic AND d.sequence = r.sequence
    LEFT JOIN receipts a ON a.delivery = d.ordinal
    WHERE r.topic = ? AND r.sequence = ?
    ORDER BY d.station
  `).all(topic, sequence);
  requireThat(rows.length, 'unknown_release', `No release ${topic} at sequence ${sequence}`);
  const [release] = rows;
  requireThat(now >= release.issued_at, 'not_yet_issued', 'Report time is before the signed issue time');
  return {
    topic,
    sequence,
    issuer: release.issuer,
    audience: { kind: release.audience_kind, id: release.audience_id },
    action: release.action,
    issuedAt: release.issued_at,
    expiresAt: release.expires_at,
    ...summarize(rows, now)
  };
}

export function listReleases(db, topic) {
  installedConfig(db);
  id(topic, 'topic');
  return db.prepare(`
    SELECT sequence, action, issued_at AS issuedAt, expires_at AS expiresAt
    FROM releases WHERE topic = ? ORDER BY sequence
  `).all(topic);
}
