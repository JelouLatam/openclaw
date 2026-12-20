import { channel } from "node:diagnostics_channel";
import type { ErrorShape, ResponseFrame } from "../../packages/gateway-protocol/src/index.js";
import { READ_SCOPE, SESSION_READ_SCOPE } from "./operator-scopes.js";
import type { GatewayWsClient } from "./server/ws-types.js";

const meter = channel("jelou.team.profile-read.v1");
const responses = new WeakMap<
  object,
  { profile: string | null; kind: "history" | "rpc"; payload: unknown }
>();

type Recipient = Pick<
  GatewayWsClient,
  | "connect"
  | "authenticatedUserProfile"
  | "preparedRecipientProfileId"
  | "authenticatedUserId"
  | "internal"
>;

function profileFor(client: Recipient): string | null | undefined {
  if (
    process.env.JELOU_TEAM_PROFILE_READ_METER !== "1" ||
    (client.connect.role ?? "operator") !== "operator"
  ) {
    return undefined;
  }
  return (
    client.authenticatedUserProfile?.profileId ??
    client.preparedRecipientProfileId ??
    (client.authenticatedUserId || client.internal?.authenticatedControlUi ? null : undefined)
  );
}

function allowed(
  profile: string | null | undefined,
  kind: string,
  bytes: number,
  rows = 0,
  agent?: string,
): boolean {
  if (profile === undefined) {
    return true;
  }
  if (profile === null) {
    return false;
  }
  // A protected read needs an affirmative decision from the Team plugin.
  const reading = { profile, kind, bytes, rows, agent, allowed: false };
  meter.publish(reading);
  return reading.allowed === true;
}

function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" ? (value as Record<string, unknown>) : {};
}

function countRows(payload: unknown): number {
  if (Array.isArray(payload)) {
    return payload.length;
  }
  const data = record(payload);
  let rows = 0;
  for (const key of ["messages", "sessions", "rows", "records", "items", "results", "entries"]) {
    const items = data[key];
    if (Array.isArray(items)) {
      rows += items.length;
    }
  }
  return rows;
}

function agentScope(payload: unknown): string | undefined {
  const data = record(payload);
  const session = record(data.sessionInfo);
  const key = session.key ?? data.sessionKey ?? data.key;
  const id =
    session.agentId ??
    data.agentId ??
    (typeof key === "string" ? key.match(/^agent:([\w-]{1,80}):/i)?.[1] : undefined);
  return typeof id === "string" && /^[\w-]{1,80}$/.test(id) ? id.toLowerCase() : undefined;
}

export function markProfileRead(
  frame: ResponseFrame,
  client: Recipient,
  method: string,
  scope: string | undefined,
): void {
  if (!frame.ok || (scope !== READ_SCOPE && scope !== SESSION_READ_SCOPE)) {
    return;
  }
  const profile = profileFor(client);
  if (profile !== undefined) {
    const kind = /^(chat\.(history|startup)|sessions\.|controlUi\.)/.test(method) ? "history" : "rpc";
    responses.set(frame, { profile, kind, payload: frame.payload });
  }
}

export function profileReadRejection(frame: object, bytes: number): ErrorShape | undefined {
  const entry = responses.get(frame);
  if (!entry) {
    return undefined;
  }
  const { profile, kind, payload } = entry;
  const agent = kind === "history" ? agentScope(payload) : undefined;
  if (allowed(profile, kind, bytes, countRows(payload), agent)) {
    return undefined;
  }
  return {
    code: "UNAVAILABLE",
    message: "Límite de lectura temporal. Intenta más tarde.",
    retryable: true,
    retryAfterMs: 60_000,
  };
}

export function allowProfileReadEvent(client: Recipient, event: string, bytes: number): boolean {
  return (
    !/^(chat|agent|session|sessions)(\.|$)/.test(event) || allowed(profileFor(client), "event", bytes)
  );
}

export function allowProfileReadArtifact(client: Recipient, bytes: number): boolean {
  return bytes === 0 || allowed(profileFor(client), "artifact", bytes, 1);
}
