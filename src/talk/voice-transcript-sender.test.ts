import { describe, expect, it } from "vitest";
import { buildAttributedVoiceMessage } from "./voice-transcript-sender.js";

describe("persisted speech attribution", () => {
  const sender = {
    id: "profile-speaker",
    name: "Ada Lovelace",
    identity: { type: "profile" as const, id: "profile-speaker" },
  };

  it("attributes user speech to the profile that spoke it", () => {
    const message = buildAttributedVoiceMessage({
      role: "user",
      text: "user words",
      timestamp: 1,
      provider: "openai",
      sender,
    });
    expect(message).toHaveProperty("__openclaw", {
      senderId: "profile-speaker",
      senderName: "Ada Lovelace",
      senderIdentity: { type: "profile", id: "profile-speaker" },
    });
  });

  it("keeps unattributed user speech and assistant speech without sender metadata", () => {
    const base = { text: "words", timestamp: 1, provider: "openai" };
    expect(buildAttributedVoiceMessage({ ...base, role: "user" })).not.toHaveProperty("__openclaw");
    expect(buildAttributedVoiceMessage({ ...base, role: "assistant", sender })).not.toHaveProperty(
      "__openclaw",
    );
  });
});
