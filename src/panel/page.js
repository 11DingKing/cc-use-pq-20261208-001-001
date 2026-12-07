import { installedConfig } from '../storage.js';
import { envelopeInPage, readDeliveryPage } from '../wire/bundle.js';
import { signer } from '../wire/signing.js';
import { DispatchError, requireThat, utc } from '../wire/values.js';
import { receiveEnvelope } from './inbox.js';

export function receivePage(db, input, privateKey, now) {
  const page = readDeliveryPage(input);
  utc(now, 'now');
  const { station } = installedConfig(db);
  requireThat(page.station === station.id, 'wrong_recipient', 'Delivery page is for another station');
  signer(privateKey, station.publicKey);
  const items = [];
  const rejected = [];
  for (const item of page.items) {
    try {
      const envelope = envelopeInPage(item, station.id);
      items.push(receiveEnvelope(db, envelope, privateKey, now).receipt);
    } catch (error) {
      if (!(error instanceof DispatchError)) {
        throw error;
      }
      rejected.push({ cursor: item.cursor, code: error.code, message: error.message });
    }
  }
  return { receipts: { station: station.id, items }, rejected };
}
