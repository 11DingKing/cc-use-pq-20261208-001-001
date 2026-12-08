import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// 第002题演练：廊道信报公告交接。
// 旧签发方 road-desk 在离线前签署主题级范围授权；承接方 valley-desk 凭授权在
// 同一主题 ridge-detour 下发布新路线与退出清屏，全程使用公开 CLI。
const scenario = JSON.parse(readFileSync(new URL('../fixtures/scenario.json', import.meta.url), 'utf8'));
const cli = new URL('../src/cli.js', import.meta.url);
const root = mkdtempSync(join(tmpdir(), 'corridor-handover-acceptance-'));
const time = minute => `2026-12-08T10:${String(minute).padStart(2, '0')}:00.000Z`;
const HOUR = (hour, minute) => `2026-12-08T${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}:00.000Z`;

function run(command, ...arguments_) {
  const result = spawnSync(process.execPath, [cli.pathname, command, ...arguments_], { encoding: 'utf8' });
  if (result.error) {
    throw result.error;
  }
  assert.equal(result.status, 0, `${command}: ${result.stderr}`);
  return JSON.parse(result.stdout);
}

function file(name, content) {
  const path = join(root, `${name}.json`);
  writeFileSync(path, JSON.stringify(content));
  return path;
}

function identity(id) {
  const paths = run('key-create', '--directory', join(root, id));
  const { publicKey } = JSON.parse(readFileSync(paths.publicPath, 'utf8'));
  return { id, publicKey, secret: paths.privatePath };
}

function demo() {
  const stationSecrets = new Map();
  const stations = scenario.segments.flatMap(segment => segment.stations.map(id => {
    const station = identity(id);
    stationSecrets.set(id, station.secret);
    return { id, publicKey: station.publicKey };
  }));
  const roadDesk = identity(scenario.issuer.id);
  const valleyDesk = identity('valley-desk');

  // 演练名册：原签发方覆盖廊道两片（邻片新路口也要能核验它签署的交接授权），
  // 承接值守方注册在邻片区；交接授权书再把每台屏的具体角色固定下来。
  const directory = file('directory', {
    segments: [
      { id: 'ridge', stations: stations.filter(station => ['north-gate', 'village-square'].includes(station.id)) },
      { id: 'valley', stations: stations.filter(station => station.id === 'visitor-centre') }
    ],
    issuers: [
      { id: roadDesk.id, publicKey: roadDesk.publicKey, segments: ['ridge', 'valley'] },
      { id: valleyDesk.id, publicKey: valleyDesk.publicKey, segments: ['valley'] }
    ]
  });
  const controlDb = ['--db', join(root, 'control.sqlite')];
  run('control-init', ...controlDb, '--input', directory);
  const panelDb = {};
  for (const station of stations) {
    const profile = run('panel-profile', ...controlDb, '--station', station.id);
    panelDb[station.id] = ['--db', join(root, `${station.id}.sqlite`)];
    run('panel-init', ...panelDb[station.id], '--input', file(`${station.id}-profile`, profile));
  }

  const topic = 'ridge-detour';
  const handoverId = 'ridge-valley-handover';
  const at = minute => ['--now', time(minute)];
  function publishAs(issuer, secret, requestId, minute, expires, role, action, notice, extra = {}) {
    return run('handover-publish', ...controlDb, '--key', secret, ...at(minute),
      '--input', file(requestId, {
        requestId, handoverId: extra.handoverId ?? handoverId, issuer: issuer.id, topic,
        role, issuedAt: time(minute), expiresAt: expires, action, notice, ...extra
      }));
  }
  function publishOld(requestId, minute, expires, action, notice) {
    return run('notice-publish', ...controlDb, '--key', roadDesk.secret, ...at(minute),
      '--input', file(requestId, {
        requestId, issuer: roadDesk.id, audience: { kind: 'segment', id: 'ridge' }, topic,
        issuedAt: time(minute), expiresAt: expires, action, notice
      }));
  }
  function pending(station, minute) {
    return run('station-pending', ...controlDb, '--station', station, ...at(minute));
  }
  function receivePage(station, page, minute) {
    return run('panel-page', ...panelDb[station], ...at(minute), '--key', stationSecrets.get(station),
      '--input', file(`${station}-page-${minute}`, page));
  }
  function upload(receipts, minute) {
    return run('receipts-import', ...controlDb, ...at(minute), '--input', file(`receipts-${minute}-${Math.random()}`, receipts));
  }
  function handoverPending(station, minute) {
    return run('handover-pending', ...controlDb, ...at(minute), '--station', station);
  }
  function receiveHandoverOnPanel(station, mandate, minute) {
    return run('panel-handover', ...panelDb[station], ...at(minute), '--key', stationSecrets.get(station),
      '--input', file(`${station}-mandate-${minute}`, mandate));
  }

  // 1) 原片区已有的两版绕行提示，两台存量屏应用最新版并归账。
  const first = publishOld('first-release', 0, time(55), 'show', scenario.firstNotice);
  const update = publishOld('updated-release', 5, time(55), 'show', scenario.updatedNotice);
  assert.deepEqual([first.recipients, update.sequence], [2, 2]);
  const north = 'north-gate';
  const village = 'village-square';
  const joiner = 'visitor-centre';
  for (const [station, minute] of [[north, 6], [village, 6]]) {
    const bridge = pending(station, minute);
    const newest = { ...bridge, items: [bridge.items[bridge.items.length - 1]] };
    const result = receivePage(station, newest, minute + 1);
    assert.equal(result.receipts.items[0].body.outcome, 'applied');
    upload(result.receipts, minute + 2);
  }

  // 2) 原签发方离线前签署交接授权：village 继续、north 退出、visitor 新加入。
  const mandate = run('handover-mandate', ...controlDb, '--key', roadDesk.secret, ...at(8),
    '--input', file('handover-spec', {
      handoverId, requestId: 'handover-mandate-001', topic, successor: valleyDesk.id,
      grantedAt: time(8), expiresAt: HOUR(11, 8), powers: ['show', 'clear'],
      scope: { continue: [village], exit: [north], join: [joiner] }
    }));
  const registered = run('handover-register', ...controlDb, '--input', file('handover-mandate', mandate), ...at(9));
  assert.equal(registered.handoverId, handoverId);
  assert.deepEqual(registered.roleCounts, { continue: 1, exit: 1, join: 1 });
  assert.equal(registered.replayed, false);
  assert.equal(run('handover-register', ...controlDb, '--input', file('handover-mandate', mandate), ...at(9)).replayed, true);

  // 3) 承接方（仅用新密钥）立即发布新路线到继续屏+新路口，不等退出屏确认。
  const routeNotice = {
    heading: '河谷段改道启用',
    message: '山脊线继续经村口步道；新路口请沿河谷新路通行。',
    severity: 'closure'
  };
  const route = publishAs(valleyDesk, valleyDesk.secret, 'handover-route-1', 12, HOUR(11, 0),
    'route', 'show', routeNotice);
  assert.deepEqual([route.sequence, route.recipients, route.stations], [3, 2, [village, joiner]]);

  // 4) 退出屏收到只含清屏、不含任何新路段内容的明确通知。
  const clear = publishAs(valleyDesk, valleyDesk.secret, 'handover-clear-1', 20, HOUR(11, 5),
    'exit', 'clear', null);
  assert.deepEqual([clear.sequence, clear.recipients, clear.stations], [4, 1, [north]]);
  const earlyStatus = run('handover-status', ...controlDb, '--handover', handoverId, ...at(21));
  assert.deepEqual(earlyStatus.newInstruction.pending, [village, joiner]);
  assert.deepEqual(earlyStatus.removal.unconfirmed, [north]);

  // 5) 新路口先连线却没收全交接材料：路线包被隔离为 handover_missing；
  //    随后领取授权并重新拉取，即可补齐自己缺少的部分。
  const joinerBridge = pending(joiner, 13);
  const joinerMissing = receivePage(joiner, joinerBridge, 14);
  assert.deepEqual(joinerMissing.rejected.map(item => item.code), ['handover_missing']);
  assert.equal(joinerMissing.receipts.items.length, 0);
  const joinerGrants = handoverPending(joiner, 15);
  assert.equal(joinerGrants.items[0].handover.body.handoverId, handoverId);
  const joinerHandover = receiveHandoverOnPanel(joiner, joinerGrants.items[0].handover, 15);
  assert.deepEqual([joinerHandover.role, joinerHandover.replayed], ['join', false]);
  const joinerAgain = handoverPending(joiner, 15);
  assert.equal(receiveHandoverOnPanel(joiner, joinerAgain.items[0].handover, 15).replayed, true);
  const joinerPage = pending(joiner, 16);
  const joinerReceived = receivePage(joiner, joinerPage, 16);
  assert.deepEqual(joinerReceived.rejected, []);
  assert.equal(joinerReceived.receipts.items[0].body.outcome, 'applied');
  upload(joinerReceived.receipts, 17);
  const joinerDisplay = run('panel-display', ...panelDb[joiner], ...at(16));
  assert.equal(joinerDisplay.topics[0].notice.heading, routeNotice.heading);

  // 6) 继续屏领取授权后，越过迟到的旧版本应用新路线；同次交接的退出清屏
  //    根本不会投递给它（按站寻址 + 屏端角色闸门双重保证）。
  const villageGrants = handoverPending(village, 17);
  assert.equal(receiveHandoverOnPanel(village, villageGrants.items[0].handover, 17).role, 'continue');
  const villageBridge = pending(village, 18);
  const villageReceived = receivePage(village, villageBridge, 18);
  assert.deepEqual(villageReceived.rejected, []);
  const villageOutcomes = villageReceived.receipts.items.map(item => item.body.outcome);
  assert.deepEqual(villageOutcomes.sort(), ['applied', 'superseded']);
  upload(villageReceived.receipts, 19);
  const villageDisplay = run('panel-display', ...panelDb[village], ...at(18));
  assert.equal(villageDisplay.topics[0].sequence, 3);
  assert.equal(villageDisplay.topics[0].notice.heading, routeNotice.heading);

  // 7) 退出屏领取授权并应用清屏：旧指示仍在有效期内，屏面清空且无新路段文字。
  const northGrants = handoverPending(north, 21);
  assert.equal(receiveHandoverOnPanel(north, northGrants.items[0].handover, 21).role, 'exit');
  const northBridge = pending(north, 22);
  const northClearEnvelope = northBridge.items.find(item => item.envelope.body.sequence === 4).envelope;
  assert.equal(northClearEnvelope.body.action, 'clear');
  assert.equal(northClearEnvelope.body.notice, null);
  assert.equal(JSON.stringify(northClearEnvelope.body).includes('河谷'), false);
  const northReceived = receivePage(north, northBridge, 22);
  assert.deepEqual(northReceived.rejected, []);
  upload(northReceived.receipts, 23);
  const northDisplay = run('panel-display', ...panelDb[north], ...at(22));
  assert.equal(northDisplay.topics[0].state, 'cleared');
  assert.equal(northDisplay.topics[0].notice, null);

  // 8) 后续更新仍在同一业务主题、同一序号流上，由承接方继续签发。
  const followNotice = {
    heading: '河谷段改道二次更新',
    message: '河谷新桥已开放，继续沿河谷新路与村口步道通行。',
    severity: 'information'
  };
  const follow = publishAs(valleyDesk, valleyDesk.secret, 'handover-route-2', 30, HOUR(11, 10),
    'route', 'show', followNotice);
  assert.equal(follow.sequence, 5);
  for (const station of [village, joiner]) {
    const page = pending(station, 31);
    assert.deepEqual(page.items.map(item => item.envelope.body.sequence), [5]);
    const received = receivePage(station, page, 31);
    assert.equal(received.receipts.items[0].body.outcome, 'applied');
    upload(received.receipts, 32);
    const display = run('panel-display', ...panelDb[station], ...at(31));
    assert.equal(display.topics[0].notice.heading, followNotice.heading);
  }

  // 9) 值班查询：新指示覆盖两台路线屏，旧线退出屏的撤下确认已到。
  const status = run('handover-status', ...controlDb, '--handover', handoverId, ...at(33));
  assert.deepEqual(status.newInstruction.covered, [village, joiner]);
  assert.deepEqual(status.newInstruction.pending, []);
  assert.deepEqual(status.removal.confirmed, [north]);
  assert.deepEqual(status.removal.unconfirmed, []);
  assert.deepEqual(status.releases.map(release => [release.sequence, release.role]),
    [[3, 'route'], [4, 'exit'], [5, 'route']]);
  const clearStatus = run('notice-status', ...controlDb, '--topic', topic, '--sequence', '4', ...at(33));
  assert.deepEqual(clearStatus.counts, { pending: 0, expired: 0, applied: 1, superseded: 0 });
  const northView = run('station-status', ...controlDb, '--station', north, ...at(33)).topics[0];
  assert.deepEqual([northView.desiredSequence, northView.confirmedSequence, northView.disposition],
    [4, 4, 'confirmed_inactive']);
  const villageView = run('station-status', ...controlDb, '--station', village, ...at(33)).topics[0];
  assert.equal(villageView.disposition, 'confirmed_visible');

  // 10) 历史发布仍按原受众独立核验；交接后的包凭证据包内授权书离线复核。
  const directoryPath = directory;
  const historicalEvidence = run('evidence-export', ...controlDb, '--topic', topic, '--sequence', '2', '--station', village);
  const historicalProof = run('evidence-verify', '--directory', directoryPath,
    '--input', file('historical-evidence', historicalEvidence));
  assert.equal(historicalProof.state, 'applied');
  assert.equal(historicalEvidence.envelope.body.issuer, roadDesk.id);
  assert.deepEqual(historicalEvidence.envelope.body.audience, { kind: 'segment', id: 'ridge' });
  const handoverEvidence = run('evidence-export', ...controlDb, '--topic', topic, '--sequence', '5', '--station', joiner);
  assert.ok(handoverEvidence.handover);
  const handoverProof = run('evidence-verify', '--directory', directoryPath,
    '--input', file('handover-evidence', handoverEvidence));
  assert.equal(handoverProof.state, 'applied');
  const clearEvidence = run('evidence-export', ...controlDb, '--topic', topic, '--sequence', '4', '--station', north);
  const clearProof = run('evidence-verify', '--directory', directoryPath,
    '--input', file('clear-evidence', clearEvidence));
  assert.equal(clearProof.state, 'applied');

  const audit = run('control-audit', ...controlDb);
  assert.deepEqual(audit, { ok: true, releases: 5, deliveries: 9, issues: [] });
  process.stdout.write(JSON.stringify({
    topic,
    handover: handoverId,
    newInstructionCovered: status.newInstruction.covered,
    removalConfirmed: status.removal.confirmed,
    historicalProof: { state: historicalProof.state, sequence: historicalProof.sequence },
    handoverProof: { state: handoverProof.state, sequence: handoverProof.sequence },
    clearProof: { state: clearProof.state, sequence: clearProof.sequence },
    audit
  }) + '\n');
}

try {
  demo();
} finally {
  rmSync(root, { recursive: true, force: true });
}
