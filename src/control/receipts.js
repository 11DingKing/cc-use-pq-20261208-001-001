import { installedConfig, write } from '../storage.js';
import { assertReceivingWindow, readReceipt } from '../wire/messages.js';
import { fingerprint, verifySigned } from '../wire/signing.js';
import { requireThat, utc } from '../wire/values.js';
import { findStation } from './directory.js';

function matchingDelivery(db, body) {
  const row = db.prepare(`
    SELECT d.ordinal, d.envelope_digest, r.issued_at, r.expires_at
    FROM deliveries d JOIN releases r ON r.topic = d.topic AND r.sequence = d.sequence
    WHERE d.station = ? AND d.topic = ? AND d.sequence = ?
  `).get(body.station, body.topic, body.sequence);
  requireThat(row && row.envelope_digest === body.envelopeDigest,
    'unknown_delivery', 'Receipt does not identify an issued envelope for this station');
  return row;
}

function assertKnownHead(db, body) {
  if (body.outcome === 'applied') {
    return;
  }
  const head = db.prepare(`
    SELECT d.envelope_digest, r.issued_at
    FROM deliveries d JOIN releases r ON r.topic = d.topic AND r.sequence = d.sequence
    WHERE d.station = ? AND d.topic = ? AND d.sequence = ?
  `).get(body.station, body.topic, body.headSequence);
  requireThat(head && head.envelope_digest === body.headDigest && head.issued_at <= body.observedAt,
    'unknown_head', 'Supersession must identify a known newer envelope already issued at observation');
}

export function acceptReceipt(db, document, now) {
  utc(now, 'now');
  const receipt = readReceipt(document);
  const { body } = receipt;
  const station = findStation(installedConfig(db), body.station);
  verifySigned('receipt', receipt, station.publicKey);
  const digest = fingerprint(receipt);
  return write(db, () => {
    const delivery = matchingDelivery(db, body);
    const old = db.prepare('SELECT digest, received_at FROM receipts WHERE delivery = ?').get(delivery.ordinal);
    if (old) {
      requireThat(old.digest === digest, 'receipt_conflict', 'A different receipt was already recorded for this envelope');
      return { state: body.outcome, receivedAt: old.received_at, replayed: true };
    }
    requireThat(body.observedAt <= now, 'future_receipt', 'Observation cannot be later than receipt ingestion');
    assertReceivingWindow({ issuedAt: delivery.issued_at, expiresAt: delivery.expires_at }, body.observedAt);
    assertKnownHead(db, body);
    db.prepare('INSERT INTO receipts VALUES (?, ?, ?, ?, ?, ?, ?)').run(
      delivery.ordinal, digest, body.outcome, body.headSequence, body.observedAt, now, JSON.stringify(receipt)
    );
    return { state: body.outcome, receivedAt: now, replayed: false };
  });
}
