import { createHash, randomBytes, timingSafeEqual } from "node:crypto";

/** 32 random bytes, so 256 bits, encoded as 43 base64url characters. */
const KEY_BYTES = 32;
const KEY_PATTERN = /^[A-Za-z0-9_-]{43}$/;

/** A fresh read key for one run. Only its hash is stored. */
export function mintKey(): string {
  return randomBytes(KEY_BYTES).toString("base64url");
}

export function hashKey(key: string): string {
  return createHash("sha256").update(key, "utf8").digest("hex");
}

/**
 * Whether `candidate` is the key whose hash is `expectedHash`. Both sides are
 * compared as fixed-length SHA-256 digests with a constant-time compare, so
 * neither the key's length nor a matching prefix changes the timing.
 */
export function keyMatches(candidate: unknown, expectedHash: string): boolean {
  if (typeof candidate !== "string" || !KEY_PATTERN.test(candidate)) {
    return false;
  }
  const actual = Buffer.from(hashKey(candidate), "hex");
  const expected = Buffer.from(expectedHash, "hex");
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}
