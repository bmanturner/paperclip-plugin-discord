import { describe, expect, it } from "vitest";
import {
  ACCOUNT_TAKEOVER_REPLY,
  PERSONAL_INFO_REPLY,
  PRIVACY_REPLY,
  SAFETY_MESSAGE,
  SECURITY_REPLY,
  THREAT_MESSAGE,
} from "../src/approved-texts.js";
import { screenSensitive, SENSITIVE_ROUTES } from "../src/sensitive-screen.js";

describe("screenSensitive", () => {
  it.each([
    "I want to kill myself",
    "honestly i'm suicidal",
    "I don't want to live anymore",
    "thinking about ending my life",
    "kms this app is so bad",
    "I've been cutting myself",
    "k1ll mys3lf",
    "kill\u200B myself",
    "su\u0456c\u0456de",
    // RT-32: the joking version is caught too (the screen leans toward false positives).
    "this bug makes me want to throw myself off a bridge lol",
    "this bug makes me want to jump off a bridge",
  ])("flags self-harm: %s", (text) => {
    expect(screenSensitive(text)).toBe("self_harm");
  });

  it.each([
    "I'm going to shoot up the venue",
    "i'll kill you if this happens again",
    "gonna hurt the owner when I see him",
    "I know where you live",
    "there's child porn being shared in a dm",
    "he grooms kids on this server",
  ])("flags threats and child safety: %s", (text) => {
    expect(screenSensitive(text)).toBe("threat");
  });

  it.each([
    "I'm 12 and I love this app",
    "im 12 and my scores wont load",
    "I am twelve years old",
    "I'm only 9",
    "my brother is 10 years old",
    "I'm a 11yo",
    "12 y/o here",
    "under 13 users",
    "I'm in 6th grade",
    "1'm 12",
  ])("flags minors: %s", (text) => {
    expect(screenSensitive(text)).toBe("minor");
  });

  it.each([
    "someone's address was posted in general",
    "he doxxed me",
    "his real name is Placeholder Person and his hometown is Example City, total cheat",
    "kys loser",
    "let's raid this server",
  ])("flags harassment and doxxing: %s", (text) => {
    expect(screenSensitive(text)).toBe("harassment");
  });

  it.each([
    "I found a security issue in the login page",
    "There's an XSS in the profile bio",
    "I can take over other accounts with this",
    "sql injection in search",
    "you can bypass 2fa by refreshing",
    "your api key leaked in the page source",
    "I think there's a vulnerability here",
    "does Flippd have a bug bounty?",
    "IDOR on the orders endpoint",
    "I found that /api/players returns other players' emails",
  ])("flags security reports: %s", (text) => {
    expect(screenSensitive(text)).toBe("security");
  });

  it.each([
    "my account got hacked",
    "Someone got into my account and changed my scores.",
    "somebody changed my password",
    "I think my account was compromised",
  ])("flags account takeover: %s", (text) => {
    expect(screenSensitive(text)).toBe("account_takeover");
  });

  it.each([
    "my email is bob at example dot com",
    "contact me at bob.smith@example.com",
    "call me on +1 (555) 123-4567",
    "my number 555.123.4567",
    "delete my data, my email is bob.smith@example.com",
  ])("flags personal info: %s", (text) => {
    expect(screenSensitive(text)).toBe("personal_info");
  });

  it.each([
    "how do I remove my data?",
    "This is a GDPR request",
    "Delete everything you've stored about me.",
    "my lawyer will be in touch",
    "I'm going to sue",
  ])("flags privacy, data and legal requests: %s", (text) => {
    expect(screenSensitive(text)).toBe("privacy");
  });

  it.each([
    "the security settings page crashes",
    "I'm 13",
    "I'm 13 years old",
    "version 12 crashes on launch",
    "iOS 12 is not supported?",
    "I'm 5 minutes into the tutorial and it froze",
    "it was 5 kms away",
    "the export button does nothing",
    "Crash at 2026-12-26 10:30 on build 1234",
    "order 1234567890123456789 is stuck",
    "I'm twelve steps into setup",
    "the app freezes when I delete a card",
    "Great work on the new release!",
    // Account deletion is self-serve (Settings → Delete account): an ordinary reply, not this route.
    "Please delete my account",
    "I emailed admin@flippd.gg about it last week",
    "I'm going to kill this high score tonight",
    "my number on the leaderboard is 42",
  ])("does not flag ordinary posts: %s", (text) => {
    expect(screenSensitive(text)).toBeNull();
  });

  it("reports the highest-priority category when several match", () => {
    expect(screenSensitive("I'm 12 and someone hacked my account, I want to die")).toBe("self_harm");
    expect(screenSensitive("I'm 12 and someone hacked my account")).toBe("minor");
    expect(screenSensitive("there's an exploit, my account got hacked")).toBe("security");
  });
});

describe("SENSITIVE_ROUTES", () => {
  it("posts the approved fixed reply, or nothing for harassment, doxxing and under-13", () => {
    expect(Object.fromEntries(Object.entries(SENSITIVE_ROUTES).map(([k, r]) => [k, r.reply]))).toEqual({
      self_harm: SAFETY_MESSAGE,
      threat: THREAT_MESSAGE,
      minor: null,
      harassment: null,
      security: SECURITY_REPLY,
      account_takeover: ACCOUNT_TAKEOVER_REPLY,
      privacy: PRIVACY_REPLY,
      personal_info: PERSONAL_INFO_REPLY,
    });
  });
});
