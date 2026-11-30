import { describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";

// config/env reads process.env at import time, so set the key first.
process.env.DATABASE_URL ??= "postgres://test";
process.env.ENCRYPTION_KEY = randomBytes(32).toString("base64");
const { decrypt, encrypt, isEncryptionConfigured } = await import("@/lib/encryption");

describe("encryption", () => {
  test("round-trips plaintext", () => {
    const secret = "abcd efgh ijkl mnop";
    expect(decrypt(encrypt(secret))).toBe(secret);
  });

  test("uses a fresh IV for every encryption", () => {
    expect(encrypt("same")).not.toBe(encrypt("same"));
  });

  test("rejects tampered ciphertext", () => {
    const payload = Buffer.from(encrypt("secret"), "base64");
    payload[payload.length - 1] ^= 0xff;
    expect(() => decrypt(payload.toString("base64"))).toThrow();
  });

  test("reports a valid key as configured", () => {
    expect(isEncryptionConfigured()).toBe(true);
  });
});
