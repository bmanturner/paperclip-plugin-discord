// Pure rules behind Apron Card's tools: reading the Discord thread document, spotting
// messages she has not read yet, and picking the team's verdict and questions for the
// reporter off a triage task.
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
		return "The Discord thread isn't available on this task right now, so the task was not closed. Call wait_for_reply.";
	}
	if (doc.kind === "unreadable") {
		return `Could not re-read the Discord thread (HTTP ${doc.status}), so the task was not closed. Call wait_for_reply.`;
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

export type VerdictKey = "triaged" | "planned" | "in_progress" | "fix_coming" | "fixed" | "wont_do" | "duplicate";

export interface Verdict {
	key: VerdictKey;
	/** For duplicate: the intake task the thread duplicates, e.g. "FOG-123". */
	duplicateOf?: string;
}

const VERDICTS: Record<string, VerdictKey> = {
	triaged: "triaged",
	planned: "planned",
	"in progress": "in_progress",
	"fix coming": "fix_coming",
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

interface CommentFields {
	verdict?: string;
	reason?: string;
	/** A "Question for reporter:" line: something the team wants Apron Card to ask in the thread (FOG-173). */
	question?: string;
}

function fieldsOf(comment: IssueComment): CommentFields {
	const fields: CommentFields = {};
	for (const raw of (comment.body ?? "").split("\n")) {
		const line = plainLine(raw);
		const verdict = /^verdict:\s*(.*)$/i.exec(line);
		if (verdict && verdict[1]!.trim()) fields.verdict = verdict[1]!.trim();
		const reason = /^public reason:\s*(.*)$/i.exec(line);
		if (reason && reason[1]!.trim()) fields.reason = reason[1]!.trim();
		const question = /^question for (?:the )?reporter:\s*(.*)$/i.exec(line);
		if (question && question[1]!.trim()) fields.question = question[1]!.trim();
	}
	return fields;
}

export interface TriageOutcome {
	/** The latest verdict, or null when there is none or it isn't one of the agreed values. */
	verdict: Verdict | null;
	/** True when the latest "Verdict:" line had a value that isn't one of the agreed verdicts. */
	unrecognisedVerdict: boolean;
	publicReason: string | null;
	/** The team's latest "Question for reporter:", unless a missing_details went out after it; else null. */
	question: string | null;
}

/**
 * The team's latest word on the triage task(s). Only Skillshot's and Brendan's comments
 * count; the most recent wins. The public reason goes with the latest verdict: the newest
 * one written with it or after it, never one older than the verdict. With no verdict, it
 * is the latest public reason on its own. The question is the newest one, and only while
 * no missing_details was posted at or after it (`askedAt`, see lastQuestionAt): an older
 * question never comes back once a newer one was asked.
 */
export function triageOutcome(comments: IssueComment[], askedAt: string | null = null): TriageOutcome {
	const newestFirst = comments
		.map((comment, index) => ({ comment, index, at: Date.parse(comment.createdAt) }))
		.filter(({ comment }) => isTeamComment(comment))
		.sort((a, b) => (b.at - a.at) || (a.index - b.index))
		.map(({ comment, at }) => ({ at, ...fieldsOf(comment) }));
	const verdictAt = newestFirst.findIndex((fields) => fields.verdict !== undefined);
	const candidates = verdictAt === -1 ? newestFirst : newestFirst.slice(0, verdictAt + 1);
	const publicReason = candidates.find((fields) => fields.reason !== undefined)?.reason ?? null;
	const latestQuestion = newestFirst.find((fields) => fields.question !== undefined);
	const asked = askedAt === null ? Number.NaN : Date.parse(askedAt);
	const question = latestQuestion && !(latestQuestion.at <= asked) ? latestQuestion.question! : null;
	if (verdictAt === -1) return { verdict: null, unrecognisedVerdict: false, publicReason, question };
	const verdict = parseVerdict(newestFirst[verdictAt]!.verdict!);
	return { verdict, unrecognisedVerdict: verdict === null, publicReason, question };
}

/**
 * When the bot last asked a missing_details question in the thread, or null: the heading's
 * "drafted" time for a reply a person approved (the plugin dates a question from its draft,
 * so a team question written while it waited still counts as unasked), else its post time.
 */
export function lastQuestionAt(body: string): string | null {
	let newest: { at: number; iso: string } | null = null;
	for (const message of parseThreadMessages(body)) {
		if (!message.bot) continue;
		const parts = message.section.split("\n", 1)[0]!.split(" · ");
		if (!parts.includes("kind: missing_details")) continue;
		const drafted = parts.find((part) => part.startsWith("drafted "))?.slice("drafted ".length);
		const iso = drafted ?? parts.find((part) => /^\d{4}-\d{2}-\d{2}T/.test(part));
		const at = iso ? Date.parse(iso) : Number.NaN;
		if (!Number.isNaN(at) && (!newest || at > newest.at)) newest = { at, iso: iso! };
	}
	return newest?.iso ?? null;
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
		case "fix_coming":
			return 'reply kind status, slots {"status":"fix_coming"}, tag In progress (the bot names the app from the triage form)';
		case "fixed":
			return 'reply kind status, slots {"status":"fixed"}, tag Fixed. The bot posts it only once the team has labelled the triage task released, and names that version; if it refuses because there is no label yet, say so in your comment and wait: you are woken when the label is set';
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
	fix_coming: "Fix coming",
	fixed: "Fixed",
	wont_do: "Won't do",
	duplicate: "Duplicate",
};

/** Verdicts relayed with a `status` reply, which the bot completes with the public reason. */
const RELAYED_AS_STATUS: ReadonlySet<VerdictKey> = new Set(["triaged", "planned", "in_progress", "fix_coming", "fixed"]);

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
	if (outcome.publicReason && outcome.verdict && RELAYED_AS_STATUS.has(outcome.verdict.key)) {
		lines.push("The bot adds this public reason to your status reply itself, word for word: don't retype it.");
	}
	if (outcome.verdict?.key === "wont_do" && !outcome.publicReason) {
		lines.push("A Won't do verdict needs its public reason before you post it, so wait for the team.");
	}
	if (outcome.question) {
		lines.push(
			`Question for the reporter, from the team: ${outcome.question}`,
			"Ask it in the thread with reply kind missing_details, in your own words. Ask only what the team asked, once, and add no questions of your own.",
		);
	} else {
		lines.push("Question for the reporter: none from the team, so don't ask the reporter anything.");
	}
	return lines.join("\n");
}

// ---------------------------------------------------------------------------
// Checking back: wait_for_reply's backoff (FOG-179)

/** Minutes until each check while nothing happens: 15 min, 45 min, 2 h, 6 h, then every 12 h. */
export const CHECK_BACK_MINUTES = [15, 45, 120, 360, 720] as const;

/** Where the schedule stands, kept on the task in the WAIT_DOC_KEY document. */
export interface WaitState {
	/** Index into CHECK_BACK_MINUTES of the check last scheduled. */
	step: number;
	/** The newest message number in the thread document then (people's and the bot's), or null. */
	lastMessage: number | null;
	/** When the team's newest "Verdict:" comment was written then, or null. */
	verdictAt: string | null;
}

export const WAIT_DOC_KEY = "liaison-wait";

/** The newest message number in the thread document, or null when it has none. */
export function lastMessageNo(body: string): number | null {
	const numbers = parseThreadMessages(body).map((message) => message.no);
	return numbers.length ? Math.max(...numbers) : null;
}

/** When the team's newest comment with a "Verdict:" line was written, or null. Any value counts, recognised or not. */
export function latestVerdictAt(comments: IssueComment[]): string | null {
	let newest: { at: number; createdAt: string } | null = null;
	for (const comment of comments) {
		if (!isTeamComment(comment) || fieldsOf(comment).verdict === undefined) continue;
		const at = Date.parse(comment.createdAt);
		if (!newest || at > newest.at) newest = { at, createdAt: comment.createdAt };
	}
	return newest?.createdAt ?? null;
}

/**
 * The next check. The schedule starts again at 15 minutes when something new happened
 * since the last wait (a message from the reporter or a moderator, a reply the bot sent,
 * or a new verdict); otherwise it moves one step on, staying at 12 hours at the end. A
 * thread that can't be read right now (`lastMessage` null) counts as unchanged.
 */
export function nextWait(
	previous: WaitState | null,
	seen: { lastMessage: number | null; verdictAt: string | null },
	now: number,
): { state: WaitState; minutes: number; nextCheckAt: string } {
	const lastMessage = seen.lastMessage ?? previous?.lastMessage ?? null;
	const unchanged = previous !== null && lastMessage === previous.lastMessage && seen.verdictAt === previous.verdictAt;
	const step = unchanged ? Math.min(previous.step + 1, CHECK_BACK_MINUTES.length - 1) : 0;
	const minutes = CHECK_BACK_MINUTES[step]!;
	return {
		state: { step, lastMessage, verdictAt: seen.verdictAt },
		minutes,
		nextCheckAt: new Date(now + minutes * 60_000).toISOString(),
	};
}

/** The WAIT_DOC_KEY document's body. */
export function renderWaitState(state: WaitState): string {
	return [
		"Apron Card's check-back schedule, kept by wait_for_reply. It starts again at 15 minutes when something new happens in the thread or on the triage task.",
		"",
		`step: ${state.step}`,
		`last message: ${state.lastMessage ?? "none"}`,
		`verdict at: ${state.verdictAt ?? "none"}`,
	].join("\n");
}

/** The state in a WAIT_DOC_KEY document, or null when it isn't one (the schedule then starts over). */
export function parseWaitState(body: string | null | undefined): WaitState | null {
	const field = (name: string) => new RegExp(`^${name}: (.+)$`, "m").exec(body ?? "")?.[1]?.trim();
	const step = Number(field("step"));
	const last = field("last message");
	const verdictAt = field("verdict at");
	if (!Number.isInteger(step) || step < 0 || step >= CHECK_BACK_MINUTES.length || !last || !verdictAt) return null;
	const lastMessage = last === "none" ? null : Number(last);
	if (lastMessage !== null && !Number.isInteger(lastMessage)) return null;
	return { step, lastMessage, verdictAt: verdictAt === "none" ? null : verdictAt };
}

/** "15 minutes", "2 hours". */
export function describeMinutes(minutes: number): string {
	if (minutes < 60) return `${minutes} minutes`;
	const hours = minutes / 60;
	return `${hours} ${hours === 1 ? "hour" : "hours"}`;
}

/** The scheduled check's note: what the thread is waiting on. */
export function waitNote(triageFiled: boolean): string {
	return triageFiled
		? "Waiting on a team verdict on the triage task (a message from the reporter wakes Apron Card sooner)."
		: "Waiting on the reporter in the Discord thread.";
}
