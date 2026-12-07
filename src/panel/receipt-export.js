import { installedConfig } from '../storage.js';
import { count, id, utc } from '../wire/values.js';

export function exportReceipts(db, { since, before, after = 0, limit = 50, topic = null }) {
  const { station } = installedConfig(db);
  if (since !== undefined) {
    utc(since, 'since');
  }
  if (before !== undefined) {
    utc(before, 'before');
  }
  if (topic !== null) {
    id(topic, 'topic');
  }
  count(after, 'after', 0);
  count(limit, 'limit', 1, 256);
  const start = since ?? null;
  const end = before ?? null;
  const rows = db.prepare(`
    SELECT rowid AS cursor, receipt
    FROM observations
    WHERE rowid > ? AND (? IS NULL OR observed_at >= ?)
      AND (? IS NULL OR observed_at < ?) AND (? IS NULL OR topic = ?)
    ORDER BY rowid LIMIT ?
  `).all(after, start, start, end, end, topic, topic, limit + 1);
  const page = rows.slice(0, limit);
  return {
    receipts: { station: station.id, items: page.map(row => JSON.parse(row.receipt)) },
    next: rows.length > limit ? page.at(-1).cursor : null
  };
}
