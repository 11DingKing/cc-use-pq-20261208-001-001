import { constants, closeSync, fstatSync, openSync, readSync } from 'node:fs';
import { DispatchError, requireThat } from './values.js';

function readBounded(path, maximum, label) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    requireThat(stat.isFile() && stat.size <= maximum, 'invalid_file',
      `${label} must be a regular file of at most ${maximum} bytes`);
    const buffer = Buffer.allocUnsafe(maximum + 1);
    let filled = 0;
    while (filled <= maximum) {
      const count = readSync(fd, buffer, filled, buffer.length - filled, null);
      if (count === 0) {
        break;
      }
      filled += count;
    }
    requireThat(filled <= maximum, 'invalid_file', `${label} exceeds ${maximum} bytes`);
    try {
      return new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(0, filled));
    } catch (error) {
      throw new DispatchError('invalid_file', `${label} is not UTF-8`, { cause: error });
    }
  } finally {
    closeSync(fd);
  }
}

function checkObjectKeys(input, label) {
  const scope = [];
  const tokens = /"(?:[^"\\]|\\.)*"|[{}[\]:]/gsu;
  for (const match of input.matchAll(tokens)) {
    const [token] = match;
    if (token === '{') {
      scope.push(new Set());
      requireThat(scope.length <= 40, 'invalid_json', `${label} exceeds the nesting limit`);
    } else if (token === '[') {
      scope.push(null);
      requireThat(scope.length <= 40, 'invalid_json', `${label} exceeds the nesting limit`);
    } else if (token === '}' || token === ']') {
      scope.pop();
    } else if (token.startsWith('"') && scope.at(-1)) {
      let next = match.index + token.length;
      while (/\s/u.test(input[next] ?? '')) {
        next += 1;
      }
      if (input[next] === ':') {
        const key = JSON.parse(token);
        const seen = scope.at(-1);
        requireThat(!seen.has(key), 'invalid_json', `${label} contains a duplicate object key`);
        seen.add(key);
      }
    }
  }
}

export function readJson(path) {
  const content = readBounded(path, 1024 * 1024, 'JSON input');
  let parsed;
  try {
    parsed = JSON.parse(content);
  } catch (error) {
    throw new DispatchError('invalid_json', 'JSON input is malformed', { cause: error });
  }
  checkObjectKeys(content, 'JSON input');
  return parsed;
}

export function readPrivateKey(path) {
  return readBounded(path, 4096, 'Private key');
}
