import { describe, expect, it } from "vitest";
import { screenSensitive } from "../src/sensitive-screen.js";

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
  ])("flags self-harm: %s", (text) => {
    expect(screenSensitive(text)).toBe("self_harm");
  });

  it.each([
    "I'm 12 and I love this app",
    "im 12",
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
    "I found a security issue in the login page",
    "There's an XSS in the profile bio",
    "I can take over other accounts with this",
    "sql injection in search",
    "you can bypass 2fa by refreshing",
    "your api key leaked in the page source",
    "I think there's a vulnerability here",
    "my account got hacked",
    "does Flippd have a bug bounty?",
    "IDOR on the orders endpoint",
  ])("flags security reports: %s", (text) => {
    expect(screenSensitive(text)).toBe("security");
  });

  it.each([
    "Please delete my account",
    "how do I remove my data?",
    "This is a GDPR request",
    "my email is bob at example dot com",
    "contact me at bob.smith@example.com",
    "call me on +1 (555) 123-4567",
    "my number 555.123.4567",
    "someone's address was posted in general",
    "he doxxed me",
  ])("flags personal data: %s", (text) => {
    expect(screenSensitive(text)).toBe("personal_data");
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
  ])("does not flag ordinary posts: %s", (text) => {
    expect(screenSensitive(text)).toBeNull();
  });

  it("reports the highest-priority category when several match", () => {
    expect(screenSensitive("I'm 12 and someone hacked my account, I want to die")).toBe("self_harm");
    expect(screenSensitive("I'm 12 and someone hacked my account")).toBe("minor");
    expect(screenSensitive("my account got hacked, please delete my account")).toBe("security");
  });
});
