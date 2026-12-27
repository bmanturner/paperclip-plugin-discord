# Community liaison (Apron Card): tools and instructions

Apron Card is the Paperclip agent (omp_local adapter, omp profile `flippd-community-liaison`) that answers the community Discord forum threads this plugin files as intake tasks. Its tools are omp extensions and its instructions are Paperclip agent instructions, so neither ships in the plugin build. This directory is their source of truth; install them by hand after a merge (below).

## Files

| File | What it is |
|---|---|
| `extensions/read-thread.ts` | Tool `read_thread`: reads the `discord-thread` document on the run's task and remembers each person's message it returned in this run, as shown. A 404 means "not available right now" (wait, never finish); the plugin's deleted-post placeholder means the post is gone (finish). |
| `extensions/intake-tools.ts` | Tools `reply`, `file_triage`, `escalate` (the plugin's `discord_intake_reply`, `discord_intake_triage`, `discord_intake_escalate`, with the run's task filled in), `read_triage` (status, latest `Verdict:` and `Public reason:` from Skillshot or Brendan on the thread's triage tasks) and `wait_for_reply` (no input; checks back after 15 min, 45 min, 2 h, 6 h, then every 12 h, starting over after a new message, reply or verdict; the step is kept in the task's `liaison-wait` document, and the check's note says whether it waits on the reporter or a team verdict). |
| `extensions/finish-task.ts` | Tool `finish_task`: marks the run's task done. |
| `extensions/liaison-run.ts` | Shared by the three files above: the run's own task from the environment (assignee checked), plugin tool calls, reading the thread document, and the read cursor that makes `wait_for_reply` and `finish_task` refuse while a person's new or edited message is unread. |
| `extensions/liaison-logic.ts` | Pure rules (thread headings, unread and edited messages, triage children by `originKind`, comment authors, verdict parsing, the check-back schedule), tested by `liaison-logic.test.ts`. |
| `apron-card/AGENTS.md` | Apron Card's full instructions. |
| `skillshot-community-triage.md` | The "Community triage" section of Skillshot's instructions. |

Every tool works only on the task the run was woken for: the task id, API URL, key and run id come from the environment Paperclip sets for the run, and the model never passes a task, URL or agent.

## Install after merge

Install the plugin build from the same merge first: `escalate` calls `discord_intake_escalate`, and `file_triage` follow-ups, the deleted-post placeholder, the `Verdict:` lines, the public reason in status replies, the `fix_coming` status and the wake on a new verdict all come from it. The community plugin now asks for `issue.comments.read` (approve it on upgrade), and only counts Brendan's verdicts once his Paperclip user ID (`sj99CRQL82yr8dkNxWfFHC9TefcZe5WK`) is in its `intakeTeamUserIds` setting; Skillshot, the forum's owner agent, always counts.

1. Copy the extensions into the omp profile (all five files; the three tool files import the other two):

   ```sh
   cp liaison/extensions/{read-thread,intake-tools,finish-task,liaison-run,liaison-logic}.ts ~/.omp/profiles/flippd-community-liaison/
   ```

   The adapter's `extensions` paths (`finish-task.ts`, `read-thread.ts`, `intake-tools.ts` in that folder) stay the same.

2. In Apron Card's omp_local adapter config in Paperclip, add `escalate` to `tools`:

   ```text
   read_thread,reply,file_triage,read_triage,escalate,wait_for_reply,finish_task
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

- `npx vitest run liaison` runs the logic tests.
- The root `tsconfig.json` covers `src/**` only, so `npm run typecheck` does not see this directory, and `@oh-my-pi/pi-coding-agent` types aren't installed here. To type-check the extensions, point a scratch tsconfig's `paths` at a stub declaring `ExtensionAPI` (`zod` plus `registerTool`).
