import { buildPersistedUserTurnMetadata } from "../sessions/user-turn-transcript.metadata.js";
import type { UserTurnInput } from "../sessions/user-turn-transcript.types.js";
import { buildPersistedVoiceMessage } from "./voice-transcript.js";

/** Who spoke a user turn; server-only because sender metadata uses Gateway session code. */
export type VoiceTranscriptSender = UserTurnInput["sender"];

/**
 * Builds a persisted voice message and attributes user speech to the authenticated speaker.
 * Kept apart from `voice-transcript.ts`, which the Control UI bundle also imports.
 */
export function buildAttributedVoiceMessage(
  params: Parameters<typeof buildPersistedVoiceMessage>[0] & { sender?: VoiceTranscriptSender },
): Record<string, unknown> {
  const { sender, ...rest } = params;
  const message = buildPersistedVoiceMessage(rest);
  if (params.role !== "user") {
    return message;
  }
  const metadata = buildPersistedUserTurnMetadata({ sender }, []);
  return Object.keys(metadata).length > 0 ? { ...message, __openclaw: metadata } : message;
}
