const DEFAULT_MAX_PAYLOAD_BYTES = 25 * 1024 * 1024;
const MAX_CONFIGURABLE_PAYLOAD_BYTES = 512 * 1024 * 1024;

/**
 * Resolve the authenticated frame ceiling. OPENCLAW_GATEWAY_MAX_PAYLOAD_MB can only raise
 * the default: chat attachments travel base64 inside one frame, so any
 * agents.defaults.mediaMaxMb above ~18.5 MB is unreachable until the frame grows with it.
 */
export function resolveGatewayMaxPayloadBytes(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.OPENCLAW_GATEWAY_MAX_PAYLOAD_MB?.trim();
  const mb = raw ? Number(raw) : Number.NaN;
  if (!Number.isFinite(mb)) {
    return DEFAULT_MAX_PAYLOAD_BYTES;
  }
  return Math.min(
    MAX_CONFIGURABLE_PAYLOAD_BYTES,
    Math.max(DEFAULT_MAX_PAYLOAD_BYTES, Math.floor(mb * 1024 * 1024)),
  );
}

// Keep server maxPayload aligned with gateway client maxPayload so high-res canvas snapshots
// don't get disconnected mid-invoke with "Max payload size exceeded". Session and worker owners
// share this limit, so it lives outside the Gateway server graph.
export const MAX_PAYLOAD_BYTES = resolveGatewayMaxPayloadBytes();
