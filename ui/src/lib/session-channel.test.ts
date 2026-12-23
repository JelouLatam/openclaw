import { describe, expect, it } from "vitest";
import { sessionChannelFaceName } from "./session-channel.ts";

describe("sessionChannelFaceName", () => {
  const slack = { channel: "slack", channelLabel: "Slack" };

  it.each([
    [
      "a contact",
      { ...slack, kind: "direct" as const, conversation: "Daniela Martin" },
      "Daniela Martin",
    ],
    [
      "a room without its sigil",
      { ...slack, kind: "channel" as const, conversation: "#sales" },
      "sales",
    ],
    [
      "the channel for a thread title",
      { ...slack, kind: "thread" as const, conversation: "Slack thread #a: hi" },
      "Slack",
    ],
    ["the channel without a name", { ...slack, kind: "direct" as const }, "Slack"],
    [
      "the channel for a name of only symbols",
      { ...slack, kind: "group" as const, conversation: "##" },
      "Slack",
    ],
  ])("uses %s", (_label, presentation, expected) => {
    expect(sessionChannelFaceName(presentation)).toBe(expected);
  });
});
