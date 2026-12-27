/**
 * The rules for showing the community liaison a screenshot from its intake
 * thread (the `discord_intake_view_attachment` tool, ForumIntake.viewAttachment).
 *
 * The plugin hands out a fresh Discord CDN link for one image a person attached,
 * never the bytes, and only sealed to a one-time key the liaison's tool made
 * for that call: whatever a plugin tool returns, the host keeps a summary of in
 * its audit tables, and the image, or a link naming its file, would outlive a
 * deletion in Discord there. The liaison's own tool opens the link in memory,
 * downloads the image, checks it again and shows it to the model without
 * saving it (liaison/extensions/attachment-image.ts).
 */
import { createCipheriv, createPublicKey, diffieHellman, generateKeyPairSync, hkdfSync, type KeyObject, randomBytes } from "node:crypto";
import { hostAccess } from "./host-access.js";

/** The image types the liaison may look at. */
export const VIEWABLE_IMAGE_TYPES = ["image/png", "image/jpeg", "image/webp"] as const;
export type ViewableImageType = (typeof VIEWABLE_IMAGE_TYPES)[number];

/** The largest image the liaison may look at. */
export const MAX_VIEW_BYTES = 4 * 1024 * 1024;
/** Images one liaison run may look at. */
export const MAX_VIEWS_PER_RUN = 4;
/** Images the liaison may look at in one thread per day, over all its runs. */
export const MAX_VIEWS_PER_THREAD_PER_DAY = 12;

/** Where Discord serves attachments from. */
const DISCORD_CDN_HOSTS: Record<string, true> = { "cdn.discordapp.com": true, "media.discordapp.net": true };
/** The longest the first bytes of an attachment may take to arrive. */
const SNIFF_TIMEOUT_MS = 10_000;
/** Enough of a file to tell PNG, JPEG and WebP apart. */
const SNIFF_BYTES = 12;

/** "PNG", "JPEG" or "WebP", for the liaison. */
export const IMAGE_LABELS: Record<ViewableImageType, string> = { "image/png": "PNG", "image/jpeg": "JPEG", "image/webp": "WebP" };

export function isViewableType(type: string): type is ViewableImageType {
  return (VIEWABLE_IMAGE_TYPES as readonly string[]).includes(type);
}

/** An https link to a Discord attachment on Discord's CDN, with no credentials or odd port. */
export function isDiscordAttachmentUrl(url: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  return (
    parsed.protocol === "https:" &&
    DISCORD_CDN_HOSTS[parsed.hostname] === true &&
    parsed.port === "" &&
    parsed.username === "" &&
    parsed.password === "" &&
    parsed.pathname.startsWith("/attachments/")
  );
}

/** The image type a file's first bytes say it is, or null when they match none we take. */
export function imageTypeOf(bytes: Uint8Array): ViewableImageType | null {
  const starts = (offset: number, ...expected: number[]) => expected.every((b, i) => bytes[offset + i] === b);
  if (starts(0, 0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)) return "image/png";
  if (starts(0, 0xff, 0xd8, 0xff)) return "image/jpeg";
  // RIFF....WEBP
  if (starts(0, 0x52, 0x49, 0x46, 0x46) && starts(8, 0x57, 0x45, 0x42, 0x50)) return "image/webp";
  return null;
}

/**
 * Read the first bytes of an attachment and say what image type they are.
 * Asks for only those bytes and stops reading there even if the CDN sends more,
 * so nothing more of the file is ever in memory. Redirects are refused: the
 * link was checked, wherever it would send us was not.
 */
export async function sniffAttachment(url: string): Promise<{ ok: true; type: ViewableImageType | null } | { ok: false; reason: string }> {
  const deadline = hostAccess.toolDeadline();
  const timeoutMs = deadline === null ? SNIFF_TIMEOUT_MS : Math.max(1, Math.min(SNIFF_TIMEOUT_MS, deadline - Date.now()));
  let response: Response;
  try {
    response = await fetch(url, {
      headers: { Range: `bytes=0-${SNIFF_BYTES - 1}` },
      redirect: "error",
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch {
    return { ok: false, reason: "Discord's file server could not be reached" };
  }
  if (!response.ok || !response.body) {
    await response.body?.cancel().catch(() => undefined);
    return { ok: false, reason: `Discord's file server answered HTTP ${response.status}` };
  }
  const head = new Uint8Array(SNIFF_BYTES);
  let filled = 0;
  const reader = response.body.getReader();
  try {
    while (filled < SNIFF_BYTES) {
      const { done, value } = await reader.read();
      if (done) break;
      const take = Math.min(value.length, SNIFF_BYTES - filled);
      head.set(value.subarray(0, take), filled);
      filled += take;
    }
  } catch {
    return { ok: false, reason: "the file could not be read from Discord" };
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  return { ok: true, type: imageTypeOf(head.subarray(0, filled)) };
}

/** A sealed message: an X25519 key made for it, the AES-256-GCM nonce, and ciphertext with its tag, all base64url. */
export interface Sealed {
  epk: string;
  iv: string;
  data: string;
}

/** The sealing scheme's name, mixed into the key so it is used for nothing else. Liaison side: attachment-image.ts. */
const SEAL_INFO = "flippd-view-attachment-v1";

/** The caller's X25519 public key (32 bytes, base64url), or null when `key` is not one. */
export function sealingKey(key: unknown): KeyObject | null {
  if (typeof key !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(key) || Buffer.from(key, "base64url").length !== 32) return null;
  try {
    return createPublicKey({ key: { kty: "OKP", crv: "X25519", x: key }, format: "jwk" });
  } catch {
    return null;
  }
}

/**
 * Seal `plaintext` to `recipient` (from sealingKey): only the holder of its private key can
 * read it. Null when the key is a low-order point, whose shared secret would be all zeros.
 */
export function sealFor(recipient: KeyObject, plaintext: string): Sealed | null {
  const ephemeral = generateKeyPairSync("x25519");
  const epk = ephemeral.publicKey.export({ format: "jwk" }).x!;
  let shared: Buffer;
  try {
    shared = diffieHellman({ privateKey: ephemeral.privateKey, publicKey: recipient });
  } catch {
    return null;
  }
  if (shared.every((b) => b === 0)) return null;
  const key = recipient.export({ format: "jwk" }).x!;
  const aesKey = Buffer.from(hkdfSync("sha256", shared, Buffer.alloc(0), `${SEAL_INFO}:${epk}:${key}`, 32));
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", aesKey, iv);
  const data = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final(), cipher.getAuthTag()]);
  return { epk, iv: iv.toString("base64url"), data: data.toString("base64url") };
}

/** "1.2 MB" or "640 KB", for the liaison: sizes in its results and refusals. */
export function describeSize(bytes: number): string {
  return bytes >= 1024 * 1024 ? `${(bytes / (1024 * 1024)).toFixed(1)} MB` : `${Math.max(1, Math.round(bytes / 1024))} KB`;
}
