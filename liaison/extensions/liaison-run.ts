// What Apron Card's three extension files share at run time: the run's own task (from the
// environment Paperclip sets for the run, checked to be assigned to this agent), calls to
// the community Discord plugin's tools, reading the thread document, the "read up to"
// cursor that stops wait_for_reply and finish_task from closing over unread or edited messages,
// and the screenshots view_attachment holds for this run.
// The model never passes a task, URL or agent to anything here.
import type { HeldImage } from "./attachment-image.js";
import {
	type ChildIssue,
	classifyThreadDocument,
	endRunRefusal,
	type IssueComment,
	isTriageTask,
	markMessagesRead,
	parseWaitState,
	type ReadMessages,
	renderWaitState,
	type ThreadRead,
	WAIT_DOC_KEY,
	type WaitState,
} from "./liaison-logic.js";

export const PLUGIN = "paperclip-plugin-discord-community";
const THREAD_DOC_KEY = "discord-thread";

export interface Run {
	taskId: string;
	agentId: string;
	runId: string;
	companyId: string;
	apiUrl: string;
	headers: Record<string, string>;
}

export function text(value: string, details: Record<string, unknown> = {}) {
	return { content: [{ type: "text" as const, text: value }], details };
}

/** The run's own task, checked to be assigned to this agent. */
export async function ownTask(tool: string): Promise<{ run: Run; issue: Record<string, unknown> }> {
	const env = process.env;
	const taskId = env.PAPERCLIP_TASK_ID ?? "";
	const agentId = env.PAPERCLIP_AGENT_ID ?? "";
	const runId = env.PAPERCLIP_RUN_ID ?? "";
	const companyId = env.PAPERCLIP_COMPANY_ID ?? "";
	const apiKey = env.PAPERCLIP_API_KEY ?? "";
	const apiUrl = (env.PAPERCLIP_API_URL ?? "").replace(/\/+$/, "");
	if (!/^[0-9a-f-]{36}$/i.test(taskId) || !agentId || !runId || !companyId || !apiKey || !/^https?:\/\/[^/\s]+$/.test(apiUrl)) {
		throw new Error(`${tool} is unavailable in this run.`);
	}
	const headers = { Authorization: `Bearer ${apiKey}`, "X-Paperclip-Run-Id": runId, "Content-Type": "application/json" };
	const res = await fetch(`${apiUrl}/api/issues/${taskId}`, { headers });
	if (!res.ok) throw new Error(`Could not read the task (HTTP ${res.status}).`);
	const issue = (await res.json()) as Record<string, unknown>;
	if (issue.assigneeAgentId !== agentId) throw new Error("This task is not assigned to you.");
	return { run: { taskId, agentId, runId, companyId, apiUrl, headers }, issue };
}

/** Calls one of the plugin's tools as this run, on this task, and returns the tool's text for the model. */
export async function callPlugin(run: Run, tool: string, parameters: Record<string, unknown>) {
	const result = await pluginResult(run, tool, parameters);
	return text(result.content, { data: result.data });
}

/** Calls one of the plugin's tools as this run, on this task. Throws with the plugin's refusal. */
export async function pluginResult(
	run: Run,
	tool: string,
	parameters: Record<string, unknown>,
): Promise<{ content: string; data: unknown }> {
	const res = await fetch(`${run.apiUrl}/api/plugins/tools/execute`, {
		method: "POST",
		headers: run.headers,
		body: JSON.stringify({
			tool: `${PLUGIN}:${tool}`,
			parameters: { ...parameters, task: run.taskId },
			runContext: { agentId: run.agentId, runId: run.runId, companyId: run.companyId },
		}),
	});
	const body = (await res.json().catch(() => ({}))) as {
		error?: string;
		result?: { content?: string; data?: unknown; error?: string };
	};
	if (!res.ok) throw new Error(body.error ?? `The Discord bot refused (HTTP ${res.status}).`);
	if (body.result?.error) throw new Error(body.result.error);
	return { content: body.result?.content ?? "Done.", data: body.result?.data ?? null };
}

// The screenshots view_attachment downloaded in this run, by the tool call that showed each,
// for intake-tools.ts's `context` hook to add to the provider request. Process memory only, on
// globalThis for the same reason as the cursor below, and keyed to the run so nothing carries
// over. Never written to a tool result, a file or a log.
const IMAGES = Symbol.for("flippd.community-liaison.held-images");
const held = globalThis as { [IMAGES]?: { runId: string; images: Map<string, HeldImage> } };

/** Keep an image for the rest of this run, shown with the result of tool call `toolCallId`. */
export function holdImage(run: Run, toolCallId: string, image: HeldImage): void {
	let store = held[IMAGES];
	if (store?.runId !== run.runId) {
		store = { runId: run.runId, images: new Map() };
		held[IMAGES] = store;
	}
	store.images.set(toolCallId, image);
}

/** The images held for the run this process is doing. */
export function heldImages(): ReadonlyMap<string, HeldImage> {
	const store = held[IMAGES];
	return store && store.runId === process.env.PAPERCLIP_RUN_ID ? store.images : new Map();
}

/** The thread document on this task, or `{ kind: "unreadable", status }` when Paperclip returned an error. */
export async function readThreadDocument(run: Run): Promise<ThreadRead> {
	const res = await fetch(`${run.apiUrl}/api/issues/${run.taskId}/documents/${THREAD_DOC_KEY}`, { headers: run.headers });
	if (res.status !== 404 && !res.ok) return { kind: "unreadable", status: res.status };
	const doc = res.ok ? ((await res.json()) as { body?: string | null }) : null;
	return classifyThreadDocument(res.status, doc?.body);
}

// The people's messages read_thread showed in this run, as they were then. omp may load each
// extension file as its own module graph, so the cursor lives on globalThis rather than in a
// module variable, keyed to the run and task so nothing carries over. It is process memory
// only and ends with the run.
const CURSOR = Symbol.for("flippd.community-liaison.thread-cursor");
const store = globalThis as { [CURSOR]?: { runId: string; taskId: string; read: ReadMessages } };

/** Remember every person's message read_thread just showed, as it was shown. */
export function markRead(run: Run, body: string): void {
	store[CURSOR] = { runId: run.runId, taskId: run.taskId, read: markMessagesRead(body, readSoFar(run)) };
}

function readSoFar(run: Run): ReadMessages | null {
	const cursor = store[CURSOR];
	return cursor && cursor.runId === run.runId && cursor.taskId === run.taskId ? cursor.read : null;
}

/**
 * Re-read the thread before the run ends and refuse when a person wrote or edited something
 * after read_thread showed the thread in this run: a wake for a message that arrives mid-run
 * is merged into the running run, so nothing else would bring Apron Card back for it.
 */
export async function refuseIfUnread(run: Run, mode: "wait" | "finish"): Promise<ThreadRead> {
	const doc = await readThreadDocument(run);
	const refusal = endRunRefusal(doc, readSoFar(run), mode);
	if (refusal) throw new Error(refusal);
	return doc;
}

/** The thread's triage tasks (the plugin's, by originKind) and every comment on them. */
export async function readTriageTasks(run: Run): Promise<{ tasks: ChildIssue[]; comments: IssueComment[] }> {
	const list = await fetch(`${run.apiUrl}/api/companies/${run.companyId}/issues?parentIds=${run.taskId}&view=rows`, {
		headers: run.headers,
	});
	if (!list.ok) throw new Error(`Could not read the triage task (HTTP ${list.status}).`);
	const tasks = ((await list.json()) as ChildIssue[]).filter((child) => isTriageTask(child, run.taskId));
	const comments: IssueComment[] = [];
	for (const task of tasks) {
		const res = await fetch(`${run.apiUrl}/api/issues/${task.id}/comments`, { headers: run.headers });
		if (!res.ok) throw new Error(`Could not read the triage task (HTTP ${res.status}).`);
		comments.push(...((await res.json()) as IssueComment[]));
	}
	return { tasks, comments };
}

/** The check-back schedule kept on the run's task, and the revision to update it from. */
export async function readWaitState(run: Run): Promise<{ state: WaitState | null; revisionId: string | null }> {
	const res = await fetch(`${run.apiUrl}/api/issues/${run.taskId}/documents/${WAIT_DOC_KEY}`, { headers: run.headers });
	if (res.status === 404) return { state: null, revisionId: null };
	if (!res.ok) throw new Error(`Could not read the check-back schedule (HTTP ${res.status}).`);
	const doc = (await res.json()) as { body?: string | null; latestRevisionId?: string | null };
	return { state: parseWaitState(doc.body), revisionId: doc.latestRevisionId ?? null };
}

/** Keep the check-back schedule on the run's task (Paperclip needs the latest revision to update it). */
export async function writeWaitState(run: Run, state: WaitState, revisionId: string | null): Promise<void> {
	const res = await fetch(`${run.apiUrl}/api/issues/${run.taskId}/documents/${WAIT_DOC_KEY}`, {
		method: "PUT",
		headers: run.headers,
		body: JSON.stringify({
			title: "Liaison check-back schedule",
			format: "markdown",
			body: renderWaitState(state),
			...(revisionId ? { baseRevisionId: revisionId } : {}),
		}),
	});
	if (!res.ok) throw new Error(`Could not keep the check-back schedule (HTTP ${res.status}).`);
}
