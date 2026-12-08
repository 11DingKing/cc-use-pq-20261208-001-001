import { choice, count, digestText, distinctList, id, record, requireThat, text, utc } from './values.js';
import { publicKey, readSigned } from './signing.js';

export const WIRE_VERSION = 1;
const maximumLifetime = 7 * 24 * 60 * 60 * 1000;
const maximumHandoverLifetime = 30 * 24 * 60 * 60 * 1000;
export const receiptOutcomes = ['applied', 'superseded'];
export const handoverRoles = ['continue', 'exit', 'join'];
export const handoverReleaseRoles = ['route', 'exit'];
export const handoverPowers = ['show', 'clear'];

export function parseScope(value) {
  record(value, handoverRoles, 'handover scope');
  const scope = {};
  for (const role of handoverRoles) {
    const list = value[role];
    requireThat(Array.isArray(list) && list.length <= 256, 'invalid_input',
      `handover scope.${role} must be an array of at most 256 station ids`);
    const seen = new Set();
    for (const station of list) {
      id(station, `handover scope.${role}`);
      requireThat(!seen.has(station), 'invalid_input', `handover scope.${role} repeats station ${station}`);
      seen.add(station);
    }
    scope[role] = [...list].sort();
  }
  return scope;
}

function parsePowers(value) {
  return distinctList(value, 'powers', 2, power => {
    choice(power, handoverPowers, 'powers');
    return power;
  }).sort();
}

function handoverWindow(body) {
  utc(body.grantedAt, 'grantedAt');
  utc(body.expiresAt, 'expiresAt');
  const duration = Date.parse(body.expiresAt) - Date.parse(body.grantedAt);
  requireThat(duration > 0 && duration <= maximumHandoverLifetime, 'invalid_input',
    'Handover validity interval must be positive and at most 30 days');
}

export function parseHandoverSpec(value) {
  record(value, ['handoverId', 'requestId', 'topic', 'successor', 'grantedAt', 'expiresAt', 'scope', 'powers'],
    'handover specification');
  id(value.handoverId, 'handoverId');
  id(value.requestId, 'requestId');
  id(value.topic, 'topic');
  id(value.successor, 'successor');
  handoverWindow(value);
  parseScope(value.scope);
  parsePowers(value.powers);
  return value;
}

export function parseHandoverBody(value) {
  record(value, [
    'version', 'handoverId', 'requestId', 'topic', 'grantor', 'successor',
    'successorPublicKey', 'grantedAt', 'expiresAt', 'scope', 'powers'
  ], 'handover mandate');
  choice(value.version, [WIRE_VERSION], 'wire version');
  id(value.handoverId, 'handoverId');
  id(value.requestId, 'requestId');
  id(value.topic, 'topic');
  id(value.grantor, 'grantor');
  id(value.successor, 'successor');
  publicKey(value.successorPublicKey);
  handoverWindow(value);
  parseScope(value.scope);
  parsePowers(value.powers);
  return value;
}

export function readHandover(value) {
  return readSigned(value, parseHandoverBody);
}

export function parseHandoverDispatch(value) {
  record(value, [
    'requestId', 'handoverId', 'issuer', 'topic', 'role', 'issuedAt', 'expiresAt', 'action', 'notice'
  ], 'handover release');
  id(value.requestId, 'requestId');
  id(value.handoverId, 'handoverId');
  id(value.issuer, 'issuer');
  id(value.topic, 'topic');
  choice(value.role, handoverReleaseRoles, 'role');
  validity(value);
  noticeContent(value);
  if (value.role === 'exit') {
    requireThat(value.action === 'clear' && value.notice === null, 'invalid_input',
      'An exit handover release must be a clear command with a null notice');
  } else {
    requireThat(value.action === 'show', 'invalid_input', 'A route handover release must carry a show notice');
  }
  return value;
}

function parseHandoverRef(value) {
  record(value, ['id', 'role'], 'envelope handover reference');
  id(value.id, 'handover.id');
  choice(value.role, handoverReleaseRoles, 'handover.role');
  return value;
}

export function parseAudience(value) {
  record(value, ['kind', 'id'], 'audience');
  choice(value.kind, ['station', 'segment'], 'audience.kind');
  id(value.id, 'audience.id');
  return value;
}

function noticeContent(value) {
  choice(value.action, ['show', 'clear'], 'action');
  if (value.action === 'show') {
    record(value.notice, ['heading', 'message', 'severity'], 'notice');
    text(value.notice.heading, 'notice.heading', 120);
    text(value.notice.message, 'notice.message', 1200);
    choice(value.notice.severity, ['information', 'caution', 'closure'], 'notice.severity');
  } else {
    requireThat(value.notice === null, 'invalid_input', 'A clear command must carry a null notice');
  }
}

function validity(value) {
  utc(value.issuedAt, 'issuedAt');
  utc(value.expiresAt, 'expiresAt');
  const duration = Date.parse(value.expiresAt) - Date.parse(value.issuedAt);
  requireThat(duration > 0 && duration <= maximumLifetime,
    'invalid_input', 'The validity interval must be positive and at most seven days');
}

export function parseDispatch(value) {
  record(value, ['requestId', 'issuer', 'audience', 'topic', 'issuedAt', 'expiresAt', 'action', 'notice'], 'dispatch');
  id(value.requestId, 'requestId');
  id(value.issuer, 'issuer');
  id(value.topic, 'topic');
  parseAudience(value.audience);
  validity(value);
  noticeContent(value);
  return value;
}

function parseEnvelopeBody(value) {
  record(value, [
    'version', 'issuer', 'audience', 'station', 'segment', 'topic', 'sequence',
    'issuedAt', 'expiresAt', 'action', 'notice'
  ], 'notice envelope', ['handover']);
  choice(value.version, [WIRE_VERSION], 'wire version');
  id(value.issuer, 'issuer');
  id(value.station, 'station');
  id(value.segment, 'segment');
  id(value.topic, 'topic');
  count(value.sequence, 'sequence', 1);
  parseAudience(value.audience);
  validity(value);
  noticeContent(value);
  if (value.handover !== undefined) {
    parseHandoverRef(value.handover);
  }
  requireThat(value.audience.id === (value.audience.kind === 'station' ? value.station : value.segment),
    'invalid_input', 'Envelope recipient must belong to its declared audience');
}

function parseReceiptBody(value) {
  record(value, [
    'version', 'station', 'topic', 'sequence', 'envelopeDigest', 'observedAt',
    'outcome', 'headSequence', 'headDigest'
  ], 'receipt');
  choice(value.version, [WIRE_VERSION], 'wire version');
  id(value.station, 'station');
  id(value.topic, 'topic');
  count(value.sequence, 'sequence', 1);
  count(value.headSequence, 'headSequence', 1);
  digestText(value.envelopeDigest, 'envelopeDigest');
  digestText(value.headDigest, 'headDigest');
  utc(value.observedAt, 'observedAt');
  choice(value.outcome, receiptOutcomes, 'outcome');
  if (value.outcome === 'applied') {
    requireThat(value.headSequence === value.sequence && value.headDigest === value.envelopeDigest,
      'invalid_input', 'Applied receipt must identify the supplied envelope as the head');
  } else {
    requireThat(value.headSequence > value.sequence && value.headDigest !== value.envelopeDigest,
      'invalid_input', 'Superseded receipt must identify a newer head');
  }
}

export function readEnvelope(value) {
  return readSigned(value, parseEnvelopeBody);
}

export function readReceipt(value) {
  return readSigned(value, parseReceiptBody);
}

export function assertReceivingWindow(body, now) {
  requireThat(now >= body.issuedAt && now < body.expiresAt,
    'outside_validity', 'The envelope is outside its receiving window');
}
