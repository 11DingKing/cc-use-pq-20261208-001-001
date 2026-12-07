import { installedConfig, write } from '../storage.js';
import { id, utc } from '../wire/values.js';
import { advanceClock } from './clock.js';

function describeHead(row, now) {
  let state = 'visible';
  if (row.action === 'clear') {
    state = 'cleared';
  } else if (row.expires_at <= now) {
    state = 'expired';
  }
  return {
    topic: row.topic,
    sequence: row.sequence,
    issuer: row.issuer,
    digest: row.digest,
    state,
    expiresAt: row.expires_at,
    notice: state === 'visible' ? JSON.parse(row.notice) : null
  };
}

export function currentDisplay(db, now, topic) {
  utc(now, 'now');
  const { station } = installedConfig(db);
  if (topic !== undefined) {
    id(topic, 'topic');
  }
  return write(db, () => {
    advanceClock(db, now);
    const heads = topic === undefined
      ? db.prepare('SELECT * FROM heads ORDER BY topic').all()
      : db.prepare('SELECT * FROM heads WHERE topic = ?').all(topic);
    return { station: station.id, topics: heads.map(row => describeHead(row, now)) };
  });
}
