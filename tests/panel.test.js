import assert from 'node:assert/strict';
import { test } from 'node:test';
import { pendingDeliveries } from '../src/control/delivery.js';
import { currentDisplay } from '../src/panel/display.js';
import { panelHistory, panelObservation } from '../src/panel/history.js';
import { receiveEnvelope } from '../src/panel/inbox.js';
import { receivePage } from '../src/panel/page.js';
import { fingerprint } from '../src/wire/signing.js';
import { at, code, emit, queued, setup, signed } from './support.js';

test('跨站转递、未钉住的签发方和篡改均不能污染屏端状态', t => {
  const ctx = setup(t);
  const panel = ctx.panel();
  const key = ctx.keys.alpha.privateKey;
  emit(ctx);
  const [original] = queued(ctx);
  const [wrongStation] = queued(ctx, 'beta');
  assert.throws(() => receiveEnvelope(panel, wrongStation, key, at(1)), code('wrong_recipient'));
  assert.throws(() => receiveEnvelope(panel, original, ctx.keys.beta.privateKey, at(1)), code('key_mismatch'));
  const fakeIssuer = signed('notice', { ...original.body, issuer: 'third-party' }, ctx.keys.other);
  assert.throws(() => receiveEnvelope(panel, fakeIssuer, key, at(1)), code('untrusted_issuer'));
  const falseNotice = structuredClone(original);
  falseNotice.body.notice.message = '伪造路况';
  assert.throws(() => receiveEnvelope(panel, falseNotice, key, at(1)), code('invalid_signature'));
  assert.deepEqual(currentDisplay(panel, at(1)).topics, []);
  assert.deepEqual(panelHistory(panel, 'detour').items, []);
  assert.equal(receiveEnvelope(panel, original, key, at(1)).receipt.body.outcome, 'applied');
  assert.equal(currentDisplay(panel, at(2)).topics[0].state, 'visible');
});

test('乱序更新、清屏和重启均保留最高前沿，旧收据可原样取回', t => {
  const ctx = setup(t, { durable: true });
  let panel = ctx.panel();
  const key = ctx.keys.alpha.privateKey;
  emit(ctx);
  emit(ctx, { requestId: 'second-request', issuedAt: at(2) }, at(2));
  emit(ctx, { requestId: 'clear-request', issuedAt: at(4), action: 'clear', notice: null }, at(4));
  const [first, second, clear] = queued(ctx, 'alpha', at(5));
  const newest = receiveEnvelope(panel, clear, key, at(5));
  assert.equal(newest.receipt.body.headSequence, 3);
  const older = receiveEnvelope(panel, first, key, at(6));
  assert.equal(older.receipt.body.outcome, 'superseded');
  assert.equal(older.receipt.body.headDigest, fingerprint(clear));
  ctx.close(panel);
  panel = ctx.panel();
  assert.deepEqual(receiveEnvelope(panel, first, key, at(35)), { ...older, replayed: true });
  assert.deepEqual(panelObservation(panel, fingerprint(first)), { envelope: first, receipt: older.receipt });
  assert.throws(() => receiveEnvelope(panel, second, key, at(30)), code('outside_validity'));
  assert.deepEqual(currentDisplay(panel, at(35)).topics.map(item => [item.state, item.notice]), [['cleared', null]]);
  const page = panelHistory(panel, 'detour', { limit: 1 });
  assert.equal(page.next, 1);
  assert.equal(panelHistory(panel, 'detour', { after: page.next }).items[0].sequence, 3);
});

test('拒绝同序号不同内容、错序时间和主题改绑', t => {
  const ctx = setup(t);
  const panel = ctx.panel();
  const key = ctx.keys.alpha.privateKey;
  emit(ctx);
  emit(ctx, { requestId: 'second-request', issuedAt: at(2) }, at(2));
  const [first, second] = queued(ctx, 'alpha', at(2));
  receiveEnvelope(panel, first, key, at(2));
  const modified = signed('notice', { ...first.body, expiresAt: at(35) }, ctx.keys.desk);
  assert.throws(() => receiveEnvelope(panel, modified, key, at(2)), code('sequence_conflict'));
  const scopeChanged = signed('notice', { ...second.body, issuer: 'other' }, ctx.keys.other);
  assert.throws(() => receiveEnvelope(panel, scopeChanged, key, at(2)), code('topic_scope_conflict'));
  const reversedTime = signed('notice', { ...second.body, issuedAt: '2026-12-08T12:50:00.000Z' }, ctx.keys.desk);
  assert.throws(() => receiveEnvelope(panel, reversedTime, key, at(2)), code('inconsistent_order'));
  assert.equal(currentDisplay(panel, at(2)).topics[0].sequence, 1);
  assert.equal(receiveEnvelope(panel, second, key, at(2)).receipt.body.outcome, 'applied');
});

test('过期状态在重启及系统时间回跳时不会复活', t => {
  const ctx = setup(t, { durable: true });
  let panel = ctx.panel();
  const key = ctx.keys.alpha.privateKey;
  emit(ctx, { expiresAt: at(10) });
  const [original] = queued(ctx);
  assert.throws(() => receiveEnvelope(panel, original, key, '2026-12-08T12:59:59.999Z'), code('outside_validity'));
  receiveEnvelope(panel, original, key, at(0));
  assert.equal(currentDisplay(panel, at(9)).topics[0].state, 'visible');
  assert.equal(currentDisplay(panel, at(10)).topics[0].state, 'expired');
  ctx.close(panel);
  panel = ctx.panel();
  assert.throws(() => currentDisplay(panel, at(9)), code('clock_regression'));
  assert.equal(currentDisplay(panel, at(11)).topics[0].notice, null);
  assert.equal(receiveEnvelope(panel, original, key, at(11)).replayed, true);
});

test('屏端事务中断不留下孤立回执，收到页面可隔离无效项', t => {
  const ctx = setup(t);
  const panel = ctx.panel();
  const key = ctx.keys.alpha.privateKey;
  emit(ctx);
  emit(ctx, { requestId: 'another-request', issuedAt: at(1) }, at(1));
  const page = pendingDeliveries(ctx.control, 'alpha', at(2));
  const first = page.items[0].envelope;
  panel.exec(`
    CREATE TRIGGER fail_head BEFORE INSERT ON heads
    BEGIN SELECT raise(ABORT,'cannot change head'); END
  `);
  assert.throws(() => receiveEnvelope(panel, first, key, at(20)), /cannot change head/u);
  assert.throws(() => panelObservation(panel, fingerprint(first)), code('unknown_observation'));
  assert.deepEqual(currentDisplay(panel, at(2)).topics, []);
  panel.exec('DROP TRIGGER fail_head');
  page.items[0].envelope.signature = 'invalid';
  const mixed = receivePage(panel, page, key, at(3));
  assert.equal(mixed.receipts.items[0].body.sequence, 2);
  assert.deepEqual(mixed.rejected.map(item => [item.cursor, item.code]), [[page.items[0].cursor, 'invalid_signature']]);
  assert.equal(currentDisplay(panel, at(4)).topics[0].sequence, 2);
  const badOrder = { ...page, items: [...page.items].reverse() };
  assert.throws(() => receivePage(panel, badOrder, key, at(5)), code('invalid_input'));
});
