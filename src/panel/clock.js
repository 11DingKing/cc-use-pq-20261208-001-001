import { requireThat } from '../wire/values.js';

export function advanceClock(db, now) {
  const previous = db.prepare('SELECT last_seen FROM panel_clock WHERE singleton = 1').get();
  requireThat(!previous || now >= previous.last_seen, 'clock_regression',
    'Panel clock moved before its latest accepted receive or display time');
  db.prepare(`
    INSERT INTO panel_clock VALUES (1, ?)
    ON CONFLICT(singleton) DO UPDATE SET last_seen = excluded.last_seen
    WHERE excluded.last_seen > panel_clock.last_seen
  `).run(now);
}
