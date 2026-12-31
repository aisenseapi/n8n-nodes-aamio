import { createHash } from 'node:crypto';
import type { ICredentialDataDecryptedObject } from 'n8n-workflow';
import { identity, UserError } from './exchange';

const letters = 'abcdefghijklmnopqrstuvwxyz234567';
const format = /^aamio1[a-z2-7]{109}$/;

// The code from "Connect a service" in aamio holds the workflow's own seed, the public key of the one person
// it writes to, and a checksum. The same rules apply in every service that takes a code. An error never repeats it.
export function readConnectionCode(text: unknown) {
  const invalid = () => new UserError('This aamio code is not complete. Copy all of it again, or make a new one in aamio.');
  const code = typeof text === 'string' ? text.replace(/\s+/g, '').toLowerCase() : '';
  if (code === 'practice') return 'practice';
  if (!format.test(code)) throw invalid();
  const bytes = Buffer.alloc(68);
  let bits = 0, value = 0, n = 0;
  for (const letter of code.slice(6)) {
    value = value << 5 | letters.indexOf(letter);
    bits += 5;
    if (bits >= 8) { bits -= 8; bytes[n++] = value >>> bits; }
    value &= (1 << bits) - 1;
  }
  const seed = bytes.subarray(0, 32).toString('hex'), person = bytes.subarray(32, 64).toString('base64url');
  const check = createHash('sha256').update('aamio-connect-v1\n' + seed + '\n' + person).digest().subarray(0, 4);
  if (value !== 0 || !check.equals(bytes.subarray(64))) throw invalid();
  return { seed, person };
}

// The credential test and every run ask here, so they always agree. A code that is filled in decides alone:
// one that cannot be read stops the run and never falls back to the two keys from an older setup.
export function connection(data: ICredentialDataDecryptedObject = {}) {
  const code = data.connectSecret ?? '';
  if (typeof code !== 'string' || code.trim()) {
    const read = readConnectionCode(code);
    return read === 'practice' ? read : identity(read.seed, read.person, true);
  }
  if (!data.privateKey || !data.recipient) throw new UserError('Paste your aamio code, or fill in both keys.');
  return identity(data.privateKey, data.recipient);
}
