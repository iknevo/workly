import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

import { env } from "@/config/env";

const KEY_BYTES = 32;

function decodeKey(): Buffer | null {
  if (!env.ENCRYPTION_KEY) return null;
  const key = Buffer.from(env.ENCRYPTION_KEY, "base64");
  return key.length === KEY_BYTES ? key : null;
}

/** True when ENCRYPTION_KEY is set to a valid base64-encoded 32-byte key. */
export function isEncryptionConfigured(): boolean {
  return decodeKey() !== null;
}

function getKey(): Buffer {
  const key = decodeKey();
  if (!key) {
    throw new Error(
      env.ENCRYPTION_KEY
        ? `ENCRYPTION_KEY must be a base64-encoded ${KEY_BYTES}-byte key (generate one with \`openssl rand -base64 32\`).`
        : "ENCRYPTION_KEY is not configured"
    );
  }
  return key;
}

export function encrypt(plaintext: string): string {
  const key = getKey();
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const encrypted = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([iv, tag, encrypted]).toString("base64");
}

export function decrypt(payload: string): string {
  const key = getKey();
  const buffer = Buffer.from(payload, "base64");
  const iv = buffer.subarray(0, 12);
  const tag = buffer.subarray(12, 28);
  const data = buffer.subarray(28);
  const decipher = createDecipheriv("aes-256-gcm", key, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(data), decipher.final()]).toString("utf8");
}
