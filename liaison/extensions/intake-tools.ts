// Apron Card's Discord tools (FOG-156). Every tool works only on the task this run was
// woken for: the task id, API URL, key and run id come from the environment Paperclip
// sets for the run, and the model never passes a task, URL or agent.
// - reply and file_triage call the community Discord plugin's own tools
//   (discord_intake_reply, discord_intake_triage) with this task filled in. The plugin
//   checks the caller from the signed-in run and applies the forum's reply mode, kill
//   switch and outbound safety checks.
// - read_triage returns only the triage task's status and the "Public reason:" lines
//   Skillshot or Brendan wrote on it, so internal discussion never reaches the model.
// - wait_for_reply keeps the task open (in review, with a scheduled check) so the
//   plugin can wake Apron Card when the reporter answers and the check wakes it to look
//   at the triage outcome.
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";

const PLUGIN = "paperclip-plugin-discord-community";
const SKILLSHOT_AGENT_ID = "cec42271-2069-49f6-b373-4c074c690a7c";
const BRENDAN_USER_ID = "sj99CRQL82yr8dkNxWfFHC9TefcZe5WK";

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

const TRIAGE_STATUS: Record<string, string> = {
	backlog: "Not reviewed yet",
	todo: "Waiting for the team",
	in_progress: "The team is working on it",
	in_review: "The team is reviewing it",
	blocked: "The team is waiting on something",
	done: "The team has finished with it",
	cancelled: "The team closed it",
};

interface Run {
	taskId: string;
	agentId: string;
	runId: string;
	companyId: string;
	apiUrl: string;
	headers: Record<string, string>;
}

function text(value: string, details: Record<string, unknown> = {}) {
	return { content: [{ type: "text" as const, text: value }], details };
}

/** The run's own task, checked to be assigned to this agent. */
async function ownTask(tool: string): Promise<{ run: Run; issue: Record<string, unknown> }> {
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

/** Calls one of the plugin's tools as this run, on this task. */
async function callPlugin(run: Run, tool: string, parameters: Record<string, unknown>) {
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
	return text(body.result?.content ?? "Done.", { data: body.result?.data ?? null });
}

export default function intakeTools(pi: ExtensionAPI) {
	const z = pi.zod;

	pi.registerTool({
		name: "reply",
		label: "Reply in Discord",
		description: [
			"Post your reply in the Discord thread of your current task, correct or delete one of your own posts there, or set the thread's forum tag. This is the only way anything you write reaches the reporter.",
			"Templates (pass slots, not text): welcome (first reply, no slots); logged (only after file_triage succeeded, no slots); missing_details (slots.fields: 1-3 of surface, browser_os, page_url, app_version, device, steps, expected_actual, when, where, game, screenshot); status (slots.status: triaged, planned, in_progress, or fixed only once the fix is live); duplicate (slots.duplicateOf: the thread or task it duplicates); safety (slots.message: self_harm or threat; never write your own).",
			"Other kinds take text: wont_do and apology with the approved public reason, other for anything else. Text is at most 1800 characters, with no mentions, task IDs or links outside the allowed hosts. The bot adds the AI disclosure line itself.",
			"The result says whether it was posted or held for a person to approve.",
		].join(" "),
		parameters: z
			.object({
				kind: z.enum(REPLY_KINDS).optional().describe("What the reply is. Required for post and correct."),
				text: z.string().optional().describe("Your reply, for kinds without a template"),
				slots: z.record(z.string(), z.unknown()).optional().describe("Template slots, for missing_details, status, duplicate and safety"),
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
		description:
			"File the triage task for the team once the report has what they need. It works once per thread. Write the summary and details in your own words; the bot quotes the reporter's exact messages (the numbers you pick) for the team, and attachments stay in Discord. After it succeeds, reply with kind logged.",
		parameters: z
			.object({
				summary: z.string().min(1).max(120).describe("One line in your own words; becomes the task title"),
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
				quote: z.array(z.number().int().positive()).max(10).optional().describe("Message numbers from read_thread to quote (default [1], the post); community messages only"),
			})
			.strict(),
		async execute(_id, params) {
			const { run } = await ownTask("file_triage");
			return callPlugin(run, "discord_intake_triage", params);
		},
	});

	pi.registerTool({
		name: "read_triage",
		label: "Read triage outcome",
		description:
			"Read where the team's triage task for your current thread stands: its status and every \"Public reason:\" line Skillshot or Brendan wrote. Relay only those. It takes no input.",
		parameters: z.object({}).strict(),
		async execute() {
			const { run } = await ownTask("read_triage");
			const list = await fetch(
				`${run.apiUrl}/api/companies/${run.companyId}/issues?parentIds=${run.taskId}&view=rows`,
				{ headers: run.headers },
			);
			if (!list.ok) throw new Error(`Could not read the triage task (HTTP ${list.status}).`);
			const children = ((await list.json()) as Array<{ id: string; status: string; parentId?: string }>).filter(
				(child) => child.parentId === run.taskId,
			);
			if (children.length === 0) {
				return text("No triage task has been filed for this thread yet.", { filed: false });
			}
			const lines: string[] = [];
			for (const child of children) {
				const res = await fetch(`${run.apiUrl}/api/issues/${child.id}/comments`, { headers: run.headers });
				if (!res.ok) throw new Error(`Could not read the triage task (HTTP ${res.status}).`);
				const comments = (await res.json()) as Array<{ authorType: string; authorId: string | null; body?: string; createdAt: string }>;
				const reasons = comments
					.filter(
						(comment) =>
							(comment.authorType === "agent" && comment.authorId === SKILLSHOT_AGENT_ID) ||
							(comment.authorType === "user" && comment.authorId === BRENDAN_USER_ID),
					)
					.sort((a, b) => a.createdAt.localeCompare(b.createdAt))
					.flatMap((comment) =>
						(comment.body ?? "")
							.split("\n")
							.map((line) => line.replace(/^[\s>*_-]+/, "").replace(/\*\*/g, "").trim())
							.filter((line) => /^public reason:/i.test(line)),
					);
				lines.push(`Status: ${TRIAGE_STATUS[child.status] ?? child.status}`);
				lines.push(reasons.length ? reasons.join("\n") : "No public reason yet.");
			}
			return text(lines.join("\n"), { filed: true });
		},
	});

	pi.registerTool({
		name: "wait_for_reply",
		label: "Wait for an update",
		description:
			"End this run with your task kept open, waiting for the reporter or the team. You're woken when the reporter or a moderator writes in the thread, and the system checks back after the hours you set so you can look at read_triage. Call it last, when the thread isn't finished. Use finish_task instead when it is.",
		parameters: z
			.object({
				hours: z.number().int().min(1).max(168).optional().describe("When to check back if nothing happens first (default 24)"),
			})
			.strict(),
		async execute(_id, params) {
			const { run, issue } = await ownTask("wait_for_reply");
			const hours = params.hours ?? 24;
			const nextCheckAt = new Date(Date.now() + hours * 3600 * 1000).toISOString();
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
							notes: "Waiting for the reporter in Discord or the team's triage outcome.",
						},
					},
				}),
			});
			if (!res.ok) {
				const body = (await res.json().catch(() => ({}))) as { error?: string };
				throw new Error(body.error ?? `Paperclip refused the update (HTTP ${res.status}).`);
			}
			return text(`Waiting. You'll be woken by a new message in the thread, or checked on in ${hours} hours.`, { nextCheckAt });
		},
	});
}
