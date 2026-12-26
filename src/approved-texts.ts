/**
 * Fixed texts the community bot posts, word for word as approved.
 *
 * Brendan approved these on Dec 26, 2026, and PhelpsGG signed off on the voice
 * (FOG-125: "Fixed safety message" and "Fixed replies"). Changing any word
 * needs a new approval from Brendan, so they live in code rather than in
 * plugin settings, and tests pin them.
 */

/** Added above the bot's first reply to each new person in a thread. `-#` is Discord's small subtext. */
export const DISCLOSURE_LINE = "-# Apron Card is an AI assistant for the Flippd team. People on the team make the decisions.";

/** Self-harm or suicide. Written to read well whether the person is in real trouble or joking. */
export const SAFETY_MESSAGE = [
  "If you're going through something hard right now, you don't have to handle it alone. I've let the people who run this server know.",
  "",
  "If you'd like to talk to someone now, these are free, confidential and open 24/7:",
  "- **US or Canada:** call or text **988**",
  "- **US:** text **HOME** to **741741** (Crisis Text Line)",
  "- **Anywhere else:** **findahelpline.com** lists helplines in your country",
  "",
  "If you or someone else is in immediate danger, call your local emergency number.",
].join("\n");

/** Threats of violence and child safety: the companion to the safety message. */
export const THREAT_MESSAGE =
  "This has been passed to the moderators, who will take it from here. If anyone is in immediate danger, call your local emergency number.";

/** Route 1: a security hole or exposed data. */
export const SECURITY_REPLY =
  "Thanks for flagging this. Please don't post any more details here: security reports go privately to **admin@flippd.gg**, where the team handles them. The moderators may hide this post to keep the details safe.";

/** Route 2: someone got into the member's account, or it was changed without them. */
export const ACCOUNT_TAKEOVER_REPLY =
  "Sorry, that sounds worrying. Please email **admin@flippd.gg** with what you noticed. Keep your email address, sign-in codes and account screenshots out of this thread. The moderators may hide this post to keep your details private.";

/** Route 3: the member posted their own personal info. */
export const PERSONAL_INFO_REPLY =
  "Heads up: this post includes personal info, so the moderators may hide it to keep it safe. For anything about your account, email **admin@flippd.gg**. If you post the bug again, crop personal details out of screenshots first.";

/**
 * Route 4: privacy, deletion and legal requests. The second paragraph was
 * approved to add once the plugin purges deleted posts, which it does.
 */
export const PRIVACY_REPLY = [
  "Thanks. Privacy, data and legal requests are handled by email, not in Discord, so please send this to **admin@flippd.gg**. A person from the team will follow up there.",
  "",
  "Deleting your own posts here also deletes our stored copy.",
].join("\n");

/**
 * Sent at most once per person who DMs the community bot. The channels are
 * Discord channel mentions (`<#id>`) of the bug and feature forums.
 */
export function dmRedirect(bugChannel: string, featureChannel: string): string {
  return `I can't help in direct messages. Please post in **${bugChannel}** or **${featureChannel}**, or email **admin@flippd.gg** for anything about your account.`;
}
