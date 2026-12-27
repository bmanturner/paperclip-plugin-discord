// Apron Card's closing tool (FOG-124): mark the task this run was woken for as done.
// The model passes nothing. The task id, API URL, key and run id come from the
// environment Paperclip sets for the run, so the model cannot point it at any
// other task, URL, file or status. It re-reads the thread first and refuses while a
// message read_thread hasn't shown in this run is waiting, or while the thread can't be read.
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { ownTask, refuseIfUnread, text } from "./liaison-run.js";

export default function finishTask(pi: ExtensionAPI) {
	pi.registerTool({
		name: "finish_task",
		label: "Finish task",
		description:
			"Close your current task when the thread is finished: the final outcome (fixed, won't do or duplicate) is posted, the post was deleted, you escalated it, it isn't a real report (a test post or staff chatter), or the thread is paused for the team. Otherwise call wait_for_reply instead. It refuses while the thread has messages you haven't read, or ones edited since you read them. Call it last, then write your comment as your final message. It takes no input and can only finish the task you were woken for.",
		parameters: pi.zod.object({}).strict(),
		async execute() {
			const { run, issue } = await ownTask("finish_task");
			if (issue.status === "done") return text("The task is already done.", { status: "done" });
			await refuseIfUnread(run, "finish");
			const res = await fetch(`${run.apiUrl}/api/issues/${run.taskId}`, {
				method: "PATCH",
				headers: run.headers,
				body: JSON.stringify({ status: "done" }),
			});
			if (!res.ok) throw new Error(`Paperclip refused the update (HTTP ${res.status}).`);
			return text("Task marked done.", { status: "done" });
		},
	});
}
