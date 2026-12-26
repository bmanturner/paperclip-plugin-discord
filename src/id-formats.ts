/**
 * The formats of the ids that reach this plugin from Discord users through
 * slash command options and button `custom_id` parts.
 *
 * An id is checked against its format before it is used for anything, and
 * `encodeURIComponent`-ed whenever it goes into a URL path, so an id can never
 * carry a path (`../../companies/...`) into a Paperclip or Discord request.
 */

const UUID_SOURCE = "[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}";

/** Paperclip entity id: companies, issues, approvals. */
export const PAPERCLIP_UUID = new RegExp(`^${UUID_SOURCE}$`);

/** A Paperclip issue as a workflow step may name it: its UUID or its identifier (`FOG-122`). */
export const ISSUE_REF = new RegExp(`^(?:${UUID_SOURCE}|[A-Za-z][A-Za-z0-9]*-\\d+)$`);

/**
 * An id this plugin mints itself, as
 * `${prefix}_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`.
 * The random part is base36 and at most six characters.
 */
function mintedId(prefix: string): string {
  return `${prefix}_\\d{1,16}_[0-9a-z]{0,6}`;
}

/**
 * `esc_{action}_{companyId}_{escalationId}`, or the legacy
 * `esc_{action}_{escalationId}` without the company. Groups: action, company
 * UUID (undefined for the legacy form), escalation id.
 */
export const ESCALATION_BUTTON = new RegExp(
  `^esc_(suggest|reply|override|dismiss)_(?:(${UUID_SOURCE})_)?(${mintedId("esc")})$`,
);

/** `handoff_{action}_{handoffId}`. Groups: action, handoff id. */
export const HANDOFF_BUTTON = new RegExp(`^handoff_(approve|reject)_(${mintedId("hoff")})$`);

/** `disc_{action}_{discussionId}`. Groups: action, discussion id. */
export const DISCUSSION_BUTTON = new RegExp(`^disc_(continue|end)_(${mintedId("disc")})$`);

/** `wf_{action}_{workflowApprovalId}`. Groups: action, workflow approval id. */
export const WORKFLOW_APPROVAL_BUTTON = new RegExp(`^wf_(approve|reject)_(${mintedId("wf")})$`);
