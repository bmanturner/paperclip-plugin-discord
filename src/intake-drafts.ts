/**
 * Draft replies waiting for a person's approval in the staff channel.
 *
 * The liaison's draft is cleaned once (src/outbound-safety.ts) and the staff
 * channel shows exactly that text with Send, Edit and Reject buttons. The Send
 * button carries a hash of the text, so an approval only ever releases the text
 * the approver saw: editing it re-renders the buttons with a new hash, and a
 * fresh Send is needed. Reject asks for a reason, which the liaison reads on
 * the task. Only the named approvers' Discord user IDs can press.
 */
import { randomBytes } from "node:crypto";
import type { ReplyKind } from "./community-templates.js";
import { POST_STATUSES, type PostStatus } from "./post-status.js";

export type DraftStatus = "pending" | "sent" | "rejected";

export interface IntakeDraft {
  id: string;
  threadId: string;
  issueId: string;
  kind: ReplyKind;
  /** "post" adds a reply; "correct" edits one of the bot's earlier posts. */
  action: "post" | "correct";
  /** The transcript number of the bot post a correction replaces. */
  targetNo: number | null;
  /** Cleaned text, exactly as the approver sees it. Null for a tag-only draft. */
  text: string | null;
  /** textHash of `text` (or of the tag for a tag-only draft). */
  hash: string;
  tag: string | null;
  /** The status reaction the reply moves its post to on send. Absent on drafts saved before status reactions. */
  replyStatus?: PostStatus | null;
  /** For a `duplicate` reply: the intake task it points to, linked when the draft is sent. */
  duplicateOf?: { issueId: string; identifier: string | null; threadId: string } | null;
  status: DraftStatus;
  /** The liaison agent that wrote it. */
  agentId: string;
  createdAt: string;
  staffChannelId: string;
  staffMessageId: string | null;
  /** Discord user ID of the last approver who edited the text. */
  editedBy: string | null;
  decidedBy: string | null;
  decidedAt: string | null;
}

export const DRAFT_ID_PREFIX = "intake:";
const HASH_IN_ID = 16;
/** Discord's text input limit is 4000; replies are kept well under one message. */
export const DRAFT_TEXT_LIMIT = 1800;
const REJECT_REASON_LIMIT = 500;

/** Buttons, plus the two modal submits: save (an edit) and decline (a rejection with its reason). */
export type DraftButton = "send" | "edit" | "reject" | "save" | "decline";

export function newDraftId(): string {
  return randomBytes(6).toString("hex");
}

export function draftCustomId(button: DraftButton, draft: Pick<IntakeDraft, "id" | "hash">): string {
  return button === "send"
    ? `${DRAFT_ID_PREFIX}send:${draft.id}:${draft.hash.slice(0, HASH_IN_ID)}`
    : `${DRAFT_ID_PREFIX}${button}:${draft.id}`;
}

export function parseDraftCustomId(customId: unknown): { button: DraftButton; draftId: string; hash: string | null } | null {
  if (typeof customId !== "string") return null;
  const match = /^intake:(send|edit|reject|save|decline):([0-9a-f]{12})(?::([0-9a-f]{16}))?$/.exec(customId);
  if (!match) return null;
  const button = match[1] as DraftButton;
  if ((button === "send") !== Boolean(match[3])) return null;
  return { button, draftId: match[2], hash: match[3] ?? null };
}

/** Whether a Send click's hash still matches the draft's current text. */
export function sendMatchesDraft(hash: string | null, draft: Pick<IntakeDraft, "hash">): boolean {
  return hash !== null && draft.hash.slice(0, HASH_IN_ID) === hash;
}

function header(draft: IntakeDraft, threadLink: string): string[] {
  const what = draft.action === "correct" ? `Correction of bot post #${draft.targetNo}` : "Draft reply";
  const lines = [`**${what}** (${draft.kind}) for a Discord thread: ${threadLink}`];
  if (draft.tag) lines.push(`Tag set on send: ${draft.tag}`);
  if (draft.replyStatus) {
    const status = POST_STATUSES[draft.replyStatus];
    lines.push(`Status reaction on send: ${status.emoji} ${status.label}`);
  }
  return lines;
}

function body(draft: IntakeDraft): string {
  return draft.text ? `>>> ${draft.text}` : "_(no text: tag change only)_";
}

/** The staff-channel message for a pending draft, with its buttons. */
export function pendingDraftMessage(draft: IntakeDraft, threadLink: string): { content: string; components: unknown[] } {
  const lines = header(draft, threadLink);
  if (draft.editedBy) lines.push("Edited by an approver. Send posts the text below exactly.");
  if (draft.action === "post") lines.push("The bot's AI disclosure line is added in front if someone in the thread has not seen it yet.");
  lines.push(body(draft));
  return {
    content: lines.join("\n"),
    components: [
      {
        type: 1,
        components: [
          { type: 2, style: 3, label: "Send", custom_id: draftCustomId("send", draft) },
          ...(draft.text ? [{ type: 2, style: 2, label: "Edit", custom_id: draftCustomId("edit", draft) }] : []),
          { type: 2, style: 4, label: "Reject", custom_id: draftCustomId("reject", draft) },
        ],
      },
    ],
  };
}

/** The staff-channel message once the draft is decided: no buttons left. */
export function decidedDraftMessage(draft: IntakeDraft, threadLink: string, outcome: string): { content: string; components: unknown[] } {
  return { content: [...header(draft, threadLink), outcome, body(draft)].join("\n"), components: [] };
}

/** The Edit button's modal, prefilled with the draft text. */
export function editModal(draft: IntakeDraft): unknown {
  return {
    type: 9,
    data: {
      custom_id: draftCustomId("save", draft),
      title: "Edit the reply",
      components: [
        {
          type: 1,
          components: [
            {
              type: 4,
              custom_id: "text",
              style: 2,
              label: "Reply text (needs a new Send)",
              value: draft.text ?? "",
              min_length: 1,
              max_length: DRAFT_TEXT_LIMIT,
              required: true,
            },
          ],
        },
      ],
    },
  };
}

/** The Reject button's modal: why the draft is rejected, for the liaison. */
export function rejectModal(draft: IntakeDraft): unknown {
  return {
    type: 9,
    data: {
      custom_id: draftCustomId("decline", draft),
      title: "Reject the reply",
      components: [
        {
          type: 1,
          components: [
            {
              type: 4,
              custom_id: "reason",
              style: 2,
              label: "Why? The liaison reads this on the task",
              min_length: 0,
              max_length: REJECT_REASON_LIMIT,
              required: false,
            },
          ],
        },
      ],
    },
  };
}

/** The value of one text field (by its custom_id) in a modal submit. */
export function modalText(data: unknown, field = "text"): string | null {
  for (const row of listField(data, "components")) {
    for (const input of listField(row, "components")) {
      if (
        input &&
        typeof input === "object" &&
        "custom_id" in input &&
        input.custom_id === field &&
        "value" in input &&
        typeof input.value === "string"
      ) {
        return input.value;
      }
    }
  }
  return null;
}

function listField(value: unknown, field: string): unknown[] {
  if (!value || typeof value !== "object" || !(field in value)) return [];
  const list: unknown = Reflect.get(value, field);
  return Array.isArray(list) ? list : [];
}
