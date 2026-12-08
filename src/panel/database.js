import { configTable, connect, installConfig } from '../storage.js';
import { distinctList, id, record, requireThat } from '../wire/values.js';
import { fingerprint, publicKey } from '../wire/signing.js';

const schema = configTable + `
  CREATE TABLE observations (
    envelope_digest TEXT PRIMARY KEY,
    topic TEXT NOT NULL,
    sequence INTEGER NOT NULL CHECK (sequence > 0),
    observed_at TEXT NOT NULL,
    envelope TEXT NOT NULL,
    receipt TEXT NOT NULL,
    UNIQUE (topic, sequence)
  ) STRICT;

  CREATE TABLE heads (
    topic TEXT PRIMARY KEY,
    digest TEXT NOT NULL REFERENCES observations(envelope_digest),
    sequence INTEGER NOT NULL CHECK (sequence > 0),
    issuer TEXT NOT NULL,
    audience_kind TEXT NOT NULL,
    audience_id TEXT NOT NULL,
    issued_at TEXT NOT NULL,
    expires_at TEXT NOT NULL,
    action TEXT NOT NULL CHECK (action IN ('show', 'clear')),
    notice TEXT
  ) STRICT;

  CREATE TABLE panel_clock (
    singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
    last_seen TEXT NOT NULL
  ) STRICT;

  CREATE TABLE handovers (
    handover_id TEXT PRIMARY KEY,
    topic TEXT NOT NULL,
    grantor TEXT NOT NULL,
    successor TEXT NOT NULL,
    successor_public_key TEXT NOT NULL,
    role TEXT NOT NULL CHECK (role IN ('continue', 'exit', 'join')),
    scope TEXT NOT NULL,
    granted_at TEXT NOT NULL,
    expires_at TEXT NOT NULL,
    document TEXT NOT NULL UNIQUE,
    digest TEXT NOT NULL UNIQUE,
    received_at TEXT NOT NULL
  ) STRICT;
`;

export function openPanel(path) {
  return connect(path, 102, schema);
}

export function initPanel(db, value) {
  record(value, ['station', 'issuers'], 'panel registration');
  record(value.station, ['id', 'segment', 'publicKey'], 'station');
  id(value.station.id, 'station.id');
  id(value.station.segment, 'station.segment');
  publicKey(value.station.publicKey);
  const keys = new Set([value.station.publicKey]);
  distinctList(value.issuers, 'issuers', 128, issuer => {
    record(issuer, ['id', 'publicKey'], 'issuer');
    id(issuer.id, 'issuer.id');
    publicKey(issuer.publicKey);
    requireThat(!keys.has(issuer.publicKey), 'duplicate_identity', 'Panel identities must have distinct keys');
    keys.add(issuer.publicKey);
    return issuer.id;
  });
  const issuers = [...value.issuers].sort((left, right) => left.id < right.id ? -1 : Number(left.id > right.id));
  const pinned = { station: value.station, issuers };
  return installConfig(db, pinned, fingerprint(pinned));
}
