import crypto from 'node:crypto';

/**
 * BFA HUB — Salted scrypt Password Hashing Utility (Phase 3B.6.2 H-05 & 3B.6.4 NEW-M-03)
 *
 * Format: scrypt$<N>$<r>$<p>$<saltHex>$<derivedKeyHex>
 * - Case-sensitive (NEVER lowercases password input)
 * - Random 16-byte salt per password
 * - Explicit lower & upper bounds on N (power-of-two), r, p, salt/key lengths, and maxmem
 * - Asynchronous non-blocking crypto.scrypt for server request paths
 * - Constant-time verification via crypto.timingSafeEqual
 * - Never treats plaintext strings as valid hashes
 */

const SCRYPT_PREFIX = 'scrypt';
export const SCRYPT_DEFAULT_N = 16384;
export const SCRYPT_DEFAULT_R = 8;
export const SCRYPT_DEFAULT_P = 1;
export const SCRYPT_MIN_N = 1024;
export const SCRYPT_MAX_N = 65536;
export const SCRYPT_MIN_R = 1;
export const SCRYPT_MAX_R = 16;
export const SCRYPT_MIN_P = 1;
export const SCRYPT_MAX_P = 4;
export const SCRYPT_MAXMEM = 64 * 1024 * 1024; // 64 MiB hard cap
const SALT_BYTES = 16;
const KEY_LENGTH = 64;
const MAX_PASSWORD_LENGTH = 256;

function isPowerOfTwo(n: number): boolean {
  return Number.isInteger(n) && n > 0 && (n & (n - 1)) === 0;
}

export function isValidScryptParams(N: number, r: number, p: number): boolean {
  if (!isPowerOfTwo(N) || N < SCRYPT_MIN_N || N > SCRYPT_MAX_N) return false;
  if (!Number.isInteger(r) || r < SCRYPT_MIN_R || r > SCRYPT_MAX_R) return false;
  if (!Number.isInteger(p) || p < SCRYPT_MIN_P || p > SCRYPT_MAX_P) return false;
  // Estimate memory cost (128 * N * r * p bytes) must stay safely within SCRYPT_MAXMEM
  const estimatedBytes = 128 * N * r * p;
  if (!Number.isFinite(estimatedBytes) || estimatedBytes > SCRYPT_MAXMEM / 2) return false;
  return true;
}

export function isPasswordHash(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const parts = value.split('$');
  if (parts.length !== 6) return false;
  const [prefix, nStr, rStr, pStr, saltHex, keyHex] = parts;
  if (prefix !== SCRYPT_PREFIX) return false;
  const N = Number(nStr);
  const r = Number(rStr);
  const p = Number(pStr);
  if (!isValidScryptParams(N, r, p)) {
    return false;
  }
  if (!/^[0-9a-f]{32,128}$/i.test(saltHex) || saltHex.length % 2 !== 0) return false;
  if (!/^[0-9a-f]{64,128}$/i.test(keyHex) || keyHex.length % 2 !== 0) return false;
  return true;
}

function validatePlainPasswordForHash(plainPassword: string): string {
  if (typeof plainPassword !== 'string') {
    throw new Error('VALIDATION_ERROR: Kata sandi wajib berupa string.');
  }
  const clean = plainPassword.trim();
  if (clean.length < 6) {
    throw new Error('VALIDATION_ERROR: Kata sandi minimal harus 6 karakter.');
  }
  if (clean.length > MAX_PASSWORD_LENGTH) {
    throw new Error(`VALIDATION_ERROR: Kata sandi maksimal ${MAX_PASSWORD_LENGTH} karakter.`);
  }
  if (isPasswordHash(clean)) {
    throw new Error('VALIDATION_ERROR: Input kata sandi tidak valid.');
  }
  return clean;
}

function scryptAsync(
  password: string,
  salt: Buffer,
  keylen: number,
  options: crypto.ScryptOptions
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    crypto.scrypt(password, salt, keylen, options, (err, derivedKey) => {
      if (err) return reject(err);
      resolve(derivedKey);
    });
  });
}

/**
 * Asynchronous non-blocking password hashing (preferred for server request handlers).
 */
export async function hashPasswordAsync(plainPassword: string): Promise<string> {
  const clean = validatePlainPasswordForHash(plainPassword);
  const salt = crypto.randomBytes(SALT_BYTES);
  const derivedKey = await scryptAsync(clean, salt, KEY_LENGTH, {
    N: SCRYPT_DEFAULT_N,
    r: SCRYPT_DEFAULT_R,
    p: SCRYPT_DEFAULT_P,
    maxmem: SCRYPT_MAXMEM,
  });
  return `${SCRYPT_PREFIX}$${SCRYPT_DEFAULT_N}$${SCRYPT_DEFAULT_R}$${SCRYPT_DEFAULT_P}$${salt.toString('hex')}$${derivedKey.toString('hex')}`;
}

/**
 * Asynchronous non-blocking password hash verification with constant-time compare.
 */
export async function verifyPasswordHashAsync(plainPassword: string, storedHash: string): Promise<boolean> {
  if (typeof plainPassword !== 'string' || !isPasswordHash(storedHash)) {
    return false;
  }
  const clean = plainPassword.trim();
  if (!clean || clean.length > MAX_PASSWORD_LENGTH) return false;

  const parts = storedHash.split('$');
  const N = Number(parts[1]);
  const r = Number(parts[2]);
  const p = Number(parts[3]);
  if (!isValidScryptParams(N, r, p)) return false;

  const salt = Buffer.from(parts[4], 'hex');
  const expectedKey = Buffer.from(parts[5], 'hex');

  try {
    const derivedKey = await scryptAsync(clean, salt, expectedKey.length, {
      N,
      r,
      p,
      maxmem: SCRYPT_MAXMEM,
    });
    if (derivedKey.length !== expectedKey.length) return false;
    return crypto.timingSafeEqual(derivedKey, expectedKey);
  } catch {
    return false;
  }
}

/**
 * Synchronous password hashing (retained for synchronous unit tests & scripts; uses same strict bounds).
 */
export function hashPassword(plainPassword: string): string {
  const clean = validatePlainPasswordForHash(plainPassword);
  const salt = crypto.randomBytes(SALT_BYTES);
  const derivedKey = crypto.scryptSync(clean, salt, KEY_LENGTH, {
    N: SCRYPT_DEFAULT_N,
    r: SCRYPT_DEFAULT_R,
    p: SCRYPT_DEFAULT_P,
    maxmem: SCRYPT_MAXMEM,
  });
  return `${SCRYPT_PREFIX}$${SCRYPT_DEFAULT_N}$${SCRYPT_DEFAULT_R}$${SCRYPT_DEFAULT_P}$${salt.toString('hex')}$${derivedKey.toString('hex')}`;
}

/**
 * Synchronous password hash verification (retained for synchronous unit tests; uses same strict bounds).
 */
export function verifyPasswordHash(plainPassword: string, storedHash: string): boolean {
  if (typeof plainPassword !== 'string' || !isPasswordHash(storedHash)) {
    return false;
  }
  const clean = plainPassword.trim();
  if (!clean || clean.length > MAX_PASSWORD_LENGTH) return false;

  const parts = storedHash.split('$');
  const N = Number(parts[1]);
  const r = Number(parts[2]);
  const p = Number(parts[3]);
  if (!isValidScryptParams(N, r, p)) return false;

  const salt = Buffer.from(parts[4], 'hex');
  const expectedKey = Buffer.from(parts[5], 'hex');

  try {
    const derivedKey = crypto.scryptSync(clean, salt, expectedKey.length, {
      N,
      r,
      p,
      maxmem: SCRYPT_MAXMEM,
    });
    if (derivedKey.length !== expectedKey.length) return false;
    return crypto.timingSafeEqual(derivedKey, expectedKey);
  } catch {
    return false;
  }
}
