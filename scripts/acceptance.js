import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const scenario = JSON.parse(readFileSync(new URL('../fixtures/scenario.json', import.meta.url), 'utf8'));
const cli = new URL('../src/cli.js', import.meta.url);
const root = mkdtempSync(join(tmpdir(), 'corridor-acceptance-'));
const time = minute => `2026-12-08T09:${String(minute).padStart(2, '0')}:00.000Z`;

function run(command, ...arguments_) {
  const result = spawnSync(process.execPath, [cli.pathname, command, ...arguments_], { encoding: 'utf8' });
  if (result.error) {
    throw result.error;
  }
  assert.equal(result.status, 0, `${command}: ${result.stderr}`);
  return JSON.parse(result.stdout);
}

function file(name, content) {
  const path = join(root, name + '.json');
  writeFileSync(path, JSON.stringify(content));
  return path;
}

function identity(id) {
  const paths = run('key-create', '--directory', join(root, id));
  const { publicKey } = JSON.parse(readFileSync(paths.publicPath, 'utf8'));
  return { id, publicKey, secret: paths.privatePath };
}

function demo() {
  const stationKeys = new Map();
  const segments = scenario.segments.map(segment => ({
    id: segment.id,
    stations: segment.stations.map(id => {
      const station = identity(id);
      stationKeys.set(id, station.secret);
      return { id, publicKey: station.publicKey };
    })
  }));
  const source = identity(scenario.issuer.id);
  const controlDb = ['--db', join(root, 'control.sqlite')];
  const directory = file('directory', {
    segments,
    issuers: [{ ...scenario.issuer, publicKey: source.publicKey }]
  });
  run('control-init', ...controlDb, '--input', directory);
  const panelDb = {};
  for (const station of segments[0].stations) {
    const profile = run('panel-profile', ...controlDb, '--station', station.id);
    panelDb[station.id] = ['--db', join(root, station.id + '.sqlite')];
    run('panel-init', ...panelDb[station.id], '--input', file(station.id + '-profile', profile));
  }

  const topic = 'ridge-detour';
  const target = ['--topic', topic];
  const at = minute => ['--now', time(minute)];
  const command = {
    issuer: source.id,
    audience: { kind: 'segment', id: 'ridge' },
    topic,
    expiresAt: time(55)
  };
  function publish(requestId, minute, action, notice) {
    return run('notice-publish', ...controlDb, '--key', source.secret, ...at(minute),
      '--input', file(requestId, { ...command, requestId, issuedAt: time(minute), action, notice }));
  }
  function pending(station, minute) {
    return run('station-pending', ...controlDb, '--station', station, ...at(minute));
  }
  function receive(station, page, minute) {
    return run('panel-page', ...panelDb[station], ...at(minute), '--key', stationKeys.get(station),
      '--input', file(station + '-page', page));
  }
  function upload(receipts, minute) {
    return run('receipts-import', ...controlDb, ...at(minute), '--input', file('receipts', receipts));
  }

  const first = publish('first-release', 0, 'show', scenario.firstNotice);
  const update = publish('updated-release', 5, 'show', scenario.updatedNotice);
  assert.deepEqual([first.recipients, update.sequence], [2, 2]);
  assert.deepEqual(pending('visitor-centre', 6).items, []);
  const offline = 'north-gate';
  const live = 'village-square';
  const bridge = pending(offline, 6);
  assert.equal(bridge.items.length, 2);
  const readNewest = receive(offline, { ...bridge, items: [bridge.items[1]] }, 8);
  assert.equal(readNewest.receipts.items[0].body.outcome, 'applied');
  const late = receive(offline, { ...bridge, items: [bridge.items[0]] }, 9);
  assert.equal(late.receipts.items[0].body.outcome, 'superseded');
  assert.equal(upload(late.receipts, 10).accepted.length, 1);
  assert.deepEqual(receive(offline, { ...bridge, items: [bridge.items[1]] }, 11).receipts, readNewest.receipts);

  const view = run('panel-display', ...panelDb[offline], ...at(12));
  assert.equal(view.topics[0].notice.severity, 'closure');
  const evidence = run('evidence-export', ...controlDb, ...target, '--sequence', '1', '--station', offline);
  const proof = run('evidence-verify', '--directory', directory, '--input', file('evidence', evidence));
  assert.deepEqual([proof.state, proof.headSequence], ['superseded', 2]);
  assert.equal(upload(readNewest.receipts, 13).accepted[0].replayed, false);

  const clear = publish('clear-release', 15, 'clear', null);
  const onlinePage = pending(live, 16);
  const tampered = structuredClone(onlinePage);
  tampered.items[0].envelope.body.notice.heading = '未经签发的内容';
  const onlineResult = receive(live, tampered, 17);
  assert.deepEqual(onlineResult.rejected.map(item => item.code), ['invalid_signature']);
  assert.equal(onlineResult.receipts.items.length, 2);
  const uploadResult = upload(onlineResult.receipts, 18);
  assert.equal(uploadResult.accepted.length, 2);
  assert.equal(upload(onlineResult.receipts, 19).accepted.every(item => item.replayed), true);
  const status = run('notice-status', ...controlDb, ...target, '--sequence', String(clear.sequence), ...at(20));
  assert.deepEqual(status.counts, { pending: 1, expired: 0, applied: 1, superseded: 0 });
  const liveDisplay = run('panel-display', ...panelDb[live], ...at(20));
  assert.equal(liveDisplay.topics[0].state, 'cleared');
  const offlineStatus = run('station-status', ...controlDb, '--station', offline, ...at(20)).topics[0];
  assert.deepEqual([offlineStatus.desiredSequence, offlineStatus.confirmedSequence], [3, 2]);
  const audit = run('control-audit', ...controlDb);
  assert.deepEqual(audit, { ok: true, releases: 3, deliveries: 6, issues: [] });
  process.stdout.write(JSON.stringify({ topic, clearCounts: status.counts, deliveryEvidence: proof.state,
    affectedDisplay: liveDisplay.topics[0].state, audit }) + '\n');
}

try {
  demo();
} finally {
  rmSync(root, { recursive: true, force: true });
}
