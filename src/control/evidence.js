import { installedConfig } from '../storage.js';
import { assertReceivingWindow, readEnvelope, readReceipt } from '../wire/messages.js';
import { fingerprint, verifySigned } from '../wire/signing.js';
import { count, id, record, requireThat, utc } from '../wire/values.js';
import { findStation, parseDirectory, resolveAudience } from './directory.js';

export function exportEvidence(db, topic, sequence, station) {
  id(topic, 'topic');
  count(sequence, 'sequence', 1);
  findStation(installedConfig(db), station);
  const row = db.prepare(`
    SELECT d.envelope, a.document, a.received_at, h.envelope AS head
    FROM deliveries d
    LEFT JOIN receipts a ON a.delivery = d.ordinal
    LEFT JOIN deliveries h ON h.topic = d.topic AND h.station = d.station
      AND a.outcome = 'superseded' AND h.sequence = a.head_sequence
    WHERE d.topic = ? AND d.sequence = ? AND d.station = ?
  `).get(topic, sequence, station);
  requireThat(row, 'unknown_delivery', 'No evidence for that release and station');
  return {
    envelope: JSON.parse(row.envelope),
    receipt: row.document ? JSON.parse(row.document) : null,
    receivedAt: row.received_at ?? null,
    head: row.head ? JSON.parse(row.head) : null
  };
}

function verifyEnvelope(directory, input) {
  const envelope = readEnvelope(input);
  const { body } = envelope;
  const audience = resolveAudience(directory, body.issuer, body.audience);
  requireThat(audience.segment === body.segment && audience.stations.some(station => station.id === body.station),
    'outside_scope', 'Envelope recipient is outside the trusted directory audience');
  verifySigned('notice', envelope, audience.issuer.publicKey);
  return envelope;
}

function verifyHead(directory, input, observation, delivered) {
  if (observation.outcome === 'applied') {
    requireThat(input === null, 'evidence_conflict', 'Applied evidence does not take a separate head');
    return;
  }
  const head = verifyEnvelope(directory, input);
  requireThat(fingerprint(head) === observation.headDigest
    && head.body.station === observation.station
    && head.body.topic === observation.topic
    && head.body.sequence === observation.headSequence
    && head.body.issuedAt >= delivered.issuedAt
    && head.body.issuedAt <= observation.observedAt
    && head.body.issuer === delivered.issuer
    && head.body.audience.kind === delivered.audience.kind
    && head.body.audience.id === delivered.audience.id,
  'evidence_conflict', 'Supersession evidence does not support the claimed newer head');
}

export function verifyEvidence(directoryInput, input) {
  const directory = parseDirectory(directoryInput);
  record(input, ['envelope', 'receipt', 'receivedAt', 'head'], 'evidence');
  const envelope = verifyEnvelope(directory, input.envelope);
  const { body } = envelope;
  const digest = fingerprint(envelope);
  const claims = { station: body.station, topic: body.topic, sequence: body.sequence, digest };
  if (input.receipt === null) {
    requireThat(input.receivedAt === null && input.head === null, 'evidence_conflict',
      'Unconfirmed evidence cannot declare a receipt time or head');
    return { ...claims, state: 'unconfirmed' };
  }
  const receipt = readReceipt(input.receipt);
  const observation = receipt.body;
  const station = findStation(directory, body.station);
  verifySigned('receipt', receipt, station.publicKey);
  requireThat(observation.station === body.station && observation.topic === body.topic
    && observation.sequence === body.sequence && observation.envelopeDigest === digest,
  'evidence_conflict', 'The signed receipt belongs to another envelope');
  utc(input.receivedAt, 'receivedAt');
  requireThat(input.receivedAt >= observation.observedAt,
    'evidence_conflict', 'Reported ingestion time is earlier than the signed observation');
  assertReceivingWindow(body, observation.observedAt);
  verifyHead(directory, input.head, observation, body);
  return { ...claims, state: observation.outcome, observedAt: observation.observedAt, headSequence: observation.headSequence };
}
