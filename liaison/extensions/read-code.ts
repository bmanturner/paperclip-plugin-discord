// Apron Card's read-only code tools (FOG-176): search_code and read_code, so it can check how
// Flippd works before it tells anyone. They read Flippd's committed code at one ref (origin/main
// of the local clone by default) through git, never the working tree, so untracked and edited
// files on disk are out of reach. The model passes a search pattern or a path inside the repo,
// never a repo, ref, or absolute path. Files that hold settings or keys (.env files, .npmrc,
// key and certificate files, Firebase configs) are off limits even though some are committed:
// search skips them, read refuses them, and folder listings leave them out.
import { execFile } from "node:child_process";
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
export const MAX_READ_LINES = 300;
const MAX_LINE_CHARS = 300;

const OFF_LIMITS = [
	/^\.env(\..*)?$/i,
	/^\.npmrc$/i,
	/^\.netrc$/i,
	/\.(pem|key|p8|p12|pfx|jks|keystore|mobileprovision|cer|crt)$/i,
	/^id_(rsa|dsa|ecdsa|ed25519)/i,
	/^google-services\.json$/i,
	/^GoogleService-Info\.plist$/i,
	/^credentials.*\.json$/i,
	/^service-account.*\.json$/i,
];

/** Whether a repo path is a file that holds settings or keys, judged by any of its path parts. */
export function isOffLimits(path: string): boolean {
	return path.split("/").some((part) => OFF_LIMITS.some((re) => re.test(part)));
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
	if (isOffLimits(path)) return { refused: `${path} holds settings or keys and is off limits.` };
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
		// Pathspecs are literal, so a path like ":(exclude)x" or "*" is just a name.
		{ env: { ...process.env, GIT_LITERAL_PATHSPECS: "1" }, timeout: 15_000, maxBuffer: 8 * 1024 * 1024 },
		(error, stdout, stderr) => {
			if (error && typeof error.code !== "number") {
				const why =
					error.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER"
						? "too much came back: narrow it with path or a longer pattern"
						: error.killed
							? "it took too long"
							: error.message;
				reject(new Error(`Could not read the Flippd code (${why}).`));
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

/** Matching lines as "path:line: text", off-limits files left out, capped at MAX_MATCHES. */
export async function searchCode(source: CodeSource, params: SearchParams): Promise<string> {
	const scope = repoPath(params.path ?? "");
	if (typeof scope !== "string") throw new Error(scope.refused);
	const header = await asOf(source);
	const args = ["grep", "-n", "-I", "--full-name", params.regex ? "-E" : "-F"];
	if (params.ignoreCase) args.push("-i");
	args.push("-e", params.pattern, source.ref, "--");
	if (scope) args.push(scope);
	const res = await git(source, args);
	if (res.code === 1) return `${header}\nNo matches for "${params.pattern}"${scope ? ` in ${scope}` : ""}.`;
	if (res.code !== 0) throw new Error(`The search failed: ${res.stderr.trim().split("\n")[0] || `git exited ${res.code}`}.`);
	const prefix = `${source.ref}:`;
	const matches = res.stdout
		.split("\n")
		.filter((line) => line.startsWith(prefix))
		.map((line) => line.slice(prefix.length))
		.filter((line) => !isOffLimits(line.slice(0, line.search(/:\d+:/))));
	if (matches.length === 0) return `${header}\nNo matches for "${params.pattern}"${scope ? ` in ${scope}` : ""}.`;
	const shown = matches.slice(0, MAX_MATCHES).map((line) => clip(line.replace(/^(.*?:\d+):/, "$1: ")));
	const more =
		matches.length > MAX_MATCHES
			? `\nShowing the first ${MAX_MATCHES} of ${matches.length} matches. Narrow it with path or a longer pattern.`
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
			.map((line) => {
				const [meta, name] = line.split("\t");
				return meta.split(" ")[1] === "tree" ? `${name}/` : name;
			})
			.filter((name) => !isOffLimits(name.replace(/\/$/, "")));
		return `${header}\n${path || "Repo root"}:\n${entries.join("\n")}`;
	}
	const blob = await git(source, ["cat-file", "blob", object]);
	if (blob.stdout.slice(0, 8000).includes("\0")) return `${header}\n${path} is a binary file, not code.`;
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
