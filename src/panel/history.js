import { installedConfig } from '../storage.js';
import { count, digestText, id, requireThat } from '../wire/values.js';

function archivedEntry(row) {
  const { body } = JSON.parse(row.receipt);
  return {
    sequence: row.sequence,
    digest: row.envelope_digest,
    observedAt: row.observed_at,
    outcome: body.outcome,
    headSequence: body.headSequence,
    headDigest: body.headDigest
  };
}

export function panelHistory(db, topic, { after = 0, limit = 50 } = {}) {
  id(topic, 'topic');
  count(after, 'after', 0);
  count(limit, 'limit', 1, 256);
  const { station } = installedConfig(db);
  const rows = db.prepare(`
    SELECT sequence, observed_at, envelope_digest, receipt
    FROM observations WHERE topic = ? AND sequence > ?
    ORDER BY sequence LIMIT ?
  `).all(topic, after, limit + 1);
  const items = rows.slice(0, limit).map(archivedEntry);
  return {
    station: station.id,
    topic,
    items,
    next: rows.length > limit ? items.at(-1).sequence : null
  };
}

export function panelObservation(db, digest) {
  digestText(digest, 'digest');
  installedConfig(db);
  const row = db.prepare('SELECT envelope, receipt FROM observations WHERE envelope_digest = ?').get(digest);
  requireThat(row, 'unknown_observation', 'The panel has no observation for this envelope');
  return { envelope: JSON.parse(row.envelope), receipt: JSON.parse(row.receipt) };
}
