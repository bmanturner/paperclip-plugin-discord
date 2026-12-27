// Apron Card's closing tool (FOG-124): mark the task this run was woken for as done.
// The model passes nothing. The task id, API URL, key and run id come from the
// environment Paperclip sets for the run, so the model cannot point it at any
// other task, URL, file or status.
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";

export default function finishTask(pi: ExtensionAPI) {
	pi.registerTool({
		name: "finish_task",
		label: "Finish task",
		description:
			"Close your current task when the thread is finished: the final outcome (fixed, won't do or duplicate) is posted, the post was deleted, or you escalated it to a person. Otherwise call wait_for_reply instead. Call it last, then write your comment as your final message. It takes no input and can only finish the task you were woken for.",
		parameters: pi.zod.object({}).strict(),
		async execute() {
			const env = process.env;
			const taskId = env.PAPERCLIP_TASK_ID ?? "";
			const agentId = env.PAPERCLIP_AGENT_ID ?? "";
			const runId = env.PAPERCLIP_RUN_ID ?? "";
			const apiKey = env.PAPERCLIP_API_KEY ?? "";
			const apiUrl = (env.PAPERCLIP_API_URL ?? "").replace(/\/+$/, "");
			if (!/^[0-9a-f-]{36}$/i.test(taskId) || !agentId || !runId || !apiKey || !/^https?:\/\/[^/\s]+$/.test(apiUrl)) {
				throw new Error("finish_task is unavailable in this run.");
			}
			const headers = {
				Authorization: `Bearer ${apiKey}`,
				"X-Paperclip-Run-Id": runId,
				"Content-Type": "application/json",
			};
			const issueUrl = `${apiUrl}/api/issues/${taskId}`;
			const current = await fetch(issueUrl, { headers });
			if (!current.ok) throw new Error(`Could not read the task (HTTP ${current.status}).`);
			const issue = (await current.json()) as { assigneeAgentId?: string | null; status?: string };
			if (issue.assigneeAgentId !== agentId) throw new Error("This task is not assigned to you.");
			if (issue.status === "done") {
				return { content: [{ type: "text", text: "The task is already done." }], details: { status: "done" } };
			}
			const res = await fetch(issueUrl, { method: "PATCH", headers, body: JSON.stringify({ status: "done" }) });
			if (!res.ok) throw new Error(`Paperclip refused the update (HTTP ${res.status}).`);
			return { content: [{ type: "text", text: "Task marked done." }], details: { status: "done" } };
		},
	});
}
