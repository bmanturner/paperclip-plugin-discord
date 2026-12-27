import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { sealFor, sealingKey } from "../src/attachment-view.js";
import {
	type ContextMessage,
	deleteRequestDump,
	downloadImage,
	type HeldImage,
	imageTypeOf,
	isDiscordAttachmentUrl,
	MAX_IMAGE_BYTES,
	newSealingKey,
	requestDumpToDelete,
	viewedImage,
	withImages,
} from "./extensions/attachment-image.js";

const URL = "https://cdn.discordapp.com/attachments/1/2/shot.png?ex=1&hm=sig";
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0x0d]);
const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 0x10, 0x4a, 0x46, 0x49, 0x46, 0, 1]);
const WEBP = new Uint8Array([0x52, 0x49, 0x46, 0x46, 1, 2, 3, 4, 0x57, 0x45, 0x42, 0x50]);

afterEach(() => vi.unstubAllGlobals());

describe("image checks", () => {
	it("tells PNG, JPEG and WebP from their first bytes, and nothing else", () => {
		expect(imageTypeOf(PNG)).toBe("image/png");
		expect(imageTypeOf(JPEG)).toBe("image/jpeg");
		expect(imageTypeOf(WEBP)).toBe("image/webp");
		// A RIFF file that isn't WebP (a WAV), a GIF, and too few bytes.
		expect(imageTypeOf(new Uint8Array([0x52, 0x49, 0x46, 0x46, 1, 2, 3, 4, 0x57, 0x41, 0x56, 0x45]))).toBeNull();
		expect(imageTypeOf(new TextEncoder().encode("GIF89a......"))).toBeNull();
		expect(imageTypeOf(PNG.subarray(0, 4))).toBeNull();
	});

	it("takes only https links to attachments on Discord's CDN", () => {
		expect(isDiscordAttachmentUrl(URL)).toBe(true);
		expect(isDiscordAttachmentUrl("https://media.discordapp.net/attachments/1/2/shot.png")).toBe(true);
		for (const url of [
			"http://cdn.discordapp.com/attachments/1/2/shot.png",
			"https://cdn.discordapp.com.evil.example/attachments/1/2/shot.png",
			"https://evil.example/attachments/1/2/shot.png",
			"https://cdn.discordapp.com:8443/attachments/1/2/shot.png",
			"https://user:pw@cdn.discordapp.com/attachments/1/2/shot.png",
			"https://cdn.discordapp.com/avatars/1/2.png",
			"not a url",
		]) {
			expect(isDiscordAttachmentUrl(url), url).toBe(false);
		}
	});

	it("opens only what the plugin sealed to this call's key, and accepts only a Discord CDN image", () => {
		const sealing = newSealingKey();
		const answer = (url: string, contentType = "image/png") => ({
			sealed: sealFor(sealingKey(sealing.key)!, JSON.stringify({ url })),
			contentType,
			message: 2,
			attachment: 1,
		});
		expect(viewedImage(answer(URL), sealing.open)).toEqual({ url: URL, contentType: "image/png", message: 2, attachment: 1 });
		expect(viewedImage(answer(URL), newSealingKey().open)).toMatch(/Discord file link/);
		const tampered = answer(URL);
		tampered.sealed!.data = `${tampered.sealed!.data.slice(0, -2)}AA`;
		expect(viewedImage(tampered, sealing.open)).toMatch(/Discord file link/);
		expect(viewedImage(answer("https://evil.example/attachments/x.png"), sealing.open)).toMatch(/Discord file link/);
		expect(viewedImage(answer(URL, "image/gif"), sealing.open)).toMatch(/image type/);
		expect(viewedImage({ url: URL, contentType: "image/png", message: 2, attachment: 1 }, sealing.open)).toMatch(/Discord file link/);
	});
});

describe("downloadImage", () => {
	const image = { url: URL, contentType: "image/png" as const, message: 2, attachment: 1 };

	function serve(body: Uint8Array | ReadableStream<Uint8Array>, headers: Record<string, string> = {}) {
		const fetch = vi.fn(async (_url: string, _init?: RequestInit) => new Response(body, { status: 200, headers }));
		vi.stubGlobal("fetch", fetch);
		return fetch;
	}

	it("downloads the image without following redirects and returns it as base64", async () => {
		const fetch = serve(PNG);
		expect(await downloadImage(image)).toEqual({ mimeType: "image/png", data: Buffer.from(PNG).toString("base64") });
		expect(fetch.mock.calls[0][0]).toBe(URL);
		expect(fetch.mock.calls[0][1]).toMatchObject({ redirect: "error" });
	});

	it("refuses bytes that are not the type the plugin reported", async () => {
		serve(JPEG);
		await expect(downloadImage(image)).rejects.toThrow(/not the image type Discord reported/);
	});

	it("refuses an image over the limit, by its declared length or by what arrives", async () => {
		serve(PNG, { "content-length": String(MAX_IMAGE_BYTES + 1) });
		await expect(downloadImage(image)).rejects.toThrow(/larger than 4 MB/);

		// No length given: it stops reading once the limit is passed.
		let pulled = 0;
		const chunk = new Uint8Array(1024 * 1024);
		chunk.set(PNG);
		serve(
			new ReadableStream<Uint8Array>({
				pull(controller) {
					pulled += 1;
					controller.enqueue(chunk);
				},
			}),
		);
		await expect(downloadImage(image)).rejects.toThrow(/larger than 4 MB/);
		expect(pulled).toBeLessThanOrEqual(6);
	});
});

describe("withImages", () => {
	const shot: HeldImage = { mimeType: "image/png", data: "iVBORw0KGgo=" };
	const messages: ContextMessage[] = [
		{ role: "user", content: [{ type: "text", text: "wake" }] },
		{ role: "toolResult", toolCallId: "call-1", content: [{ type: "text", text: "Message #2's attachment 1: a PNG image." }] },
		{ role: "toolResult", toolCallId: "call-2", content: [{ type: "text", text: "Sent." }] },
	];

	it("adds each held image to its own tool result in a copy, leaving omp's messages as they were", () => {
		const before = JSON.stringify(messages);
		const out = withImages(messages, new Map([["call-1", shot]]))!;
		expect(out[1]!.content).toEqual([
			{ type: "text", text: "Message #2's attachment 1: a PNG image." },
			{ type: "image", mimeType: "image/png", data: "iVBORw0KGgo=" },
		]);
		expect(out[0]).toBe(messages[0]);
		expect(out[2]).toBe(messages[2]);
		expect(JSON.stringify(messages)).toBe(before);
	});

	it("changes nothing when no image belongs to this conversation", () => {
		expect(withImages(messages, new Map())).toBeNull();
		expect(withImages(messages, new Map([["call-9", shot]]))).toBeNull();
	});
});

describe("omp's dumps of refused requests", () => {
	const ERROR = (file: string) =>
		`400 {"type":"error","error":{"type":"invalid_request_error","message":"image too large"}}\nraw-http-request=${file}`;

	it("deletes the dump a failed turn names, and only inside the dumps folder", async () => {
		const root = mkdtempSync(join(tmpdir(), "fog173-dumps-"));
		try {
			const dumps = join(root, "logs", "http-400-requests");
			mkdirSync(dumps, { recursive: true });
			const named = join(dumps, "1798396842406-1dpw9nb1dl9z9.json");
			const other = join(dumps, "1798396842999-keepme.json");
			const outside = join(root, "logs", "omp.log.json");
			for (const file of [named, other, outside]) writeFileSync(file, "{}");

			expect(requestDumpToDelete(ERROR(outside), dumps)).toBeNull();
			expect(requestDumpToDelete(ERROR(`${dumps}/../omp.log.json`), dumps)).toBeNull();
			expect(requestDumpToDelete(ERROR(join(dumps, "notes.txt")), dumps)).toBeNull();
			expect(requestDumpToDelete("429 rate limited retry-after-ms=1000", dumps)).toBeNull();
			expect(requestDumpToDelete(undefined, dumps)).toBeNull();

			await deleteRequestDump(ERROR(outside), dumps);
			await deleteRequestDump(ERROR(named), dumps);
			expect(readdirSync(dumps)).toEqual(["1798396842999-keepme.json"]);
			expect(readdirSync(join(root, "logs"))).toContain("omp.log.json");
			// Already gone: no error.
			await deleteRequestDump(ERROR(named), dumps);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});
});
