import { createPublicKey, verify } from "node:crypto";

/**
 * Discord request signing for the HTTP interactions endpoint.
 *
 * Discord signs `X-Signature-Timestamp + rawBody` with the application's
 * Ed25519 key and sends the signature in `X-Signature-Ed25519`. Anything that
 * does not verify against the configured public key did not come from Discord.
 * https://discord.com/developers/docs/interactions/overview#setting-up-an-endpoint-validating-security-request-headers
 */

/** The application public key as the Developer Portal shows it: 32 bytes, hex. */
export const DISCORD_PUBLIC_KEY = /^[0-9a-fA-F]{64}$/;

/** Requests signed longer ago than this are refused as replays. */
export const MAX_INTERACTION_AGE_SECONDS = 5 * 60;

/** DER prefix that turns a raw 32-byte Ed25519 public key into SPKI. */
const ED25519_SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");
const SIGNATURE = /^[0-9a-fA-F]{128}$/;
const TIMESTAMP = /^\d{1,12}$/;

export type InteractionSignatureCheck = { ok: true } | { ok: false; reason: string };

function header(headers: Record<string, string | string[]>, name: string): string | null {
  const value = headers[name];
  return typeof value === "string" ? value : null;
}

/**
 * Verify one interactions-webhook delivery. Header names are lower-case, as the
 * host delivers them. `nowMs` is injectable for tests.
 */
export function verifyDiscordInteraction(
  publicKeyHex: string | undefined,
  headers: Record<string, string | string[]>,
  rawBody: string,
  nowMs: number = Date.now(),
): InteractionSignatureCheck {
  const publicKey = publicKeyHex?.trim() ?? "";
  if (!DISCORD_PUBLIC_KEY.test(publicKey)) {
    return { ok: false, reason: "discordPublicKey is not configured" };
  }

  const signature = header(headers, "x-signature-ed25519");
  const timestamp = header(headers, "x-signature-timestamp");
  if (!signature || !SIGNATURE.test(signature)) {
    return { ok: false, reason: "missing or malformed X-Signature-Ed25519" };
  }
  if (!timestamp || !TIMESTAMP.test(timestamp)) {
    return { ok: false, reason: "missing or malformed X-Signature-Timestamp" };
  }
  if (Math.abs(nowMs / 1000 - Number(timestamp)) > MAX_INTERACTION_AGE_SECONDS) {
    return { ok: false, reason: "X-Signature-Timestamp is more than 5 minutes off" };
  }

  let key;
  try {
    key = createPublicKey({
      key: Buffer.concat([ED25519_SPKI_PREFIX, Buffer.from(publicKey, "hex")]),
      format: "der",
      type: "spki",
    });
  } catch {
    return { ok: false, reason: "discordPublicKey is not a valid Ed25519 public key" };
  }
  const valid = verify(
    null,
    Buffer.from(timestamp + rawBody, "utf8"),
    key,
    Buffer.from(signature, "hex"),
  );
  return valid ? { ok: true } : { ok: false, reason: "signature does not verify" };
}
