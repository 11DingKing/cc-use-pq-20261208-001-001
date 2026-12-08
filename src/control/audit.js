import { installedConfig } from '../storage.js';
import { DispatchError, id } from '../wire/values.js';
import { fingerprint, verifySigned } from '../wire/signing.js';
import { verifyEvidence } from './evidence.js';
import { readHandover, readReceipt } from '../wire/messages.js';

function auditTopicVersions(db, findings, topic) {
  const rows = db.prepare(`
    SELECT r.*, t.head_sequence, t.head_issued, t.head_action
    FROM releases r JOIN topics t ON r.topic = t.topic
    WHERE ? IS NULL OR r.topic = ? ORDER BY r.topic, r.sequence
  `).all(topic, topic);
  function checkHead(previous) {
    if (previous && (previous.sequence !== previous.head_sequence
      || previous.issued_at !== previous.head_issued || previous.action !== previous.head_action)) {
      findings.push({ topic: previous.topic, code: 'head_mismatch' });
    }
  }
  let previous = null;
  let showUntil = '';
  for (const row of rows) {
    if (row.topic !== previous?.topic) {
      checkHead(previous);
      previous = null;
      showUntil = '';
    }
    if (row.sequence !== (previous?.sequence ?? 0) + 1) {
      findings.push({ topic: row.topic, sequence: row.sequence, code: 'sequence_gap' });
    }
    if (previous && row.issued_at < previous.issued_at) {
      findings.push({ topic: row.topic, sequence: row.sequence, code: 'issue_time_regression' });
    }
    if (row.action === 'show') {
      showUntil = row.expires_at > showUntil ? row.expires_at : showUntil;
    } else if (!previous || previous.action === 'clear' || row.expires_at < showUntil) {
      findings.push({ topic: row.topic, sequence: row.sequence, code: 'clear_window' });
    }
    previous = row;
  }
  checkHead(previous);
  const orphans = db.prepare(`
    SELECT t.topic FROM topics t WHERE (? IS NULL OR t.topic = ?)
    AND NOT EXISTS (SELECT 1 FROM releases r WHERE r.topic = t.topic)
  `).all(topic, topic);
  for (const orphan of orphans) {
    findings.push({ topic: orphan.topic, code: 'head_without_release' });
  }
  return rows.length;
}

function auditAudience(db, directory, findings, topic) {
  const releases = db.prepare(`
    SELECT r.topic, r.sequence, t.audience_kind, t.audience_id,
      r.handover_id, r.handover_role, h.scope_json
    FROM releases r
    JOIN topics t ON t.topic = r.topic
    LEFT JOIN handovers h ON h.handover_id = r.handover_id
    WHERE ? IS NULL OR r.topic = ?
    ORDER BY r.topic, r.sequence
  `).all(topic, topic);
  const query = db.prepare('SELECT station FROM deliveries WHERE topic = ? AND sequence = ?');
  for (const release of releases) {
    let expected;
    if (release.handover_id) {
      if (!release.scope_json) {
        findings.push({ topic: release.topic, sequence: release.sequence, code: 'handover_missing' });
        continue;
      }
      const scope = JSON.parse(release.scope_json);
      expected = release.handover_role === 'route'
        ? [...scope.continue, ...scope.join]
        : [...scope.exit];
    } else {
      expected = release.audience_kind === 'station' ? [release.audience_id]
        : directory.segments.find(segment => segment.id === release.audience_id)?.stations.map(item => item.id);
    }
    const actual = query.all(release.topic, release.sequence).map(row => row.station);
    const seen = new Set(actual);
    if (!expected || expected.length !== actual.length || expected.some(station => !seen.has(station))) {
      findings.push({
        topic: release.topic,
        sequence: release.sequence,
        code: 'recipient_mismatch',
        expected: expected ?? [],
        actual: actual.sort()
      });
    }
  }
}

function auditHandovers(db, directory, findings, topic) {
  const handovers = db.prepare(`
    SELECT h.*, t.issuer AS topic_issuer
    FROM handovers h JOIN topics t ON t.topic = h.topic
    WHERE ? IS NULL OR h.topic = ?
    ORDER BY h.handover_id
  `).all(topic, topic);
  const stationRows = db.prepare('SELECT handover_id, station, role FROM handover_stations ORDER BY ordinal');
  const rolesByHandover = new Map();
  for (const row of stationRows.iterate()) {
    if (!rolesByHandover.has(row.handover_id)) {
      rolesByHandover.set(row.handover_id, []);
    }
    rolesByHandover.get(row.handover_id).push(row);
  }
  for (const handover of handovers) {
    const context = { handoverId: handover.handover_id, topic: handover.topic };
    let body;
    try {
      const signed = JSON.parse(handover.document);
      const checked = readHandover(signed);
      body = checked.body;
      const grantor = directory.issuers.find(issuer => issuer.id === body.grantor);
      if (!grantor || body.grantor !== handover.topic_issuer) {
        findings.push({ ...context, code: 'handover_grantor_mismatch' });
        continue;
      }
      verifySigned('handover', signed, grantor.publicKey);
      const successor = directory.issuers.find(issuer => issuer.id === body.successor);
      if (!successor || successor.publicKey !== body.successorPublicKey) {
        findings.push({ ...context, code: 'handover_successor_mismatch' });
      }
      if (fingerprint(signed) !== handover.digest) {
        findings.push({ ...context, code: 'handover_digest_mismatch' });
      }
    } catch (error) {
      if (!(error instanceof DispatchError || error instanceof SyntaxError)) {
        throw error;
      }
      findings.push({ ...context, code: error.code ?? 'malformed_handover' });
      continue;
    }
    const indexed = rolesByHandover.get(handover.handover_id) ?? [];
    const scope = JSON.parse(handover.scope_json);
    const expectedRows = [
      ...scope.continue.map(station => [station, 'continue']),
      ...scope.exit.map(station => [station, 'exit']),
      ...scope.join.map(station => [station, 'join'])
    ];
    const actualKeys = indexed.map(row => `${row.station}:${row.role}`).sort();
    const expectedKeys = expectedRows.map(([station, role]) => `${station}:${role}`).sort();
    if (actualKeys.length !== expectedKeys.length
      || actualKeys.some((key, index) => key !== expectedKeys[index])) {
      findings.push({ ...context, code: 'handover_scope_index_mismatch' });
    }
    const releaseRows = db.prepare(`
      SELECT sequence, handover_role FROM releases WHERE handover_id = ?
    `).all(handover.handover_id);
    for (const release of releaseRows) {
      const envelopeRows = db.prepare(`
        SELECT d.envelope FROM deliveries d
        WHERE d.topic = ? AND d.sequence = ?
      `).all(handover.topic, release.sequence);
      for (const row of envelopeRows) {
        const envelopeBody = JSON.parse(row.envelope).body;
        if (!envelopeBody.handover || envelopeBody.handover.id !== handover.handover_id
          || envelopeBody.handover.role !== release.handover_role) {
          findings.push({ ...context, sequence: release.sequence, code: 'handover_binding_mismatch' });
        }
      }
    }
  }
}

function inspectEvidence(db, directory, row) {
  const envelope = JSON.parse(row.envelope);
  const receipt = row.receipt ? readReceipt(JSON.parse(row.receipt)) : null;
  const newer = receipt?.body?.outcome === 'superseded'
    ? db.prepare('SELECT envelope FROM deliveries WHERE topic = ? AND station = ? AND sequence = ?')
      .get(row.topic, row.station, receipt.body.headSequence)
    : null;
  const head = newer ? JSON.parse(newer.envelope) : null;
  const handover = row.handover_document ? JSON.parse(row.handover_document) : null;
  const headHandover = row.head_handover_document ? JSON.parse(row.head_handover_document) : null;
  const checked = verifyEvidence(directory, {
    envelope,
    receipt,
    head,
    receivedAt: row.received_at,
    handover,
    headHandover
  });
  if (checked.digest !== row.envelope_digest || checked.station !== row.station
    || checked.topic !== row.topic || checked.sequence !== row.sequence) {
    return 'envelope_index_mismatch';
  }
  const { body } = envelope;
  const projectionMismatch = body.action !== row.action
    || body.issuedAt !== row.issued_at || body.expiresAt !== row.expires_at
    || (!row.handover_document && (body.issuer !== row.issuer
      || body.audience.kind !== row.audience_kind || body.audience.id !== row.audience_id));
  if (projectionMismatch) {
    return 'release_index_mismatch';
  }
  if (row.handover_document) {
    const mandateBody = JSON.parse(row.handover_document).body;
    if (body.issuer !== mandateBody.successor || body.topic !== mandateBody.topic
      || body.handover?.id !== mandateBody.handoverId
      || body.handover?.role !== row.handover_role) {
      return 'release_index_mismatch';
    }
  }
  if (receipt && (fingerprint(receipt) !== row.receipt_digest || checked.state !== row.outcome
    || checked.observedAt !== row.observed_at || checked.headSequence !== row.head_sequence)) {
    return 'receipt_index_mismatch';
  }
  return null;
}

function auditEvidence(db, directory, findings, topic) {
  const rows = db.prepare(`
    SELECT d.*, t.issuer, t.audience_kind, t.audience_id, r.action, r.issued_at, r.expires_at,
      r.handover_role AS handover_role,
      a.digest AS receipt_digest, a.document AS receipt, a.received_at, a.observed_at,
      a.outcome, a.head_sequence,
      (SELECT hd.document FROM releases dr
        LEFT JOIN handovers hd ON hd.handover_id = dr.handover_id
        WHERE dr.topic = d.topic AND dr.sequence = d.sequence) AS handover_document,
      (SELECT hhd.document FROM deliveries h2
        JOIN releases hr ON hr.topic = h2.topic AND hr.sequence = h2.sequence
        LEFT JOIN handovers hhd ON hhd.handover_id = hr.handover_id
        WHERE h2.topic = d.topic AND h2.station = d.station
          AND a.outcome = 'superseded' AND h2.sequence = a.head_sequence) AS head_handover_document
    FROM deliveries d JOIN releases r ON r.topic = d.topic AND r.sequence = d.sequence
    JOIN topics t ON t.topic = d.topic LEFT JOIN receipts a ON a.delivery = d.ordinal
    WHERE ? IS NULL OR d.topic = ?
    ORDER BY d.ordinal
  `).iterate(topic, topic);
  let inspected = 0;
  for (const row of rows) {
    const context = { topic: row.topic, sequence: row.sequence, station: row.station };
    try {
      const code = inspectEvidence(db, directory, row);
      if (code) {
        findings.push({ ...context, code });
      }
    } catch (error) {
      if (!(error instanceof DispatchError || error instanceof SyntaxError)) {
        throw error;
      }
      findings.push({ ...context, code: error.code ?? 'malformed_evidence' });
    }
    inspected += 1;
  }
  return inspected;
}

export function auditControl(db, topic = null) {
  if (topic !== null) {
    id(topic, 'topic');
  }
  db.exec('BEGIN');
  try {
    const directory = installedConfig(db);
    const issues = [];
    for (const _ of db.prepare('PRAGMA foreign_key_check').iterate()) {
      issues.push({ code: 'orphaned_record' });
    }
    const releases = auditTopicVersions(db, issues, topic);
    auditAudience(db, directory, issues, topic);
    auditHandovers(db, directory, issues, topic);
    const deliveries = auditEvidence(db, directory, issues, topic);
    db.exec('COMMIT');
    return { ok: issues.length === 0, releases, deliveries, issues };
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}
