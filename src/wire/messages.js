import { choice, count, digestText, id, record, requireThat, text, utc } from './values.js';
import { readSigned } from './signing.js';

export const WIRE_VERSION = 1;
const maximumLifetime = 7 * 24 * 60 * 60 * 1000;
export const receiptOutcomes = ['applied', 'superseded'];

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
  ], 'notice envelope');
  choice(value.version, [WIRE_VERSION], 'wire version');
  id(value.issuer, 'issuer');
  id(value.station, 'station');
  id(value.segment, 'segment');
  id(value.topic, 'topic');
  count(value.sequence, 'sequence', 1);
  parseAudience(value.audience);
  validity(value);
  noticeContent(value);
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
