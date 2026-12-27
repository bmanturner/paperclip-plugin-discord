// What Apron Card's view_attachment tool does with the link the plugin hands it: open it with
// the one-time key made for the call, download the image from Discord's file server, check it
// again, and show it to the model for this run only.
//
// Where a copy could outlive a deletion in Discord, and what keeps it out:
// - Paperclip keeps a summary of every plugin tool result in its audit tables. The plugin seals
//   the link (which names the file) to a key only this call holds, so that copy is ciphertext.
// - omp prints every tool result to stdout in the JSON mode Paperclip runs it in, and Paperclip
//   keeps that output in the run's log and an excerpt in its database. So the tool result is
//   text only, the bytes stay in this process's memory (liaison-run.ts), and a `context` hook
//   adds them to the provider request, which omp does not print.
// - When the provider refuses a request (HTTP 400 or 413), omp writes its whole body, images
//   included, to logs/http-400-requests/ in the profile folder for 7 days, and names the file
//   after "raw-http-request=" in the turn's error. intake-tools.ts deletes that file from
//   message_end while it holds images (requestDumpToDelete below).
// The plugin checked the same things before handing out the link (src/attachment-view.ts).
import { createDecipheriv, createPublicKey, diffieHellman, generateKeyPairSync, hkdfSync } from "node:crypto";
import { unlink } from "node:fs/promises";
import { basename, dirname, resolve } from "node:path";

/** The image types the plugin hands out, and so the only ones this side accepts. */
export const IMAGE_TYPES = ["image/png", "image/jpeg", "image/webp"] as const;
export type ImageType = (typeof IMAGE_TYPES)[number];

/** The plugin's limit too (src/attachment-view.ts MAX_VIEW_BYTES). */
export const MAX_IMAGE_BYTES = 4 * 1024 * 1024;
const DOWNLOAD_TIMEOUT_MS = 20_000;
const DISCORD_CDN_HOSTS: Record<string, true> = { "cdn.discordapp.com": true, "media.discordapp.net": true };

/** One image the plugin agreed to show: where to get it and what it must be. */
export interface ViewedImage {
	url: string;
	contentType: ImageType;
	message: number;
	attachment: number;
}

/** An image held for this run, in the form a provider takes it. */
export interface HeldImage {
	mimeType: ImageType;
	/** Base64. */
	data: string;
}

/** What view_attachment's refusals end with, so a failed look never holds up the report. */
export const CARRY_ON =
	"Carry on without it: file triage as usual, and say in screenshots that this image could not be viewed.";

/** The sealing scheme's name; the plugin uses the same (src/attachment-view.ts SEAL_INFO). */
const SEAL_INFO = "flippd-view-attachment-v1";

/**
 * A one-time X25519 key pair for one view_attachment call: `key` goes to the plugin, and `open`
 * reads what it sealed to it. The private key lives only in this closure.
 */
export function newSealingKey(): { key: string; open(sealed: unknown): string | null } {
	const pair = generateKeyPairSync("x25519");
	const key = pair.publicKey.export({ format: "jwk" }).x!;
	return {
		key,
		open(sealed) {
			const { epk, iv, data } = (sealed ?? {}) as Record<string, unknown>;
			if (typeof epk !== "string" || typeof iv !== "string" || typeof data !== "string") return null;
			try {
				const sender = createPublicKey({ key: { kty: "OKP", crv: "X25519", x: epk }, format: "jwk" });
				const shared = diffieHellman({ privateKey: pair.privateKey, publicKey: sender });
				const aesKey = Buffer.from(hkdfSync("sha256", shared, Buffer.alloc(0), `${SEAL_INFO}:${epk}:${key}`, 32));
				const bytes = Buffer.from(data, "base64url");
				const decipher = createDecipheriv("aes-256-gcm", aesKey, Buffer.from(iv, "base64url"));
				decipher.setAuthTag(bytes.subarray(bytes.length - 16));
				return Buffer.concat([decipher.update(bytes.subarray(0, bytes.length - 16)), decipher.final()]).toString("utf8");
			} catch {
				return null;
			}
		},
	};
}

/**
 * The omp request dump to delete for a turn that ended with `errorMessage`: the file named after
 * "raw-http-request=", only when it is a .json file directly inside `dumpsDir`. Null otherwise.
 */
export function requestDumpToDelete(errorMessage: unknown, dumpsDir: string): string | null {
	if (typeof errorMessage !== "string") return null;
	const named = /raw-http-request=(\S+)/.exec(errorMessage)?.[1];
	if (!named) return null;
	const file = resolve(named);
	return dirname(file) === resolve(dumpsDir) && /^[\w.-]+\.json$/.test(basename(file)) ? file : null;
}

/** Delete the request dump a failed turn names, if it is one of `dumpsDir`'s (see requestDumpToDelete). */
export async function deleteRequestDump(errorMessage: unknown, dumpsDir: string): Promise<void> {
	const file = requestDumpToDelete(errorMessage, dumpsDir);
	if (file) await unlink(file).catch(() => undefined);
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
export function imageTypeOf(bytes: Uint8Array): ImageType | null {
	const starts = (offset: number, ...expected: number[]) => expected.every((b, i) => bytes[offset + i] === b);
	if (starts(0, 0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)) return "image/png";
	if (starts(0, 0xff, 0xd8, 0xff)) return "image/jpeg";
	// RIFF....WEBP
	if (starts(0, 0x52, 0x49, 0x46, 0x46) && starts(8, 0x57, 0x45, 0x42, 0x50)) return "image/webp";
	return null;
}

/**
 * The plugin's answer (discord_intake_view_attachment's data), opened with this call's key and
 * checked; a string says what is wrong with it.
 */
export function viewedImage(data: unknown, open: (sealed: unknown) => string | null): ViewedImage | string {
	const { sealed, contentType, message, attachment } = (data ?? {}) as Record<string, unknown>;
	const opened = open(sealed);
	let url: unknown = null;
	try {
		const parsed: unknown = opened === null ? null : JSON.parse(opened);
		if (parsed && typeof parsed === "object" && "url" in parsed) url = parsed.url;
	} catch {
		// Not the plugin's JSON: refused below.
	}
	if (typeof url !== "string" || !isDiscordAttachmentUrl(url)) return "The Discord bot did not return a Discord file link.";
	if (typeof contentType !== "string" || !(IMAGE_TYPES as readonly string[]).includes(contentType)) {
		return "The Discord bot did not return an image type that can be shown.";
	}
	if (typeof message !== "number" || typeof attachment !== "number") return "The Discord bot's answer is missing the message or attachment number.";
	return { url, contentType: contentType as ImageType, message, attachment };
}

/**
 * Download the image, at most MAX_IMAGE_BYTES of it, and check its first bytes match the type
 * the plugin reported. Redirects are refused: the link was checked, wherever it would send us
 * was not. Throws with a reason the model can read.
 */
export async function downloadImage(image: ViewedImage): Promise<HeldImage> {
	let response: Response;
	try {
		response = await fetch(image.url, { redirect: "error", signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS) });
	} catch {
		throw new Error("Discord's file server could not be reached. Nothing was shown.");
	}
	if (!response.ok || !response.body) {
		await response.body?.cancel().catch(() => undefined);
		throw new Error(`Discord's file server answered HTTP ${response.status}. Nothing was shown.`);
	}
	const tooBig = new Error(`The image is larger than ${MAX_IMAGE_BYTES / (1024 * 1024)} MB. Nothing was shown.`);
	if (Number(response.headers.get("content-length") ?? 0) > MAX_IMAGE_BYTES) {
		await response.body.cancel().catch(() => undefined);
		throw tooBig;
	}
	const chunks: Uint8Array[] = [];
	let total = 0;
	const reader = response.body.getReader();
	for (;;) {
		const { done, value } = await reader.read();
		if (done) break;
		total += value.length;
		if (total > MAX_IMAGE_BYTES) {
			await reader.cancel().catch(() => undefined);
			throw tooBig;
		}
		chunks.push(value);
	}
	const bytes = Buffer.concat(chunks, total);
	if (imageTypeOf(bytes) !== image.contentType) {
		throw new Error("The file's contents are not the image type Discord reported. Nothing was shown.");
	}
	return { mimeType: image.contentType, data: bytes.toString("base64") };
}

/** The part of an omp conversation message this needs. */
export interface ContextMessage {
	role: string;
	toolCallId?: string;
	content?: unknown;
}

/**
 * The conversation with each held image added to the tool result it belongs to, or null when
 * there is nothing to add. Messages are copied, never changed: omp keeps the originals.
 */
export function withImages<M extends ContextMessage>(messages: M[], images: ReadonlyMap<string, HeldImage>): M[] | null {
	if (images.size === 0) return null;
	let changed = false;
	const out = messages.map((message) => {
		const image = message.role === "toolResult" && message.toolCallId ? images.get(message.toolCallId) : undefined;
		if (!image || !Array.isArray(message.content)) return message;
		changed = true;
		return { ...message, content: [...message.content, { type: "image", mimeType: image.mimeType, data: image.data }] };
	});
	return changed ? out : null;
}
