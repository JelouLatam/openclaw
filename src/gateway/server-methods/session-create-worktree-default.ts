import type { SessionsCreateParams } from "../../../packages/gateway-protocol/src/index.js";
import { resolveAgentMainSessionKey } from "../../config/sessions/main-session.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { loadGatewaySessionEntryReadOnlyInWorker } from "../session-utils-store-worker.js";
import { shouldDefaultSessionWorktree } from "../session-worktree-default.js";

/**
 * With `worktreeNewSessions`, marks a `sessions.create` request for a new, non-main session of
 * a Git-workspace agent to start in a managed worktree.
 */
export async function applySessionCreateWorktreeDefault(params: {
  cfg: OpenClawConfig;
  request: SessionsCreateParams;
  key: string | undefined;
  agentId: string;
  via: string;
}): Promise<void> {
  const { cfg, request, key, agentId } = params;
  if (
    await shouldDefaultSessionWorktree({
      cfg,
      request,
      agentId,
      via: params.via,
      existingSession: Boolean(
        key && (await loadGatewaySessionEntryReadOnlyInWorker({ cfg, key, agentId })).entry,
      ),
      mainSession: key !== undefined && key === resolveAgentMainSessionKey({ cfg, agentId }),
    })
  ) {
    request.worktree = true;
  }
}
