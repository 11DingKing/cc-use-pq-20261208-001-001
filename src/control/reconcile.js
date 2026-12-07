import { installedConfig } from '../storage.js';
import { readReceiptBatch, receiptInBatch } from '../wire/bundle.js';
import { DispatchError, utc } from '../wire/values.js';
import { findStation } from './directory.js';
import { acceptReceipt } from './receipts.js';

export function acceptReceiptBatch(db, input, now) {
  const batch = readReceiptBatch(input);
  utc(now, 'now');
  findStation(installedConfig(db), batch.station);
  const accepted = [];
  const rejected = [];
  for (const [index, document] of batch.items.entries()) {
    try {
      const receipt = receiptInBatch(document, batch.station);
      accepted.push({ index, digest: receipt.body.envelopeDigest, ...acceptReceipt(db, receipt, now) });
    } catch (error) {
      if (!(error instanceof DispatchError)) {
        throw error;
      }
      rejected.push({ index, code: error.code, message: error.message });
    }
  }
  return { accepted, rejected };
}
