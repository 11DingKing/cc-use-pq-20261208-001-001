import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { deliveryBacklog } from '../src/control/backlog.js';
import { releaseStatus } from '../src/control/delivery.js';
import { acceptReceiptBatch } from '../src/control/reconcile.js';
import { receiveEnvelope } from '../src/panel/inbox.js';
import { exportReceipts } from '../src/panel/receipt-export.js';
import { at, command, emit, queued, setup } from './support.js';

function cli(...args) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [new URL('../src/cli.js', import.meta.url).pathname, ...args]);
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk; });
    child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
    child.once('error', reject);
    child.once('close', status => resolve({ status, stdout, stderr }));
  });
}

test('两个进程同时发布同一请求仅占一个版本，冲突请求返回业务错误', async t => {
  const ctx = setup(t, { durable: true });
  const input = join(ctx.root, 'notice.json');
  const key = join(ctx.root, 'issuer.pkcs8');
  writeFileSync(input, JSON.stringify(command()));
  writeFileSync(key, ctx.keys.desk.privateKey, { mode: 0o600 });
  const args = ['notice-publish', '--db', ctx.controlPath, '--input', input, '--key', key, '--now', at(1)];
  const results = await Promise.all([cli(...args), cli(...args)]);
  assert.deepEqual(results.map(result => result.status), [0, 0], JSON.stringify(results));
  const receipts = results.map(result => JSON.parse(result.stdout));
  assert.deepEqual(receipts.map(item => item.sequence), [1, 1]);
  assert.equal(receipts.filter(item => item.replayed).length, 1);
  writeFileSync(input, JSON.stringify(command({ expiresAt: at(40) })));
  const conflict = await cli(...args);
  assert.equal(conflict.status, 1);
  const diagnostic = conflict.stderr.split('\n').find(line => line.startsWith('{'));
  assert.ok(diagnostic, conflict.stderr);
  assert.equal(JSON.parse(diagnostic).error, 'request_conflict');
  assert.equal(releaseStatus(ctx.control, 'detour', 1, at(1)).counts.pending, 2);
});

test('待办优先呈现仍可送达的清屏，忽略历史版本并报告过期项', t => {
  const ctx = setup(t);
  const panel = ctx.panel();
  emit(ctx, { expiresAt: at(12) });
  emit(ctx, { requestId: 'clear-now', issuedAt: at(2), expiresAt: at(12), action: 'clear', notice: null }, at(2));
  emit(ctx, {
    requestId: 'separate-topic', topic: 'bus', audience: { kind: 'station', id: 'alpha' }, expiresAt: at(6)
  });
  const firstPage = deliveryBacklog(ctx.control, at(4), { limit: 1 });
  assert.equal(firstPage.remaining, 2);
  assert.equal(firstPage.stations[0].pending[0].action, 'clear');
  const clear = queued(ctx, 'alpha', at(4)).find(item => item.body.action === 'clear');
  const { receipt } = receiveEnvelope(panel, clear, ctx.keys.alpha.privateKey, at(4));
  acceptReceiptBatch(ctx.control, { station: 'alpha', items: [receipt] }, at(5));
  const queue = deliveryBacklog(ctx.control, at(6), { segment: 'hill' });
  assert.deepEqual(queue.stations.map(group => group.station), ['beta', 'alpha']);
  assert.equal(queue.stations[0].pending[0].sequence, 2);
  assert.equal(queue.stations[1].expired[0].topic, 'bus');
  assert.deepEqual(deliveryBacklog(ctx.control, at(6), { segment: 'town' }).stations, []);
});

test('丢失回执可按观察顺序分批补传，超时提交保留原始签收', t => {
  const ctx = setup(t);
  const panel = ctx.panel();
  emit(ctx, { expiresAt: at(9) });
  emit(ctx, { requestId: 'again', issuedAt: at(1), expiresAt: at(8) }, at(1));
  const [older, newer] = queued(ctx, 'alpha', at(2));
  const key = ctx.keys.alpha.privateKey;
  receiveEnvelope(panel, newer, key, at(3));
  receiveEnvelope(panel, older, key, at(4));
  const first = exportReceipts(panel, { since: at(3), before: at(5), limit: 1 });
  assert.equal(first.receipts.items[0].body.sequence, 2);
  assert.equal(first.receipts.items[0].body.outcome, 'applied');
  const next = exportReceipts(panel, { since: at(3), before: at(5), after: first.next });
  assert.equal(next.receipts.items[0].body.sequence, 1);
  assert.equal(next.receipts.items[0].body.outcome, 'superseded');
  assert.equal(next.next, null);
  assert.equal(acceptReceiptBatch(ctx.control, next.receipts, at(10)).accepted[0].state, 'superseded');
  assert.equal(acceptReceiptBatch(ctx.control, first.receipts, at(10)).accepted[0].state, 'applied');
  assert.equal(releaseStatus(ctx.control, 'detour', 2, at(10)).counts.applied, 1);
  assert.equal(releaseStatus(ctx.control, 'detour', 1, at(10)).counts.superseded, 1);
  assert.equal(exportReceipts(panel, { before: at(4) }).receipts.items.length, 1);
});
