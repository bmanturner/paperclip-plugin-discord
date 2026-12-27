// Pure rules behind Apron Card's tools: reading the Discord thread document, spotting
// messages she has not read yet, and picking the team's verdict off a triage task.
// No network, no environment and no omp imports, so it is unit-tested on its own
// (liaison/liaison-logic.test.ts) and shared by the three extension entry files.

export const SKILLSHOT_AGENT_ID = "cec42271-2069-49f6-b373-4c074c690a7c";
export const BRENDAN_USER_ID = "sj99CRQL82yr8dkNxWfFHC9TefcZe5WK";

/** The body the Discord plugin leaves in the thread document when the post is deleted or forgotten. */
export const THREAD_DELETED_BODY = "This Discord post was deleted, and its stored copy was removed.";

// ---------------------------------------------------------------------------
// The thread document

export interface ThreadMessage {
	no: number;
	/** The bot's own post (one of Apron Card's replies). */
	bot: boolean;
	/**
	 * The message's whole section as rendered: heading, quoted text and attachment line. An
	 * edit replaces the text in place (same number) and marks the heading "edited" once, so
	 * only comparing the section catches a second edit.
	 */
	section: string;
}

// Each message starts with a heading the plugin writes, "### #<n> · <who> · ...". Community
// text is quoted ("> ...") with "#" escaped, so it can never produce such a line.
const HEADING = /^### #(\d+) · (.*)$/;
const BOT_LABEL = "the bot (our own post)";

/** The numbered messages in the thread document, in document order. */
export function parseThreadMessages(body: string): ThreadMessage[] {
	const messages: ThreadMessage[] = [];
	let current: { no: number; bot: boolean; lines: string[] } | null = null;
	const close = () => {
		if (current) messages.push({ no: current.no, bot: current.bot, section: current.lines.join("\n").trim() });
	};
	for (const line of body.split("\n")) {
		const match = HEADING.exec(line);
		if (match) {
			close();
			current = { no: Number(match[1]), bot: match[2]!.startsWith(BOT_LABEL), lines: [line] };
		} else {
			current?.lines.push(line);
		}
	}
	close();
	return messages;
}

/** The people's messages read_thread has shown in this run, by number, as they were then. */
export type ReadMessages = Record<number, string>;

/** `read` updated with a read_thread result: every person's message in `body`, as shown now. */
export function markMessagesRead(body: string, read: ReadMessages | null): ReadMessages {
	const next: ReadMessages = { ...read };
	for (const message of parseThreadMessages(body)) if (!message.bot) next[message.no] = message.section;
	return next;
}

/**
 * People's messages (not the bot's) in `body` that read_thread hasn't shown in this run
 * (`unread`), or that changed since it did (`edited`). With no read yet, every one is unread.
 */
export function changesSinceRead(body: string, read: ReadMessages | null): { unread: number[]; edited: number[] } {
	const unread: number[] = [];
	const edited: number[] = [];
	for (const message of parseThreadMessages(body)) {
		if (message.bot) continue;
		const seen = read?.[message.no];
		if (seen === undefined) unread.push(message.no);
		else if (seen !== message.section) edited.push(message.no);
	}
	return { unread: unread.sort((a, b) => a - b), edited: edited.sort((a, b) => a - b) };
}

export type ThreadDocument =
	| { kind: "missing" }
	| { kind: "deleted" }
	| { kind: "empty" }
	| { kind: "thread"; body: string };

/** A fresh read of the thread document, including a read Paperclip answered with an error. */
export type ThreadRead = ThreadDocument | { kind: "unreadable"; status: number };

/**
 * Why wait_for_reply (`wait`) or finish_task (`finish`) must not end the run yet, or null.
 * Both refuse while a person wrote or edited a message after read_thread showed the thread
 * in this run. `finish` also refuses when the thread can't be read, since closing then could
 * bury a live report; waiting keeps the task open, so `wait` goes ahead.
 */
export function endRunRefusal(doc: ThreadRead, read: ReadMessages | null, mode: "wait" | "finish"): string | null {
	if (doc.kind === "thread") {
		const { unread, edited } = changesSinceRead(doc.body, read);
		if (!unread.length && !edited.length) return null;
		const list = (nos: number[]) => nos.map((no) => `#${no}`).join(", ");
		const parts: string[] = [];
		if (unread.length) parts.push(`The thread has messages you haven't read: ${list(unread)}.`);
		if (edited.length) parts.push(`${edited.length === 1 ? "A message was" : "Messages were"} edited since you read ${edited.length === 1 ? "it" : "them"}: ${list(edited)}.`);
		return `${parts.join(" ")} Nothing was changed. Call read_thread and handle them first.`;
	}
	if (mode === "wait") return null;
	if (doc.kind === "missing") {
		return "The Discord thread isn't available on this task right now, so the task was not closed. Call wait_for_reply with hours 1.";
	}
	if (doc.kind === "unreadable") {
		return `Could not re-read the Discord thread (HTTP ${doc.status}), so the task was not closed. Call wait_for_reply with hours 1.`;
	}
	return null;
}

/**
 * What a read of the `discord-thread` document means. A 404 is "not available right now"
 * (not written yet, or a rewrite in progress), never "deleted": a deleted post leaves
 * THREAD_DELETED_BODY behind. Call only with 200 or 404.
 */
export function classifyThreadDocument(status: number, body: string | null | undefined): ThreadDocument {
	if (status === 404) return { kind: "missing" };
	const text = body?.trim() ?? "";
	if (!text) return { kind: "empty" };
	if (text === THREAD_DELETED_BODY) return { kind: "deleted" };
	return { kind: "thread", body: text };
}

// ---------------------------------------------------------------------------
// Triage tasks and the team's verdict

export interface ChildIssue {
	id: string;
	status: string;
	parentId?: string | null;
	originKind?: string | null;
}

/** A triage task the plugin filed for this intake task (not any other child). */
export function isTriageTask(child: ChildIssue, intakeTaskId: string): boolean {
	return child.parentId === intakeTaskId && typeof child.originKind === "string" && child.originKind.endsWith(":forum-triage");
}

/** A task comment in the shape Paperclip's REST API returns (`GET /api/issues/:id/comments`). */
export interface IssueComment {
	authorType?: "user" | "agent" | "system" | null;
	authorAgentId?: string | null;
	authorUserId?: string | null;
	body?: string | null;
	createdAt: string;
	deletedAt?: string | null;
}

/** Written by Skillshot or Brendan, the only people whose words on a triage task count. */
export function isTeamComment(comment: IssueComment): boolean {
	if (comment.deletedAt) return false;
	if (comment.authorType === "agent") return comment.authorAgentId === SKILLSHOT_AGENT_ID;
	// Older user comments have no authorType; the host treats them as user comments.
	if (comment.authorType === "user" || comment.authorType == null) return comment.authorUserId === BRENDAN_USER_ID;
	return false;
}

export type VerdictKey = "triaged" | "planned" | "in_progress" | "fixed" | "wont_do" | "duplicate";

export interface Verdict {
	key: VerdictKey;
	/** For duplicate: the intake task the thread duplicates, e.g. "FOG-123". */
	duplicateOf?: string;
}

const VERDICTS: Record<string, VerdictKey> = {
	triaged: "triaged",
	planned: "planned",
	"in progress": "in_progress",
	fixed: "fixed",
	"won't do": "wont_do",
	"wont do": "wont_do",
};

/** The value of a "Verdict:" line, or null when it is not one of the agreed verdicts. */
export function parseVerdict(value: string): Verdict | null {
	const text = value
		.replace(/[\u2018\u2019]/g, "'")
		.replace(/\s+/g, " ")
		.replace(/[.\s]+$/, "")
		.trim();
	const lower = text.toLowerCase();
	if (VERDICTS[lower]) return { key: VERDICTS[lower] };
	const duplicate = /^duplicate(?: of)?\b(.*)$/i.exec(text);
	if (duplicate) {
		const ref = /\b([A-Za-z][A-Za-z0-9]*-\d+)\b/.exec(duplicate[1]!);
		return ref ? { key: "duplicate", duplicateOf: ref[1]!.toUpperCase() } : null;
	}
	return null;
}

/** A comment line without Markdown decoration: "> **Verdict:** Planned" -> "Verdict: Planned". */
function plainLine(line: string): string {
	return line
		.replace(/^[\s>*_-]+/, "")
		.replace(/\*\*|__|`/g, "")
		.trim();
}

function fieldsOf(comment: IssueComment): { verdict?: string; reason?: string } {
	const fields: { verdict?: string; reason?: string } = {};
	for (const raw of (comment.body ?? "").split("\n")) {
		const line = plainLine(raw);
		const verdict = /^verdict:\s*(.*)$/i.exec(line);
		if (verdict && verdict[1]!.trim()) fields.verdict = verdict[1]!.trim();
		const reason = /^public reason:\s*(.*)$/i.exec(line);
		if (reason && reason[1]!.trim()) fields.reason = reason[1]!.trim();
	}
	return fields;
}

export interface TriageOutcome {
	/** The latest verdict, or null when there is none or it isn't one of the agreed values. */
	verdict: Verdict | null;
	/** True when the latest "Verdict:" line had a value that isn't one of the agreed verdicts. */
	unrecognisedVerdict: boolean;
	publicReason: string | null;
}

/**
 * The team's latest word on the triage task(s). Only Skillshot's and Brendan's comments
 * count; the most recent wins. The public reason goes with the latest verdict: the newest
 * one written with it or after it, never one older than the verdict. With no verdict, it
 * is the latest public reason on its own.
 */
export function triageOutcome(comments: IssueComment[]): TriageOutcome {
	const newestFirst = comments
		.map((comment, index) => ({ comment, index, at: Date.parse(comment.createdAt) }))
		.filter(({ comment }) => isTeamComment(comment))
		.sort((a, b) => (b.at - a.at) || (a.index - b.index))
		.map(({ comment }) => fieldsOf(comment));
	const verdictAt = newestFirst.findIndex((fields) => fields.verdict !== undefined);
	const candidates = verdictAt === -1 ? newestFirst : newestFirst.slice(0, verdictAt + 1);
	const publicReason = candidates.find((fields) => fields.reason !== undefined)?.reason ?? null;
	if (verdictAt === -1) return { verdict: null, unrecognisedVerdict: false, publicReason };
	const verdict = parseVerdict(newestFirst[verdictAt]!.verdict!);
	return { verdict, unrecognisedVerdict: verdict === null, publicReason };
}

const TRIAGE_STATUS: Record<string, string> = {
	backlog: "not picked up yet",
	todo: "waiting for the team",
	in_progress: "open with the team",
	in_review: "in review with the team",
	blocked: "on hold",
	done: "closed by the team",
	cancelled: "cancelled",
};

/** What to post for a verdict, in the reply tool's terms. */
export function verdictReply(verdict: Verdict): string {
	switch (verdict.key) {
		case "triaged":
			return 'reply kind status, slots {"status":"triaged"}, tag Triaged (skip it if the thread already says Logged or Triaged)';
		case "planned":
			return 'reply kind status, slots {"status":"planned"}, tag Planned';
		case "in_progress":
			return 'reply kind status, slots {"status":"in_progress"}, tag In progress';
		case "fixed":
			return 'reply kind status, slots {"status":"fixed"}, tag Fixed';
		case "wont_do":
			return "reply kind wont_do with the public reason as text, tag Won't do";
		case "duplicate":
			return `reply kind duplicate, slots {"duplicateOf":"${verdict.duplicateOf}"} (the bot sets the Duplicate tag)`;
	}
}

const VERDICT_LABEL: Record<VerdictKey, string> = {
	triaged: "Triaged",
	planned: "Planned",
	in_progress: "In progress",
	fixed: "Fixed",
	wont_do: "Won't do",
	duplicate: "Duplicate",
};

/** read_triage's answer: the triage task status (for her only), the verdict and its public reason. */
export function renderTriage(tasks: ChildIssue[], outcome: TriageOutcome): string {
	if (tasks.length === 0) return "No triage task has been filed for this thread yet.";
	const lines = tasks.map(
		(task) => `Triage task: ${TRIAGE_STATUS[task.status] ?? task.status}. This is for you only: a task status is not a decision, so never post a status from it.`,
	);
	if (outcome.verdict) {
		const { verdict } = outcome;
		const label = verdict.key === "duplicate" ? `Duplicate of ${verdict.duplicateOf}` : VERDICT_LABEL[verdict.key];
		lines.push(`Verdict: ${label}. To relay it: ${verdictReply(verdict)}.`);
	} else if (outcome.unrecognisedVerdict) {
		lines.push("Verdict: the team's latest verdict isn't one of the agreed ones, so there is nothing to post yet.");
	} else {
		lines.push("Verdict: none yet, so there is nothing to post.");
	}
	lines.push(outcome.publicReason ? `Public reason: ${outcome.publicReason}` : "Public reason: none yet.");
	if (outcome.verdict?.key === "wont_do" && !outcome.publicReason) {
		lines.push("A Won't do verdict needs its public reason before you post it, so wait for the team.");
	}
	return lines.join("\n");
}
