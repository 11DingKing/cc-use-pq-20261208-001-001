import { installedConfig, write } from '../storage.js';
import {
  assertReceivingWindow,
  parseHandoverDispatch,
  parseHandoverSpec,
  readHandover,
  WIRE_VERSION
} from '../wire/messages.js';
import { fingerprint, signBody, signer, verifySigned } from '../wire/signing.js';
import { count, id, requireThat, utc } from '../wire/values.js';
import { findStation } from './directory.js';
import { decideHandoverSequence } from './lifecycle.js';

// A route release carries the new detour content to every station that keeps
// the line (continue) and every newly joined intersection (join). An exit
// release is a clear addressed only to stations leaving the line.
const roleTargets = {
  route: ['continue', 'join'],
  exit: ['exit']
};

function mandateSummary(body) {
  const counts = Object.fromEntries(['continue', 'exit', 'join'].map(role => [role, body.scope[role].length]));
  return {
    handoverId: body.handoverId,
    requestId: body.requestId,
    topic: body.topic,
    grantor: body.grantor,
    successor: body.successor,
    successorPublicKey: body.successorPublicKey,
    grantedAt: body.grantedAt,
    expiresAt: body.expiresAt,
    scope: body.scope,
    powers: body.powers,
    roleCounts: counts,
    stations: counts.continue + counts.exit + counts.join
  };
}

function baselineAudience(db, topic) {
  return db.prepare(`
    SELECT DISTINCT d.station AS station
    FROM deliveries d
    JOIN releases r ON r.topic = d.topic AND r.sequence = d.sequence
    WHERE d.topic = ? AND r.handover_id IS NULL
  `).all(topic).map(row => row.station).sort();
}

function assertScopeIntegrity(directory, body, baseline) {
  const known = new Set();
  for (const segment of directory.segments) {
    for (const station of segment.stations) {
      known.add(station.id);
    }
  }
  const all = [...body.scope.continue, ...body.scope.exit, ...body.scope.join];
  requireThat(all.length > 0, 'handover_scope_conflict', 'Handover scope must name at least one station');
  for (const station of all) {
    requireThat(known.has(station), 'unknown_station', `Handover scope names unregistered station ${station}`);
  }
  const assigned = new Map();
  for (const role of ['continue', 'exit', 'join']) {
    for (const station of body.scope[role]) {
      requireThat(!assigned.has(station), 'handover_scope_conflict',
        `Station ${station} is assigned to more than one handover role`);
      assigned.set(station, role);
    }
  }
  const original = new Set(baseline);
  const departingAndKeeping = new Set([...body.scope.continue, ...body.scope.exit]);
  requireThat(original.size === departingAndKeeping.size
    && [...original].every(station => departingAndKeeping.has(station)),
  'handover_scope_conflict',
  'The continue and exit groups must partition the topic original audience');
  for (const station of body.scope.join) {
    requireThat(!original.has(station), 'handover_scope_conflict',
      `Join station ${station} already belongs to the original topic audience`);
  }
}

function loadMandate(db, handoverId) {
  const row = db.prepare('SELECT document FROM handovers WHERE handover_id = ?').get(handoverId);
  requireThat(row, 'handover_unknown', `No registered handover ${handoverId}`);
  return JSON.parse(row.document);
}

// The original topic issuer signs the scope authorization while still online.
// The returned signed mandate is the artifact the successor uses afterwards;
// this call does not touch the control database.
export function createHandoverMandate(db, value, privateKey, now) {
  const spec = parseHandoverSpec(value);
  utc(now, 'now');
  const directory = installedConfig(db);
  const topic = db.prepare('SELECT * FROM topics WHERE topic = ?').get(spec.topic);
  requireThat(topic, 'unknown_topic', `No published topic ${spec.topic}`);
  const grantor = directory.issuers.find(issuer => issuer.id === topic.issuer);
  requireThat(grantor, 'unknown_issuer', `Topic issuer ${topic.issuer} is not registered in the roster`);
  const key = signer(privateKey, grantor.publicKey);
  requireThat(now >= spec.grantedAt && now < spec.expiresAt, 'outside_handover_window',
    'The mandate must be signed inside its granted validity interval');
  const successor = directory.issuers.find(issuer => issuer.id === spec.successor);
  requireThat(successor, 'unknown_issuer', `Successor issuer ${spec.successor} is not registered`);
  const scope = {
    continue: [...spec.scope.continue].sort(),
    exit: [...spec.scope.exit].sort(),
    join: [...spec.scope.join].sort()
  };
  assertScopeIntegrity(directory, { scope }, baselineAudience(db, spec.topic));
  const body = {
    version: WIRE_VERSION,
    handoverId: spec.handoverId,
    requestId: spec.requestId,
    topic: spec.topic,
    grantor: topic.issuer,
    successor: spec.successor,
    successorPublicKey: successor.publicKey,
    grantedAt: spec.grantedAt,
    expiresAt: spec.expiresAt,
    scope,
    powers: [...spec.powers].sort()
  };
  return signBody('handover', body, key);
}

// Records a signed mandate after verifying its signature against the roster
// grantor key and re-checking the station scope against the topic lineage.
export function registerHandover(db, document, now) {
  utc(now, 'now');
  const signed = readHandover(document);
  const body = signed.body;
  const directory = installedConfig(db);
  const grantor = directory.issuers.find(issuer => issuer.id === body.grantor);
  requireThat(grantor, 'unknown_issuer', `Mandate grantor ${body.grantor} is not registered in the roster`);
  verifySigned('handover', signed, grantor.publicKey);
  const topic = db.prepare('SELECT * FROM topics WHERE topic = ?').get(body.topic);
  requireThat(topic && topic.issuer === body.grantor, 'handover_scope_conflict',
    'A handover mandate must be signed by the fixed issuer of its topic');
  const successor = directory.issuers.find(issuer => issuer.id === body.successor);
  requireThat(successor && successor.publicKey === body.successorPublicKey, 'handover_successor',
    'Mandate successor identity or public key does not match the roster');
  assertScopeIntegrity(directory, body, baselineAudience(db, body.topic));
  const digest = fingerprint(signed);
  return write(db, () => {
    const existing = db.prepare('SELECT digest FROM handovers WHERE handover_id = ?').get(body.handoverId);
    if (existing) {
      requireThat(existing.digest === digest, 'handover_conflict',
        `Handover ${body.handoverId} is already registered with different authorization`);
      return { ...mandateSummary(body), replayed: true };
    }
    const byRequest = db.prepare('SELECT handover_id FROM handovers WHERE request_id = ?').get(body.requestId);
    requireThat(!byRequest, 'handover_conflict', `Handover request ${body.requestId} is already registered`);
    db.prepare(`
      INSERT INTO handovers (
        handover_id, request_id, topic, grantor, successor, successor_public_key,
        granted_at, expires_at, scope_json, powers_json, document, digest, registered_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(body.handoverId, body.requestId, body.topic, body.grantor, body.successor,
      body.successorPublicKey, body.grantedAt, body.expiresAt, JSON.stringify(body.scope),
      JSON.stringify(body.powers), JSON.stringify(signed), digest, now);
    const insertStation = db.prepare(`
      INSERT INTO handover_stations (handover_id, station, role) VALUES (?, ?, ?)
    `);
    for (const role of ['continue', 'exit', 'join']) {
      for (const station of body.scope[role]) {
        insertStation.run(body.handoverId, station, role);
      }
    }
    return { ...mandateSummary(body), replayed: false };
  });
}

// Accepts either a already-signed mandate document (the normal exchange path)
// or an unsigned specification plus the grantor private key (sign and
// register in one step for the issuing desk).
export function registerHandoverInput(db, input, privateKey, now) {
  const document = input && typeof input === 'object' && input.signature && input.body
    ? input
    : createHandoverMandate(db, input, privateKey, now);
  return registerHandover(db, document, now);
}

export function listHandovers(db, topic = null) {
  installedConfig(db);
  if (topic !== null) {
    id(topic, 'topic');
  }
  const rows = db.prepare(`
    SELECT handover_id, request_id, topic, grantor, successor, granted_at, expires_at, registered_at
    FROM handovers
    ${topic === null ? '' : 'WHERE topic = ?'}
    ORDER BY registered_at, handover_id
  `).all(...(topic === null ? [] : [topic]));
  const countRows = db.prepare(`
    SELECT handover_id, role, count(*) AS count FROM handover_stations
    GROUP BY handover_id, role
  `).all();
  const counts = new Map();
  for (const row of countRows) {
    const entry = counts.get(row.handover_id) ?? { continue: 0, exit: 0, join: 0 };
    entry[row.role] = row.count;
    counts.set(row.handover_id, entry);
  }
  return {
    handovers: rows.map(row => ({
      handoverId: row.handover_id,
      requestId: row.request_id,
      topic: row.topic,
      grantor: row.grantor,
      successor: row.successor,
      grantedAt: row.granted_at,
      expiresAt: row.expires_at,
      registeredAt: row.registered_at,
      roleCounts: counts.get(row.handover_id) ?? { continue: 0, exit: 0, join: 0 }
    }))
  };
}

// Reconnecting panels reclaim every mandate they are named in, cursor paged
// from the start like the notice queue. Reception is idempotent on the panel.
export function pendingHandovers(db, station, now, { after = 0, limit = 50 } = {}) {
  utc(now, 'now');
  count(after, 'after', 0);
  count(limit, 'limit', 1, 256);
  findStation(installedConfig(db), station);
  const rows = db.prepare(`
    SELECT hs.ordinal, h.document
    FROM handover_stations hs
    JOIN handovers h ON h.handover_id = hs.handover_id
    WHERE hs.station = ? AND hs.ordinal > ? AND h.granted_at <= ?
    ORDER BY hs.ordinal LIMIT ?
  `).all(station, after, now, limit + 1);
  const page = rows.slice(0, limit);
  return {
    station,
    items: page.map(row => ({ cursor: row.ordinal, handover: JSON.parse(row.document) })),
    next: rows.length > limit ? page.at(-1).ordinal : null
  };
}

function previousHandoverRequest(db, requestId, digest) {
  const row = db.prepare('SELECT topic, sequence, request_digest FROM releases WHERE request_id = ?').get(requestId);
  if (!row) {
    return null;
  }
  requireThat(row.request_digest === digest, 'request_conflict',
    `Request ${requestId} is already bound to different content`);
  const { recipients } = db.prepare(`
    SELECT count(*) AS recipients FROM deliveries WHERE topic = ? AND sequence = ?
  `).get(row.topic, row.sequence);
  return { topic: row.topic, sequence: row.sequence, recipients, replayed: true };
}

// The successor signs role-scoped releases under a registered mandate. Every
// release keeps the original topic id and advances its shared sequence, so
// continuing panels replace one front instead of opening a second topic.
export function publishHandoverRelease(db, value, privateKey, now) {
  const command = parseHandoverDispatch(value);
  utc(now, 'now');
  const directory = installedConfig(db);
  const signedMandate = loadMandate(db, command.handoverId);
  const mandate = signedMandate.body;
  requireThat(mandate.topic === command.topic, 'handover_scope_conflict',
    'The handover authorization does not cover this topic');
  requireThat(mandate.successor === command.issuer, 'handover_unauthorized',
    'Only the successor named by the mandate may publish under this handover');
  const successor = directory.issuers.find(issuer => issuer.id === command.issuer);
  requireThat(successor && successor.publicKey === mandate.successorPublicKey, 'handover_unauthorized',
    'The signing key does not match the key bound in the handover mandate');
  const key = signer(privateKey, successor.publicKey);
  requireThat(mandate.powers.includes(command.action), 'handover_power_denied',
    `The handover mandate does not authorize ${command.action} releases`);
  requireThat(command.issuedAt >= mandate.grantedAt && command.issuedAt < mandate.expiresAt,
    'handover_window', 'The release issue time is outside the handover validity interval');
  assertReceivingWindow(command, now);

  const targets = roleTargets[command.role]
    .flatMap(role => mandate.scope[role].map(station => ({ station, role })))
    .sort((left, right) => left.station < right.station ? -1 : Number(left.station > right.station));
  const digest = fingerprint(command);

  return write(db, () => {
    const existing = previousHandoverRequest(db, command.requestId, digest);
    if (existing) {
      return existing;
    }
    const sequence = decideHandoverSequence(db, command);
    db.prepare(`
      INSERT INTO releases (
        topic, sequence, request_id, request_digest, issued_at, expires_at,
        action, handover_id, handover_role
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(command.topic, sequence, command.requestId, digest, command.issuedAt, command.expiresAt,
      command.action, mandate.handoverId, command.role);
    db.prepare(`
      UPDATE topics SET head_sequence = ?, head_issued = ?, head_action = ?
      WHERE topic = ?
    `).run(sequence, command.issuedAt, command.action, command.topic);

    const insertDelivery = db.prepare(`
      INSERT INTO deliveries (topic, sequence, station, envelope_digest, envelope)
      VALUES (?, ?, ?, ?, ?)
    `);
    for (const target of targets) {
      const station = findStation(directory, target.station);
      const envelope = signBody('notice', {
        version: WIRE_VERSION,
        issuer: command.issuer,
        audience: { kind: 'segment', id: station.segment },
        station: station.id,
        segment: station.segment,
        topic: command.topic,
        sequence,
        issuedAt: command.issuedAt,
        expiresAt: command.expiresAt,
        action: command.action,
        notice: command.notice,
        handover: { id: mandate.handoverId, role: command.role }
      }, key);
      insertDelivery.run(command.topic, sequence, station.id, fingerprint(envelope), JSON.stringify(envelope));
    }
    return {
      topic: command.topic,
      sequence,
      handoverId: mandate.handoverId,
      role: command.role,
      action: command.action,
      recipients: targets.length,
      stations: targets.map(target => target.station),
      replayed: false
    };
  });
}

function stationState(row, expiresAt, now) {
  if (row.received_at && row.received_at <= now) {
    return row.outcome;
  }
  return expiresAt <= now ? 'expired' : 'pending';
}

function coverageView(release, stationRows, roleByStation, now) {
  const stations = stationRows.map(row => ({
    station: row.station,
    role: roleByStation.get(row.station) ?? null,
    digest: row.envelope_digest,
    state: stationState(row, release.expires_at, now),
    observedAt: row.observed_at ?? null,
    receivedAt: row.received_at ?? null
  }));
  const group = state => stations.filter(station => station.state === state).map(station => station.station).sort();
  return {
    sequence: release.sequence,
    role: release.handover_role,
    action: release.action,
    issuedAt: release.issued_at,
    expiresAt: release.expires_at,
    total: stations.length,
    applied: group('applied'),
    superseded: group('superseded'),
    pending: group('pending'),
    expired: group('expired'),
    stations
  };
}

// Duty-staff view: latest route release shows which screens already carry the
// new instruction; latest exit clear shows which departing screens have not
// confirmed the removal. Every historical handover release remains listed.
export function handoverStatus(db, handoverId, now) {
  utc(now, 'now');
  const row = db.prepare('SELECT * FROM handovers WHERE handover_id = ?').get(handoverId);
  requireThat(row, 'handover_unknown', `No registered handover ${handoverId}`);
  const mandate = JSON.parse(row.document).body;
  const roleByStation = new Map(
    db.prepare('SELECT station, role FROM handover_stations WHERE handover_id = ?').all(handoverId)
      .map(entry => [entry.station, entry.role])
  );
  const releases = db.prepare(`
    SELECT sequence, handover_role, action, issued_at, expires_at
    FROM releases WHERE handover_id = ? ORDER BY sequence
  `).all(handoverId);
  const releaseViews = releases.map(release => {
    const stationRows = db.prepare(`
      SELECT d.station, d.envelope_digest, a.outcome, a.observed_at, a.received_at
      FROM deliveries d
      LEFT JOIN receipts a ON a.delivery = d.ordinal
      WHERE d.topic = ? AND d.sequence = ?
      ORDER BY d.station
    `).all(mandate.topic, release.sequence);
    return coverageView(release, stationRows, roleByStation, now);
  });
  const latestRoute = releaseViews.filter(view => view.role === 'route').at(-1) ?? null;
  const latestExit = releaseViews.filter(view => view.role === 'exit').at(-1) ?? null;
  const state = now < mandate.grantedAt ? 'scheduled' : now < mandate.expiresAt ? 'active' : 'expired';
  return {
    handoverId,
    topic: mandate.topic,
    grantor: mandate.grantor,
    successor: mandate.successor,
    mandateDigest: row.digest,
    grantedAt: mandate.grantedAt,
    expiresAt: mandate.expiresAt,
    state,
    registeredAt: row.registered_at,
    scope: mandate.scope,
    newInstruction: latestRoute && {
      sequence: latestRoute.sequence,
      issuedAt: latestRoute.issuedAt,
      expiresAt: latestRoute.expiresAt,
      covered: latestRoute.applied,
      superseded: latestRoute.superseded,
      pending: latestRoute.pending,
      expired: latestRoute.expired,
      stations: latestRoute.stations
    },
    removal: latestExit && {
      sequence: latestExit.sequence,
      issuedAt: latestExit.issuedAt,
      expiresAt: latestExit.expiresAt,
      confirmed: latestExit.applied,
      unconfirmed: [...latestExit.pending, ...latestExit.expired, ...latestExit.superseded].sort(),
      pending: latestExit.pending,
      expired: latestExit.expired,
      superseded: latestExit.superseded,
      stations: latestExit.stations
    },
    releases: releaseViews
  };
}
