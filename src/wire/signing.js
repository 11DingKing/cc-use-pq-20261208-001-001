import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, sign, verify } from 'node:crypto';
import { DispatchError, record, requireThat } from './values.js';

function canonical(value) {
  if (value === null || typeof value === 'boolean' || typeof value === 'string') {
    requireThat(typeof value !== 'string' || value.isWellFormed(),
      'invalid_input', 'Signed text must consist of well-formed Unicode');
    return JSON.stringify(value);
  }
  if (Number.isSafeInteger(value)) {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map(canonical).join(',')}]`;
  }
  requireThat(value && typeof value === 'object' && [null, Object.prototype].includes(Object.getPrototypeOf(value)),
    'invalid_input', 'Only JSON records, arrays, strings, safe integers and booleans can be signed');
  const fields = Object.keys(value).sort();
  return `{${fields.map(key => `${canonical(key)}:${canonical(value[key])}`).join(',')}}`;
}

export function fingerprint(value) {
  return createHash('sha256').update(canonical(value), 'utf8').digest('hex');
}

export function publicKey(encoded) {
  requireThat(typeof encoded === 'string' && /^[A-Za-z0-9+/]{58}[AEIMQUYcgkosw048]=$/u.test(encoded),
    'invalid_key', 'Expected a canonical base64 Ed25519 public key');
  try {
    const key = createPublicKey({ key: Buffer.from(encoded, 'base64'), format: 'der', type: 'spki' });
    requireThat(key.asymmetricKeyType === 'ed25519' && encodePublic(key) === encoded,
      'invalid_key', 'Expected a canonical Ed25519 SPKI public key');
    return key;
  } catch (error) {
    throw new DispatchError('invalid_key', 'Invalid Ed25519 public key', { cause: error });
  }
}

function encodePublic(key) {
  return key.export({ format: 'der', type: 'spki' }).toString('base64');
}

export function generatePair() {
  const pair = generateKeyPairSync('ed25519');
  return {
    publicKey: encodePublic(pair.publicKey),
    privateKey: pair.privateKey.export({ format: 'pem', type: 'pkcs8' })
  };
}

export function signer(pem, expected) {
  requireThat(typeof pem === 'string' && pem.length < 512 && pem.startsWith('-----BEGIN PRIVATE KEY-----'),
    'invalid_key', 'Expected an Ed25519 PKCS#8 private key');
  let key;
  try {
    key = createPrivateKey(pem);
  } catch (error) {
    throw new DispatchError('invalid_key', 'Invalid private key', { cause: error });
  }
  requireThat(key.asymmetricKeyType === 'ed25519', 'invalid_key', 'Expected an Ed25519 private key');
  requireThat(encodePublic(createPublicKey(key)) === expected,
    'key_mismatch', 'Private key does not match the registered identity');
  return key;
}

function signingBytes(context, body) {
  return Buffer.from(`corridor-dispatch/v1/${context}\n${canonical(body)}`, 'utf8');
}

export function signBody(context, body, key) {
  return { body, signature: sign(null, signingBytes(context, body), key).toString('base64') };
}

export function readSigned(value, parse) {
  record(value, ['body', 'signature'], 'signed message');
  requireThat(typeof value.signature === 'string' && /^[A-Za-z0-9+/]{85}[AQgw]==$/u.test(value.signature),
    'invalid_signature', 'Expected a canonical base64 Ed25519 signature');
  parse(value.body);
  return value;
}

export function verifySigned(context, signed, keyText) {
  const bytes = signingBytes(context, signed.body);
  const signature = Buffer.from(signed.signature, 'base64');
  requireThat(verify(null, bytes, publicKey(keyText), signature),
    'invalid_signature', `The ${context} signature could not be verified`);
}
