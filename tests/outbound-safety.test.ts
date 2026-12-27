import { describe, expect, it } from "vitest";
import { cleanOutboundText, OutboundLimiter, type OutboundPolicy } from "../src/outbound-safety.js";
import { DISCLOSURE_LINE } from "../src/approved-texts.js";
import { renderTemplate, MISSING_FIELDS, STATUS_VALUES, type ReportKind } from "../src/community-templates.js";
import { SENSITIVE_ROUTES } from "../src/sensitive-screen.js";
import { textHash } from "../src/text-safety.js";

const GUILD = "100000000000000001";
const POLICY: OutboundPolicy = {
  allowedLinkHosts: ["flippd.app", "docs.example.org"],
  taskPrefixes: ["FOG"],
  internalHosts: ["paperclip.example.net", "paperclip"],
  guildId: GUILD,
};

function clean(text: string, policy: OutboundPolicy = POLICY): string {
  const result = cleanOutboundText(text, policy);
  if (!result.ok) throw new Error(`refused: ${result.reason}`);
  return result.text;
}

function refusal(text: string, policy: OutboundPolicy = POLICY): string {
  const result = cleanOutboundText(text, policy);
  if (result.ok) throw new Error(`accepted: ${result.text}`);
  return result.reason;
}

describe("cleanOutboundText: characters", () => {
  it("strips zero-width and bidi characters", () => {
    expect(clean("Appro\u200Bved")).toBe("Approved");
    expect(clean("\u202Egnp.exe")).toBe("gnp.exe");
  });

  it("folds look-alike letters to Latin", () => {
    expect(clean("\u0410pproved \u2014 Brendan")).toBe("Approved \u2014 Brendan");
  });
});

describe("cleanOutboundText: mentions", () => {
  it("never lets @everyone or @here through", () => {
    expect(clean("hello @everyone and @here")).toBe("hello everyone and here");
    expect(clean("@@everyone")).toBe("everyone");
    expect(clean("@\u200Beveryone")).toBe("everyone");
    expect(clean("\uFF20everyone")).toBe("everyone");
    expect(clean("@EVERYONE")).toBe("EVERYONE");
  });

  it("removes user, role and channel mentions and tidies the gap", () => {
    expect(clean("thanks <@123456789012345678> for this")).toBe("thanks for this");
    expect(clean("<@!123> <@&456> hi <#789>, ok")).toBe("hi, ok");
  });

  it("removes mentions rebuilt by removing another", () => {
    expect(clean("x <@<@1>2> @every<@3>one")).toBe("x everyone");
  });

  it("keeps only the channel mentions the policy lists", () => {
    const policy: OutboundPolicy = { ...POLICY, channelMentions: ["111", "222"] };
    expect(clean("post in **<#111>** or **<#222>**", policy)).toBe("post in **<#111>** or **<#222>**");
    expect(clean("<#111> <#333> <@111> <@&222> <@!111> hi", policy)).toBe("<#111> hi");
    // Removing a mention that is not kept cannot smuggle one in.
    expect(clean("a <@<@1>2> b <#3<@4>33>", policy)).toBe("a b");
    // Without the option every channel mention still goes.
    expect(clean("post in <#111>")).toBe("post in");
  });

  it("is idempotent with kept channel mentions", () => {
    const policy: OutboundPolicy = { ...POLICY, channelMentions: ["111"] };
    for (const text of ["<#111>  <@2>  <#111>", " x<#111><#333>y ", "<#1<@2>11> and @everyone <#111>"]) {
      const once = clean(text, policy);
      expect(clean(once, policy)).toBe(once);
    }
  });
});

describe("cleanOutboundText: refusals", () => {
  it("refuses task identifiers in any case", () => {
    expect(refusal("see FOG-12")).toMatch(/FOG-12/);
    expect(refusal("see fog-7 for details")).toMatch(/task ID/);
    expect(refusal("(FOG\u201312)")).toMatch(/task ID/);
    expect(clean("the FOGGY-12 thing")).toBe("the FOGGY-12 thing");
  });

  it("refuses UUIDs", () => {
    expect(refusal("agent 3f2b8a4e-1c2d-4e5f-8a9b-0c1d2e3f4a5b replied")).toMatch(/UUID/);
  });

  it("refuses masked links", () => {
    expect(refusal("[click](https://evil.example)")).toMatch(/hidden behind text/);
    expect(refusal("[click](<https://flippd.app>)")).toMatch(/hidden behind text/);
  });

  it("refuses internal hosts", () => {
    expect(refusal("http://localhost:3100/FOG/issues/FOG-1")).toMatch(/FOG-1/);
    expect(refusal("http://localhost:3100/dashboard")).toBe("The reply links to localhost, which is internal. Remove the link.");
    expect(refusal("http://paperclip.local")).toMatch(/paperclip\.local, which is internal/);
    expect(refusal("open paperclip.local:3100 in a browser")).toMatch(/paperclip\.local, which is internal/);
    expect(refusal("https://10.0.0.5/x")).toMatch(/internal/);
    expect(refusal("http://2130706433/")).toMatch(/127\.0\.0\.1, which is internal/);
    expect(refusal("http://[::1]:3100/")).toMatch(/internal/);
    expect(refusal("http://paperclip:3100/")).toMatch(/internal/);
    expect(refusal("try 192.168.1.20 instead")).toMatch(/address 192\.168\.1\.20/);
    expect(refusal("see app.paperclip.example.net")).toMatch(/internal/);
    expect(refusal("https://paperclip.example.net/x", { ...POLICY, allowedLinkHosts: ["paperclip.example.net"] })).toMatch(
      /internal/,
    );
    expect(refusal("runs on localhost")).toMatch(/localhost/);
  });

  it("does not treat version strings or ordinary words as hosts", () => {
    expect(clean('header menu \u2192 About \u2192 "Version x.y.z"')).toBe('header menu \u2192 About \u2192 "Version x.y.z"');
    expect(clean("version 1.2.3.4, at home. e.g. this")).toBe("version 1.2.3.4, at home. e.g. this");
    expect(clean("our paperclip mascot")).toBe("our paperclip mascot");
  });

  it("refuses links to sites that are not allowed", () => {
    expect(refusal("see https://evil.example/x")).toBe(
      "The reply links to evil.example, which is not on the list of allowed sites. Remove the link.",
    );
    expect(refusal("see https://flippd.app.evil.example")).toMatch(/not on the list/);
    expect(refusal("see https://flippd.app@evil.example/")).toMatch(/evil\.example/);
    expect(refusal("see 1https://evil.example/")).toMatch(/evil\.example/);
    expect(refusal("ftp://flippd.app/file")).toMatch(/ftp:\/\//);
  });

  it("allows listed hosts and their subdomains, wrapped against previews", () => {
    expect(clean("see https://flippd.app/help.")).toBe("see <https://flippd.app/help>.");
    expect(clean("see https://www.flippd.app/help")).toBe("see <https://www.flippd.app/help>");
    expect(clean("see <https://docs.example.org/a>")).toBe("see <https://docs.example.org/a>");
  });

  it("refuses internal-looking paths even on allowed hosts", () => {
    expect(refusal("https://flippd.app/api/v1/users")).toMatch(/internal system/);
    expect(refusal("https://flippd.app/agents/x")).toMatch(/internal system/);
    expect(refusal("https://flippd.app/issues/")).toMatch(/internal system/);
    expect(refusal("https://flippd.app/paperclip-export")).toMatch(/internal system/);
  });

  it("allows Discord channel links only for the policy guild", () => {
    const link = `https://discord.com/channels/${GUILD}/300000000000000001`;
    expect(clean(`see ${link}`)).toBe(`see <${link}>`);
    expect(clean(`see ${link}/300000000000000002`)).toBe(`see <${link}/300000000000000002>`);
    expect(refusal("see https://discord.com/channels/999999999999999999/300000000000000001")).toMatch(/Discord link/);
    expect(refusal("see https://discord.gg/abcdef")).toMatch(/not on the list/);
    expect(refusal("see https://discord.com/api/webhooks/1/x")).toMatch(/Discord link/);
    expect(refusal(`see ${link}`, { ...POLICY, guildId: null })).toMatch(/Discord link/);
    expect(refusal(`see ${link}`, { ...POLICY, allowedLinkHosts: ["discord.com"], guildId: null })).toMatch(/Discord link/);
  });

  it("refuses empty and over-long text", () => {
    expect(refusal(" \u200B <@123> ")).toMatch(/empty/);
    expect(refusal("a".repeat(1801))).toMatch(/1801 characters/);
    expect(clean("a".repeat(1800))).toHaveLength(1800);
    expect(refusal("a".repeat(11), { ...POLICY, maxLength: 10 })).toMatch(/most allowed is 10/);
  });
});

describe("cleanOutboundText: whitespace and idempotence", () => {
  it("tidies whitespace", () => {
    expect(clean("  one  \n\n\n\ntwo\t\n")).toBe("one\n\ntwo");
  });

  it("returns the same text when cleaning a cleaned text", () => {
    const inputs = [
      "Thanks <@1> \u2014 see https://flippd.app/help and https://discord.com/channels/100000000000000001/3.",
      "\u0410pproved @everyone\r\n\r\n\r\nnext\u00A0line  ",
      "e\u200B\u0301 <https://flippd.app> https://flippd.app/x)",
    ];
    for (const input of inputs) {
      const once = clean(input);
      expect(clean(once)).toBe(once);
    }
  });

  it("passes every rendered community template, and sends the approved fixed texts unchanged", () => {
    const policy: OutboundPolicy = { allowedLinkHosts: [], taskPrefixes: ["FOG"], internalHosts: [], guildId: GUILD };
    const duplicateUrl = `https://discord.com/channels/${GUILD}/300000000000000001`;
    const texts: string[] = [];
    for (const reportKind of ["bug", "feature"] as ReportKind[]) {
      const ctx = { reportKind, duplicateUrl };
      const slotSets: [Parameters<typeof renderTemplate>[0], unknown][] = [
        ["welcome", {}],
        ["logged", {}],
        ...Object.keys(MISSING_FIELDS).map(
          (field) => ["missing_details", { fields: [field] }] as [Parameters<typeof renderTemplate>[0], unknown],
        ),
        ...Object.keys(STATUS_VALUES).map((status) => ["status", { status }] as [Parameters<typeof renderTemplate>[0], unknown]),
        ["safety", { message: "self_harm" }],
        ["safety", { message: "threat" }],
      ];
      for (const [kind, slots] of slotSets) {
        const rendered = renderTemplate(kind, slots, ctx);
        if (!rendered.ok) throw new Error(`${kind}: ${rendered.reason}`);
        texts.push(rendered.text);
      }
    }
    // Approved wording must reach Discord exactly: cleaning may not change a character.
    const fixed = [
      ...texts,
      ...Object.values(SENSITIVE_ROUTES).flatMap((route) => (route.reply ? [route.reply, `${DISCLOSURE_LINE}\n${route.reply}`] : [])),
    ];
    for (const text of fixed) expect(cleanOutboundText(text, policy), text).toEqual({ ok: true, text });

    const duplicate = renderTemplate("duplicate", { duplicateOf: "FOG-9" }, { reportKind: "bug", duplicateUrl });
    if (!duplicate.ok) throw new Error(duplicate.reason);
    // The thread link is wrapped so it shows no preview.
    expect(cleanOutboundText(duplicate.text, policy)).toEqual({
      ok: true,
      text: `Thanks! This one's already being tracked here: <${duplicateUrl}>. Anything you add there helps.`,
    });
  });
});

describe("OutboundLimiter", () => {
  function limiterAt(limits: ConstructorParameters<typeof OutboundLimiter>[0]) {
    const clock = { now: 1_000_000 };
    return { limiter: new OutboundLimiter(limits, () => clock.now), clock };
  }

  function send(limiter: OutboundLimiter, channel: string, text: string): string | null {
    const hash = textHash(text);
    const reason = limiter.check(channel, hash);
    if (reason === null) limiter.record(channel, hash);
    return reason;
  }

  it("cuts a flood off at the per-channel cap", () => {
    const { limiter } = limiterAt({ perChannelPerHour: 10, perHour: 0, maxInARow: 0 });
    let sent = 0;
    let lastReason: string | null = null;
    for (let i = 0; i < 50; i++) {
      const reason = send(limiter, "thread-1", `message ${i}`);
      if (reason === null) sent++;
      else lastReason = reason;
    }
    expect(sent).toBe(10);
    expect(lastReason).toBe("The bot has sent 10 messages in this channel in the last hour.");
    expect(send(limiter, "thread-2", "other channel")).toBeNull();
  });

  it("frees the per-channel budget after an hour", () => {
    const { limiter, clock } = limiterAt({ perChannelPerHour: 2, perHour: 0, maxInARow: 0 });
    expect(send(limiter, "c", "a")).toBeNull();
    expect(send(limiter, "c", "b")).toBeNull();
    expect(send(limiter, "c", "c")).not.toBeNull();
    clock.now += 60 * 60 * 1000;
    expect(send(limiter, "c", "c")).toBeNull();
  });

  it("enforces the global hourly cap across channels", () => {
    const { limiter } = limiterAt({ perChannelPerHour: 0, perHour: 3, maxInARow: 0 });
    expect(send(limiter, "a", "1")).toBeNull();
    expect(send(limiter, "b", "2")).toBeNull();
    expect(send(limiter, "c", "3")).toBeNull();
    expect(send(limiter, "d", "4")).toBe("The bot has sent 3 messages across all channels in the last hour.");
  });

  it("refuses repeating the same text in a channel within the window", () => {
    const { limiter, clock } = limiterAt({ perChannelPerHour: 0, perHour: 0, maxInARow: 0 });
    expect(send(limiter, "c", "same")).toBeNull();
    expect(send(limiter, "c", "same")).toMatch(/already sent this exact text in this channel in the last 24 hours/);
    expect(send(limiter, "other", "same")).toBeNull();
    clock.now += 24 * 60 * 60 * 1000;
    expect(send(limiter, "c", "same")).toBeNull();
  });

  it("stops the 4th post in a row until a person speaks", () => {
    const { limiter } = limiterAt({ perChannelPerHour: 0, perHour: 0, maxInARow: 3 });
    expect(send(limiter, "t", "1")).toBeNull();
    expect(send(limiter, "t", "2")).toBeNull();
    expect(send(limiter, "t", "3")).toBeNull();
    expect(send(limiter, "t", "4")).toBe(
      "This thread has had 3 bot replies in a row with no answer; wait for the member to reply.",
    );
    limiter.noteHumanMessage("t");
    expect(send(limiter, "t", "4")).toBeNull();
  });

  it("lets status updates hours apart through: a run of bot posts ends when the last is an hour old", () => {
    const { limiter, clock } = limiterAt({ perChannelPerHour: 0, perHour: 0, maxInARow: 3 });
    // logged, planned, in progress: days apart, nobody answers.
    for (const status of ["logged", "planned", "in_progress"]) {
      expect(send(limiter, "t", status)).toBeNull();
      clock.now += 2 * 24 * 60 * 60 * 1000;
    }
    expect(send(limiter, "t", "fixed")).toBeNull();
    // A fast loop is still stopped.
    clock.now += 60 * 1000;
    expect(send(limiter, "t", "a")).toBeNull();
    expect(send(limiter, "t", "b")).toBeNull();
    expect(send(limiter, "t", "c")).toMatch(/3 bot replies in a row/);
    clock.now += 59 * 60 * 1000;
    expect(send(limiter, "t", "c")).toMatch(/3 bot replies in a row/);
    clock.now += 60 * 1000;
    expect(send(limiter, "t", "c")).toBeNull();
  });

  it("check does not record anything", () => {
    const { limiter } = limiterAt({ perChannelPerHour: 1, perHour: 1, maxInARow: 1 });
    for (let i = 0; i < 5; i++) expect(limiter.check("c", textHash("x"))).toBeNull();
  });

  it("applies new limits from setLimits", () => {
    const { limiter } = limiterAt({ perChannelPerHour: 0, perHour: 0, maxInARow: 0 });
    expect(send(limiter, "c", "1")).toBeNull();
    limiter.setLimits({ perChannelPerHour: 1, perHour: 0, maxInARow: 0 });
    expect(send(limiter, "c", "2")).toBe("The bot has sent 1 message in this channel in the last hour.");
    limiter.setLimits({ perChannelPerHour: 0, perHour: 0, maxInARow: 0, repeatWindowMs: 0 });
    expect(send(limiter, "c", "1")).toBeNull();
  });
});
