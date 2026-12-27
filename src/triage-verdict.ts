/**
 * The team's word on a community triage task, as the plugin reads it (FOG-179).
 *
 * The owner writes a "Verdict:" line and a "Public reason:" line in a comment on
 * the triage task (see the triage task description in forum-intake.ts), and may
 * ask the reporter something with a "Question for reporter:" line. Only the
 * forum's owner agent and the Paperclip users in `intakeTeamUserIds` count: any
 * other comment is ignored. The liaison's read_triage tool applies the same rule
 * (liaison/extensions/liaison-logic.ts), so the reason it shows is the reason
 * the plugin adds to a status reply.
 */

/** The fields of a task comment this module reads (Paperclip's IssueComment). */
export interface TriageComment {
  id?: string;
  authorType?: string | null;
  authorAgentId?: string | null;
  authorUserId?: string | null;
  body?: string | null;
  createdAt?: string | Date | null;
  deletedAt?: string | Date | null;
}

/** Whose comments on a triage task count. */
export interface TeamAuthors {
  agentIds: ReadonlySet<string>;
  userIds: ReadonlySet<string>;
}

/** Written by one of the team, and not deleted. */
export function isTeamComment(comment: TriageComment, team: TeamAuthors): boolean {
  if (comment.deletedAt) return false;
  if (comment.authorType === "agent") return !!comment.authorAgentId && team.agentIds.has(comment.authorAgentId);
  // Older user comments have no authorType; the host treats them as user comments.
  if (comment.authorType === "user" || comment.authorType == null) {
    return !!comment.authorUserId && team.userIds.has(comment.authorUserId);
  }
  return false;
}

/** A comment line without Markdown decoration: "> **Verdict:** Planned" -> "Verdict: Planned". */
function plainLine(line: string): string {
  return line
    .replace(/^[\s>*_-]+/, "")
    .replace(/\*\*|__|`/g, "")
    .trim();
}

/**
 * The comment's last non-empty "Verdict:", "Public reason:" and "Question for
 * reporter:" values. The question is what the team wants the liaison to ask in
 * the thread (FOG-173).
 */
export function commentFields(body: string | null | undefined): { verdict?: string; reason?: string; question?: string } {
  const fields: { verdict?: string; reason?: string; question?: string } = {};
  for (const raw of (body ?? "").split("\n")) {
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

function timeOf(value: string | Date | null | undefined): number {
  const at = value instanceof Date ? value.getTime() : Date.parse(value ?? "");
  return Number.isNaN(at) ? 0 : at;
}

/**
 * The public reason that goes with the team's latest verdict: the newest one
 * written with it or after it, never one older than the verdict. With no
 * verdict, the latest public reason on its own. Null when there is none.
 */
export function teamPublicReason(comments: readonly TriageComment[], team: TeamAuthors): string | null {
  const newestFirst = comments
    .map((comment, index) => ({ comment, index, at: timeOf(comment.createdAt) }))
    .filter(({ comment }) => isTeamComment(comment, team))
    .sort((a, b) => b.at - a.at || a.index - b.index)
    .map(({ comment }) => commentFields(comment.body));
  const verdictAt = newestFirst.findIndex((fields) => fields.verdict !== undefined);
  const candidates = verdictAt === -1 ? newestFirst : newestFirst.slice(0, verdictAt + 1);
  return candidates.find((fields) => fields.reason !== undefined)?.reason ?? null;
}

/** When the team's newest "Question for reporter:" was written (ms), or null when there is none. */
export function latestTeamQuestionAt(comments: readonly TriageComment[], team: TeamAuthors): number | null {
  let newest: number | null = null;
  for (const comment of comments) {
    if (!isTeamComment(comment, team) || commentFields(comment.body).question === undefined) continue;
    const at = timeOf(comment.createdAt);
    if (newest === null || at > newest) newest = at;
  }
  return newest;
}
