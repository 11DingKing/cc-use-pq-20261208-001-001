import { installedConfig } from '../storage.js';
import { DispatchError, id } from '../wire/values.js';
import { fingerprint } from '../wire/signing.js';
import { verifyEvidence } from './evidence.js';
import { readReceipt } from '../wire/messages.js';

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
    SELECT r.topic, r.sequence, t.audience_kind, t.audience_id
    FROM releases r JOIN topics t ON t.topic = r.topic
    WHERE ? IS NULL OR r.topic = ?
    ORDER BY r.topic, r.sequence
  `).all(topic, topic);
  const query = db.prepare('SELECT station FROM deliveries WHERE topic = ? AND sequence = ?');
  for (const release of releases) {
    const expected = release.audience_kind === 'station' ? [release.audience_id]
      : directory.segments.find(segment => segment.id === release.audience_id)?.stations.map(item => item.id);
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

function inspectEvidence(db, directory, row) {
  const envelope = JSON.parse(row.envelope);
  const receipt = row.receipt ? readReceipt(JSON.parse(row.receipt)) : null;
  const newer = receipt?.body?.outcome === 'superseded'
    ? db.prepare('SELECT envelope FROM deliveries WHERE topic = ? AND station = ? AND sequence = ?')
      .get(row.topic, row.station, receipt.body.headSequence)
    : null;
  const head = newer ? JSON.parse(newer.envelope) : null;
  const checked = verifyEvidence(directory, { envelope, receipt, head, receivedAt: row.received_at });
  if (checked.digest !== row.envelope_digest || checked.station !== row.station
    || checked.topic !== row.topic || checked.sequence !== row.sequence) {
    return 'envelope_index_mismatch';
  }
  const { body } = envelope;
  if (body.issuer !== row.issuer || body.audience.kind !== row.audience_kind || body.audience.id !== row.audience_id
    || body.action !== row.action || body.issuedAt !== row.issued_at || body.expiresAt !== row.expires_at) {
    return 'release_index_mismatch';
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
      a.digest AS receipt_digest, a.document AS receipt, a.received_at, a.observed_at,
      a.outcome, a.head_sequence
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
    const deliveries = auditEvidence(db, directory, issues, topic);
    db.exec('COMMIT');
    return { ok: issues.length === 0, releases, deliveries, issues };
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}
