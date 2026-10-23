import type { ResponseFrame } from "../../../../packages/gateway-protocol/src/index.js";
import { ErrorCodes, errorShape } from "../../../../packages/gateway-protocol/src/index.js";
import { READ_SCOPE, SESSION_READ_SCOPE } from "../../operator-scopes.js";
import type { GatewayRequestContext } from "../../server-methods/types.js";
import type { GatewayWsClient } from "../ws-types.js";
import type { GatewayWsMessageHandlerParams } from "./message-handler-types.js";
import {
  ConnectionReadRateLimiter,
  formatReadRateLimit,
  resolveReadRateLimitOptions,
} from "./read-rate-limit.js";

/**
 * Rejects operator reads over one connection's budget before the request start queue,
 * so a runaway read loop on one socket cannot occupy the slots every other connection shares.
 */
export function createReadRateLimitGuard(
  handler: Pick<
    GatewayWsMessageHandlerParams,
    "connId" | "getMethodRegistry" | "setCloseCause" | "close" | "logGateway"
  >,
) {
  const { connId, getMethodRegistry, setCloseCause, close, logGateway } = handler;
  const readRateLimiter = new ConnectionReadRateLimiter();
  return (
    req: { id: string; method: string },
    client: GatewayWsClient,
    admission: "continuation" | undefined,
    context: GatewayRequestContext,
    sendResponse: (frame: ResponseFrame) => unknown,
  ): boolean => {
    if (admission === "continuation" || client.connect.role !== "operator") {
      return false;
    }
    const scope = getMethodRegistry?.()?.getScope(req.method);
    if (scope !== READ_SCOPE && scope !== SESSION_READ_SCOPE) {
      return false;
    }
    const options = resolveReadRateLimitOptions(
      context.getRuntimeConfig?.()?.gateway?.readRateLimit,
    );
    const decision = readRateLimiter.consume(req.method, options);
    if (decision.allowed) {
      return false;
    }
    const limit = formatReadRateLimit(options);
    sendResponse({
      type: "res",
      id: req.id,
      ok: false,
      error: errorShape(
        ErrorCodes.UNAVAILABLE,
        `rate limit exceeded for ${req.method}; retry after ${Math.ceil(decision.retryAfterMs / 1000)}s`,
        {
          retryable: true,
          retryAfterMs: decision.retryAfterMs,
          details: { method: req.method, limit },
        },
      ),
    });
    if (decision.rejections === 1 || decision.rejections % 1000 === 0 || decision.shouldClose) {
      logGateway.warn(
        `read rate-limited method=${req.method} connId=${connId} rejections=${decision.rejections} limit="${limit}"${decision.shouldClose ? " closing" : ""}`,
      );
    }
    if (decision.shouldClose) {
      setCloseCause("read-rate-limit", { method: req.method, rejections: decision.rejections });
      queueMicrotask(() => close(1008, "read rate limit exceeded"));
    }
    return true;
  };
}
