import { count, id, record, requireThat } from './values.js';
import { readEnvelope, readReceipt } from './messages.js';

export function readDeliveryPage(value) {
  record(value, ['station', 'items', 'next'], 'delivery page');
  id(value.station, 'station');
  requireThat(Array.isArray(value.items) && value.items.length <= 256,
    'invalid_input', 'Delivery page must contain at most 256 items');
  let previous = 0;
  for (const item of value.items) {
    record(item, ['cursor', 'envelope'], 'delivery item');
    count(item.cursor, 'cursor', 1);
    requireThat(item.cursor > previous, 'invalid_input', 'Page cursors must be strictly increasing');
    previous = item.cursor;
  }
  requireThat(value.next === null || (value.items.length > 0 && value.next === previous),
    'invalid_input', 'Next cursor must match the last item in a nonempty page');
  return value;
}

export function readReceiptBatch(value) {
  record(value, ['station', 'items'], 'receipt batch');
  id(value.station, 'station');
  requireThat(Array.isArray(value.items) && value.items.length <= 256,
    'invalid_input', 'Receipt batch must contain at most 256 items');
  return value;
}

export function envelopeInPage(item, station) {
  const envelope = readEnvelope(item.envelope);
  requireThat(envelope.body.station === station, 'wrong_recipient', 'Delivery item belongs to a different station');
  return envelope;
}

export function receiptInBatch(value, station) {
  const receipt = readReceipt(value);
  requireThat(receipt.body.station === station, 'wrong_recipient', 'Receipt belongs to a different station');
  return receipt;
}
