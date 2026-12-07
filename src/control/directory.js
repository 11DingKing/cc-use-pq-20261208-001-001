import { distinctList, id, record, requireThat } from '../wire/values.js';
import { publicKey } from '../wire/signing.js';

function segmentEntry(value) {
  record(value, ['id', 'stations'], 'segment');
  id(value.id, 'segment.id');
  distinctList(value.stations, 'segment.stations', 256, stationEntry);
  return value.id;
}

function stationEntry(value) {
  record(value, ['id', 'publicKey'], 'station');
  id(value.id, 'station.id');
  publicKey(value.publicKey);
  return value.id;
}

function issuerEntry(value) {
  record(value, ['id', 'publicKey', 'segments'], 'issuer');
  id(value.id, 'issuer.id');
  publicKey(value.publicKey);
  distinctList(value.segments, 'issuer.segments', 128, value => id(value, 'issuer.segment'));
  return value.id;
}

export function parseDirectory(value) {
  record(value, ['segments', 'issuers'], 'directory');
  distinctList(value.segments, 'segments', 128, segmentEntry);
  distinctList(value.issuers, 'issuers', 128, issuerEntry);
  const segmentIds = new Set(value.segments.map(segment => segment.id));
  const stationIds = new Set();
  const keys = new Set();
  const registerKey = key => {
    requireThat(!keys.has(key), 'duplicate_identity', 'Each issuer and station must have a distinct key');
    keys.add(key);
  };
  for (const segment of value.segments) {
    for (const station of segment.stations) {
      requireThat(!stationIds.has(station.id), 'duplicate_station', `Station ${station.id} is registered twice`);
      stationIds.add(station.id);
      registerKey(station.publicKey);
    }
  }
  for (const issuer of value.issuers) {
    registerKey(issuer.publicKey);
    for (const segment of issuer.segments) {
      requireThat(segmentIds.has(segment), 'unknown_segment', `Issuer ${issuer.id} references unknown segment ${segment}`);
    }
  }
  return {
    segments: value.segments.map(segment => ({
      id: segment.id,
      stations: [...segment.stations].sort(byId)
    })).sort(byId),
    issuers: value.issuers.map(issuer => ({
      id: issuer.id,
      publicKey: issuer.publicKey,
      segments: [...issuer.segments].sort()
    })).sort(byId)
  };
}

function byId(left, right) {
  return left.id < right.id ? -1 : Number(left.id > right.id);
}

export function findStation(directory, stationId) {
  id(stationId, 'station');
  for (const segment of directory.segments) {
    const station = segment.stations.find(item => item.id === stationId);
    if (station) {
      return { ...station, segment: segment.id };
    }
  }
  requireThat(false, 'unknown_station', `No registered station ${stationId}`);
}

export function resolveAudience(directory, issuerId, audience) {
  const issuer = directory.issuers.find(item => item.id === issuerId);
  requireThat(issuer, 'unknown_issuer', `No registered issuer ${issuerId}`);
  let segment;
  let stations;
  if (audience.kind === 'station') {
    const station = findStation(directory, audience.id);
    segment = station.segment;
    stations = [station];
  } else {
    const entry = directory.segments.find(item => item.id === audience.id);
    requireThat(entry, 'unknown_segment', `No registered segment ${audience.id}`);
    segment = entry.id;
    stations = entry.stations;
  }
  requireThat(issuer.segments.includes(segment), 'outside_scope',
    `Issuer ${issuerId} cannot publish to segment ${segment}`);
  return { issuer, segment, stations };
}

export function panelProvisioning(directory, stationId) {
  const station = findStation(directory, stationId);
  const issuers = directory.issuers.filter(issuer => issuer.segments.includes(station.segment))
    .map(({ id, publicKey }) => ({ id, publicKey }));
  requireThat(issuers.length > 0, 'no_trust', `No issuer is authorized for station ${stationId}`);
  return { station, issuers };
}
