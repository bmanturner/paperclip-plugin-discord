// Apron Card's Discord tools (FOG-156). Every tool works only on the task this run was
// woken for: the task id, API URL, key and run id come from the environment Paperclip
// sets for the run, and the model never passes a task, URL or agent.
// - reply, file_triage and escalate call the community Discord plugin's own tools
//   (discord_intake_reply, discord_intake_triage, discord_intake_escalate) with this task
//   filled in. The plugin checks the caller from the signed-in run and applies the forum's
//   reply mode, kill switch and outbound safety checks.
// - read_triage returns only the triage task's status and the latest "Verdict:" and
//   "Public reason:" lines Skillshot or Brendan wrote on it, so internal discussion never
//   reaches the model.
// - wait_for_reply keeps the task open (in review, with a scheduled check) so the
//   plugin can wake Apron Card when the reporter answers or the team posts a verdict,
//   and the check wakes it to look at the triage outcome. Checks back off (15 min,
//   45 min, 2 h, 6 h, then every 12 h) and start over when something new happens; the
//   step is kept on the task. It refuses while the thread has messages she hasn't read.
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import {
	describeMinutes,
	lastMessageNo,
	latestVerdictAt,
	nextWait,
	renderTriage,
	triageOutcome,
	waitNote,
} from "./liaison-logic.js";
import { callPlugin, ownTask, readTriageTasks, readWaitState, refuseIfUnread, text, writeWaitState } from "./liaison-run.js";

const REPLY_KINDS = [
	"welcome",
	"logged",
	"missing_details",
	"status",
	"duplicate",
	"wont_do",
	"apology",
	"safety",
	"other",
] as const;

export default function intakeTools(pi: ExtensionAPI) {
	const z = pi.zod;

	pi.registerTool({
		name: "reply",
		label: "Reply in Discord",
		description: [
			"Post your reply in the Discord thread of your current task, correct or delete one of your own posts there, or set the thread's forum tag. This is the only way anything you write reaches the reporter.",
			"missing_details takes text: your own questions, at most 3, for only what the team still needs to act on this report, without restating the problem.",
			"Templates (pass slots, not text): welcome (first reply, no slots); logged (only after file_triage succeeded, no slots); status (slots.status: triaged, planned, in_progress, fix_coming when the fix is done but not released yet, or fixed only once the fix is live; the bot adds the team's public reason itself); duplicate (slots.duplicateOf: the intake task it duplicates, as named in a read_triage verdict or under Possible duplicates on your task); safety (slots.message: self_harm or threat; never write your own).",
			"Other kinds take text: wont_do and apology with the approved public reason, other for anything else. Text is at most 1800 characters, with no mentions, task IDs or links outside the allowed hosts. The bot adds the AI disclosure line itself.",
			"The result says whether it was posted or held for a person to approve, and gives the exact text sent or drafted. Only one reply can wait for approval in a thread at a time.",
		].join(" "),
		parameters: z
			.object({
				kind: z.enum(REPLY_KINDS).optional().describe("What the reply is. Required for post and correct."),
				text: z.string().optional().describe("Your reply: your questions for missing_details, or the text for kinds without a template"),
				slots: z.record(z.string(), z.unknown()).optional().describe("Template slots, for status, duplicate and safety"),
				tag: z.string().optional().describe("Forum tag to set: Triaged, Planned, In progress, Fixed, Won't do or Duplicate. Replaces the thread's previous one."),
				action: z.enum(["post", "correct", "delete"]).optional().describe("post (default) adds a reply; correct replaces one of your posts; delete removes one"),
				message: z.number().int().positive().optional().describe("For correct and delete: the number of your post in the thread from read_thread"),
			})
			.strict(),
		async execute(_id, params) {
			const { run } = await ownTask("reply");
			return callPlugin(run, "discord_intake_reply", params);
		},
	});

	pi.registerTool({
		name: "file_triage",
		label: "File triage task",
		description: [
			"File the triage task for the team once the report has what they need: pass summary (required the first time) and the fields you know, in your own words; the bot quotes the reporter's exact messages (the numbers you pick) for the team, and attachments stay in Discord. After it succeeds, reply with kind logged.",
			"Once the triage task is filed, call it again to pass on a reporter follow-up (new details, or still broken after a fix): quote is then required, the numbers of the new messages from read_thread, and summary is an optional one-line note. The bot adds those messages to the triage task and wakes its owner. A follow-up posts nothing in Discord.",
		].join(" "),
		parameters: z
			.object({
				summary: z
					.string()
					.min(1)
					.max(120)
					.optional()
					.describe("One line in your own words. Required when filing (it becomes the task title); optional for a follow-up"),
				surface: z.enum(["web", "tv_board", "iphone", "android", "unknown"]).optional(),
				severity: z.enum(["blocker", "major", "minor", "cosmetic", "unknown"]).optional().describe("Bugs only: your estimate"),
				details: z
					.object({
						appVersion: z.string().optional(),
						device: z.string().optional(),
						os: z.string().optional(),
						browser: z.string().optional(),
						pageUrl: z.string().optional(),
						steps: z.string().optional(),
						expected: z.string().optional(),
						actual: z.string().optional(),
						frequency: z.string().optional(),
					})
					.strict()
					.optional()
					.describe("Short fields, up to 500 characters each"),
				quote: z
					.array(z.number().int().positive())
					.max(10)
					.optional()
					.describe("Message numbers from read_thread to quote; community messages only. Filing: default [1], the post. Follow-up: required, the new messages"),
			})
			.strict(),
		async execute(_id, params) {
			const { run } = await ownTask("file_triage");
			return callPlugin(run, "discord_intake_triage", params);
		},
	});

	pi.registerTool({
		name: "escalate",
		label: "Escalate to the team",
		description:
			"Hand your current thread to a person: staff get an alert in Discord with your reason, and later messages in the thread no longer wake you. Use it for anything your instructions say to escalate. The reason is for staff: say what kind of matter it is in plain words, without quoting the reporter. It posts nothing in the thread. Afterwards, call finish_task.",
		parameters: z
			.object({
				reason: z.string().min(1).max(500).describe("Why a person needs to take this, in plain words for staff"),
			})
			.strict(),
		async execute(_id, params) {
			const { run } = await ownTask("escalate");
			return callPlugin(run, "discord_intake_escalate", params);
		},
	});

	pi.registerTool({
		name: "read_triage",
		label: "Read triage outcome",
		description:
			"Read where the team's triage task for your current thread stands: its status (for you only), the team's latest Verdict with the reply that relays it, and its \"Public reason:\". Post a status only from a Verdict. It takes no input.",
		parameters: z.object({}).strict(),
		async execute() {
			const { run } = await ownTask("read_triage");
			const { tasks, comments } = await readTriageTasks(run);
			const outcome = triageOutcome(comments);
			return text(renderTriage(tasks, outcome), {
				filed: tasks.length > 0,
				verdict: outcome.verdict,
			});
		},
	});

	pi.registerTool({
		name: "wait_for_reply",
		label: "Wait for an update",
		description:
			"End this run with your task kept open, waiting for the reporter or the team. You're woken when the reporter or a moderator writes in the thread or the team posts a verdict, and the system checks back on its own schedule (15 minutes, 45 minutes, 2 hours, 6 hours, then every 12 hours, starting over when something new happens) so you can look at read_triage. It takes no input. Call it last, when the thread isn't finished. Use finish_task instead when it is. It refuses while the thread has messages you haven't read, or ones edited since you read them.",
		parameters: z.object({}).strict(),
		async execute() {
			const { run, issue } = await ownTask("wait_for_reply");
			const thread = await refuseIfUnread(run, "wait");
			const { tasks, comments } = await readTriageTasks(run);
			const saved = await readWaitState(run);
			const next = nextWait(
				saved.state,
				{ lastMessage: thread.kind === "thread" ? lastMessageNo(thread.body) : null, verdictAt: latestVerdictAt(comments) },
				Date.now(),
			);
			const nextCheckAt = next.nextCheckAt;
			const notes = waitNote(tasks.length > 0);
			const policy = (issue.executionPolicy as Record<string, unknown> | null) ?? {};
			const res = await fetch(`${run.apiUrl}/api/issues/${run.taskId}`, {
				method: "PATCH",
				headers: run.headers,
				body: JSON.stringify({
					status: "in_review",
					executionPolicy: {
						...policy,
						monitor: {
							nextCheckAt,
							kind: "external_service",
							serviceName: "Discord thread",
							notes,
						},
					},
				}),
			});
			if (!res.ok) {
				const body = (await res.json().catch(() => ({}))) as { error?: string };
				throw new Error(body.error ?? `Paperclip refused the update (HTTP ${res.status}).`);
			}
			// Kept after the check is scheduled: a failure here only means the next wait starts over at 15 minutes.
			await writeWaitState(run, next.state, saved.revisionId);
			return text(
				`Waiting. ${notes} You'll be woken by a new message in the thread or a team verdict, or checked on in ${describeMinutes(next.minutes)}.`,
				{ nextCheckAt },
			);
		},
	});
}
