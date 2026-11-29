import { createHmac, timingSafeEqual } from "node:crypto";

const PREFIX = "sha256=";

/** Header value Meta-style webhooks send: `sha256=` + hex HMAC-SHA256 of the raw body. */
export function signBody(rawBody: Buffer | string, secret: string): string {
  return PREFIX + createHmac("sha256", secret).update(rawBody).digest("hex");
}

/** Constant-time check of `X-Hub-Signature-256` against the raw request body. */
export function verifySignature(
  rawBody: Buffer | string,
  header: string | undefined,
  secret: string,
): boolean {
  if (!header || !secret) return false;
  const expected = Buffer.from(signBody(rawBody, secret));
  const given = Buffer.from(header);
  return given.length === expected.length && timingSafeEqual(given, expected);
}
