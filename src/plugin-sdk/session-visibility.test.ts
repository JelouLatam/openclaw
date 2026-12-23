import { afterEach, describe, expect, it, vi } from "vitest";
import { createDeferred } from "../../test/helpers/promise.js";
import { GatewayCredentialsRequiredError } from "../gateway/call.js";
import { GatewayClientRequestError } from "../gateway/client.js";
import { classifyLookupFailure, lookupFailedDenialSuffix } from "./session-visibility-internal.js";
import {
  createAgentToAgentPolicy,
  createSessionVisibilityChecker,
  createSessionVisibilityGuard,
  createSessionVisibilityRowChecker,
} from "./session-visibility.js";

const defaults = {
  action: "history",
  requesterSessionKey: "agent:main:main",
  visibility: "self",
  a2aPolicy: createAgentToAgentPolicy({}),
} as const;
const denied = (error: string) => ({ allowed: false, status: "forbidden", error });
const historyRestricted =
  "Session history visibility is restricted. Set tools.sessions.visibility=all to allow cross-agent access; use tools.agentToAgent to restrict permitted agent pairs.";
const workAgent = {
  requesterAgentId: "work",
  visibility: "agent",
  defaultAgentId: "main",
} as const;
const grantFor = (expectedSessionId: string) => ({ expectedSessionId });
const { resolveScopedAccess: resolveScoped, resolveScopedAccessAsync: resolveScopedAsync } =
  createSessionVisibilityChecker;
function direct(options: Partial<Parameters<typeof createSessionVisibilityChecker>[0]>) {
  return createSessionVisibilityChecker({ ...defaults, spawnedKeys: null, ...options });
}
function rowChecker(options: Partial<Parameters<typeof createSessionVisibilityRowChecker>[0]>) {
  return createSessionVisibilityRowChecker({ ...defaults, ...options });
}
const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0).toReversed()) {
    cleanup();
  }
});
function registerProvider(
  ...args: Parameters<typeof createSessionVisibilityChecker.registerScopedAccessProvider>
) {
  const unregister = createSessionVisibilityChecker.registerScopedAccessProvider(...args);
  cleanups.push(unregister);
  return unregister;
}

describe("scoped session access providers", () => {
  const scopedRequest = {
    action: "history",
    requesterSessionKey: "agent:main:requester",
    targetSessionKey: "agent:main:target",
  } as const;

  it("keeps synchronous checks fresh while the async companion reads current state", async () => {
    let expectedSessionId = "first-incarnation";
    const provider = () => grantFor(expectedSessionId);
    registerProvider(provider, {
      resolveAsync: async () => grantFor(`async-${expectedSessionId}`),
    });
    const params = { ...defaults, ...scopedRequest };
    const checker = direct(params);
    const guard = await createSessionVisibilityGuard(params);
    for (const incarnation of ["first-incarnation", "second-incarnation"]) {
      expectedSessionId = incarnation;
      const grant = { allowed: true, expectedSessionId };
      expect(checker.check(scopedRequest.targetSessionKey)).toEqual(grant);
      expect(guard.check(scopedRequest.targetSessionKey)).toEqual(grant);
      expect(resolveScoped(scopedRequest)).toEqual(grantFor(expectedSessionId));
      await expect(resolveScopedAsync(scopedRequest)).resolves.toEqual(
        grantFor(`async-${incarnation}`),
      );
    }
  });

  it("discards an awaited grant after unregister-and-replace of the same callback", async () => {
    const pending = createDeferred<{ expectedSessionId: string }>();
    const provider = () => grantFor("sync-incarnation");
    const unregister = registerProvider(provider, {
      resolveAsync: () => pending.promise,
    });
    const resolving = resolveScopedAsync(scopedRequest);
    unregister();
    registerProvider(provider, {
      resolveAsync: async () => grantFor("replacement-incarnation"),
    });
    pending.resolve(grantFor("retired-incarnation"));
    await expect(resolving).resolves.toBeUndefined();
    unregister();
    await expect(resolveScopedAsync(scopedRequest)).resolves.toEqual(
      grantFor("replacement-incarnation"),
    );
  });

  it("preserves provider order and skips registrations retired while an earlier provider awaits", async () => {
    const pending = createDeferred<undefined>();
    registerProvider(() => undefined, {
      resolveAsync: () => pending.promise,
    });
    const unregisterSecond = registerProvider(() => grantFor("retired-second"));
    registerProvider(() => grantFor("third"));
    const resolving = resolveScopedAsync(scopedRequest);
    unregisterSecond();
    pending.resolve(undefined);
    await expect(resolving).resolves.toEqual(grantFor("third"));
  });

  it.each([
    ["configured default", "main", "agent", historyRestricted],
    [
      "missing owner",
      undefined,
      "all",
      "Session history denied because target agent ownership is unavailable.",
    ],
  ] as const)("denies unscoped rows with %s", (_name, defaultAgentId, visibility, error) => {
    const checker = direct({
      requesterAgentId: "work",
      requesterSessionKey: "agent:work:main",
      defaultAgentId,
      visibility,
    });
    expect(checker.check("main")).toEqual(denied(error));
  });

  it("accepts a legacy Set spawnedKeys input on the exported checker", () => {
    const checker = direct({
      visibility: "tree",
      spawnedKeys: new Set(["agent:main:subagent:child-1"]),
    });

    expect(checker.check("agent:main:subagent:child-1")).toEqual({ allowed: true });
    expect(checker.check("agent:main:subagent:unrelated")).toEqual(
      denied(
        "Session history visibility is restricted to the current session tree (tools.sessions.visibility=tree).",
      ),
    );
  });

  it("gives the canonical main session agent-wide access under tree visibility", () => {
    const checker = rowChecker({
      requesterSessionKey: "agent:main:work",
      mainSessionKey: "agent:main:work",
      visibility: "tree",
    });

    expect(checker.check({ key: "agent:main:telegram:group:unspawned" })).toEqual({
      allowed: true,
    });
  });

  it("keeps exact and current self aliases available without a configured default", () => {
    const checker = direct({
      requesterAgentId: "work",
      requesterSessionKey: "main",
    });

    expect(checker.check("main")).toEqual({ allowed: true });
    expect(checker.check("current")).toEqual({ allowed: true });
  });

  it.each([
    ["explicit row ownership", "history", "main", historyRestricted],
    [
      "configured default without row metadata",
      "send",
      undefined,
      "Session send visibility is restricted. Configure agents.entries.<id>.tools.agentToAgent.send for explicit send-only destinations, or tools.sessions.visibility=all for shared access. Global agent-to-agent and sandbox limits still apply.",
    ],
  ] as const)("honors %s for bare requester aliases", (_name, action, agentId, error) => {
    const checker = rowChecker({ ...workAgent, action, requesterSessionKey: "main" });
    expect(checker.check({ key: "main", agentId })).toEqual(denied(error));
  });

  it("grants only the exact requester, target, and action supplied by a provider", () => {
    const makeChecker = (action: "history" | "send") =>
      direct({
        action,
        requesterAgentId: "main",
        requesterSessionKey: "agent:main:clickclack:channel:discussion",
        visibility: "tree",
        spawnedKeys: new Set(),
      });
    const history = makeChecker("history");
    const send = makeChecker("send");
    const target = "agent:main:main";

    expect(history.check(target).allowed).toBe(false);
    const unregister = registerProvider((request) =>
      request.action === "history" &&
      request.requesterSessionKey === "agent:main:clickclack:channel:discussion" &&
      request.targetSessionKey === target
        ? grantFor("main-incarnation")
        : undefined,
    );
    expect(history.check(target)).toEqual({
      allowed: true,
      expectedSessionId: "main-incarnation",
    });
    expect(send.check(target).allowed).toBe(false);
    expect(history.check("agent:main:other").allowed).toBe(false);
    unregister();
    expect(history.check(target).allowed).toBe(false);
  });

  it("keeps incognito sessions hidden from scoped and ownership grants", () => {
    const requesterSessionKey = "agent:main:main";
    const targetSessionKey = "agent:main:dashboard:incognito-private";
    const expected = denied(`Session not visible from session tools: ${targetSessionKey}`);
    registerProvider(() => grantFor("incognito-incarnation"));
    const checker = direct({
      requesterSessionKey,
      mainSessionKey: requesterSessionKey,
      visibility: "tree",
      spawnedKeys: new Set([targetSessionKey]),
    });
    const row = rowChecker({
      requesterSessionKey,
      mainSessionKey: requesterSessionKey,
      visibility: "tree",
    });

    expect(checker.check(targetSessionKey)).toEqual(expected);
    expect(row.check({ key: targetSessionKey, spawnedBy: requesterSessionKey })).toEqual(expected);
  });

  it("fails closed when a provider throws", () => {
    registerProvider(() => {
      throw new Error("provider failure");
    });
    const checker = direct({
      action: "status",
      requesterAgentId: "main",
      requesterSessionKey: "agent:main:requester",
    });
    expect(checker.check("agent:main:target").allowed).toBe(false);
  });
});

it("requires both requester and target to match a configured allow entry", () => {
  const policy = createAgentToAgentPolicy({
    tools: { agentToAgent: { enabled: true, allow: ["main"] } },
  });
  expect(policy.isAllowed("main", "ops")).toBe(false);
  expect(policy.isAllowed("ops", "main")).toBe(false);
  expect(policy.isAllowed("main", "main")).toBe(true);
});

it.each([
  [[" "], false],
  [["ops-*"], true],
  [["*"], true],
] as const)("matches only explicit send destinations: %s", (destinations, allowed) => {
  const send = [...destinations];
  const a2aPolicy = createAgentToAgentPolicy({
    agents: { entries: { ReSeArCh: { tools: { agentToAgent: { send } } } } },
  });
  expect(a2aPolicy.isAllowed("research", "ops-west")).toBe(true);
  for (const visibility of ["agent", "all"] as const) {
    const checker = rowChecker({
      action: "send",
      requesterSessionKey: "agent:research:main",
      visibility,
      a2aPolicy,
    });
    expect(checker.check({ key: "agent:ops-west:main" }).allowed).toBe(allowed);
  }
});

describe("OPENCLAW_ISOLATE_DIRECT_SESSIONS", () => {
  const ana = "agent:atlas:slack:team:direct:u1";
  const requester = `${ana}:thread:1.1`;
  const bob = "agent:atlas:slack:team:direct:u2:thread:2.2";
  const helper = "agent:atlas:subagent:h1";
  const isolated = { ...createAgentToAgentPolicy({}), isolateDirect: true };
  const check = (
    requesterSessionKey: string,
    row: Parameters<ReturnType<typeof rowChecker>["check"]>[0],
    options: Partial<Parameters<typeof rowChecker>[0]> = {},
  ) =>
    rowChecker({ requesterSessionKey, visibility: "all", a2aPolicy: isolated, ...options }).check(
      row,
    ).allowed;

  it.each([
    ["another person's thread", requester, bob, false],
    ["another person's plain DM", requester, "agent:atlas:direct:u2", false],
    ["the same peer id on another channel", requester, "agent:atlas:whatsapp:direct:u1", false],
    ["a DM from a dashboard chat", "agent:atlas:dashboard:d1", bob, false],
    ["a DM from another agent", "agent:support:main", bob, false],
    ["a DM from the main session", "agent:atlas:main", bob, false],
    ["a main-session DM thread", requester, "agent:atlas:main:thread:3.3", false],
    ["another thread of the same person", requester, `${ana}:thread:9.9`, true],
    ["the current session", requester, requester, true],
    ["a dashboard chat", requester, "agent:atlas:dashboard:d1", true],
    ["a channel thread", requester, "agent:atlas:slack:channel:c1:thread:4.4", true],
    ["another agent's session", requester, "agent:support:subagent:case-1", true],
  ])("%s", (_name, from, key, allowed) => {
    for (const action of ["history", "list", "status", "send"] as const) {
      expect(check(from, { key }, { action })).toBe(allowed);
    }
  });

  it("covers what a direct conversation spawned, except for its own requester", () => {
    const row = { key: helper, childOwnerSessionKeys: [bob] };
    expect(check(requester, row)).toBe(false);
    expect(check("agent:atlas:dashboard:d1", { key: helper, spawnedBy: bob })).toBe(false);
    expect(check(bob, row)).toBe(true);
    expect(check(requester, { key: helper, childOwnerSessionKeys: [requester] })).toBe(true);
  });

  it("is off unless the environment turns it on", () => {
    vi.stubEnv("OPENCLAW_ISOLATE_DIRECT_SESSIONS", "1");
    cleanups.push(() => vi.unstubAllEnvs());
    expect(createAgentToAgentPolicy({}).isolateDirect).toBe(true);
    vi.stubEnv("OPENCLAW_ISOLATE_DIRECT_SESSIONS", "0");
    expect(check(requester, { key: bob }, { a2aPolicy: createAgentToAgentPolicy({}) })).toBe(true);
    expect(
      rowChecker({ requesterSessionKey: requester, visibility: "all", a2aPolicy: isolated }).check({
        key: bob,
      }),
    ).toEqual(
      denied("Session history denied: the target is another person's direct conversation."),
    );
  });
});

describe("classifyLookupFailure", () => {
  const transportError = (code: number) =>
    Object.assign(new Error("gateway transport failed"), {
      name: "GatewayTransportError",
      kind: "closed",
      connectionDetails: {},
      code,
    });
  it.each([
    [
      "retryable request",
      new GatewayClientRequestError({
        code: "UNAVAILABLE",
        message: "transport timeout",
        retryable: true,
      }),
      "transient",
    ],
    ["transport 1013", transportError(1013), "transient"],
    ["transport 1008", transportError(1008), "unknown"],
    [
      "pre-connect auth",
      new GatewayCredentialsRequiredError({
        method: "sessions.list",
        configPath: "/tmp/openclaw.json",
      }),
      "credentials",
    ],
  ] as const)("classifies %s", (_name, error, expected) => {
    expect(classifyLookupFailure(error)).toBe(expected);
  });

  it("renders cause-appropriate denial suffixes", () => {
    expect(lookupFailedDenialSuffix("transient")).toMatch(/transient\); retry/i);
    expect(lookupFailedDenialSuffix("credentials")).toMatch(
      /check gateway configuration and credentials/i,
    );
    expect(lookupFailedDenialSuffix("unknown")).toMatch(/inspect OpenClaw logs/i);
    expect(lookupFailedDenialSuffix("unknown")).not.toMatch(/credentials|retry/i);
  });
});
