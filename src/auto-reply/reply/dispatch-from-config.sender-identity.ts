import { getRequesterProfile } from "../requester-profile.js";
import type { MsgContext } from "../templating.js";

/**
 * Captures the authenticated requester before before_dispatch hooks run, so a web
 * dispatch gate can fail closed on it; the identity never reaches the model prompt.
 */
export function captureBeforeDispatchSenderIdentity(ctx: MsgContext) {
  const requester = getRequesterProfile(ctx);
  const requesterIdentity = requester
    ? { authenticatedUserId: requester.authenticatedUserId, requesterProfileId: requester.id }
    : {};
  return (senderE164: string | undefined) => ({ senderE164, ...requesterIdentity });
}
