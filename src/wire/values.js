export class DispatchError extends Error {
  constructor(code, message, options) {
    super(message, options);
    this.name = 'DispatchError';
    this.code = code;
  }
}

export function requireThat(condition, code, message) {
  if (!condition) {
    throw new DispatchError(code, message);
  }
}

export function record(value, fields, label, optional = []) {
  requireThat(
    value !== null && typeof value === 'object' && !Array.isArray(value)
      && [null, Object.prototype].includes(Object.getPrototypeOf(value)),
    'invalid_input', `${label} must be an object`
  );
  const allowed = new Set([...fields, ...optional]);
  for (const field of Object.keys(value)) {
    requireThat(allowed.has(field), 'invalid_input', `${label} has unknown field ${field}`);
  }
  for (const field of fields) {
    requireThat(Object.hasOwn(value, field), 'invalid_input', `${label} is missing ${field}`);
  }
  return value;
}

export function text(value, name, maximum) {
  requireThat(typeof value === 'string' && value.trim().length > 0, 'invalid_input', `${name} must be nonblank text`);
  requireThat(value.isWellFormed() && !/[\x00-\x1f\x7f]/u.test(value),
    'invalid_input', `${name} must be valid text without control characters`);
  requireThat(Buffer.byteLength(value) <= maximum, 'invalid_input', `${name} exceeds ${maximum} UTF-8 bytes`);
  return value;
}

export function id(value, name) {
  requireThat(typeof value === 'string' && /^[a-z][a-z0-9-]{0,47}$/u.test(value),
    'invalid_input', `${name} must be a lowercase identifier`);
  return value;
}

export function count(value, name, minimum, maximum = Number.MAX_SAFE_INTEGER) {
  requireThat(Number.isSafeInteger(value) && value >= minimum && value <= maximum,
    'invalid_input', `${name} must be an integer from ${minimum} to ${maximum}`);
  return value;
}

export function utc(value, name) {
  requireThat(typeof value === 'string' && /^20\d{2}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/u.test(value),
    'invalid_input', `${name} must be a UTC timestamp with milliseconds`);
  const millis = Date.parse(value);
  requireThat(Number.isFinite(millis) && new Date(millis).toISOString() === value,
    'invalid_input', `${name} is not a calendar timestamp`);
  return value;
}

export function choice(value, permitted, label) {
  requireThat(permitted.includes(value), 'invalid_input', `${label} must be one of ${permitted.join(', ')}`);
  return value;
}

export function distinctList(value, label, maximum, item) {
  requireThat(Array.isArray(value) && value.length > 0 && value.length <= maximum,
    'invalid_input', `${label} must have between 1 and ${maximum} entries`);
  const seen = new Set();
  for (const entry of value) {
    const key = item(entry);
    requireThat(!seen.has(key), 'invalid_input', `${label} repeats ${key}`);
    seen.add(key);
  }
  return value;
}

export function digestText(value, name) {
  requireThat(typeof value === 'string' && /^[a-f0-9]{64}$/u.test(value),
    'invalid_input', `${name} must be a lowercase SHA-256 digest`);
  return value;
}
