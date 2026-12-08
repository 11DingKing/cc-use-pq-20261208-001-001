import { configTable, connect, installConfig } from '../storage.js';
import { fingerprint } from '../wire/signing.js';
import { parseDirectory } from './directory.js';

const schema = configTable + `
  CREATE TABLE topics (
    topic TEXT PRIMARY KEY,
    issuer TEXT NOT NULL,
    audience_kind TEXT NOT NULL,
    audience_id TEXT NOT NULL,
    head_sequence INTEGER NOT NULL CHECK (head_sequence > 0),
    head_issued TEXT NOT NULL,
    head_action TEXT NOT NULL CHECK (head_action IN ('show', 'clear'))
  ) STRICT;

  CREATE TABLE releases (
    topic TEXT NOT NULL REFERENCES topics(topic),
    sequence INTEGER NOT NULL CHECK (sequence > 0),
    request_id TEXT NOT NULL UNIQUE,
    request_digest TEXT NOT NULL,
    issued_at TEXT NOT NULL,
    expires_at TEXT NOT NULL,
    action TEXT NOT NULL CHECK (action IN ('show', 'clear')),
    handover_id TEXT,
    handover_role TEXT CHECK (handover_role IN ('route', 'exit')),
    PRIMARY KEY (topic, sequence)
  ) STRICT;

  CREATE INDEX release_handover ON releases(handover_id);

  CREATE TABLE deliveries (
    ordinal INTEGER PRIMARY KEY,
    topic TEXT NOT NULL,
    sequence INTEGER NOT NULL,
    station TEXT NOT NULL,
    envelope_digest TEXT NOT NULL UNIQUE,
    envelope TEXT NOT NULL,
    UNIQUE (topic, sequence, station),
    FOREIGN KEY (topic, sequence) REFERENCES releases(topic, sequence)
  ) STRICT;

  CREATE INDEX station_delivery_order ON deliveries(station, ordinal);

  CREATE TABLE receipts (
    delivery INTEGER PRIMARY KEY REFERENCES deliveries(ordinal),
    digest TEXT NOT NULL UNIQUE,
    outcome TEXT NOT NULL CHECK (outcome IN ('applied', 'superseded')),
    head_sequence INTEGER NOT NULL,
    observed_at TEXT NOT NULL,
    received_at TEXT NOT NULL,
    document TEXT NOT NULL
  ) STRICT;

  CREATE TABLE handovers (
    handover_id TEXT PRIMARY KEY,
    request_id TEXT NOT NULL UNIQUE,
    topic TEXT NOT NULL REFERENCES topics(topic),
    grantor TEXT NOT NULL,
    successor TEXT NOT NULL,
    successor_public_key TEXT NOT NULL,
    granted_at TEXT NOT NULL,
    expires_at TEXT NOT NULL,
    scope_json TEXT NOT NULL,
    powers_json TEXT NOT NULL,
    document TEXT NOT NULL UNIQUE,
    digest TEXT NOT NULL UNIQUE,
    registered_at TEXT NOT NULL
  ) STRICT;

  CREATE TABLE handover_stations (
    ordinal INTEGER PRIMARY KEY,
    handover_id TEXT NOT NULL REFERENCES handovers(handover_id),
    station TEXT NOT NULL,
    role TEXT NOT NULL CHECK (role IN ('continue', 'exit', 'join')),
    UNIQUE (handover_id, station)
  ) STRICT;

  CREATE INDEX handover_station_order ON handover_stations(station, ordinal);
`;

export function openControl(path) {
  return connect(path, 101, schema);
}

export function initControl(db, document) {
  const directory = parseDirectory(document);
  return installConfig(db, directory, fingerprint(directory));
}
