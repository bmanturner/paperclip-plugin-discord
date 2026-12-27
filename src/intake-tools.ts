/**
 * The liaison's agent tools and intake's scheduled sweep, declared once for the
 * manifest and the worker.
 */
import { describeTemplates, REPLY_KINDS, SURFACES } from "./community-templates.js";

export const INTAKE_REPLY_TOOL = {
  name: "discord_intake_reply",
  displayName: "Reply in Discord Intake Thread",
  description: [
    "The community liaison's only way to speak in a Discord forum intake thread: post a reply, correct or delete one of the bot's own posts, and set the thread's forum tag.",
    "Only the forum's liaison agent can use it, and only on its intake task. The forum's public-reply mode decides what happens: off refuses; draft sends every reply to a person in the staff channel for approval; templates sends the enabled routine kinds on their own (the templates from slots, missing_details as your text) and drafts the rest; live sends routine kinds on their own. wont_do, apology, safety and other need a person's approval unless the install turns that off, in which case live sends them on their own too.",
    "Text is cleaned and checked before anything goes out: no mentions, no task IDs, no internal or unlisted links, at most 1800 characters. The bot adds its AI disclosure line for people it hasn't told yet.",
    "The result quotes the exact text sent (or drafted). A thread has at most one draft waiting for approval; you are woken when staff send or reject it. A tag Discord refuses does not stop the text: the result says the tag was not set.",
    "Each post also moves the bot's status reaction on the post (👀 when filed): missing_details ❓ (back to the previous status when the reporter answers), status triaged, planned, in_progress or fix_coming 🛠️, status fixed ✅, duplicate 🔁, wont_do ➖. Without one of those, the tag decides: Triaged, Planned and In progress 🛠️, Fixed ✅, Won't do ➖, Duplicate 🔁.",
    "missing_details takes text, not slots: your own questions for what the team still needs to act on this report, at most 3, without restating the problem.",
    `Templates (pass slots, not text): ${describeTemplates()}`,
  ].join(" "),
  parametersSchema: {
    type: "object",
    properties: {
      task: { type: "string", description: "The intake task's identifier (e.g. FOG-123) or ID" },
      kind: {
        type: "string",
        enum: [...REPLY_KINDS],
        description: "What the reply is. Required for post and correct.",
      },
      text: {
        type: "string",
        description:
          "Free text: your questions for missing_details, and the reply for kinds without a template or outside templates mode. Leave it out for welcome and logged to post their fixed template.",
      },
      slots: {
        type: "object",
        description:
          'Fixed slots for status, duplicate and safety (welcome and logged take none). A fixed status may name its release: {"status": "fixed", "version": "1.4.2"}',
      },
      tag: {
        type: "string",
        description: "Forum tag to set on the thread, one of the configured intake tags. Replaces the thread's previous intake tag.",
      },
      action: {
        type: "string",
        enum: ["post", "correct", "delete"],
        description: "post (default) adds a reply; correct replaces the text of one of the bot's posts; delete removes one",
      },
      message: {
        type: "number",
        description: "For correct and delete: the bot post's number in the Discord thread document",
      },
    },
    required: ["task"],
  },
};

/** Tells liaisons about fixes that shipped and archives quiet, finished threads (ForumIntake.sweep). */
export const INTAKE_SWEEP_JOB = {
  jobKey: "discord-intake-sweep",
  displayName: "Discord Intake Sweep",
  description:
    "Wakes the community liaison when a triage task is labelled released, and archives intake threads tagged Fixed, Won't do or Duplicate after intakeArchiveAfterDays without a message.",
  schedule: "*/15 * * * *",
};

export const INTAKE_TRIAGE_TOOL = {
  name: "discord_intake_triage",
  displayName: "File Discord Intake Triage Task",
  description:
    "The community liaison's triage form: files the owner agent's triage task for an intake thread, once per thread. Write the summary and details in your own words; the plugin quotes the reporter's exact words (the message numbers you pick) in a labelled document, and attachments stay in Discord for people only. Once the triage task exists, call it again with quote (the reporter's new message numbers) to add their new details to that task and wake its owner; every other field is then ignored.",
  parametersSchema: {
    type: "object",
    properties: {
      task: { type: "string", description: "The intake task's identifier (e.g. FOG-123) or ID" },
      summary: {
        type: "string",
        description: "One line in your own words, 3-120 characters. Required the first time (it becomes the task title); ignored on a follow-up",
      },
      surface: { type: "string", enum: [...Object.keys(SURFACES), "unknown"] },
      severity: { type: "string", enum: ["blocker", "major", "minor", "cosmetic", "unknown"], description: "Bugs only: your estimate" },
      details: {
        type: "object",
        description: "Optional short fields (up to 500 characters each)",
        properties: {
          appVersion: { type: "string" },
          device: { type: "string" },
          os: { type: "string" },
          browser: { type: "string" },
          pageUrl: { type: "string" },
          steps: { type: "string" },
          expected: { type: "string" },
          actual: { type: "string" },
          frequency: { type: "string" },
        },
      },
      quote: {
        type: "array",
        items: { type: "number" },
        description:
          "Message numbers from the Discord thread document to quote (default [1], the post); community messages only, up to 10. Required on a follow-up",
      },
    },
    required: ["task"],
  },
};

export const INTAKE_ESCALATE_TOOL = {
  name: "discord_intake_escalate",
  displayName: "Escalate Discord Intake Thread",
  description:
    "Hand an intake thread to the team when it needs a person: posts an alert with your reason and the thread and task in the private staff channel, and comments the reason on the intake task. Nothing reaches the community. Afterwards, new messages in the thread are still stored but no longer wake you or reopen the task. Only the forum's liaison agent can use it, once per thread.",
  parametersSchema: {
    type: "object",
    properties: {
      task: { type: "string", description: "The intake task's identifier (e.g. FOG-123) or ID" },
      reason: {
        type: "string",
        description: "Plain words for staff, up to 500 characters: what the team needs to decide or do, and why",
      },
    },
    required: ["task", "reason"],
  },
};
