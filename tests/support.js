import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { initControl, openControl } from '../src/control/database.js';
import { panelProvisioning } from '../src/control/directory.js';
import { pendingDeliveries } from '../src/control/delivery.js';
import { publishRelease } from '../src/control/release.js';
import { initPanel, openPanel } from '../src/panel/database.js';
import { generatePair, signBody, signer } from '../src/wire/signing.js';

export const at = minute => `2026-12-08T13:${String(minute).padStart(2, '0')}:00.000Z`;
export const code = name => error => error.code === name;

export function makeDirectory() {
  const alpha = generatePair();
  const beta = generatePair();
  const gamma = generatePair();
  const desk = generatePair();
  const other = generatePair();
  return {
    keys: { alpha, beta, gamma, desk, other },
    directory: {
      segments: [
        { id: 'hill', stations: [{ id: 'alpha', publicKey: alpha.publicKey }, { id: 'beta', publicKey: beta.publicKey }] },
        { id: 'town', stations: [{ id: 'gamma', publicKey: gamma.publicKey }] }
      ],
      issuers: [
        { id: 'desk', publicKey: desk.publicKey, segments: ['hill'] },
        { id: 'other', publicKey: other.publicKey, segments: ['hill', 'town'] }
      ]
    }
  };
}

export function setup(t, { durable = false } = {}) {
  const { keys, directory } = makeDirectory();
  const connections = new Set();
  const root = durable ? mkdtempSync(join(tmpdir(), 'corridor-test-')) : null;
  const controlPath = root ? join(root, 'control.sqlite') : ':memory:';
  function track(db) {
    connections.add(db);
    return db;
  }
  function close(db) {
    db.close();
    connections.delete(db);
  }
  const control = track(openControl(controlPath));
  initControl(control, directory);
  t.after(() => {
    for (const db of connections) {
      db.close();
    }
    if (root) {
      rmSync(root, { recursive: true, force: true });
    }
  });
  function panel(station = 'alpha') {
    const db = track(openPanel(root ? join(root, station + '.sqlite') : ':memory:'));
    initPanel(db, panelProvisioning(directory, station));
    return db;
  }
  return { root, control, controlPath, keys, directory, panel, track, close };
}

export function command(overrides = {}) {
  return {
    requestId: 'first-request',
    issuer: 'desk',
    audience: { kind: 'segment', id: 'hill' },
    topic: 'detour',
    issuedAt: at(0),
    expiresAt: at(30),
    action: 'show',
    notice: { heading: '北路施工', message: '请从南路绕行。', severity: 'caution' },
    ...overrides
  };
}

export function emit(ctx, overrides = {}, now = at(0)) {
  const entry = command(overrides);
  return publishRelease(ctx.control, entry, ctx.keys[entry.issuer].privateKey, now);
}

export function queued(ctx, station = 'alpha', now = at(0)) {
  return pendingDeliveries(ctx.control, station, now).items.map(item => item.envelope);
}

export function signed(context, body, pair) {
  return signBody(context, body, signer(pair.privateKey, pair.publicKey));
}
