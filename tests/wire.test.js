import assert from 'node:assert/strict';
import { test } from 'node:test';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { readJson } from '../src/wire/json-file.js';
import { parseDispatch, readEnvelope, readReceipt } from '../src/wire/messages.js';
import { fingerprint, generatePair, publicKey, signer, verifySigned } from '../src/wire/signing.js';
import { utc } from '../src/wire/values.js';
import { code, command, emit, queued, setup, signed, at } from './support.js';

test('签名绑定用途和完整字段，重排对象键不影响验签', t => {
  const ctx = setup(t);
  emit(ctx);
  const [envelope] = queued(ctx);
  const body = Object.fromEntries(Object.entries(structuredClone(envelope.body)).reverse());
  const reordered = { signature: envelope.signature, body };
  assert.equal(fingerprint(envelope), fingerprint(reordered));
  verifySigned('notice', readEnvelope(reordered), ctx.keys.desk.publicKey);
  assert.throws(() => verifySigned('receipt', reordered, ctx.keys.desk.publicKey), code('invalid_signature'));
  reordered.body.notice.heading = '未签发标题';
  assert.throws(() => verifySigned('notice', reordered, ctx.keys.desk.publicKey), code('invalid_signature'));
  assert.notEqual(fingerprint(envelope), fingerprint(reordered));
});

test('签名与公钥编码必须可规范往返，密钥用途必须匹配', t => {
  const ctx = setup(t);
  emit(ctx);
  const [envelope] = queued(ctx);
  assert.throws(() => readEnvelope({ ...envelope, signature: envelope.signature.trimEnd().slice(0, -2) }),
    code('invalid_signature'));
  const paddingAlias = envelope.signature.slice(0, -3) + 'B==';
  assert.throws(() => readEnvelope({ ...envelope, signature: paddingAlias }), code('invalid_signature'));
  assert.throws(() => publicKey(ctx.keys.alpha.publicKey + '\n'), code('invalid_key'));
  assert.throws(() => signer(ctx.keys.alpha.privateKey, ctx.keys.beta.publicKey), code('key_mismatch'));
  assert.equal(publicKey(generatePair().publicKey).asymmetricKeyType, 'ed25519');
  assert.throws(() => publicKey(Buffer.alloc(44).toString('base64')), code('invalid_key'));
});

test('消息按 UTC 毫秒、严格字段和 UTF-8 字节边界收件', () => {
  const normal = command();
  assert.equal(parseDispatch(normal), normal);
  assert.throws(() => parseDispatch({ ...normal, issuedAt: '2026-02-30T00:00:00.000Z' }), code('invalid_input'));
  assert.throws(() => utc('2026-12-08T13:00:00Z', 'time'), code('invalid_input'));
  assert.throws(() => utc('2026-12-08T13:00:00.000+00:00', 'time'), code('invalid_input'));
  assert.throws(() => parseDispatch({ ...normal, expiresAt: normal.issuedAt }), code('invalid_input'));
  assert.throws(() => parseDispatch({ ...normal, expiresAt: '2026-12-16T13:00:00.000Z' }), code('invalid_input'));
  assert.throws(() => parseDispatch({ ...normal, action: 'clear' }), code('invalid_input'));
  assert.throws(() => parseDispatch({ ...normal, extension: 1 }), code('invalid_input'));
  assert.throws(() => parseDispatch({ ...normal, notice: { ...normal.notice, heading: '测'.repeat(41) } }),
    code('invalid_input'));
  assert.throws(() => parseDispatch({ ...normal, notice: { ...normal.notice, heading: '\uD800' } }),
    code('invalid_input'));
  assert.throws(() => parseDispatch({ ...normal, notice: { ...normal.notice, heading: 'a\n' } }),
    code('invalid_input'));
});

test('收据动作必须与前沿关系吻合，目的地址必须在签名范围内', t => {
  const ctx = setup(t);
  emit(ctx);
  const [envelope] = queued(ctx);
  const digest = fingerprint(envelope);
  const base = {
    version: 1, station: 'alpha', topic: 'detour', sequence: 1, envelopeDigest: digest,
    outcome: 'applied', observedAt: at(0), headSequence: 1, headDigest: digest
  };
  assert.equal(readReceipt(signed('receipt', base, ctx.keys.alpha)).body.headDigest, digest);
  assert.throws(() => readReceipt(signed('receipt', { ...base, headSequence: 2 }, ctx.keys.alpha)),
    code('invalid_input'));
  assert.throws(() => readReceipt(signed('receipt', { ...base, outcome: 'superseded' }, ctx.keys.alpha)),
    code('invalid_input'));
  const wrongSegment = signed('notice', { ...envelope.body, segment: 'town' }, ctx.keys.desk);
  assert.throws(() => readEnvelope(wrongSegment), code('invalid_input'));
  const wrongVersion = signed('notice', { ...envelope.body, version: 2 }, ctx.keys.desk);
  assert.throws(() => readEnvelope(wrongVersion), code('invalid_input'));
});

test('文件入口拒绝歧义 JSON、非法 UTF-8 和超限文件', t => {
  const { root } = setup(t, { durable: true });
  const path = join(root, 'input.json');
  writeFileSync(path, '{"station":"alpha","nested":{"station":"beta"}}');
  assert.equal(readJson(path).nested.station, 'beta');
  writeFileSync(path, '{"station":"alpha","st\\u0061tion":"beta"}');
  assert.throws(() => readJson(path), code('invalid_json'));
  writeFileSync(path, '{"nested":[{"station":1,"station":2}]}');
  assert.throws(() => readJson(path), code('invalid_json'));
  writeFileSync(path, Buffer.from([0xff, 0x00]));
  assert.throws(() => readJson(path), code('invalid_file'));
  writeFileSync(path, ' '.repeat(1024 * 1024 + 1));
  assert.throws(() => readJson(path), code('invalid_file'));
  writeFileSync(path, '['.repeat(41) + ']'.repeat(41));
  assert.throws(() => readJson(path), code('invalid_json'));
});
