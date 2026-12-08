import { requireThat } from '../wire/values.js';

export function decideVersion(db, command) {
  const head = db.prepare('SELECT * FROM topics WHERE topic = ?').get(command.topic);
  if (!head) {
    requireThat(command.action === 'show', 'unknown_topic', 'A topic must be published before it can be cleared');
    return 1;
  }
  requireThat(head.issuer === command.issuer && head.audience_kind === command.audience.kind
    && head.audience_id === command.audience.id,
  'topic_scope_conflict', 'The first release fixes the topic issuer and audience');
  requireThat(command.issuedAt >= head.head_issued,
    'old_release', 'A newer sequence cannot have an older issue time');
  if (command.action === 'clear') {
    requireThat(head.head_action !== 'clear', 'already_clear', 'The topic already has a clear release');
    const { latest } = db.prepare(`
      SELECT max(expires_at) AS latest FROM releases
      WHERE topic = ? AND action = 'show' AND expires_at > ?
    `).get(command.topic, command.issuedAt);
    requireThat(!latest || command.expiresAt >= latest, 'short_clear_window',
      'A clear release must remain deliverable until all earlier notices have expired');
  }
  const sequence = head.head_sequence + 1;
  requireThat(Number.isSafeInteger(sequence), 'sequence_exhausted', 'The topic has used its last sequence');
  return sequence;
}

// A handover release advances the same fixed topic sequence. The issuer and
// audience binding is supplied by a registered signed mandate instead of the
// first-release rule, which stays untouched for ordinary publications.
export function decideHandoverSequence(db, command) {
  const head = db.prepare('SELECT * FROM topics WHERE topic = ?').get(command.topic);
  requireThat(head, 'unknown_topic', 'A topic must be published before a handover release');
  requireThat(command.issuedAt >= head.head_issued, 'old_release',
    'A newer sequence cannot have an older issue time');
  if (command.action === 'clear') {
    requireThat(head.head_action !== 'clear', 'already_clear', 'The topic already has a clear release');
    const { latest } = db.prepare(`
      SELECT max(expires_at) AS latest FROM releases
      WHERE topic = ? AND action = 'show' AND expires_at > ?
    `).get(command.topic, command.issuedAt);
    requireThat(!latest || command.expiresAt >= latest, 'short_clear_window',
      'A clear release must remain deliverable until all earlier notices have expired');
  }
  const sequence = head.head_sequence + 1;
  requireThat(Number.isSafeInteger(sequence), 'sequence_exhausted', 'The topic has used its last sequence');
  return sequence;
}
