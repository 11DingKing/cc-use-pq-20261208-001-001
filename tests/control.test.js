import assert from 'node:assert/strict';
import { test } from 'node:test';
import { auditControl } from '../src/control/audit.js';
import { initControl, openControl } from '../src/control/database.js';
import { panelProvisioning, parseDirectory } from '../src/control/directory.js';
import { listReleases, pendingDeliveries, releaseStatus } from '../src/control/delivery.js';
import { publishRelease } from '../src/control/release.js';
import { openPanel } from '../src/panel/database.js';
import { at, code, command, emit, queued, setup } from './support.js';

test('登记唯一站点和密钥，配置重试可重排，屏只收到片区信任', t => {
  const ctx = setup(t);
  const reordered = structuredClone(ctx.directory);
  reordered.segments.reverse();
  reordered.segments[1].stations.reverse();
  reordered.issuers.reverse();
  assert.deepEqual(initControl(ctx.control, reordered), { initialized: false });
  const duplicateStation = structuredClone(reordered);
  duplicateStation.segments[0].stations[0].id = 'alpha';
  assert.throws(() => parseDirectory(duplicateStation), code('duplicate_station'));
  const duplicateKey = structuredClone(reordered);
  duplicateKey.issuers[0].publicKey = duplicateKey.issuers[1].publicKey;
  assert.throws(() => parseDirectory(duplicateKey), code('duplicate_identity'));
  const changed = structuredClone(reordered);
  changed.issuers[0].segments = ['town'];
  assert.throws(() => initControl(ctx.control, changed), code('configuration_conflict'));
  const townPanel = panelProvisioning(ctx.directory, 'gamma');
  assert.deepEqual(townPanel.issuers.map(issuer => issuer.id), ['other']);
  assert.equal(townPanel.station.segment, 'town');
  assert.throws(() => panelProvisioning(ctx.directory, 'missing'), code('unknown_station'));
});

test('授权站点和签名后才分配版本，命令重试不得改内容', t => {
  const ctx = setup(t);
  const first = command();
  const privateKey = ctx.keys.desk.privateKey;
  assert.throws(() => emit(ctx, { audience: { kind: 'station', id: 'gamma' } }), code('outside_scope'));
  assert.throws(() => publishRelease(ctx.control, first, ctx.keys.other.privateKey, at(0)), code('key_mismatch'));
  assert.throws(() => publishRelease(ctx.control, first, privateKey, at(30)), code('outside_validity'));
  assert.deepEqual(emit(ctx), { topic: 'detour', sequence: 1, recipients: 2, replayed: false });
  assert.deepEqual(publishRelease(ctx.control, first, privateKey, at(31)),
    { topic: 'detour', sequence: 1, recipients: 2, replayed: true });
  assert.throws(() => emit(ctx, { expiresAt: at(31) }), code('request_conflict'));
  assert.throws(() => emit(ctx, {
    requestId: 'new-scope', audience: { kind: 'station', id: 'alpha' }
  }), code('topic_scope_conflict'));
  assert.throws(() => emit(ctx, { requestId: 'new-issuer', issuer: 'other' }), code('topic_scope_conflict'));
  assert.equal(listReleases(ctx.control, 'detour').length, 1);
  assert.equal(queued(ctx, 'alpha')[0].body.station, 'alpha');
  assert.equal(queued(ctx, 'beta')[0].body.station, 'beta');
  assert.deepEqual(queued(ctx, 'gamma'), []);
});

test('清屏领取期覆盖所有较早公告，失败不分配版本', t => {
  const ctx = setup(t);
  assert.throws(() => emit(ctx, { action: 'clear', notice: null }), code('unknown_topic'));
  emit(ctx, { expiresAt: at(42) });
  emit(ctx, { requestId: 'short-notice', issuedAt: at(6), expiresAt: at(20) }, at(6));
  assert.throws(() => emit(ctx, { requestId: 'older-time', issuedAt: at(4) }, at(6)), code('old_release'));
  const clear = { requestId: 'clear-request', issuedAt: at(8), action: 'clear', notice: null };
  assert.throws(() => emit(ctx, { ...clear, expiresAt: at(41) }, at(8)), code('short_clear_window'));
  assert.equal(listReleases(ctx.control, 'detour').length, 2);
  assert.equal(emit(ctx, { ...clear, expiresAt: at(42) }, at(8)).sequence, 3);
  assert.throws(() => emit(ctx, { ...clear, requestId: 'extra-clear', expiresAt: at(42) }, at(8)), code('already_clear'));
  assert.equal(emit(ctx, { requestId: 'publish-again', issuedAt: at(9) }, at(9)).sequence, 4);
  assert.equal(auditControl(ctx.control).ok, true);
});

test('扇出任一站点落库失败时，版本与幂等记录一并回滚', t => {
  const ctx = setup(t);
  ctx.control.exec(`
    CREATE TRIGGER interrupt_fanout BEFORE INSERT ON deliveries
    WHEN new.station = 'beta' BEGIN SELECT raise(ABORT,'fixture interruption'); END
  `);
  assert.throws(() => emit(ctx), /fixture interruption/u);
  assert.deepEqual(listReleases(ctx.control, 'detour'), []);
  assert.deepEqual(queued(ctx, 'alpha'), []);
  assert.throws(() => releaseStatus(ctx.control, 'detour', 1, at(0)), code('unknown_release'));
  ctx.control.exec('DROP TRIGGER interrupt_fanout');
  assert.deepEqual(emit(ctx), { topic: 'detour', sequence: 1, recipients: 2, replayed: false });
  assert.equal(auditControl(ctx.control).deliveries, 2);
});

test('未确认队列按站点分页，截止时刻排除过期内容', t => {
  const ctx = setup(t);
  emit(ctx, { expiresAt: at(5) });
  emit(ctx, { requestId: 'new-request', issuedAt: at(2), expiresAt: at(8) }, at(2));
  const first = pendingDeliveries(ctx.control, 'alpha', at(3), { limit: 1 });
  assert.equal(first.items[0].envelope.body.sequence, 1);
  assert.equal(first.next, first.items[0].cursor);
  const next = pendingDeliveries(ctx.control, 'alpha', at(3), { after: first.next });
  assert.equal(next.items[0].envelope.body.sequence, 2);
  assert.equal(next.next, null);
  assert.equal(queued(ctx, 'alpha', at(5))[0].body.sequence, 2);
  assert.deepEqual(queued(ctx, 'alpha', at(8)), []);
  assert.equal(releaseStatus(ctx.control, 'detour', 1, at(5)).counts.expired, 2);
  assert.throws(() => releaseStatus(ctx.control, 'detour', 2, at(0)), code('not_yet_issued'));
  assert.throws(() => pendingDeliveries(ctx.control, 'alpha', at(4), { limit: 257 }), code('invalid_input'));
  assert.throws(() => queued(ctx, 'unlisted'), code('unknown_station'));
});

test('数据库角色不可混用，重开后分配同一版次与收件集合', t => {
  const ctx = setup(t, { durable: true });
  const first = emit(ctx, { audience: { kind: 'station', id: 'alpha' } });
  const digest = queued(ctx)[0].signature;
  ctx.close(ctx.control);
  assert.throws(() => openPanel(ctx.controlPath), code('wrong_database'));
  ctx.control = ctx.track(openControl(ctx.controlPath));
  assert.deepEqual(emit(ctx, { audience: { kind: 'station', id: 'alpha' } }),
    { ...first, replayed: true });
  assert.equal(queued(ctx)[0].signature, digest);
  assert.deepEqual(queued(ctx, 'beta'), []);
});
