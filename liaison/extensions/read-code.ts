// Apron Card's read-only code tools (FOG-176): search_code and read_code, so it can check how
// Flippd works before it tells anyone. They read Flippd's committed code at one ref (origin/main
// of the local clone by default) through git, never the working tree, so untracked and edited
// files on disk are out of reach. The model passes a search pattern or a path inside the repo,
// never a repo, ref, or absolute path. Only source code is readable: files with a code
// extension (CODE_EXTENSIONS) outside any dot-folder. The repo also commits settings and key
// files (.env.production, .npmrc, google-services.json) and production data dumps (.jsonl,
// .json under scripts/ and .planning/), so everything else is off limits: search never looks
// in it, read refuses it, and folder listings leave it out.
import { execFile, spawn } from "node:child_process";
import { homedir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { text } from "./liaison-run.js";

export interface CodeSource {
	repo: string;
	ref: string;
}

/** Where the code comes from: FLIPPD_CODE_REPO and FLIPPD_CODE_REF, else the Flippd clone's origin/main. */
export function codeSource(env: NodeJS.ProcessEnv = process.env): CodeSource {
	return {
		repo: env.FLIPPD_CODE_REPO || join(homedir(), "Code/Flippd/flippd-app"),
		ref: env.FLIPPD_CODE_REF || "origin/main",
	};
}

export const MAX_MATCHES = 60;
/** search_code stops counting, and stops git, at this many matches. */
export const COUNT_LIMIT = 1000;
export const MAX_READ_LINES = 300;
const MAX_LINE_CHARS = 300;
const TIMEOUT_MS = 15_000;

const CODE_EXTENSIONS = ["ts", "tsx", "js", "jsx", "mjs", "cjs", "css", "scss", "md", "mdx", "swift", "kt", "html", "yml", "yaml", "toml"];

function inDotFolder(path: string): boolean {
	return path.split("/").some((part) => part.startsWith("."));
}

/** Whether a repo path is a source-code file Apron Card may read. */
export function isReadable(path: string): boolean {
	const ext = /\.([^./]+)$/.exec(path)?.[1]?.toLowerCase();
	return ext !== undefined && CODE_EXTENSIONS.includes(ext) && !inDotFolder(path);
}

/** The model's path as a clean repo-relative path ("" for the root); a string says why it was refused. */
export function repoPath(input: string): string | { refused: string } {
	const trimmed = input.trim();
	if (/[\0\n\r\\]/.test(trimmed)) return { refused: "That path has characters a repo path can't have." };
	if (trimmed.startsWith("/") || trimmed.startsWith("~")) {
		return { refused: "Give a path inside the Flippd repo, like apps/web/src, not a path on the computer." };
	}
	const parts = trimmed.split("/").filter((part) => part !== "" && part !== ".");
	if (parts.includes("..")) return { refused: "Paths can't leave the Flippd repo." };
	const path = parts.join("/");
	if (inDotFolder(path)) return { refused: `${path} is a settings file or folder, and off limits.` };
	return path;
}

function clip(line: string): string {
	return line.length > MAX_LINE_CHARS ? `${line.slice(0, MAX_LINE_CHARS)} …` : line;
}

interface GitResult {
	code: number;
	stdout: string;
	stderr: string;
}

function git(source: CodeSource, args: string[]): Promise<GitResult> {
	const { promise, resolve, reject } = Promise.withResolvers<GitResult>();
	execFile(
		"git",
		["-C", source.repo, "-c", "core.quotePath=false", ...args],
		{ timeout: TIMEOUT_MS, maxBuffer: 8 * 1024 * 1024 },
		(error, stdout, stderr) => {
			if (error && typeof error.code !== "number") {
				reject(new Error(`Could not read the Flippd code (${error.killed ? "it took too long" : error.message}).`));
				return;
			}
			resolve({ code: error ? Number(error.code) : 0, stdout, stderr });
		},
	);
	return promise;
}

/** One line naming the version of the code a result comes from. */
async function asOf(source: CodeSource): Promise<string> {
	const res = await git(source, ["log", "-1", "--format=%h %cs", source.ref, "--"]);
	if (res.code !== 0) throw new Error(`The Flippd code isn't available right now (${source.ref} can't be read).`);
	const [commit, date] = res.stdout.trim().split(" ");
	return `Flippd code on ${source.ref}, commit ${commit} from ${date}.`;
}

export interface SearchParams {
	pattern: string;
	path?: string;
	regex?: boolean;
	ignoreCase?: boolean;
}

/**
 * Pathspecs that keep git grep to code files under scope, so it never opens data dumps or
 * settings: an exact code file as a literal, else one glob per code extension under the folder.
 */
function codePathspecs(scope: string): string[] {
	if (isReadable(scope)) return [`:(literal)${scope}`];
	const base = scope ? `${scope.replace(/[*?[\]\\]/g, "\\$&")}/**/` : "**/";
	return [
		...CODE_EXTENSIONS.map((ext) => `:(glob)${base}*.${ext}`),
		":(exclude,glob)**/.*",
		":(exclude,glob)**/.*/**",
	];
}

interface GrepResult {
	/** Readable matches, "path:line:text", at most MAX_MATCHES. */
	matches: string[];
	total: number;
	/** git was stopped at COUNT_LIMIT matches. */
	capped: boolean;
	timedOut: boolean;
	code: number | null;
	stderr: string;
}

/** Streams git grep's output and stops git once COUNT_LIMIT matches are counted, so no output is buffered whole. */
function grep(source: CodeSource, args: string[]): Promise<GrepResult> {
	const { promise, resolve, reject } = Promise.withResolvers<GrepResult>();
	const child = spawn("git", ["-C", source.repo, "-c", "core.quotePath=false", ...args], {
		stdio: ["ignore", "pipe", "pipe"],
	});
	const prefix = `${source.ref}:`;
	const result: GrepResult = { matches: [], total: 0, capped: false, timedOut: false, code: null, stderr: "" };
	let partial = "";
	const timer = setTimeout(() => {
		result.timedOut = true;
		child.kill();
	}, TIMEOUT_MS);
	const take = (line: string) => {
		if (result.capped || !line.startsWith(prefix)) return;
		const hit = line.slice(prefix.length);
		// Defense in depth: the pathspecs already keep git to readable files.
		if (!isReadable(hit.slice(0, hit.search(/:\d+:/)))) return;
		result.total++;
		if (result.matches.length < MAX_MATCHES) result.matches.push(hit);
		if (result.total >= COUNT_LIMIT) {
			result.capped = true;
			child.kill();
		}
	};
	child.stdout.setEncoding("utf8");
	child.stdout.on("data", (chunk: string) => {
		const lines = (partial + chunk).split("\n");
		partial = lines.pop() ?? "";
		for (const line of lines) take(line);
	});
	child.stderr.setEncoding("utf8");
	child.stderr.on("data", (chunk: string) => {
		if (result.stderr.length < 2000) result.stderr += chunk;
	});
	child.on("error", (error) => {
		clearTimeout(timer);
		reject(new Error(`Could not read the Flippd code (${error.message}).`));
	});
	child.on("close", (code) => {
		clearTimeout(timer);
		take(partial);
		result.code = code;
		resolve(result);
	});
	return promise;
}

/** Matching lines as "path:line: text" from code files only, capped at MAX_MATCHES. */
export async function searchCode(source: CodeSource, params: SearchParams): Promise<string> {
	const scope = repoPath(params.path ?? "");
	if (typeof scope !== "string") throw new Error(scope.refused);
	const header = await asOf(source);
	const args = ["grep", "-n", "-I", "--full-name", params.regex ? "-E" : "-F"];
	if (params.ignoreCase) args.push("-i");
	args.push("-e", params.pattern, source.ref, "--", ...codePathspecs(scope));
	const res = await grep(source, args);
	if (res.timedOut && res.total === 0) throw new Error("The search took too long. Narrow it with path or a longer pattern.");
	if (!res.capped && !res.timedOut && res.code !== 0 && res.code !== 1) {
		throw new Error(`The search failed: ${res.stderr.trim().split("\n")[0] || `git exited ${res.code}`}.`);
	}
	if (res.total === 0) return `${header}\nNo matches for "${params.pattern}" in code${scope ? ` under ${scope}` : ""}.`;
	const shown = res.matches.map((line) => clip(line.replace(/^(.*?:\d+):/, "$1: ")));
	const more = res.capped
		? `\nShowing the first ${MAX_MATCHES} of more than ${COUNT_LIMIT} matches. Narrow it with path or a longer pattern.`
		: res.timedOut
			? `\nThe search stopped after ${TIMEOUT_MS / 1000} seconds; these are the first ${res.matches.length} of ${res.total} found by then. Narrow it with path.`
			: res.total > MAX_MATCHES
				? `\nShowing the first ${MAX_MATCHES} of ${res.total} matches. Narrow it with path or a longer pattern.`
				: "";
	return `${header}\n${shown.join("\n")}${more}`;
}

export interface ReadParams {
	path: string;
	startLine?: number;
}

/** A file's lines, numbered, from startLine for up to MAX_READ_LINES; or a folder's entries. */
export async function readCode(source: CodeSource, params: ReadParams): Promise<string> {
	const path = repoPath(params.path);
	if (typeof path !== "string") throw new Error(path.refused);
	const header = await asOf(source);
	const object = `${source.ref}:${path}`;
	const type = await git(source, ["cat-file", "-t", object]);
	if (type.code !== 0) return `${header}\nThere is no file or folder at ${path || "the repo root"}. Use search_code to find it.`;
	if (type.stdout.trim() === "tree") {
		const listing = await git(source, ["ls-tree", object]);
		const entries = listing.stdout
			.split("\n")
			.filter(Boolean)
			.flatMap((line) => {
				const [meta, name] = line.split("\t");
				if (meta.split(" ")[1] === "tree") return name.startsWith(".") ? [] : [`${name}/`];
				return isReadable(name) ? [name] : [];
			});
		return `${header}\n${path || "Repo root"} (code files and folders only):\n${entries.join("\n")}`;
	}
	if (!isReadable(path)) {
		throw new Error(`Only source code can be read: ${path} is a data, image or settings file, and off limits.`);
	}
	const blob = await git(source, ["cat-file", "blob", object]);
	const lines = blob.stdout.replace(/\n$/, "").split("\n");
	const start = Math.min(Math.max(params.startLine ?? 1, 1), lines.length);
	const end = Math.min(start + MAX_READ_LINES - 1, lines.length);
	const body = lines
		.slice(start - 1, end)
		.map((line, i) => `${start + i}: ${clip(line)}`)
		.join("\n");
	const more = end < lines.length ? `\nShowing lines ${start}-${end} of ${lines.length}. Pass startLine ${end + 1} for more.` : "";
	return `${header}\n${path}, lines ${start}-${end} of ${lines.length}:\n${body}${more}`;
}

const USE =
	"Flippd's own code, read-only, as it is on the main branch: the web app runs it within minutes of a change, but the Android and iPhone betas only get it with a new beta build. Use it to check what you tell people, never to show them: don't quote code, file names or internal names in Discord.";

export default function codeTools(pi: ExtensionAPI) {
	const z = pi.zod;

	pi.registerTool({
		name: "search_code",
		label: "Search Flippd's code",
		description: [
			"Search Flippd's code for a word or phrase, for example a button label, a screen title or an error message the reporter quotes. Returns matching lines as path:line, at most 60.",
			USE,
		].join(" "),
		parameters: z
			.object({
				pattern: z.string().min(2).max(200).describe("Text to find. Plain text unless regex is true"),
				path: z.string().max(300).optional().describe("Only search under this folder or file, like apps/web or apps/mobile"),
				regex: z.boolean().optional().describe("Treat pattern as an extended regular expression"),
				ignoreCase: z.boolean().optional().describe("Match regardless of case"),
			})
			.strict(),
		async execute(_id, params) {
			return text(await searchCode(codeSource(), params));
		},
	});

	pi.registerTool({
		name: "read_code",
		label: "Read Flippd's code",
		description: [
			"Read a file in Flippd's code (up to 300 numbered lines from startLine), or list a folder. Pass a path from search_code or from a listing; an empty path lists the repo root.",
			USE,
		].join(" "),
		parameters: z
			.object({
				path: z.string().max(300).describe("Path inside the repo, like apps/web/src/app/page.tsx; empty for the root"),
				startLine: z.number().int().positive().optional().describe("First line to show, default 1"),
			})
			.strict(),
		async execute(_id, params) {
			return text(await readCode(codeSource(), params));
		},
	});
}
