import { installedConfig } from '../storage.js';
import { count, id, utc } from '../wire/values.js';

function orderedJobs(rows, now) {
  const groups = new Map();
  for (const row of rows) {
    if (!groups.has(row.station)) {
      groups.set(row.station, { station: row.station, segment: row.segment, pending: [], expired: [] });
    }
    const station = groups.get(row.station);
    const target = now < row.expires_at ? station.pending : station.expired;
    target.push({
      topic: row.topic,
      sequence: row.sequence,
      action: row.action,
      expiresAt: row.expires_at
    });
  }
  return [...groups.values()];
}

export function deliveryBacklog(db, now, { segment = null, limit = 50 } = {}) {
  utc(now, 'now');
  count(limit, 'limit', 1, 256);
  if (segment !== null) {
    id(segment, 'segment');
  }
  const directory = installedConfig(db);
  const segments = new Map();
  for (const partition of directory.segments) {
    for (const station of partition.stations) {
      segments.set(station.id, partition.id);
    }
  }
  const rows = db.prepare(`
    WITH ranked AS (
      SELECT d.station, d.topic, d.sequence, r.action, r.expires_at, a.received_at,
        row_number() OVER (PARTITION BY d.station, d.topic ORDER BY d.sequence DESC) AS priority
      FROM deliveries d
      JOIN releases r ON r.topic = d.topic AND r.sequence = d.sequence
      LEFT JOIN receipts a ON a.delivery = d.ordinal AND a.outcome = 'applied'
      WHERE r.issued_at <= ?
    )
    SELECT station, topic, sequence, action, expires_at
    FROM ranked
    WHERE priority = 1 AND (received_at IS NULL OR received_at > ?)
    ORDER BY
      (expires_at <= ?),
      (action <> 'clear'),
      expires_at,
      station,
      topic
  `).iterate(now, now, now);
  const selected = [];
  let remaining = 0;
  for (const row of rows) {
    const actual = segments.get(row.station);
    if (segment === null || segment === actual) {
      if (selected.length < limit) {
        selected.push({ ...row, segment: actual });
      } else {
        remaining += 1;
      }
    }
  }
  return { at: now, segment, remaining, stations: orderedJobs(selected, now) };
}
