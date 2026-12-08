import { installedConfig } from '../storage.js';
import { assertReceivingWindow, readEnvelope, readHandover, readReceipt } from '../wire/messages.js';
import { fingerprint, verifySigned } from '../wire/signing.js';
import { count, id, record, requireThat, utc } from '../wire/values.js';
import { findStation, parseDirectory, resolveAudience } from './directory.js';

export function exportEvidence(db, topic, sequence, station) {
  id(topic, 'topic');
  count(sequence, 'sequence', 1);
  findStation(installedConfig(db), station);
  const row = db.prepare(`
    SELECT d.envelope, a.document, a.received_at, h.envelope AS head,
      hd.document AS handover, hhd.document AS head_handover
    FROM deliveries d
    LEFT JOIN receipts a ON a.delivery = d.ordinal
    LEFT JOIN deliveries h ON h.topic = d.topic AND h.station = d.station
      AND a.outcome = 'superseded' AND h.sequence = a.head_sequence
    LEFT JOIN releases dr ON dr.topic = d.topic AND dr.sequence = d.sequence
    LEFT JOIN handovers hd ON hd.handover_id = dr.handover_id
    LEFT JOIN releases hr ON hr.topic = h.topic AND hr.sequence = h.sequence
    LEFT JOIN handovers hhd ON hhd.handover_id = hr.handover_id
    WHERE d.topic = ? AND d.sequence = ? AND d.station = ?
  `).get(topic, sequence, station);
  requireThat(row, 'unknown_delivery', 'No evidence for that release and station');
  return {
    envelope: JSON.parse(row.envelope),
    receipt: row.document ? JSON.parse(row.document) : null,
    receivedAt: row.received_at ?? null,
    head: row.head ? JSON.parse(row.head) : null,
    handover: row.handover ? JSON.parse(row.handover) : null,
    headHandover: row.head_handover ? JSON.parse(row.head_handover) : null
  };
}

function verifyHandoverChain(directory, envelope, handoverDocument) {
  const { body } = envelope;
  requireThat(handoverDocument, 'evidence_conflict',
    'A handover-signed envelope evidence bundle must include its mandate');
  const mandate = readHandover(handoverDocument);
  const mandateBody = mandate.body;
  const grantor = directory.issuers.find(issuer => issuer.id === mandateBody.grantor);
  requireThat(grantor, 'unknown_issuer', 'Handover grantor is not in the trusted roster');
  verifySigned('handover', handoverDocument, grantor.publicKey);
  requireThat(mandateBody.handoverId === body.handover.id
    && mandateBody.topic === body.topic
    && mandateBody.successor === body.issuer,
  'evidence_conflict', 'Handover mandate does not bind this envelope to its successor and topic');
  const successor = directory.issuers.find(issuer => issuer.id === body.issuer);
  requireThat(successor && successor.publicKey === mandateBody.successorPublicKey,
    'evidence_conflict', 'Handover successor key does not match the roster');
  verifySigned('notice', envelope, mandateBody.successorPublicKey);
  const group = body.handover.role === 'route'
    ? [...mandateBody.scope.continue, ...mandateBody.scope.join]
    : mandateBody.scope.exit;
  requireThat(group.includes(body.station), 'evidence_conflict',
    'Envelope recipient is outside the handover scope for its release role');
  const station = findStation(directory, body.station);
  requireThat(station.segment === body.segment, 'evidence_conflict',
    'Envelope segment does not match the registered station segment');
  return mandate;
}

function verifyEnvelope(directory, input, handoverDocument = null) {
  const envelope = readEnvelope(input);
  const { body } = envelope;
  if (body.handover) {
    verifyHandoverChain(directory, envelope, handoverDocument);
    return envelope;
  }
  requireThat(handoverDocument === null, 'evidence_conflict',
    'A non-handover envelope cannot carry a handover mandate');
  const audience = resolveAudience(directory, body.issuer, body.audience);
  requireThat(audience.segment === body.segment && audience.stations.some(station => station.id === body.station),
    'outside_scope', 'Envelope recipient is outside the trusted directory audience');
  verifySigned('notice', envelope, audience.issuer.publicKey);
  return envelope;
}

function verifyHead(directory, input, observation, delivered, handoverDocument = null) {
  if (observation.outcome === 'applied') {
    requireThat(input === null, 'evidence_conflict', 'Applied evidence does not take a separate head');
    return;
  }
  const head = verifyEnvelope(directory, input, handoverDocument);
  const headBody = head.body;
  const authorizedIssuerTransition = headBody.issuer === delivered.issuer
    || (headBody.handover && handoverDocument
      && readHandover(handoverDocument).body.grantor === delivered.issuer
      && readHandover(handoverDocument).body.topic === delivered.topic);
  requireThat(fingerprint(head) === observation.headDigest
    && headBody.station === observation.station
    && headBody.topic === observation.topic
    && headBody.sequence === observation.headSequence
    && headBody.issuedAt >= delivered.issuedAt
    && headBody.issuedAt <= observation.observedAt
    && authorizedIssuerTransition
    && headBody.audience.kind === delivered.audience.kind
    && headBody.audience.id === delivered.audience.id,
  'evidence_conflict', 'Supersession evidence does not support the claimed newer head');
}

export function verifyEvidence(directoryInput, input) {
  const directory = parseDirectory(directoryInput);
  record(input, ['envelope', 'receipt', 'receivedAt', 'head'], 'evidence', ['handover', 'headHandover']);
  const envelope = verifyEnvelope(directory, input.envelope, input.handover ?? null);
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
  verifyHead(directory, input.head, observation, body, input.headHandover ?? null);
  return { ...claims, state: observation.outcome, observedAt: observation.observedAt, headSequence: observation.headSequence };
}
