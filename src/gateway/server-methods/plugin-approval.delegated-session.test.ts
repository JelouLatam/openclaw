// A person's delegated work keeps their approval capability; unattended work never gains it.
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi, type TestContext } from "vitest";
import { createOperationalRunInstanceRef } from "../../agents/admitted-run-context.js";
import type { EmbeddedRunTrigger } from "../../agents/run-trigger.js";
import { callNativeSubagentGateway } from "../../agents/subagents/spawn/subagent-spawn-gateway.js";
import { withGatewayToolCallerIdentity } from "../../agents/tools/gateway-caller-context.js";
import { callAgentToolGatewayRequest } from "../../agents/tools/in-process-gateway.js";
import { startSessionsSendAgentRun } from "../../agents/tools/sessions-send-tool.delivery.js";
import type { SessionEntry } from "../../config/sessions.js";
import { replaceSessionEntry } from "../../config/sessions/session-accessor.js";
import type { PluginApprovalRequestPayload } from "../../infra/plugin-approvals.js";
import { normalizeLegacySessionEntryDelivery } from "../../infra/state-migrations.legacy-session-store.js";
import { withPluginRuntimeGatewayRequestScope } from "../../plugins/runtime/gateway-request-scope.js";
import { withTestDir } from "../../test-helpers/temp-dir.js";
import { createTestApprovalManager } from "../exec-approval-manager.test-support.js";
import { createGatewayMethodRegistry } from "../methods/registry.js";
import { captureGatewayOperatorRunAuthority } from "../operator-run-authority.js";
import {
  createContext,
  createOperatorClient,
} from "../server-plugin-in-process-dispatch.test-support.js";
import { createPluginApprovalHandlers } from "./plugin-approval.js";
import type { GatewayRequestContext, GatewayRequestOptions } from "./types.js";

const startTurn = vi.hoisted(() => vi.fn());
const waitForTurn = vi.hoisted(() => vi.fn());

vi.mock("../agent-turn/agent-turn-service.js", () => ({
  createAgentTurnService: () => ({ startTurn, waitForTurn }),
}));

type Client = NonNullable<GatewayRequestOptions["client"]>;
type Captured = Awaited<ReturnType<typeof captureGatewayOperatorRunAuthority>>;
type Via = "spawn" | "send";

const PARENT = "agent:main:whatsapp:direct:+15555550101";
const CHILD = "agent:main:dashboard:11111111-1111-4111-8111-111111111111";
const GRANDCHILD = "agent:main:dashboard:22222222-2222-4222-8222-222222222222";
const PERSON_SCOPES = ["operator.read", "operator.write", "operator.approvals"];

async function withApprovalGateway(
  testContext: TestContext,
  run: (gateway: {
    context: GatewayRequestContext;
    manager: ReturnType<typeof createTestApprovalManager<PluginApprovalRequestPayload>>;
  }) => Promise<void>,
) {
  await withTestDir({ prefix: "openclaw-delegated-approvals-" }, async (tmpDir) => {
    const storePath = path.join(tmpDir, "sessions.json");
    await replaceSessionEntry(
      { storePath, sessionKey: PARENT },
      normalizeLegacySessionEntryDelivery({
        sessionId: "parent",
        updatedAt: 1,
        lastChannel: "whatsapp",
        lastTo: "+15555550101",
      } as SessionEntry),
    );
    for (const [sessionKey, spawnedBy] of [
      [CHILD, PARENT],
      [GRANDCHILD, CHILD],
    ]) {
      await replaceSessionEntry({ storePath, sessionKey }, {
        sessionId: sessionKey,
        updatedAt: 1,
        spawnedBy,
      } as SessionEntry);
    }
    const cfg = { session: { store: storePath } };
    const manager = createTestApprovalManager<PluginApprovalRequestPayload>(testContext, {
      approvalKind: "plugin",
    });
    const handlers = createPluginApprovalHandlers(manager);
    const context = createContext();
    Object.assign(context, {
      resolveGatewayContext: () => context,
      getRuntimeConfig: () => cfg,
      broadcast: vi.fn(),
      hasExecApprovalClients: () => false,
      logGateway: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() },
    });
    context.getGatewayMethodRegistry = () =>
      createGatewayMethodRegistry(
        (["plugin.approval.request", "plugin.approval.resolve"] as const).map((name) => ({
          name,
          scope: "operator.approvals",
          owner: { kind: "core" as const, area: "approvals" },
          handler: handlers[name]!,
        })),
      );
    await run({ context, manager });
  });
}

/** Runs `run` as one turn's tool call, the way an admitted embedded run does. */
async function asTurn<T>(
  params: {
    context: GatewayRequestContext;
    sessionKey: string;
    trigger?: EmbeddedRunTrigger;
    client?: Client;
    operatorAuthority?: Captured;
  },
  run: () => Promise<T>,
): Promise<T> {
  const turn = () =>
    withGatewayToolCallerIdentity(
      {
        agentId: "main",
        sessionKey: params.sessionKey,
        operationalRunInstance: createOperationalRunInstanceRef(`run:${params.sessionKey}`),
        receiptAuthority: () => true,
        gatewayContextResolver: () => params.context,
        ...(params.trigger ? { trigger: params.trigger } : {}),
        ...(params.operatorAuthority
          ? { operatorAuthority: params.operatorAuthority.authority }
          : {}),
      },
      run,
    );
  return params.client
    ? await withPluginRuntimeGatewayRequestScope(
        { client: params.client, context: params.context, isWebchatConnect: () => false },
        turn,
      )
    : await turn();
}

/** Records each launched run the way agent admission captures it, before the launcher returns. */
function recordLaunches(context: GatewayRequestContext) {
  const launched: Array<{ principal: Client; authority: Captured }> = [];
  startTurn.mockImplementation(async ({ principal, io }) => {
    const authority = await captureGatewayOperatorRunAuthority({ client: principal, context });
    launched.push({ principal, authority });
    io.emitAcceptance([true, { runId: `run-${launched.length}`, status: "accepted" }, undefined]);
  });
  return launched;
}

async function launch(context: GatewayRequestContext, via: Via, sessionKey: string) {
  const sendParams = {
    message: "delegated work",
    agentId: "main",
    sessionKey,
    idempotencyKey: `launch:${via}:${sessionKey}`,
    sourceReplyDeliveryMode: "message_tool_only" as const,
    inputProvenance: { kind: "inter_session" as const, sourceTool: "sessions_send" },
  };
  if (via === "spawn") {
    await callNativeSubagentGateway(
      { method: "agent", params: sendParams, expectFinal: false },
      undefined,
      () => context,
    );
    return;
  }
  const started = await startSessionsSendAgentRun({
    cfg: {},
    callGateway: callAgentToolGatewayRequest,
    runId: sendParams.idempotencyKey,
    sendParams,
    sessionKey,
    sessionStoreTarget: { agentId: "main", canonicalKey: sessionKey, storePath: "unused" },
    delegatesApprovals: true,
  });
  expect(started.ok).toBe(true);
}

async function requestApproval(
  context: GatewayRequestContext,
  run: { principal: Client; authority: Captured },
  sessionKey: string,
) {
  return await asTurn(
    {
      context,
      sessionKey,
      trigger: "user",
      client: run.principal,
      operatorAuthority: run.authority,
    },
    () =>
      callAgentToolGatewayRequest<{ id: string; status: string }>({
        method: "plugin.approval.request",
        params: {
          title: "Publish",
          description: "Publish the project",
          twoPhase: true,
          sessionKey,
          turnSourceChannel: "webchat",
        },
      }),
  );
}

describe("delegated session approval authority", () => {
  beforeEach(() => {
    startTurn.mockReset();
    waitForTurn.mockReset();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it.for(["spawn", "send"] as const)(
    "lets a person's %s child ask in the parent's chat after the parent turn ends",
    async (via, testContext) => {
      await withApprovalGateway(testContext, async ({ context, manager }) => {
        const launched = recordLaunches(context);
        const person = createOperatorClient({
          profileName: `delegating-person-${via}`,
          scopes: PERSON_SCOPES,
        });
        const parent = await captureGatewayOperatorRunAuthority({ client: person, context });
        await asTurn(
          {
            context,
            sessionKey: PARENT,
            trigger: "user",
            client: person,
            operatorAuthority: parent,
          },
          () => launch(context, via, CHILD),
        );
        parent!.release();

        const child = launched[0]!;
        expect(child.authority?.authority.profileId).toBe(
          person.authenticatedUserProfile!.profileId,
        );
        const accepted = await requestApproval(context, child, CHILD);
        expect(accepted.status).toBe("accepted");
        expect(child.authority?.authority.assertCurrent()).toBeUndefined();
        const pending = await manager.getSnapshot(accepted.id);
        expect(pending?.request).toMatchObject({
          sessionKey: CHILD,
          turnSourceChannel: "whatsapp",
          turnSourceTo: "+15555550101",
        });
        await expect(manager.resolve(accepted.id, "allow-once")).resolves.toBeTruthy();
        child.authority?.release();
      });
    },
  );

  it.for(["spawn", "send"] as const)(
    "lets a %s child of an allowlisted chat sender ask for approval",
    async (via, testContext) => {
      await withApprovalGateway(testContext, async ({ context, manager }) => {
        const launched = recordLaunches(context);
        await asTurn({ context, sessionKey: PARENT, trigger: "user" }, () =>
          launch(context, via, CHILD),
        );

        const accepted = await requestApproval(context, launched[0]!, CHILD);
        expect(accepted.status).toBe("accepted");
        await manager.resolve(accepted.id, "deny");
      });
    },
  );

  it.for(["spawn", "send"] as const)(
    "never gives a %s child more than the person holds",
    async (via, testContext) => {
      await withApprovalGateway(testContext, async ({ context }) => {
        const launched = recordLaunches(context);
        const person = createOperatorClient({
          profileName: `writer-${via}`,
          scopes: ["operator.read", "operator.write"],
        });
        const parent = await captureGatewayOperatorRunAuthority({ client: person, context });
        await asTurn(
          {
            context,
            sessionKey: PARENT,
            trigger: "user",
            client: person,
            operatorAuthority: parent,
          },
          () => launch(context, via, CHILD),
        );
        parent!.release();

        await expect(requestApproval(context, launched[0]!, CHILD)).rejects.toThrow(
          "missing scope: operator.approvals",
        );
        launched[0]!.authority?.release();
      });
    },
  );

  it.for([
    ["spawn", "cron"],
    ["send", "cron"],
    ["spawn", "heartbeat"],
    ["send", "heartbeat"],
    ["spawn", undefined],
    ["send", undefined],
  ] as const)(
    "keeps a %s child of a %s turn from asking for approval",
    async ([via, trigger], testContext) => {
      await withApprovalGateway(testContext, async ({ context }) => {
        const launched = recordLaunches(context);
        await asTurn({ context, sessionKey: PARENT, ...(trigger ? { trigger } : {}) }, () =>
          launch(context, via, CHILD),
        );

        await expect(requestApproval(context, launched[0]!, CHILD)).rejects.toThrow(
          "missing scope: operator.approvals",
        );
      });
    },
  );

  it.for(["spawn", "send"] as const)(
    "keeps a cron turn's grandchild from asking for approval through a %s child",
    async (via, testContext) => {
      await withApprovalGateway(testContext, async ({ context }) => {
        const launched = recordLaunches(context);
        await asTurn({ context, sessionKey: PARENT, trigger: "cron" }, () =>
          launch(context, via, CHILD),
        );
        const child = launched[0]!;
        await asTurn({ context, sessionKey: CHILD, trigger: "user", client: child.principal }, () =>
          launch(context, via, GRANDCHILD),
        );

        await expect(requestApproval(context, launched[1]!, GRANDCHILD)).rejects.toThrow(
          "missing scope: operator.approvals",
        );
      });
    },
  );

  it("keeps sessions_send to a session the sender did not spawn from asking for approval", async (testContext) => {
    await withApprovalGateway(testContext, async ({ context }) => {
      const launched = recordLaunches(context);
      await asTurn({ context, sessionKey: PARENT, trigger: "user" }, () =>
        callAgentToolGatewayRequest({
          method: "agent",
          params: { message: "hello", sessionKey: CHILD, idempotencyKey: "peer" },
        }),
      );

      await expect(requestApproval(context, launched[0]!, CHILD)).rejects.toThrow(
        "missing scope: operator.approvals",
      );
    });
  });
});
