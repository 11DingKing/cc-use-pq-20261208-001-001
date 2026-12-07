import { DatabaseSync } from 'node:sqlite';
import { requireThat } from './wire/values.js';

export function connect(path, role, schema) {
  const db = new DatabaseSync(path);
  try {
    db.exec('PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000');
    const { user_version: version } = db.prepare('PRAGMA user_version').get();
    requireThat(version === role || version === 0, 'wrong_database', 'Database role or version does not match command');
    if (version === 0) {
      write(db, () => {
        const { user_version: current } = db.prepare('PRAGMA user_version').get();
        requireThat(current === 0 || current === role, 'wrong_database', 'Database role does not match command');
        if (current === 0) {
          const count = db.prepare("SELECT count(*) AS count FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%'").get();
          requireThat(count.count === 0, 'wrong_database', 'Refusing to initialize a nonempty database');
          db.exec(schema);
          db.exec(`PRAGMA user_version = ${role}`);
        }
      });
    }
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

export function write(db, operation) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = operation();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

export function installedConfig(db) {
  const row = db.prepare('SELECT content FROM config WHERE singleton = 1').get();
  requireThat(row, 'not_initialized', 'Install the configuration before using this database');
  return JSON.parse(row.content);
}

export function installConfig(db, value, fingerprint) {
  return write(db, () => {
    const old = db.prepare('SELECT digest FROM config WHERE singleton = 1').get();
    if (old) {
      requireThat(old.digest === fingerprint, 'configuration_conflict', 'Database already has a different configuration');
      return { initialized: false };
    }
    db.prepare('INSERT INTO config VALUES (1, ?, ?)').run(fingerprint, JSON.stringify(value));
    return { initialized: true };
  });
}

export const configTable = `
  CREATE TABLE config (
    singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
    digest TEXT NOT NULL,
    content TEXT NOT NULL
  ) STRICT;
`;
