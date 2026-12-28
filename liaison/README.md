# Community liaison (Apron Card): tools and instructions

Apron Card is the Paperclip agent (omp_local adapter, omp profile `flippd-community-liaison`) that answers the community Discord forum threads this plugin files as intake tasks. Its tools are omp extensions and its instructions are Paperclip agent instructions, so neither ships in the plugin build. This directory is their source of truth; install them by hand after a merge (below).

## Files

| File | What it is |
|---|---|
| `extensions/read-thread.ts` | Tool `read_thread`: reads the `discord-thread` document on the run's task and remembers each person's message it returned in this run, as shown. A 404 means "not available right now" (wait, never finish); the plugin's deleted-post placeholder means the post is gone (finish). |
| `extensions/intake-tools.ts` | Tools `reply`, `file_triage`, `escalate` (the plugin's `discord_intake_reply`, `discord_intake_triage`, `discord_intake_escalate`, with the run's task filled in), `view_attachment` (the plugin's `discord_intake_view_attachment`; the image is held in memory for the run only), `read_triage` (status, latest `Verdict:` and `Public reason:` from Skillshot or Brendan on the thread's triage tasks, and their latest `Question for reporter:` until a `missing_details` reply in the thread is newer than it) and `wait_for_reply` (no input; keeps the task in review until the plugin wakes Apron Card for a new message, a team verdict or question, or a staff decision on a draft. Its one scheduled check, 7 days out, only catches a missed wake: Paperclip needs a scheduled check to count an in-review task as waiting rather than stalled. The check's note says whether it waits on the reporter or a team verdict). |
| `extensions/finish-task.ts` | Tool `finish_task`: marks the run's task done. |
| `extensions/liaison-run.ts` | Shared by the three files above: the run's own task from the environment (assignee checked), plugin tool calls, reading the thread document, the read cursor that makes `wait_for_reply` and `finish_task` refuse while a person's new or edited message is unread, and the images view_attachment holds for the run. |
| `extensions/attachment-image.ts` | Used by `view_attachment`: checks the plugin's CDN link and the file's type and size, downloads the image, and adds it to the model request through omp's `context` hook, so the bytes never reach a tool result, omp's output or Paperclip's run log. Tested by `attachment-image.test.ts`. |
| `extensions/liaison-logic.ts` | Pure rules (thread headings, unread and edited messages, triage children by `originKind`, comment authors, verdict and team-question parsing, the check-back schedule), tested by `liaison-logic.test.ts`. |
| `extensions/read-code.ts` | Tools `search_code` and `read_code`: read-only access to Flippd's committed code at `origin/main` of `~/Code/Flippd/flippd-app` (override with `FLIPPD_CODE_REPO` and `FLIPPD_CODE_REF` in the adapter's env). They read through git at that ref, never the working tree, and take only a pattern or a repo-relative path. Only source code is readable: files with a code extension (`ts`, `tsx`, `js`, `css`, `md`, `swift`, `yml` and the like) outside any dot-folder. The repo also commits settings and key files (`.env.production`, `.npmrc`, `google-services.json`) and production data dumps (`*.jsonl`, JSON under `scripts/`, `.planning/`), so search never opens anything else, `read_code` refuses it and folder listings leave it out. Search streams git's output and stops git at 1,000 matches. Every result names the commit it came from. Tested by `read-code.test.ts`. |
| `apron-card/AGENTS.md` | Apron Card's full instructions. |
| `skillshot-community-triage.md` | The "Community triage" section of Skillshot's instructions. |

Every tool works only on the task the run was woken for: the task id, API URL, key and run id come from the environment Paperclip sets for the run, and the model never passes a task, URL or agent.

## Questions to the reporter

Apron Card can read the code but not the data, so it files triage as soon as a report says what went wrong and doesn't collect a checklist first. The plugin enforces the question budget on `discord_intake_reply`:

- Before a triage task is filed, one `missing_details` reply per thread (for a post that doesn't say what went wrong). A second is refused with "call file_triage".
- After that, `missing_details` only relays the team: Skillshot or Brendan writes a line `Question for reporter: <text>` on the triage task, the comment wakes Apron Card, `read_triage` shows the question, and Apron Card asks it in its own words. A question is refused unless such a comment is newer than the thread's last `missing_details`. A question a person approved counts from when it was drafted (the thread document's heading shows `drafted <time>`), so a team question written while it waited is still asked.
- A `missing_details` correction may only reword the newest question before anyone has replied to it; any other is refused, so editing an old post can't open another round.

Only comments from the forum's owner agent (Skillshot) and the users in `intakeTeamUserIds` count, the same rule as verdicts.

## Install after merge

Install the plugin build from the same merge first: `escalate` calls `discord_intake_escalate`, and `file_triage` follow-ups, the deleted-post placeholder, the `Verdict:` lines, the public reason in status replies, the `fix_coming` status, the wake on a new verdict or team question, and the question budget on `missing_details` all come from it. The community plugin now asks for `issue.comments.read` (approve it on upgrade), and only counts Brendan's verdicts once his Paperclip user ID (`sj99CRQL82yr8dkNxWfFHC9TefcZe5WK`) is in its `intakeTeamUserIds` setting; Skillshot, the forum's owner agent, always counts.

1. Copy the extensions into the omp profile (all seven files; the four tool files import the other three):

   ```sh
   cp liaison/extensions/{read-thread,intake-tools,finish-task,read-code,liaison-run,liaison-logic,attachment-image}.ts ~/.omp/profiles/flippd-community-liaison/
   ```

2. In Apron Card's omp_local adapter config in Paperclip, the `extensions` paths are `finish-task.ts`, `read-thread.ts`, `intake-tools.ts` and `read-code.ts` in that folder, and `tools` is (also in the comment at the top of `~/.omp/profiles/flippd-community-liaison/agent/config.yml`):

   ```text
   read_thread,reply,file_triage,read_triage,escalate,view_attachment,search_code,read_code,wait_for_reply,finish_task
   ```

3. Replace Apron Card's instructions:

   ```sh
   cp liaison/apron-card/AGENTS.md /Users/needz/.paperclip/instances/default/companies/5dc9dce0-8c69-4880-9e6f-d9c91b5416a3/agents/aecca6f1-7a57-46fe-b7e4-43a2ca63b7ad/instructions/AGENTS.md
   ```

4. Replace the "Community triage" section of Skillshot's instructions with `skillshot-community-triage.md`. It is the last section of that file, so everything from its `Community triage` heading line to the end is replaced:

   ```sh
   F=/Users/needz/.paperclip/instances/default/companies/5dc9dce0-8c69-4880-9e6f-d9c91b5416a3/agents/cec42271-2069-49f6-b373-4c074c690a7c/instructions/AGENTS.md
   { sed '/^Community triage$/,$d' "$F"; cat liaison/skillshot-community-triage.md; } > "$F.new" && mv "$F.new" "$F"
   ```

   If a section has been added after it since, replace only the section's lines by hand.

The next run of each agent picks up the change; nothing needs a restart.

## Checks

- `npx vitest run liaison` runs the logic tests and `attachment-image.test.ts`.
- The root `tsconfig.json` covers `src/**` only, so `npm run typecheck` does not see this directory, and `@oh-my-pi/pi-coding-agent` types aren't installed here. To type-check the extensions, point a scratch tsconfig's `paths` at a stub declaring `ExtensionAPI` (`zod`, `registerTool`, and `on` for the `context` and `message_end` events).
