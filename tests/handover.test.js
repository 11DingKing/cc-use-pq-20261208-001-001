import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { auditControl } from '../src/control/audit.js';
import { initControl, openControl } from '../src/control/database.js';
import {
  createHandoverMandate,
  handoverStatus,
  listHandovers,
  pendingHandovers,
  publishHandoverRelease,
  registerHandover,
  registerHandoverInput
} from '../src/control/handover.js';
import { panelProvisioning } from '../src/control/directory.js';
import { publishRelease } from '../src/control/release.js';
import { pendingDeliveries } from '../src/control/delivery.js';
import { exportEvidence, verifyEvidence } from '../src/control/evidence.js';
import { acceptReceiptBatch } from '../src/control/reconcile.js';
import { initPanel, openPanel } from '../src/panel/database.js';
import { currentDisplay } from '../src/panel/display.js';
import { receiveEnvelope } from '../src/panel/inbox.js';
import { receivePage } from '../src/panel/page.js';
import { receiveHandover } from '../src/panel/handover.js';
import { fingerprint, generatePair, signBody, signer } from '../src/wire/signing.js';
import { code, signed } from './support.js';

const t = minute => `2026-12-08T10:${String(minute).padStart(2, '0')}:00.000Z`;

function handoverWorld(testContext) {
  const oldDesk = generatePair();
  const newDesk = generatePair();
  const northKey = generatePair();
  const villageKey = generatePair();
  const joinerKey = generatePair();
  const directory = {
    segments: [
      {
        id: 'ridge',
        stations: [
          { id: 'north', publicKey: northKey.publicKey },
          { id: 'village', publicKey: villageKey.publicKey }
        ]
      },
      { id: 'valley', stations: [{ id: 'joiner', publicKey: joinerKey.publicKey }] }
    ],
    issuers: [
      { id: 'old-desk', publicKey: oldDesk.publicKey, segments: ['ridge', 'valley'] },
      { id: 'new-desk', publicKey: newDesk.publicKey, segments: ['valley'] }
    ]
  };
  const root = mkdtempSync(join(tmpdir(), 'corridor-handover-'));
  const controlPath = join(root, 'control.sqlite');
  const control = openControl(controlPath);
  initControl(control, directory);
  const panels = {};
  for (const id of ['north', 'village', 'joiner']) {
    const db = openPanel(join(root, `${id}.sqlite`));
    initPanel(db, panelProvisioning(directory, id));
    panels[id] = db;
  }
  testContext.after(() => {
    for (const db of [control, ...Object.values(panels)]) {
      db.close();
    }
    rmSync(root, { recursive: true, force: true });
  });
  return {
    root, controlPath, control, directory, panels,
    keys: { oldDesk, newDesk, north: northKey, village: villageKey, joiner: joinerKey }
  };
}

function publishOld(world, overrides = {}, now = t(0)) {
  return publishRelease(world.control, {
    requestId: 'old-first',
    issuer: 'old-desk',
    audience: { kind: 'segment', id: 'ridge' },
    topic: 'detour',
    issuedAt: t(0),
    expiresAt: t(55),
    action: 'show',
    notice: { heading: '山脊北门施工', message: '请经村口步道绕行。', severity: 'caution' },
    ...overrides
  }, world.keys.oldDesk.privateKey, now);
}

const mandateSpec = (overrides = {}) => ({
  handoverId: 'ho-1',
  requestId: 'ho-request-1',
  topic: 'detour',
  successor: 'new-desk',
  grantedAt: t(5),
  expiresAt: t(40),
  powers: ['show', 'clear'],
  scope: { continue: ['village'], exit: ['north'], join: ['joiner'] },
  ...overrides
});

function mandateDocument(world, spec = mandateSpec(), now = t(6)) {
  return createHandoverMandate(world.control, spec, world.keys.oldDesk.privateKey, now);
}

function registerMandate(world, document, now = t(7)) {
  return registerHandover(world.control, document, now);
}

function routeRelease(overrides = {}) {
  return {
    requestId: 'route-1',
    handoverId: 'ho-1',
    issuer: 'new-desk',
    topic: 'detour',
    role: 'route',
    issuedAt: t(10),
    expiresAt: t(45),
    action: 'show',
    notice: { heading: '邻片区河谷改道', message: '请沿河谷新路通行。', severity: 'closure' },
    ...overrides
  };
}

function exitClear(overrides = {}) {
  return {
    requestId: 'clear-1',
    handoverId: 'ho-1',
    issuer: 'new-desk',
    topic: 'detour',
    role: 'exit',
    issuedAt: t(15),
    expiresAt: t(55),
    action: 'clear',
    notice: null,
    ...overrides
  };
}

function noticeEnvelopes(world, station, now) {
  return pendingDeliveries(world.control, station, now).items.map(item => item.envelope);
}

test('交接授权必须由主题固定签发人签署，范围分区和承接方密钥均可核验', ctx => {
  const world = handoverWorld(ctx);
  publishOld(world);
  const document = mandateDocument(world);
  const registered = registerMandate(world, document);
  assert.deepEqual(registered, {
    handoverId: 'ho-1',
    requestId: 'ho-request-1',
    topic: 'detour',
    grantor: 'old-desk',
    successor: 'new-desk',
    successorPublicKey: world.keys.newDesk.publicKey,
    grantedAt: t(5),
    expiresAt: t(40),
    scope: { continue: ['village'], exit: ['north'], join: ['joiner'] },
    powers: ['clear', 'show'],
    roleCounts: { continue: 1, exit: 1, join: 1 },
    stations: 3,
    replayed: false
  });
  assert.deepEqual(registerMandate(world, document, t(8)), { ...registered, replayed: true });
  // Sign-and-register with the grantor key yields the identical deterministic
  // document and is recognized as the same registration.
  const signAndRegister = registerHandoverInput(
    world.control, mandateSpec(), world.keys.oldDesk.privateKey, t(6)
  );
  assert.equal(signAndRegister.replayed, true);
  assert.equal(handoverStatus(world.control, 'ho-1', t(9)).mandateDigest, fingerprint(document));

  // The grantor key must match the fixed topic issuer.
  assert.throws(
    () => createHandoverMandate(world.control, mandateSpec(), world.keys.newDesk.privateKey, t(6)),
    code('key_mismatch')
  );
  // A mandate signed by a registered different issuer but claiming the topic
  // grantor is rejected at registration.
  const forgedGrantor = signBody('handover', { ...document.body, grantor: 'new-desk' },
    signer(world.keys.newDesk.privateKey, world.keys.newDesk.publicKey));
  assert.throws(() => registerMandate(world, forgedGrantor), code('handover_scope_conflict'));
  // Tampering with the signed document breaks the grantor signature.
  const tampered = structuredClone(document);
  tampered.body.scope.join = ['village'];
  assert.throws(() => registerMandate(world, tampered), code('invalid_signature'));

  // Scope rules: overlap, missing original station, join already original,
  // unknown station and unknown successor are all stable business errors.
  assert.throws(() => mandateDocument(world, mandateSpec({
    requestId: 'overlap',
    scope: { continue: ['village'], exit: ['north'], join: ['village'] }
  })), code('handover_scope_conflict'));
  assert.throws(() => mandateDocument(world, mandateSpec({
    requestId: 'missing-exit',
    scope: { continue: ['village'], exit: [], join: ['joiner'] }
  })), code('handover_scope_conflict'));
  assert.throws(() => mandateDocument(world, mandateSpec({
    requestId: 'join-old',
    scope: { continue: ['village'], exit: [], join: ['north'] }
  })), code('handover_scope_conflict'));
  assert.throws(() => mandateDocument(world, mandateSpec({
    requestId: 'ghost-station',
    scope: { continue: ['village'], exit: ['north'], join: ['ghost'] }
  })), code('unknown_station'));
  assert.throws(() => mandateDocument(world, mandateSpec({ successor: 'ghost-desk', requestId: 'ghost-issuer' })),
    code('unknown_issuer'));
  assert.throws(() => mandateDocument(world, mandateSpec({
    expiresAt: '2027-01-10T10:05:00.000Z'
  })), code('invalid_input'));

  // Same handover id with different authorization is a conflict; same request
  // id under another handover is also rejected.
  const secondDocument = mandateDocument(world, mandateSpec({
    requestId: 'ho-request-2',
    grantedAt: t(6),
    expiresAt: t(41)
  }), t(7));
  assert.throws(() => registerMandate(world, secondDocument, t(8)), code('handover_conflict'));
  const list = listHandovers(world.control, 'detour');
  assert.equal(list.handovers.length, 1);
  assert.deepEqual(list.handovers[0].roleCounts, { continue: 1, exit: 1, join: 1 });
});

test('原签发方离线后承接方同主题发布路线与清屏，新路口不等退出确认，迟到清屏不能误清继续屏', ctx => {
  const world = handoverWorld(ctx);
  publishOld(world);

  // Both original ridge screens applied the old instruction and receipts were
  // booked before the handover.
  const northOld = noticeEnvelopes(world, 'north', t(1))[0];
  const villageOld = noticeEnvelopes(world, 'village', t(1))[0];
  const northOldReceipt = receiveEnvelope(world.panels.north, northOld, world.keys.north.privateKey, t(1)).receipt;
  const villageOldReceipt = receiveEnvelope(world.panels.village, villageOld, world.keys.village.privateKey, t(1)).receipt;
  acceptReceiptBatch(world.control, { station: 'north', items: [northOldReceipt] }, t(2));
  acceptReceiptBatch(world.control, { station: 'village', items: [villageOldReceipt] }, t(2));

  const document = mandateDocument(world);
  registerMandate(world, document);

  // The successor acts with its own key only; the original issuer key is never
  // used after the mandate is registered. New route content fans out to the
  // continuing screen and the new intersection immediately.
  const route = publishHandoverRelease(world.control, routeRelease(), world.keys.newDesk.privateKey, t(10));
  assert.deepEqual(route, {
    topic: 'detour', sequence: 2, handoverId: 'ho-1', role: 'route', action: 'show',
    recipients: 2, stations: ['joiner', 'village'], replayed: false
  });
  const clear = publishHandoverRelease(world.control, exitClear(), world.keys.newDesk.privateKey, t(15));
  assert.deepEqual({ ...clear, stations: clear.stations }, {
    topic: 'detour', sequence: 3, handoverId: 'ho-1', role: 'exit', action: 'clear',
    recipients: 1, stations: ['north'], replayed: false
  });

  // Nothing waited on exit confirmations: status already shows both route
  // screens pending and the exit screen's removal unconfirmed.
  let status = handoverStatus(world.control, 'ho-1', t(16));
  assert.deepEqual(status.newInstruction.pending.sort(), ['joiner', 'village']);
  assert.deepEqual(status.removal.unconfirmed, ['north']);
  assert.equal(status.removal.sequence, 3);

  // The new intersection connects before it has the mandate: the route packet
  // is verifiable by signature but the handover material is missing, so the
  // panel refuses it without touching its display.
  const joinerRoute = noticeEnvelopes(world, 'joiner', t(12))[0];
  assert.equal(joinerRoute.body.handover.role, 'route');
  assert.throws(
    () => receiveEnvelope(world.panels.joiner, joinerRoute, world.keys.joiner.privateKey, t(12)),
    code('handover_missing')
  );
  assert.deepEqual(currentDisplay(world.panels.joiner, t(12)).topics, []);

  // Reconnecting and claiming the missing mandate lets the same packet apply.
  const joinerGrants = pendingHandovers(world.control, 'joiner', t(13));
  assert.equal(joinerGrants.items.length, 1);
  assert.ok(joinerGrants.items[0].cursor > 0);
  const joinerHandover = receiveHandover(
    world.panels.joiner, joinerGrants.items[0].handover, world.keys.joiner.privateKey, t(13)
  );
  assert.deepEqual([joinerHandover.role, joinerHandover.replayed], ['join', false]);
  const joinerPage = pendingDeliveries(world.control, 'joiner', t(14));
  const joinerResult = receiveEnvelope(
    world.panels.joiner, joinerPage.items[0].envelope, world.keys.joiner.privateKey, t(14)
  );
  assert.equal(joinerResult.receipt.body.outcome, 'applied');
  assert.equal(currentDisplay(world.panels.joiner, t(14)).topics[0].notice.heading, '邻片区河谷改道');
  // Mandate re-delivery is idempotent and the grant queue can be re-read.
  const joinerGrantsAgain = pendingHandovers(world.control, 'joiner', t(14));
  assert.equal(receiveHandover(
    world.panels.joiner, joinerGrantsAgain.items[0].handover, world.keys.joiner.privateKey, t(14)
  ).replayed, true);

  // The continuing ridge screen receives its mandate then the new route.
  const villageGrants = pendingHandovers(world.control, 'village', t(16));
  receiveHandover(world.panels.village, villageGrants.items[0].handover, world.keys.village.privateKey, t(16));
  const villagePage = pendingDeliveries(world.control, 'village', t(17));
  assert.deepEqual(villagePage.items.map(item => item.envelope.body.sequence), [2]);
  const villageResult = receiveEnvelope(
    world.panels.village, villagePage.items[0].envelope, world.keys.village.privateKey, t(17)
  );
  assert.equal(villageResult.receipt.body.outcome, 'applied');
  const villageDisplay = currentDisplay(world.panels.village, t(17));
  assert.equal(villageDisplay.topics[0].sequence, 2);
  assert.equal(villageDisplay.topics[0].state, 'visible');
  assert.equal(villageDisplay.topics[0].notice.heading, '邻片区河谷改道');

  // A late same-handover exit clear addressed to the continuing screen is
  // signed by the successor and carries the exit role, but the scope guard
  // refuses it; the new instruction stays on display.
  const northClear = noticeEnvelopes(world, 'north', t(18))[0];
  assert.equal(northClear.body.action, 'clear');
  assert.equal(northClear.body.notice, null);
  const rogueLateClear = signed('notice', { ...northClear.body, station: 'village' }, world.keys.newDesk);
  assert.throws(
    () => receiveEnvelope(world.panels.village, rogueLateClear, world.keys.village.privateKey, t(18)),
    code('handover_role_mismatch')
  );
  const villageAfterLate = currentDisplay(world.panels.village, t(18));
  assert.equal(villageAfterLate.topics[0].sequence, 2);
  assert.equal(villageAfterLate.topics[0].state, 'visible');
  assert.equal(villageAfterLate.topics[0].notice.heading, '邻片区河谷改道');

  // A real clear envelope for north cannot be processed by village's page
  // even as a batch item: recipient binding isolates it.
  const crossPage = { station: 'village', items: [{ cursor: 4242, envelope: northClear }], next: null };
  const crossResult = receivePage(world.panels.village, crossPage, world.keys.village.privateKey, t(18));
  assert.deepEqual(crossResult.rejected.map(item => item.code), ['wrong_recipient']);
  assert.equal(crossResult.receipts.items.length, 0);

  // The exiting screen gets the explicit clear (null notice, no route text)
  // while the old instruction is still within its validity window.
  const northGrants = pendingHandovers(world.control, 'north', t(19));
  receiveHandover(world.panels.north, northGrants.items[0].handover, world.keys.north.privateKey, t(19));
  const northPage = pendingDeliveries(world.control, 'north', t(19));
  assert.equal(northPage.items[0].envelope.body.handover.role, 'exit');
  const northPageResult = receivePage(world.panels.north, northPage, world.keys.north.privateKey, t(19));
  assert.equal(northPageResult.receipts.items[0].body.outcome, 'applied');
  assert.deepEqual(northPageResult.rejected, []);
  const northDisplay = currentDisplay(world.panels.north, t(19));
  assert.equal(northDisplay.topics[0].state, 'cleared');
  assert.equal(northDisplay.topics[0].notice, null);

  // Receipts return to the desk; the handover view now separates covered new
  // instruction screens from confirmed old-removal screens.
  acceptReceiptBatch(world.control, { station: 'joiner', items: [joinerResult.receipt] }, t(20));
  acceptReceiptBatch(world.control, { station: 'village', items: [villageResult.receipt] }, t(20));
  acceptReceiptBatch(world.control, { station: 'north', items: northPageResult.receipts.items }, t(20));

  status = handoverStatus(world.control, 'ho-1', t(21));
  assert.deepEqual(status.newInstruction.covered, ['joiner', 'village']);
  assert.deepEqual(status.newInstruction.pending, []);
  assert.deepEqual(status.removal.confirmed, ['north']);
  assert.deepEqual(status.removal.unconfirmed, []);
  assert.equal(status.state, 'active');
  assert.deepEqual(status.releases.map(release => [release.sequence, release.role]), [[2, 'route'], [3, 'exit']]);

  assert.deepEqual(auditControl(world.control), { ok: true, releases: 3, deliveries: 5, issues: [] });
});

test('交接后后续更新仍在同一主题，历史发布与收据按原受众独立核验，交接证据链可离线复核', ctx => {
  const world = handoverWorld(ctx);
  publishOld(world);
  const villageOld = noticeEnvelopes(world, 'village', t(1))[0];
  const oldReceipt = receiveEnvelope(world.panels.village, villageOld, world.keys.village.privateKey, t(1)).receipt;
  acceptReceiptBatch(world.control, { station: 'village', items: [oldReceipt] }, t(2));

  registerMandate(world, mandateDocument(world));
  publishHandoverRelease(world.control, routeRelease(), world.keys.newDesk.privateKey, t(10));
  publishHandoverRelease(world.control, exitClear(), world.keys.newDesk.privateKey, t(15));

  const villageMandate = pendingHandovers(world.control, 'village', t(16)).items[0].handover;
  receiveHandover(world.panels.village, villageMandate, world.keys.village.privateKey, t(16));
  const routeEnvelope = pendingDeliveries(world.control, 'village', t(17)).items[0].envelope;
  const routeReceipt = receiveEnvelope(world.panels.village, routeEnvelope, world.keys.village.privateKey, t(17)).receipt;
  acceptReceiptBatch(world.control, { station: 'village', items: [routeReceipt] }, t(18));

  // A later update is still the same business topic and shared sequence.
  const followUp = publishHandoverRelease(world.control, routeRelease({
    requestId: 'route-2',
    issuedAt: t(25),
    expiresAt: t(58),
    notice: { heading: '河谷新路二次更新', message: '新桥已开放，请按新标志通行。', severity: 'information' }
  }), world.keys.newDesk.privateKey, t(25));
  assert.equal(followUp.sequence, 4);
  const followPage = pendingDeliveries(world.control, 'village', t(26));
  assert.deepEqual(followPage.items.map(item => item.envelope.body.sequence), [4]);
  const followReceipt = receiveEnvelope(
    world.panels.village, followPage.items[0].envelope, world.keys.village.privateKey, t(26)
  ).receipt;
  assert.equal(followReceipt.body.outcome, 'applied');
  assert.equal(currentDisplay(world.panels.village, t(26)).topics[0].notice.heading, '河谷新路二次更新');
  acceptReceiptBatch(world.control, { station: 'village', items: [followReceipt] }, t(27));

  // The original release remains verifiable against the original roster audience
  // with no handover material attached.
  const historical = exportEvidence(world.control, 'detour', 1, 'village');
  assert.equal(historical.handover, null);
  const historicalProof = verifyEvidence(world.directory, historical);
  assert.equal(historicalProof.state, 'applied');
  assert.equal(historicalProof.digest, fingerprint(historical.envelope));
  assert.equal(historical.envelope.body.issuer, 'old-desk');
  assert.deepEqual(historical.envelope.body.audience, { kind: 'segment', id: 'ridge' });

  // The successor update's evidence bundle carries the mandate and verifies
  // through the signed delegation chain with the same trusted directory.
  const updated = exportEvidence(world.control, 'detour', 4, 'village');
  assert.ok(updated.handover);
  const updatedProof = verifyEvidence(world.directory, updated);
  assert.equal(updatedProof.state, 'applied');
  assert.equal(updatedProof.digest, fingerprint(updated.envelope));
  const brokenMandate = structuredClone(updated.handover);
  brokenMandate.body.expiresAt = t(59);
  assert.throws(
    () => verifyEvidence(world.directory, { ...updated, handover: brokenMandate }),
    code('invalid_signature')
  );

  // Idempotent request replay returns the original version locator.
  const replay = publishHandoverRelease(world.control, routeRelease({
    requestId: 'route-2',
    issuedAt: t(25),
    expiresAt: t(58),
    notice: { heading: '河谷新路二次更新', message: '新桥已开放，请按新标志通行。', severity: 'information' }
  }), world.keys.newDesk.privateKey, t(28));
  assert.deepEqual(replay, { topic: 'detour', sequence: 4, recipients: 2, replayed: true });
  assert.deepEqual(auditControl(world.control), { ok: true, releases: 4, deliveries: 7, issues: [] });
});

test('交接命令经公开 CLI 完成登记、授权材料领取与屏端应用', () => {
  const root = mkdtempSync(join(tmpdir(), 'corridor-handover-cli-'));
  try {
    const cli = new URL('../src/cli.js', import.meta.url);
    const run = (command, ...args) => {
      const result = spawnSync(process.execPath, [cli.pathname, command, ...args], { encoding: 'utf8' });
      assert.equal(result.status, 0, `${command} failed: ${result.stderr}`);
      return JSON.parse(result.stdout);
    };
    const identity = id => {
      const paths = run('key-create', '--directory', join(root, id));
      const publicKey = JSON.parse(readFileSync(join(paths.publicPath), 'utf8')).publicKey;
      return { id, publicKey, secret: paths.privatePath };
    };
    const north = identity('north');
    const village = identity('village');
    const joiner = identity('joiner');
    const oldDesk = identity('old-desk');
    const newDesk = identity('new-desk');
    const directoryPath = join(root, 'directory.json');
    writeFileSync(directoryPath, JSON.stringify({
      segments: [
        { id: 'ridge', stations: [{ id: 'north', publicKey: north.publicKey }, { id: 'village', publicKey: village.publicKey }] },
        { id: 'valley', stations: [{ id: 'joiner', publicKey: joiner.publicKey }] }
      ],
      issuers: [
        { id: 'old-desk', publicKey: oldDesk.publicKey, segments: ['ridge', 'valley'] },
        { id: 'new-desk', publicKey: newDesk.publicKey, segments: ['valley'] }
      ]
    }));
    const controlDb = ['--db', join(root, 'control.sqlite')];
    run('control-init', ...controlDb, '--input', directoryPath);
    for (const station of [north, village, joiner]) {
      const profile = run('panel-profile', ...controlDb, '--station', station.id);
      writeFileSync(join(root, `${station.id}-profile.json`), JSON.stringify(profile));
      run('panel-init', '--db', join(root, `${station.id}.sqlite`),
        '--input', join(root, `${station.id}-profile.json`));
    }
    const writeInput = (name, content) => {
      const path = join(root, `${name}.json`);
      writeFileSync(path, JSON.stringify(content));
      return path;
    };
    run('notice-publish', ...controlDb, '--key', oldDesk.secret, '--now', t(0), '--input', writeInput('old', {
      requestId: 'old-first', issuer: 'old-desk', audience: { kind: 'segment', id: 'ridge' },
      topic: 'detour', issuedAt: t(0), expiresAt: t(55), action: 'show',
      notice: { heading: '旧绕行', message: '村口绕行。', severity: 'caution' }
    }));
    const mandate = run('handover-mandate', ...controlDb, '--key', oldDesk.secret, '--now', t(6),
      '--input', writeInput('mandate-spec', {
        handoverId: 'ho-cli', requestId: 'ho-cli-req', topic: 'detour', successor: 'new-desk',
        grantedAt: t(5), expiresAt: t(40), powers: ['show', 'clear'],
        scope: { continue: ['village'], exit: ['north'], join: ['joiner'] }
      }));
    const mandatePath = writeInput('mandate', mandate);
    const registered = run('handover-register', ...controlDb, '--input', mandatePath, '--now', t(7));
    assert.equal(registered.handoverId, 'ho-cli');
    assert.equal(registered.replayed, false);
    const routeResult = run('handover-publish', ...controlDb, '--key', newDesk.secret, '--now', t(10),
      '--input', writeInput('route', {
        requestId: 'cli-route', handoverId: 'ho-cli', issuer: 'new-desk', topic: 'detour', role: 'route',
        issuedAt: t(10), expiresAt: t(45), action: 'show',
        notice: { heading: 'CLI 新改道', message: '河谷新路。', severity: 'closure' }
      }));
    assert.equal(routeResult.sequence, 2);
    const grants = run('handover-pending', ...controlDb, '--station', 'village', '--now', t(16));
    assert.equal(grants.items[0].handover.body.handoverId, 'ho-cli');
    const panelDb = ['--db', join(root, 'village.sqlite')];
    const handoverReceipt = run('panel-handover', ...panelDb, '--key', village.secret, '--now', t(16),
      '--input', writeInput('village-mandate', grants.items[0].handover));
    assert.equal(handoverReceipt.role, 'continue');
    const pending = run('station-pending', ...controlDb, '--station', 'village', '--now', t(17));
    const pagePath = writeInput('village-page', pending);
    const received = run('panel-page', ...panelDb, '--key', village.secret, '--now', t(17), '--input', pagePath);
    assert.equal(received.receipts.items[0].body.outcome, 'applied');
    run('receipts-import', ...controlDb, '--now', t(18),
      '--input', writeInput('cli-receipts', received.receipts));
    const display = run('panel-display', ...panelDb, '--now', t(17));
    assert.equal(display.topics[0].notice.heading, 'CLI 新改道');
    const status = run('handover-status', ...controlDb, '--handover', 'ho-cli', '--now', t(21));
    assert.deepEqual(status.newInstruction.covered, ['village']);
    const audit = run('control-audit', ...controlDb);
    assert.equal(audit.ok, true, JSON.stringify(audit.issues));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
