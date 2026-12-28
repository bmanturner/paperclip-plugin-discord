import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { COUNT_LIMIT, type CodeSource, readCode, repoPath, searchCode } from "./extensions/read-code.js";

let repo: string;
let source: CodeSource;

function write(path: string, body: string) {
	mkdirSync(join(repo, path, ".."), { recursive: true });
	writeFileSync(join(repo, path), body);
}

beforeAll(() => {
	repo = mkdtempSync(join(tmpdir(), "read-code-"));
	const git = (...args: string[]) => execFileSync("git", ["-C", repo, ...args], { stdio: "pipe" });
	git("init", "-q", "-b", "main");
	write("apps/web/score-menu.tsx", 'export const label = "Edit score";\nexport const venue = "Set venue";\n');
	write("apps/web/.env.production", "STRIPE_SECRET=Edit score sk_live_123\n");
	write(".npmrc", "//registry.npmjs.org/:_authToken=Edit score\n");
	write("apps/mobile/edit.tsx", 'export const label = "Edit score";\n');
	write("apps/web/backfill-production.jsonl", '{"user":"someone@example.com","note":"Edit score"}\n');
	write("apps/web/scripts/dump.json", '{"label":"Edit score"}\n');
	write(".planning/notes.md", "Edit score plans\n");
	write("apps/web/app/[id]/page.tsx", 'export const title = "Score page";\n');
	write("apps/web/many.ts", "export const hit = 1;\n".repeat(COUNT_LIMIT + 200));
	git("add", "-A");
	git("-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-q", "-m", "init");
	// After the commit: an edit and an untracked file on disk, neither on the ref.
	write("apps/web/score-menu.tsx", 'export const label = "Edit score";\nexport const draft = "Unreleased draft";\n');
	write("apps/web/local-notes.ts", 'export const note = "Unreleased draft";\n');
	source = { repo, ref: "main" };
});

afterAll(() => rmSync(repo, { recursive: true, force: true }));

describe("search_code", () => {
	it("finds committed code by path and line, and never returns settings files or data dumps that match", async () => {
		const out = await searchCode(source, { pattern: "Edit score" });
		expect(out).toContain("apps/web/score-menu.tsx:1: ");
		expect(out).toContain("apps/mobile/edit.tsx:1: ");
		expect(out).not.toContain("sk_live");
		expect(out).not.toContain("_authToken");
		expect(out).not.toContain("example.com");
		expect(out).not.toContain("dump.json");
		expect(out).not.toContain(".planning");
	});

	it("stops at the match limit instead of buffering everything", async () => {
		const out = await searchCode(source, { pattern: "hit" });
		expect(out).toContain(`of more than ${COUNT_LIMIT} matches`);
	});

	it("searches a folder whose name has glob characters", async () => {
		expect(await searchCode(source, { pattern: "Score page", path: "apps/web/app/[id]" })).toContain("apps/web/app/[id]/page.tsx:1: ");
	});

	it("searches the ref, not edits or untracked files on disk", async () => {
		expect(await searchCode(source, { pattern: "Unreleased draft" })).toContain("No matches");
	});

	it("limits the search to a folder", async () => {
		const out = await searchCode(source, { pattern: "Edit score", path: "apps/mobile" });
		expect(out).toContain("apps/mobile/edit.tsx");
		expect(out).not.toContain("apps/web");
	});
});

describe("read_code", () => {
	it("reads the committed version of a file with line numbers", async () => {
		const out = await readCode(source, { path: "apps/web/score-menu.tsx", startLine: 2 });
		expect(out).toContain('2: export const venue = "Set venue";');
		expect(out).not.toContain("Unreleased draft");
	});

	it("lists a folder with only its code files and folders", async () => {
		const out = await readCode(source, { path: "apps/web" });
		expect(out).toContain("score-menu.tsx");
		expect(out).toContain("scripts/");
		expect(out).not.toContain(".env.production");
		expect(out).not.toContain("backfill-production.jsonl");
		const root = await readCode(source, { path: "" });
		expect(root).not.toContain(".npmrc");
		expect(root).not.toContain(".planning");
	});

	it("refuses settings files, data files and paths that leave the repo", async () => {
		await expect(readCode(source, { path: "apps/web/.env.production" })).rejects.toThrow("off limits");
		await expect(readCode(source, { path: "apps/web/backfill-production.jsonl" })).rejects.toThrow("Only source code");
		await expect(readCode(source, { path: "apps/web/scripts/dump.json" })).rejects.toThrow("Only source code");
		await expect(readCode(source, { path: ".planning/notes.md" })).rejects.toThrow("off limits");
		await expect(readCode(source, { path: "./.npmrc" })).rejects.toThrow("off limits");
		await expect(readCode(source, { path: "apps/../../etc/passwd" })).rejects.toThrow("leave");
		await expect(readCode(source, { path: "/etc/passwd" })).rejects.toThrow("inside the Flippd repo");
		await expect(searchCode(source, { pattern: "x", path: "~/.ssh" })).rejects.toThrow("inside the Flippd repo");
	});
});

describe("repoPath", () => {
	it("cleans ./ and doubled slashes so a secret can't slip past the name check", () => {
		expect(repoPath("./apps//web/")).toBe("apps/web");
		expect(repoPath("apps/web/./.env.local")).toEqual({ refused: "apps/web/.env.local is a settings file or folder, and off limits." });
	});
});
