/**
 * Where a community post stands, shown as one reaction of the bot's own on the
 * post's starter message. The bot keeps exactly one: moving to a new status
 * removes its previous status reaction and adds the new one. Other people's
 * reactions are never touched.
 *
 * Change an emoji here and the bot uses it from the next status change on; the
 * emoji it reacted with is stored per post, so the old one is still removed.
 */
import type { ReplyKind } from "./community-templates.js";

/** `open: false` ends a post's open life; /community status lists the open ones. */
export const POST_STATUSES = {
  seen: { emoji: "👀", label: "Seen", open: true },
  need_info: { emoji: "❓", label: "Need more info", open: true },
  in_progress: { emoji: "🛠️", label: "In progress", open: true },
  done: { emoji: "✅", label: "Done", open: false },
  duplicate: { emoji: "🔁", label: "Duplicate", open: false },
  closed: { emoji: "➖", label: "Won't do / closed", open: false },
} as const satisfies Record<string, { emoji: string; label: string; open: boolean }>;

export type PostStatus = keyof typeof POST_STATUSES;

/** The status a liaison reply moves its post to, or null when the reply says nothing about status. */
export function statusForReply(kind: ReplyKind, slots: unknown): PostStatus | null {
  switch (kind) {
    case "missing_details":
      return "need_info";
    case "duplicate":
      return "duplicate";
    case "wont_do":
      return "closed";
    case "status": {
      const value = slots && typeof slots === "object" && "status" in slots ? slots.status : null;
      if (value === "fixed") return "done";
      if (value === "triaged" || value === "planned" || value === "in_progress" || value === "fix_coming") return "in_progress";
      return null;
    }
    default:
      return null;
  }
}

/** The default intake tags, by lower-case name, and the status each one means. */
const TAG_STATUSES: Record<string, PostStatus> = {
  triaged: "in_progress",
  planned: "in_progress",
  "in progress": "in_progress",
  fixed: "done",
  "won't do": "closed",
  duplicate: "duplicate",
};

/** The status a forum tag means, or null for tags that say nothing about status. */
export function statusForTag(tag: string): PostStatus | null {
  const name = tag.trim().toLowerCase().replaceAll("\u2019", "'");
  return Object.hasOwn(TAG_STATUSES, name) ? TAG_STATUSES[name]! : null;
}

/** Discord may report an emoji with or without the U+FE0F variation selector. */
export function sameEmoji(a: string, b: string): boolean {
  return a.replaceAll("\uFE0F", "") === b.replaceAll("\uFE0F", "");
}

/** The bot's status reaction on one post, stored on its intake record. */
export interface PostStatusRecord {
  status: PostStatus;
  /** The emoji the bot reacted with. */
  emoji: string;
  /** What need_info goes back to when the reporter replies. */
  before: PostStatus | null;
  /** The status the thread's forum tag last meant, so a tag echo does not repeat a change. */
  tag: PostStatus | null;
  /** When the status last changed (ISO). */
  at: string;
}

/** One open post in the /community status list. */
export interface OpenPost {
  threadId: string;
  status: PostStatus;
  at: string;
}
