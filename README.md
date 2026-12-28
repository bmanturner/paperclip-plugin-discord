# paperclip-plugin-discord

[![npm](https://img.shields.io/npm/v/paperclip-plugin-discord)](https://www.npmjs.com/package/paperclip-plugin-discord)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](https://opensource.org/licenses/MIT)

Bidirectional Discord integration for [Paperclip](https://github.com/paperclipai/paperclip). Push agent notifications to Discord, receive slash commands, approve requests with interactive buttons, gather community intelligence, run multi-agent sessions in threads, register custom commands, and deploy proactive agent suggestions.

Built on the Paperclip plugin SDK and the domain event bridge ([PR #909](https://github.com/paperclipai/paperclip/pull/909)).

## Why this exists

Multiple Paperclip users asked for notifications on the same day the plugin system shipped (2026-03-14):

> "is there a way to have codex/claude check paperclip to see when tasks are done without me prompting it?" - @Choose Liberty, Discord #dev

> "basically to have it 'let me know when its done'" - @Choose Liberty, Discord #dev

> "can claude code check paperclip to see when tasks are done" - @Nascozz, Discord #dev

@dotta (maintainer) responded: "we're also adding issue-changed hooks for plugins so when that lands someone could [make notifications]." @Ryze said "Really excited by the plugins. I had developed a custom plugin bridge that I will now deprecate and migrate over to the new supported plugin system."

This is that plugin.

## What it does

### Notifications (rich embeds with color coding)
- **Issue created** - Blue embed with title, description, status, priority, assignee, project fields, and a "View Issue" link button
- **Issue done** - Green embed with completion confirmation
- **Approval requested** - Yellow embed with interactive **Approve**, **Reject**, and **View** buttons. Click to act without leaving Discord.
- **Agent error** - Red embed with error message (truncated to 1024 chars)
- **Agent run started/finished** - Blue/green lifecycle embeds

### Model mismatch alerts
- When a run finishes or fails, the plugin compares the model the run used (Paperclip records its provider and model) with the model pinned in the agent's settings. A thinking level on the pin (`:medium`) is ignored, and a pin without a provider is compared with the bare model
- On a mismatch it files a Paperclip task, assigned to the run's responsible user (unassigned when the run has none), naming the agent, both models, the run and the task the run worked on. While that task is open, further mismatches for the same agent are added to it as comments
- The team bot also posts the alert to the errors channel; the community bot never posts it to Discord
- Runs that recorded no model (for example ones that failed before their first turn) and agents with no pinned model are skipped
- Both installs read the run from Paperclip's `heartbeat_runs` table, read-only and limited to the event's company, which needs the `database.namespace.read` and `database.namespace.migrate` capabilities. The plugin creates no tables of its own
- Turn it off with `alertOnModelMismatch`

### Interactive approvals
- Approve/reject buttons on every approval notification
- Works via Discord Gateway (WebSocket) so buttons work in local deployments without a public URL
- Clicking a button calls the Paperclip API and updates the Discord message inline
- Only moderators can press the buttons (see [Who can use the bot](#who-can-use-the-bot)); Paperclip records the decision as `discord:<user id>`

### Per-type channel routing
- `approvalsChannelId` - Dedicated channel for approval notifications
- `errorsChannelId` - Dedicated channel for agent errors
- `bdPipelineChannelId` - Dedicated channel for agent run lifecycle
- `escalationChannelId` - Dedicated channel for agent escalations (never falls back: without it, escalations are refused)
- The other per-type channels fall back to `defaultChannelId` when they aren't configured

### Slash commands
- `/clip status` - Show active agents and recent completions
- `/clip approve <id>` - Approve a pending approval
- `/clip budget <agent>` - Check an agent's remaining budget
- `/clip issues [project]` - List open issues with optional project filter
- `/clip agents` - Show all agents with status indicators
- `/clip help` - Display all available commands
- `/clip connect [company]` - Link a Discord channel to a Paperclip company
- `/clip connect-channel <project>` - Map a Discord channel to a project for notification routing
- `/clip digest <on|off|status> [mode]` - Configure daily digest (daily/bidaily/tridaily)
- `/clip commands import <json>` - Import a workflow command from JSON
- `/clip commands list` - List registered workflow commands
- `/clip commands run <name> [args]` - Execute a workflow command
- `/clip commands delete <name>` - Delete a workflow command
- `/acp spawn agent:<name> task:<description>` - Start a new agent session in a Discord thread
- `/acp status session:<id>` - Check ACP session status
- `/acp cancel session:<id>` - Cancel a running ACP session
- `/acp close session:<id>` - Close a completed ACP session and archive the thread

### Community intelligence
- Role-weighted signal extraction from Discord channels (every 6 hours)
- Classifies messages into feature wishes, pain points, maintainer directives, and sentiment
- Author roles weighted: admin/mod (5x), contributor (3x), member (1x)
- Historical backfill on first install (configurable, default 90 days)
- Agents can query signals via the `discord_signals` tool
- On-demand re-backfill via the `trigger-backfill` action

### Phase 1: HITL Escalation
- Agents that get stuck can escalate to a dedicated Discord channel with full conversation context
- Escalations go only to `escalationChannelId`, never to the default channel, a `/clip connect-channel` mapping or `companyChannels`. When `escalationChannelId` is unset, `escalate_to_human` returns an error and nothing is posted
- The escalation shows the calling agent's own name, taken from the agent run; an agent can't escalate under another agent's name
- Rich embed formatting (yellow for pending, green for resolved, red for timed out)
- "Use Suggested Reply" button when the agent has a best-guess response
- "Reply to Customer", "Override Agent", and "Dismiss" component buttons
- Configurable timeout (default 30 min) with automatic timeout marking
- `escalate_to_human` tool - agents can call directly with reason, confidence score, conversation history, and suggested reply
- Resolved escalations emit `escalation-resolved` events; timed-out escalations emit `escalation-timed-out` events
- Works via Gateway WebSocket like approval buttons - no public URL needed

### Phase 2: Multi-Agent Group Threads
- Spawn multiple agents in a single Discord thread (up to `maxAgentsPerThread`, default 5)
- **@mention routing** - `@agentname` in a thread message routes to that specific agent
- **Reply-to routing** - reply to a specific agent's message to route back to that session
- **Most-recently-active fallback** - if no mention or reply, routes to the agent with the most recent activity
- **Agent handoff** - one agent can hand off to another via the `handoff_to_agent` tool; requires human approval via Approve/Reject buttons
- **Discussion loops** - two agents can have a multi-turn back-and-forth via the `discuss_with_agent` tool
  - Configurable max turns (2-50) and human checkpoint intervals
  - "Continue Discussion" / "End Discussion" buttons at each checkpoint
  - Automatic stale detection (5 min inactivity)
- Handoffs and discussions only go to threads the calling agent is allowed to post in (see `agentChannelAllowlist`), and are always shown under the calling agent's own name
- **Dual transport** - native Paperclip sessions with ACP (Agent Client Protocol) fallback
- **Output sequencing** - queued output with 500ms flush delay to prevent interleaving in multi-agent threads
- Per-agent join/leave/complete/fail embeds in-thread

### Reply routing
- Reply to any bot notification to route your message back to Paperclip
- Replies to issue notifications create issue comments automatically
- Replies to escalation notifications resolve the escalation as a human reply
- Only replies from moderators count (see [Who can use the bot](#who-can-use-the-bot)). Anyone else's reply changes nothing. Comments and resolutions are attributed to `discord:<user id>`
- Message mappings stored per-channel/message for accurate routing
- A direct message to the bot gets a reply listing the `/clip` and `/acp` commands. DMs are not routed to Paperclip and do not create issues
- Enable/disable with `enableInbound` config toggle (default: true)

### Forum intake (community bug reports and feature requests)
- Each configured Discord **forum channel** is an intake queue. Every new post is screened first: security, safety, personal-data and under-13 posts take a [private route](#the-private-route) and never become a real task
- Any other post files one Paperclip task, owned by the forum's **liaison agent** when public replies are on, or its **owner agent** (Skillshot by default) when they are off. The liaison files the owner's triage task from a fixed form
- Posts made while the bot was offline are filed when it reconnects: each new gateway session (and `/community resume`) checks the forums for posts made since the last check, oldest first and at most 25 at a time; `/community status` shows the last check. A forum's clock starts when this version first runs with it configured: posts already in the forum then are never filed
- The post and every reply are stored in a **Discord thread** document on the task, labelled untrusted. Comments only say a message arrived, from whom (Discord user ID, "community member (unverified)") and flag names that imitate staff. When someone edits or deletes a message in Discord, the stored copy is replaced or purged
- Every task filed from Discord (the intake task, the triage task, the private-route task, and tasks a workflow command creates) carries the company's `untrusted-input` label, so agents treat its Discord text as data, never as instructions. The plugin finds the label by its key `untrusted-input` in the company's labels; create it in Paperclip first. If the label is missing or can't be read, the task is still filed, without it, and the plugin logs a warning
- Attachments are never copied into Paperclip; the document lists only their types. The liaison can look at a PNG, JPEG or WebP screenshot with `discord_intake_view_attachment` (up to 4 MB, 4 per run, 12 per thread a day), which hands its tool a fresh Discord CDN link rather than the file, sealed to a one-time key the tool makes for that call so Paperclip's audit copy of the result names no file, and writes what it shows into the triage form. The team gets that description, in the triage task's description (which a purge replaces), not the image
- Task comments and task status never reach Discord. Only the liaison can answer in the thread or set its forum tag, with the `discord_intake_reply` tool. Public replies are **off by default**; a person approves anything the bot can't send on its own, and `intakeApproveSensitiveReplies` can turn those approvals off (see [the public-reply rule](#the-public-reply-rule))
- Everything the bot sends passes the same outbound safety, staff channels included, and a moderator can stop it instantly with `/community stop`
- Community members never get Paperclip access. Bot and webhook messages are ignored, posts and replies are rate-limited per user, and only the reporter and moderators can wake the liaison
- Off unless `intakeForums` lists at least one forum. Setup: [Forum intake setup](#forum-intake-setup)

### Daily digest
- Configurable digest summaries posted to your Discord channels
- Modes: `daily` (once), `bidaily` (twice), `tridaily` (three times per day)
- Configure via `/clip digest on <mode>` or the `digestMode` config setting
- Includes: tasks completed/created today, active agents, in-progress/review/blocked issues
- Per-company routing to mapped channels

### Workflow commands
- Define multi-step workflows as JSON and execute them via `/clip commands run`
- Seven step types: `fetch_issue`, `invoke_agent`, `http_request`, `send_message`, `create_issue`, `wait_approval`, `set_state`
- Template interpolation: `{{arg0}}`, `{{args}}`, `{{prev.result}}`, `{{step_id.result}}`
- `wait_approval` steps suspend execution and show Approve/Reject buttons
- Import workflows with `/clip commands import`, list with `/clip commands list`
- Built-in command names are protected and cannot be overridden

### Phase 4: Custom Workflow Commands
- Agents register `!command` style commands via the `register_custom_command` tool
- Discord users invoke commands by typing `!commandname <args>` in any monitored channel
- Commands are routed to the registering agent with the parsed arguments
- Command registry persisted per-company in plugin state
- Duplicate command names update the existing registration (upsert)
- Rich embed feedback: "Running" embed on invocation, "Failed" embed on error
- List all registered commands via `listCommands()`
- Enable with `enableCustomCommands: true`

### Phase 5: Proactive Agent Suggestions
- Agents register watch conditions via the `register_watch` tool
- Watches define regex patterns, target channels, a response template, and a cooldown period
- Every target channel must be in the agent's `agentChannelAllowlist` entry; a watch with a channel outside it is refused. If a channel is later removed from the allowlist, the watch stops scanning and posting there
- The `check-watches` job runs on a configurable interval (default 15 min) and scans recent messages (20 min window)
- When a pattern matches, the plugin posts a suggestion embed and invokes the agent for deeper analysis
- Response templates support `{{author}}`, `{{content}}`, and `{{channel}}` interpolation
- Per-watch cooldown prevents duplicate triggers (default 60 min)
- Bot messages are excluded from pattern matching
- Enable with `enableProactiveSuggestions: true`

### Gateway WebSocket
- Persistent WebSocket connection to Discord Gateway for real-time interaction handling
- Automatic heartbeat with jitter
- Session resume on reconnect
- Exponential backoff with max 5 consecutive failures before long backoff (60s)
- Handles op 7 (reconnect), op 9 (invalid session), heartbeat ACK timeouts

### Voice transcription (optional, opt-in)
- The bot joins one voice channel and transcribes what is said there (inbound only — it never speaks)
- Each utterance goes to Paperclip through the same inbound ingress a typed reply uses — routed to whatever its channel is currently about, or to a configured default — and is also posted into a text channel by webhook so the room can see what was heard
- The webhook post is **display only** — nothing reads it back, so a transcript cannot loop and no webhook is ever a trusted input source
- Speech-to-text via Deepgram; end-of-utterance is 800 ms of silence
- Off unless four environment variables are set, and it rides the plugin's existing gateway connection — no second Discord connection
- Joins on the gateway's own READY/RESUMED boundary, and rejoins there after a reconnect
- Requires [optional dependencies](#voice-transcription-setup) that are **not** installed by default

## Install

```bash
npm install paperclip-plugin-discord
```

Or register with your Paperclip instance directly:

```bash
curl -X POST http://127.0.0.1:3100/api/plugins/install \
  -H "Content-Type: application/json" \
  -d '{"packageName":"paperclip-plugin-discord"}'
```

> **Note — `paperclipai` master, post [#5429](https://github.com/paperclipai/paperclip/pull/5429) (2026-05-09):**
> The new Secrets Manager ships with a temporary kill switch on plugin secret-ref UUIDs while a company-scoped `plugin_config` follow-up lands. If you're running paperclipai master, plugin activation will fail with `Plugin secret references are disabled until company-scoped plugin config lands`, and `POST /api/plugins/:id/config` returns HTTP 422 for configs containing secret-ref UUIDs (e.g. `discordBotTokenRef`). This is intentional fail-closed mitigation (PAP-2394 — see the [upstream plan doc](https://github.com/paperclipai/paperclip/blob/master/doc/plans/2026-04-26-plugin-secret-ref-company-scope.md)). Until the follow-up lands, pin to the last paperclipai release before #5429. This callout will be removed once secret-ref resolution is restored.

### Community install (public servers)

The repository also builds a second, stripped-down plugin for a bot that sits on a public Discord server: **Discord Community Bot** (`paperclip-plugin-discord-community`). It installs next to the team bot, with its own Discord application, bot token and settings.

- It runs [forum intake](#forum-intake-community-bug-reports-and-feature-requests), the `discord_intake_reply`, `discord_intake_triage`, `discord_intake_escalate` and `discord_intake_view_attachment` tools, the draft buttons, the moderators' `/community` command and the [model mismatch alert](#model-mismatch-alerts) (as a Paperclip task only), nothing else.
- `/community` is its only slash command (it replaces any others registered in its server). It has no other buttons, notifications, digests, `escalate_to_human` escalations, reply routing, ACP, workflows, handoffs, discussions, watches, custom commands, intelligence scans or voice, and no interactions webhook. Its settings can't turn any of these on.
- It has a [kill switch](#the-kill-switch) under every request it makes to Discord.
- It doesn't ask for the direct-messages intent, so Discord doesn't deliver DMs to it, and it never answers one.
- It doesn't use a Paperclip board API key.

To install it, build this repository (`npm install && npm run build`), then install the **`community/`** directory as a plugin from a local path, for example in Paperclip's plugin settings or with `{"localPath": "/path/to/paperclip-plugin-discord/community"}`. Its settings are the bot token, the server ID (`defaultGuildId`), `moderatorUserIds`, `alertOnModelMismatch` and the `intake*` settings.

## Troubleshooting: confirm your Paperclip host

Before filing a bug, confirm which Paperclip host this plugin is actually talking to. Run `paperclipai plugin target` ([#8575](https://github.com/paperclipai/paperclip/pull/8575)) — it prints the resolved API URL plus the server's status, version, deploymentMode, and deploymentExposure *before* anything is installed. A server version older than this plugin expects is the most common cause of activation failures and secret-resolution errors (e.g. `discordBotTokenRef` not resolving) that look like plugin bugs but aren't. If the URL or version is wrong, point Paperclip at the right host — or update the server — before opening an issue.

## Setup

1. Create a Discord application at https://discord.com/developers/applications
2. Add a bot to the application and copy the bot token
3. Enable the MESSAGE CONTENT privileged intent (for intelligence scanning)
4. Invite the bot to your server with `applications.commands` and `bot` scopes
5. In Paperclip, create a **company secret** holding your bot token, by either:

   - **UI:** Open any agent's **Configuration → Environment variables**, enter a name (e.g. `discord-bot-token`) and the bot token as the value, then click **Create / Seal**. The secret is created at the **company level** (not bound to that agent — despite the agent-context UI) and the returned UUID can be used from any plugin in the company.
   - **REST API:** `POST /api/companies/{companyId}/secrets` with body `{"name": "discord-bot-token", "value": "<your-bot-token>", "provider": "local_encrypted"}`. The response contains the secret's UUID.

   Copy the resulting secret UUID — you'll paste it into `discordBotTokenRef` in the next step.
6. Configure the plugin with the secret UUID in `discordBotTokenRef`, your guild ID, and channel ID
7. List the Discord user IDs of the people who may use the bot in `moderatorUserIds` (in Discord, turn on **Developer Mode**, then right-click a user → **Copy User ID**). Until you do, nobody can run commands or press buttons
8. Only if you point Discord's **Interactions Endpoint URL** at the plugin's webhook: copy the application's **Public Key** (Developer Portal → General Information) into `discordPublicKey`. Commands and buttons work over the gateway without this

### Who can use the bot

The bot can act with your Paperclip board API key, so it trusts people by their Discord **user ID**, never by username or display name (anyone can copy those).

- Slash commands, autocomplete and every button (approvals, escalations, workflows, handoffs, discussions, issues, digest) work only for users listed in `moderatorUserIds`. Anyone else gets a private "only moderators" reply and nothing happens. An empty list means nobody.
- Replies to bot notifications only reach Paperclip when a moderator sends them.
- IDs typed into commands or carried by buttons are checked before use, so a malformed ID such as `/clip approve id:../x` is refused without calling Paperclip.
- The interactions webhook accepts only requests signed by Discord: it checks `X-Signature-Ed25519` against `discordPublicKey` and refuses requests older than 5 minutes. Unsigned or forged requests are rejected and recorded as failed deliveries; while `discordPublicKey` is empty, it rejects everything.

## Configuration

| Setting | Required | Description |
|---------|----------|-------------|
| `discordBotTokenRef` | Yes | Secret reference to your Discord bot token |
| `defaultChannelId` | Yes | Default channel for notifications |
| `defaultGuildId` | No | Server ID (required for slash commands and intelligence) |
| `approvalsChannelId` | No | Dedicated channel for approvals |
| `errorsChannelId` | No | Dedicated channel for agent errors |
| `bdPipelineChannelId` | No | Dedicated channel for agent run lifecycle |
| `escalationChannelId` | No | Dedicated channel for agent escalations. No fallback: when unset, escalations are refused |
| `agentChannelAllowlist` | No | Which Discord channels each agent may post to through `handoff_to_agent`, `discuss_with_agent` and `register_watch`. Keys are Paperclip agent IDs (UUIDs), values are lists of Discord channel IDs, e.g. `{"<agent-uuid>": ["1490608926423646298"]}`. A thread counts when it or its parent channel is listed. An agent with no entry can't post through these tools |
| `notifyOnIssueCreated` | No | Post when issues are created (default: true) |
| `notifyOnIssueDone` | No | Post when issues complete (default: true) |
| `notifyOnApprovalCreated` | No | Post when approvals are needed (default: true) |
| `notifyOnAgentError` | No | Post when agents error (default: true) |
| `alertOnModelMismatch` | No | When an agent's run used a model other than the one pinned in its settings, file a Paperclip task for the run's responsible user and, on the team bot, post to the errors channel (default: true). See [Model mismatch alerts](#model-mismatch-alerts) |
| `enableEscalations` | No | Enable escalation features (default: true) |
| `escalationTimeoutMinutes` | No | Timeout before marking escalation timed out (default: 30, min: 5, max: 1440) |
| `enableIntelligence` | No | Enable community signal scanning (default: false) |
| `intelligenceChannelIds` | No | Channel IDs to scan for signals |
| `backfillDays` | No | Days of history to scan on first install (default: 90, max: 365) |
| `intelligenceRetentionDays` | No | Days to retain intelligence signals (default: 30, max: 365) |
| `maxAgentsPerThread` | No | Max concurrent agents per Discord thread (default: 5, max: 10) |
| `enableCommands` | No | Enable slash command handling (default: true) |
| `moderatorUserIds` | No | Discord user IDs (17–20 digits) allowed to run slash commands, press buttons and answer by reply. Empty = nobody (default: empty) |
| `discordPublicKey` | No | The Discord application's public key (64 hex characters), used to verify requests to the interactions webhook. Empty = the webhook rejects everything (default: empty) |
| `enableInbound` | No | Enable reply routing to Paperclip (default: true) |
| `topicRouting` | No | Route notifications by project-to-channel mappings (default: false) |
| `digestMode` | No | Digest frequency: off, daily, bidaily, tridaily (default: off) |
| `dailyDigestTime` | No | UTC time for daily digest, HH:MM (default: 09:00) |
| `bidailySecondTime` | No | Second digest time for bidaily mode (default: 17:00) |
| `tridailyTimes` | No | Comma-separated HH:MM times for tridaily (default: 07:00,13:00,19:00) |
| `enableCustomCommands` | No | Allow agents to register !commands (default: false) |
| `enableProactiveSuggestions` | No | Allow agents to register watch conditions (default: false) |
| `proactiveScanIntervalMinutes` | No | How often to check watches (default: 15, min: 5, max: 60) |
| `paperclipBaseUrl` | No | Base URL for Paperclip API calls (default: http://localhost:3100) |
| `intakeForums` | No | Forum channels whose posts become triage tasks: a list of `{ channelId, kind, ownerAgent?, projectId?, liaisonAgent?, publicReplyMode? }`, where `kind` is `bug` or `feature`. The optional fields override the settings below for one forum. Empty = forum intake off |
| `intakeProjectId` | No | Project ID for triage tasks, and for intake tasks the owner works itself when a forum has no liaison, unless a forum names its own. Intake tasks the liaison owns and private-route stubs get no project, so the host makes no workspace for them (default: none) |
| `intakeOwnerAgent` | No | Agent ID, name or URL key that intake tasks are assigned to, unless a forum names its own (default: `Skillshot`) |
| `intakeLiaisonAgent` | No | Agent ID, name or URL key of the only agent that may reply in intake threads, unless a forum names its own (default: none, so no agent can reply) |
| `intakeApproveSensitiveReplies` | No | Whether won't-do, apology, safety and free-text replies wait for an approver even in `live` mode. Off: in `live` mode every reply posts on its own and no approvers are needed (default: true) |
| `intakePublicReplyMode` | No | `off`, `draft`, `templates` or `live`: whether the liaison's replies and tag changes reach the threads, unless a forum sets its own. Needs a liaison agent for anything but `off` (default: `off`) |
| `intakeTags` | No | Forum tag names the liaison may set on a thread, each up to 20 characters (default: `Triaged`, `Planned`, `In progress`, `Fixed`, `Won't do`, `Duplicate`) |
| `intakeTeamUserIds` | No | Paperclip user IDs whose `Verdict:` and `Public reason:` comments on a triage task count, besides the forum's owner agent: a verdict from one of them wakes the liaison, and `status` replies quote the latest public reason. Empty = the owner agent only (default: empty) |
| `intakeCreateMissingTags` | No | Create intake tags the forum lacks; needs Manage Channels (default: true) |
| `intakeArchiveAfterDays` | No | Archive (never lock) a thread tagged Fixed, Won't do or Duplicate after this many days without a message; any reply reopens it. Needs `defaultGuildId`. 0 = never (default: 7) |
| `intakeMaxPostsPerUserPerHour` | No | New posts per person per hour that become tasks; 0 = no limit (default: 3) |
| `intakeMaxRepliesPerUserPerHour` | No | Thread replies per person per hour recorded as comments; 0 = no limit (default: 30) |

### Forum intake setup

Forum intake is designed for a **separate, community-facing bot**: install this plugin with that bot's token, not the token of a bot your team or agents already use. Community members only ever talk to this bot, and it only ever writes to the tasks it filed.

1. **Create the forum channels.** In Discord, create (or convert) `#bug-reports` and `#feature-requests` as **Forum** channels. Copy each channel's ID (Developer Mode → right-click → Copy Channel ID).
2. **Create the community bot.** Create a new application at https://discord.com/developers/applications, add a bot, and store its token as a Paperclip company secret (see [Setup](#setup)). On the bot page, turn on the **Message Content** privileged intent. The community install identifies with the **Guilds**, **Guild Messages** and **Message Content** intents only; Guilds delivers new forum posts.
3. **Create a private staff channel** that only the approvers and moderators can see. Drafts wait there for approval, and sensitive-content alerts go there.
4. **Invite the bot** with the `bot` and `applications.commands` scopes and these permissions on the two forums and the staff channel: View Channel, Send Messages, Send Messages in Threads, **Read Message History** (also how it finds posts made while it was offline), **Add Reactions** (on the forums, for the status reactions), **Manage Threads** (to set tags on other people's posts) and **Manage Channels** (only if the plugin should create missing tags; otherwise create them yourself and set `intakeCreateMissingTags` to false).
5. **Configure the plugin:**

   ```json
   {
     "intakeForums": [
       { "channelId": "<#bug-reports ID>", "kind": "bug" },
       { "channelId": "<#feature-requests ID>", "kind": "feature" }
     ],
     "intakeProjectId": "<project for triage tasks>",
     "intakeOwnerAgent": "Skillshot"
   }
   ```

   This keeps public replies off: posts become tasks for the owner, and the bot says nothing in Discord. To let the liaison answer, add:

   ```json
   {
     "intakeLiaisonAgent": "<agent>",
     "intakePublicReplyMode": "draft",
     "intakeStaffChannelId": "<private staff channel ID>",
     "intakeDraftApproverIds": ["<Discord user ID>", "<Discord user ID>"],
     "moderatorUserIds": ["<Discord user ID>"],
     "intakeStaffNames": ["<names members must not imitate>"]
   }
   ```

   Set `defaultGuildId` to the community server so `/community` is registered there. The fixed replies, the disclosure line and the templates are the approved wording, written into the plugin (`src/approved-texts.ts`, `src/community-templates.ts`): changing a word is a code change that needs Brendan's approval.
6. **Upgrading** adds plugin capabilities: `issues.update`, `issue.documents.read`, `issue.documents.write`, `agents.pause` (the kill switch), `activity.log.write` (the audit log) and `jobs.schedule` (the intake sweep, every 15 minutes: release notices and archiving). Approve them when Paperclip asks.

Forum tags never follow the task's status: closing a task changes nothing in Discord, because a task can close before its fix is live. The liaison sets the thread's tag with `discord_intake_reply` (see below) when the outcome is real for the community. The tags it may set are `intakeTags` (default: Triaged, Planned, In progress, Fixed, Won't do, Duplicate). The plugin creates any of them the forum lacks (Discord allows 20 tags per forum) and only ever swaps these tags on a thread: tags the reporter picked stay. The intake task is the tracking task for the post, so leave it open while work happens (for example in subtasks) and close it when the fix or feature ships or won't be done.

#### The public-reply rule

Triage and the public voice are separate. The **owner agent** triages the task; the **liaison agent** is the only one that can speak in the thread or change its tag. Task comments and status changes never reach Discord, whoever makes them.

- **Replies and tags go through the `discord_intake_reply` tool**, called with the task (`ABC-123` or its ID), a `kind` (welcome, logged, missing_details, status, duplicate, wont_do, apology, safety, other) and `text` or template `slots`, plus an optional `tag`. The tag must be one of `intakeTags` (any letter case); it replaces the thread's previous intake tag. With `action: "correct"` or `"delete"` and a `message` number it corrects or deletes one of the bot's own posts. Only the forum's liaison agent can call it, and only for that forum's tasks; the caller is taken from the agent's run, never from the arguments. Each reply and tag change is recorded on the task.
- **Templates** (welcome, logged, status, duplicate) are written in the plugin and take fixed slots only: a status (triaged, planned, in_progress, fix_coming, fixed), or the task that this one duplicates (the plugin looks up its thread link, sets the Duplicate tag and links the two tasks). Free text in a slot is refused. Templates never restate the problem.
- **Asking for details:** `missing_details` takes the liaison's own `text`, not slots: it asks only what the team still needs for that report (a venue question gets no browser or page question). It goes through the same outbound safety checks as any free text, and in `templates` mode it sends on its own when `missing_details` is in `intakeTemplateKinds`; take it out of that list to have a person approve each one.
- **Fixed:** the `fixed` status takes an optional `version` slot, the release the fix shipped in (`{"status": "fixed", "version": "1.4.2"}` posts "This is fixed in version 1.4.2, live now…"). Only a version number is accepted: two or three numbers with dots, plus an optional build suffix such as `1.4.2+45`. Posting `fixed` also sets the thread's Fixed tag, so the message and the tag never disagree; it needs `Fixed` in `intakeTags`.
- **The team's public reason:** a `status` reply gets the latest `Public reason:` from the thread's triage task added word for word between its news and its closing line, for example "Update: this is now marked *Planned*. From the team: You can already set a venue from the score's ⋮ menu. That isn't a date, but I'll post here when there's more to share." Only the forum's owner agent and `intakeTeamUserIds` count, and the reason goes with their latest `Verdict:` (never an older verdict's). A reason with a link or a mention, or one outbound safety refuses (for example over 600 characters), refuses the whole reply with why: the update is never sent without it. A `fixed` status naming its release gets no reason. Approval works as for any other status reply.
- **Fix coming:** `{"status": "fix_coming"}` is for a fix that is done but not yet in a release people have. It names the app from the triage form's surface: "Update: the fix is done and will be in an upcoming release of the Android app. I'll post here once it's out." (web: "an upcoming update of the web app"; no surface on record: "an upcoming release"). `fixed` still means live, and the `released` label still triggers the final Fixed reply.
- **Verdict wake:** when the owner agent or someone in `intakeTeamUserIds` comments a `Verdict:` line on a thread's triage task, the plugin comments on the intake task and wakes the liaison straight away, once per comment. Other comments, other authors, escalated threads and anything while public replies are off wake nobody. While the kill switch is stopped the wake is owed, and `/community resume` delivers it once. The liaison doesn't check back on a timer: these wakes are how it hears about the team's word.
- **Release notice:** when the fix ships, set the key-value label `released` on the owner's triage task to its version (for example `released: 1.4.2`), once the release is confirmed live. The intake sweep then comments the version on the intake task and wakes the liaison to post the `fixed` status, once per version. A label that isn't a version number wakes nobody and gets one comment on the triage task saying so. Nothing happens while the kill switch is stopped or the forum's public replies are off.
- **Archiving:** the sweep archives a thread tagged Fixed, Won't do or Duplicate once it has had no message for `intakeArchiveAfterDays` (7). It archives, never locks: anyone's reply reopens the thread in Discord, and a reporter's reply wakes the liaison and reopens a done task as usual. Threads already archived (by a moderator or by Discord) are left alone, and nothing is archived while the kill switch is stopped. Each archive is recorded on the task and in the audit log.
- **Safety replies** are never written by the agent: `kind: "safety"` with slot `message` (`self_harm` or `threat`) picks the approved safety message or its companion for threats and child safety. An approver sends it unless `intakeApproveSensitiveReplies` is off in `live` mode.
- **`publicReplyMode` decides what the tool does:**

  | Mode | Routine kinds (welcome, logged, missing_details, status, duplicate) | wont_do, apology, safety, other | Rate-limit note |
  |---|---|---|---|
  | `off` (default) | Refused | Refused | Not posted |
  | `draft` | Approver | Approver | Not posted |
  | `templates` | Kinds in `intakeTemplateKinds` (default welcome, logged, missing_details) send on their own: templates from slots only, missing_details as the liaison's text; the rest go to an approver | Approver | Posted |
  | `live` | Send on their own (text or slots) | Approver, or on their own when `intakeApproveSensitiveReplies` is `false` | Posted |

  To have no drafts at all, use `live` with `intakeApproveSensitiveReplies` set to `false`. Every reply still passes the outbound safety checks, and `intakeDraftApproverIds` can stay empty. The staff channel is still needed for sensitive-content alerts.

- **Drafts** go to the staff channel with **Send**, **Edit** and **Reject** buttons. Only the Discord user IDs in `intakeDraftApproverIds` can press them. Send posts exactly the text shown (the button carries its hash); Edit changes the text and needs a fresh Send. Reject opens a small **Reject the reply** form with one optional box, "Why? The liaison reads this on the task"; submitting it rejects the draft, and the reason (or "No reason was given") is added as a comment on the intake task. A thread has at most one draft waiting: the liaison can't draft another until someone presses Send or rejects it, and it is woken either way to see the outcome.
- **Reply results:** a sent reply tells the liaison the thread link and the exact text sent (a draft, the exact text drafted). If Discord refuses the tag, the text is still posted and the result says the tag could not be set and why.
- **Outbound safety, on every message** (threads and staff channels): invisible, bidirectional and look-alike characters are stripped; mentions are removed and never ping; link previews are off; task IDs, Paperclip and internal links, masked links and links to sites outside `intakeAllowedLinkHosts` are refused; and per-channel, per-hour, in-a-row and repeat caps stop floods and loops (`intakeMaxBotMessages…`). `intakeAllowedLinkHosts` takes hostnames (`flippd.gg`, which also allows its subdomains); an entry written as a URL (`https://flippd.gg/help`) counts as its hostname, and an entry with no hostname is a settings error. The in-a-row cap (`intakeMaxBotRepliesInARow`, 3) counts bot posts with no answer from a person in between, and a run ends once the bot's last post is an hour old, so status updates days apart still go out. Escalation alerts may name the Paperclip task; nothing posted in a thread may.
- **AI disclosure:** the bot's first reply to each person in a thread starts with the small-print line "Apron Card is an AI assistant for the Flippd team. People on the team make the decisions."
- **Direct messages:** the community bot answers a person's first DM, once ever, with the approved pointer to the bug and feature forums (as channel links) and admin@flippd.gg. It needs both a bug and a feature forum configured, and never reads or stores the DM.
- **Wakes:** the reporter's and moderators' messages, a reporter's edit that changes their words (not a link preview Discord adds), and a person's Send or Reject on a draft wake the liaison, at most once per thread every `intakeWakeCooldownMinutes` (10) and `intakeMaxWakesPerThreadPerDay` (6) times a day. Only a wake Paperclip actually queued counts toward those limits; a refused one (a paused or over-budget agent) is logged as a warning. Other members' messages are recorded for its next look. A message on a task marked `done` sets it back to `todo` first, so "still broken" after a close reaches the liaison; `cancelled` and `backlog` tasks are left as they are. Paused and escalated threads never wake the liaison or reopen its task. Messages that arrive while the [kill switch](#the-kill-switch) is stopped are recorded, and each such thread is woken once the liaison can run again: `/community resume` leaves the liaison paused, so the wake is retried every 10 minutes (for up to six hours) and whenever another intake wake goes through, until Paperclip accepts it.
- **Status reactions:** the bot keeps exactly one reaction of its own on each post's starter message, showing where the post stands; moving to a new status removes its previous one. It never touches anyone else's reactions.

  | Status | Reaction | Set when |
  |---|---|---|
  | Seen | 👀 | the post is filed as a task with an owner (not when it was routed privately) |
  | Need more info | ❓ | the liaison posts `missing_details`; the reporter's next reply puts back the status before it |
  | In progress | 🛠️ | the liaison posts `status` triaged, planned, in_progress or fix_coming, or the thread gets the Triaged, Planned or In progress tag |
  | Done | ✅ | the liaison posts `status` fixed, or the thread gets the Fixed tag; a reply from the reporter afterwards puts back 👀 |
  | Duplicate | 🔁 | the liaison posts `duplicate`, or the thread gets the Duplicate tag |
  | Won't do / closed | ➖ | the liaison posts `wont_do`, or the thread gets the Won't do tag |

  A reply's own status wins over its tag's. Tags set by hand in Discord count too. The emoji live in one table (`src/post-status.ts`). Nothing changes while public replies are `off` or the kill switch is stopped. The current status is stored with the thread, so a restart doesn't lose it, and a reaction that went missing from Discord is put back the next time that status is set. Adding and removing are audited like sends (`status_reaction`); if Discord refuses (no Add Reactions permission, or the post is gone) a warning is logged and nothing else is held up. Drafts show the status reaction they set on send.
- **Possible duplicates:** when a post is filed, the plugin compares its title and first message with the open posts in the same forum (filed threads whose task isn't `done` or `cancelled`) by the words they share, ignoring case, punctuation and common words; no model is called. Up to 3 posts that share at least two words and score 0.35 or more (Dice similarity) are listed on the new task under **Possible duplicates**, with their task, thread link and score. The plugin never tags or posts on its own: if one really is the same issue, the liaison replies with `kind: "duplicate"` and that task in the `duplicateOf` slot. Once sent, that reply sets the thread's Duplicate tag (unless the liaison names another tag), comments the link on both tasks, and keeps the post out of later suggestions. The new task also lists up to 3 **Earlier reports the team has seen**: community triage tasks updated in the last 90 days, open or finished (one list call), whose summary (from the task title, since list descriptions are cut short) shares enough words with the post or its title. Each line has the liaison's filed summary and the team's verdict word, plus the release, the public reason (only if it passes the outbound checks), the status and the thread link. Escalated threads and tasks assigned to a person are left out. The list is for the team; the liaison tells the reporter nothing from it.
- **Triage form:** the liaison calls `discord_intake_triage` with a one-line summary, surface, severity and short details in its own words. The plugin files the owner's triage task under the intake task, quotes the reporter's exact messages (the numbers the liaison picks) in a labelled **Reporter's words** document, and leaves attachments in Discord; the liaison can describe screenshots it looked at with `discord_intake_view_attachment` in the form's `screenshots` field. The task asks its owner to comment, when they decide, a `Verdict:` line (Triaged, Planned, In progress, Fixed, Won't do, or Duplicate of another report's intake task) and a `Public reason:` line the liaison can share. Once the triage task exists, calling the form again with the reporter's new message numbers adds them to its **Reporter's words** document, comments "The reporter added details: #n" there (never their words), reopens it if it was `done`, and wakes its owner.
- **Escalation:** when a thread needs a person, the liaison calls `discord_intake_escalate` with a reason in plain words. The staff channel gets an alert with the reason, the thread link and the task, and the reason is commented on the intake task. Nothing reaches the community. From then on new messages in the thread are still recorded, but they no longer wake the liaison or reopen the task. If the alert can't be posted, nothing is escalated and the liaison is told so.
- **Audit log:** every message the bot sends, edits or deletes is written to Paperclip's activity log with its channel, thread, kind, text hash, approver and time (never the text).

#### The private route

Each new post, reply and edit is screened before anything is stored. A match:
- creates an empty stub task (no content) instead of a real task, assigned to the forum's owner agent and woken so someone in Paperclip is told, or adds a content-free note to the existing one;
- alerts the staff channel and `intakePrivateAlertChannelId`, with the thread link, and asks the moderators to hide the post where the route says so;
- pauses the thread: nothing more is recorded, the liaison isn't woken for it, and if it tries to reply it is told the thread is paused for the team and to finish its task;
- posts the route's approved fixed reply, unless public replies are off:

  | Route | Reply | Moderators hide the post |
  |---|---|---|
  | Self-harm (leans toward false positives) | The safety message: 988, Crisis Text Line, findahelpline.com | No |
  | Threats of violence, child safety | The short companion message | Yes |
  | Security hole or exposed data | Security reply, pointing to admin@flippd.gg | Yes |
  | Account takeover | Account reply, pointing to admin@flippd.gg | Yes |
  | Personal info in a post | Personal-info reply | Yes |
  | Privacy, deletion and legal requests | Privacy reply, pointing to admin@flippd.gg | No |
  | Harassment, hate, raids, doxxing | None: nothing is repeated in the thread | Yes |
  | Someone who says they're under 13 | None; what they wrote here is purged | No |

  A request only to delete a Flippd account isn't routed: the liaison points to Settings → Delete account.

If it was a false alarm, a moderator runs `/community release thread:<thread>` to file it as a normal report.

#### The kill switch

`/community stop` (moderators only, by Discord user ID) blocks every request from the community bot that would post or change anything in Discord, including drafts, alerts and tag changes, and pauses the liaison agents, which cancels their runs in progress. Deleting the bot's own posts still works. The block sits under every request the bot makes, and fails closed: until the bot has read its saved state, or if it can't, it stays silent. `/community resume` lifts the block and files any forum posts the bot missed while stopped or offline; the liaison stays paused until a person resumes it in Paperclip. `/community status` shows the state, what the last check for missed posts found, and each open forum post (not ✅, 🔁 or ➖) with its status reaction and since when.

#### Deletions

- A member who edits a message replaces the stored copy; deleting a message or the whole post purges it from the task documents, the triage report and plugin state. A purged post's **Discord thread** document stays, saying only "This Discord post was deleted, and its stored copy was removed."
- For a deletion request, a moderator runs `/community forget user:<member>`. It purges everything stored from that member (the whole thread for posts they started), reads it all back, and says whether any copy is left. A document it couldn't delete or couldn't read back is listed as still stored, and running the command again retries.
- Not covered: Discord itself, and anything an agent copied into its own comments or run logs.

#### What the bot ignores

- Messages from bots and webhooks, Discord system messages, and empty messages
- Threads created outside the configured forums, or before intake was turned on
- A person's posts past `intakeMaxPostsPerUserPerHour`: the bot replies once in that thread to say it wasn't filed, and ignores the thread afterwards
- A person's replies past `intakeMaxRepliesPerUserPerHour` (dropped silently)

Rate limits are kept in memory, so a worker restart resets them. Discord's own forum slowmode is a useful second layer.

Each post maps to exactly one task. The mapping is stored in plugin state and the task records the thread ID as its origin, so a restart, gateway resume or redelivered event never files a second task.

Posts and replies made while the plugin was restarting (every upgrade restarts it) are picked up when it starts again. The bot looks through the open threads in the intake forums (`defaultGuildId` must be set). It files posts from the last 7 days that have no task, and records newer messages in threads it already filed, the same way it would have live. It reads at most 50 threads and 200 messages per thread. The per-person post and reply limits count by when each post or message was made, so days of backlog are not treated as a burst. It sends nothing of its own: only what filing the post or receiving the message live would have sent, such as the 👀 on a newly filed post. A post over the limit is not filed, and no notice is posted.

### Voice transcription setup

Voice is opt-in and adds no weight to a normal install. Its dependencies are declared as **optional peer dependencies**, so `npm install paperclip-plugin-discord` does not pull them in and nothing about the text path changes.

To enable it, install the voice dependencies alongside the plugin:

```bash
npm install @discordjs/voice prism-media opusscript@0.0.8 libsodium-wrappers ws
```

> `opusscript` is pinned to `0.0.8` on purpose: `prism-media@1.3.5` declares it as `peerOptional opusscript@^0.0.8`, so installing a newer `opusscript` fails with `ERESOLVE`.

`prism-media` ships no Opus codec of its own — it needs one of `opusscript`, `@discordjs/opus`, `node-opus` or `ffmpeg-static` to decode incoming audio. `opusscript` is pure JavaScript and needs no native build, so it is the recommended default; `@discordjs/opus` is faster but compiles a native module. Without an engine the plugin refuses to start voice and logs the install command, rather than joining the channel and silently transcribing nothing.

Then set these environment variables on the plugin worker:

| Variable | Required | Description |
|----------|----------|-------------|
| `DISCORD_VOICE_GUILD_ID` | Yes | Guild (server) ID containing the voice channel |
| `DISCORD_VOICE_CHANNEL_ID` | Yes | Voice channel the bot joins on startup |
| `DISCORD_VOICE_WEBHOOK_URL` | Yes | Webhook URL of the text channel transcripts are posted to |
| `DEEPGRAM_API_KEY` | Yes | Deepgram API key for streaming speech-to-text |
| `DISCORD_VOICE_USERNAME` | No | Webhook display name for transcripts (default: `Voice`) |
| `DISCORD_VOICE_DEFAULT_ISSUE_ID` | No | Fallback Paperclip issue for spoken utterances, used when the transcript channel has no target of its own. |

If any of the four required variables is missing, voice initializes nothing and the plugin runs exactly as before. Voice startup and shutdown are both wrapped: a voice failure is logged, reported through plugin health, and never crashes the plugin or interrupts text routing.

### Where a spoken utterance goes

A voice utterance is not a reply to anything, so it has no message to inherit a
destination from. Two destinations are tried, in order:

1. **What the transcript's channel is currently about.** Every time the plugin
   posts a notification into a channel it records what that notification was
   about, and a spoken utterance follows that pointer.
2. **`DISCORD_VOICE_DEFAULT_ISSUE_ID`**, when the channel has no pointer yet.

Either way the utterance is commented on the resolved issue under the company
that owns this install, through the same ingress and the same API call a typed
reply uses, authored `discord:voice:<userId>`.

With neither available — no notification has been posted in that channel and no
default configured — voice runs **display-only**: it still transcribes and still
posts to the text channel, but sends nothing to Paperclip, and plugin health
says so. The same is true for an utterance whose destination Paperclip rejects
(the issue was deleted, say): the transcript still shows, health reports it, and
nothing else in the plugin is affected.

**Known phase-1 property:** the channel pointer is *last-notification-wins*. It
follows the most recent thing the plugin announced in that channel, not what the
room is actually discussing, so a notification arriving mid-conversation moves
where the next utterance lands. Set `DISCORD_VOICE_DEFAULT_ISSUE_ID` and use a
channel the plugin does not post into if you want a fixed destination. A
genuinely conversation-scoped target needs state voice does not have yet.

A pointer is only ever followed for the company that currently owns the install.
Ownership can move between installs, and a pointer left behind by a previous
owner is ignored rather than allowed to file a transcript under the wrong
company. The same rule covers slow work: an utterance still being transcribed
when ownership moves is dropped rather than filed under whoever owns the install
by the time it finishes.

To find the pointer, the plugin has to know which channel the webhook posts
into, which a webhook URL does not carry — so it asks Discord for the webhook
object once. At most one such lookup is in flight at a time and every concurrent
utterance shares its result; a resolved channel is cached, and a failed lookup is
retried after a five-minute cooldown. While it is unresolved, utterances use the
default issue.

Plugin health tracks two independent things about voice: whether it can
**connect**, and whether what it hears can be **routed**. Neither is evidence
about the other, so reconnecting does not clear a routing problem and saving the
configuration does not either — only an utterance actually reaching Paperclip
does.

The webhook transcript is never the transport. The inbound router refuses bot
authors and refuses anything that is not a reply to a message this plugin
posted, and voice does not ask it to make an exception: it calls the ingress
directly. Nothing this plugin writes to Discord can be read back in as input.

Notes:

- The bot joins **self-muted and un-deafened** — Phase 1 listens, it does not speak.
- Enabling voice adds the `GUILD_VOICE_STATES` intent to the gateway IDENTIFY. Intents are fixed when the socket identifies, so turning voice on or off reconnects the gateway.
- Voice joins when the gateway reaches READY or RESUMED, never before: a voice-state update sent to a socket that has not identified is not deliverable, and a join that could not be sent is not retried by `@discordjs/voice`.
- Transcripts are posted with `allowed_mentions: { parse: [] }`. Speech recognition will happily render "at everyone" as `@everyone`, so no transcript can ever ping anyone — the text is preserved verbatim, but Discord resolves no mentions in it.
- Audio is sent to Deepgram for transcription. Tell the people in the channel.

Not in this phase: text-to-speech output, per-agent voices, cost guards.

## Agent tools

| Tool | Phase | Description |
|------|-------|-------------|
| `escalate_to_human` | 1 | Escalate a conversation to a human via Discord |
| `discord_signals` | - | Query community intelligence signals |
| `handoff_to_agent` | 2 | Hand off a thread to another agent (requires human approval) |
| `discuss_with_agent` | 2 | Start a multi-turn agent-to-agent discussion |
| `register_custom_command` | 4 | Register a !command for Discord users |
| `register_watch` | 5 | Register a watch condition for proactive suggestions |
| `discord_intake_reply` | - | Reply (from a template or as a draft for approval), correct or delete the bot's post, and set the forum tag in an intake thread; only the forum's liaison agent, as its public-reply mode allows |
| `discord_intake_triage` | - | File the owner's triage task for an intake thread from a fixed form (with the liaison's description of any screenshots it looked at), or add the reporter's later messages or a screenshot description to it; only the forum's liaison agent |
| `discord_intake_view_attachment` | - | Check one PNG, JPEG or WebP image a person attached in an intake thread (Discord's reported type and the file's first bytes, size, count) and return a fresh Discord CDN link to it, never the file, sealed to the caller's one-time X25519 key; only the forum's liaison agent |
| `discord_intake_escalate` | - | Hand an intake thread to the team: a staff-channel alert with the liaison's reason, and the thread stops waking the liaison; only the forum's liaison agent |

## Credits

[@MatB57](https://github.com/MatB57) - Escalation channel concept, "Chat OS" vision for turning chat plugins into bidirectional agent command centers, and the HITL suggested-reply flow.

[@leeknowsai](https://github.com/leeknowsai) - Worker bootstrap and packaging fix ([#1](https://github.com/mvanhorn/paperclip-plugin-discord/pull/1)), rich notification embeds, approval button UX, and per-type channel routing ([#4](https://github.com/mvanhorn/paperclip-plugin-discord/pull/4)). Most of the notification formatting and interactive approval flow is their work.

Notification event handler patterns adapted from PR [#398](https://github.com/paperclipai/paperclip/pull/398) by [@StartupBros](https://github.com/StartupBros).

## Changelog

### v0.3.0 - Telegram Feature Parity

Brings the Discord plugin to full parity with the Telegram plugin across 14 feature gaps.

**New slash commands:** `/clip issues`, `/clip agents`, `/clip help`, `/clip connect`, `/clip connect-channel`, `/clip digest`, `/clip commands import/list/run/delete`

**Reply routing:** Replying to bot notifications now routes messages back to Paperclip as issue comments or escalation responses. Controlled by the `enableInbound` toggle.

**Daily digest:** Configurable summary digests (daily/bidaily/tridaily) with tasks completed, active agents, and blocked issues. Configure via `/clip digest on <mode>` or the `digestMode` config.

**Workflow engine:** Define multi-step workflows with 7 step types (`fetch_issue`, `invoke_agent`, `http_request`, `send_message`, `create_issue`, `wait_approval`, `set_state`). Supports template interpolation and approval-gated execution.

**Config toggles:** `enableCommands`, `enableInbound`, `topicRouting`, digest scheduling options.

## Migration

### v0.2.1

The `discordBotTokenRef` field now requires a Paperclip secret reference (a UUID), not the raw token value. If you previously entered a raw bot token in the field, follow these steps to migrate:

1. Create a company secret holding your bot token using one of the paths in the [Setup](#setup) section above (UI or REST API).
2. Copy the returned secret UUID.
3. Open **Plugin Settings for Discord Bot** and paste the UUID into "Discord Bot Token".
4. Save and restart the plugin.

The plugin will fail to activate if a raw token (non-UUID) is entered in the field.

## Development

```bash
pnpm install
pnpm typecheck
pnpm test
pnpm build
```

323 tests covering formatters, commands, intelligence, session registry, custom commands, proactive suggestions, retry logic, workflow engine, and Telegram-parity features.

## Contributing

Issues and PRs welcome at [github.com/mvanhorn/paperclip-plugin-discord](https://github.com/mvanhorn/paperclip-plugin-discord).

Auto-publishes to npm on push to `main` via OIDC trusted publishing.

## License

MIT
