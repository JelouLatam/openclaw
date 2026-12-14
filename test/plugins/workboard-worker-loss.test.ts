import fs from "node:fs";
import { availableParallelism } from "node:os";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { createWorkboardSqliteStores } from "../../extensions/workboard/src/sqlite-store.js";
import { createSqliteWorkerOperationAdmission } from "../../src/infra/sqlite-worker-operation-admission.js";
import { closeOpenClawAgentDatabasesAsync } from "../../src/state/openclaw-agent-db.js";
import type { AgentDatabaseRequestExecutionSource } from "../../src/state/openclaw-agent-execution-contract.js";
import { captureOpenClawAgentDatabaseExecution } from "../../src/state/openclaw-agent-execution.js";
import { closeOpenClawStateDatabaseAsync } from "../../src/state/openclaw-state-db.js";
import { useAutoCleanupTempDirTracker } from "../helpers/temp-dir.js";

const workerModuleUrl = new URL(
  "../../extensions/workboard/src/sqlite-store.worker.ts",
  import.meta.url,
);
const boards: ReturnType<typeof createWorkboardSqliteStores>[] = [];

const tempDirs = useAutoCleanupTempDirTracker((cleanup) =>
  afterEach(async () => {
    await Promise.allSettled(boards.splice(0).map((board) => board.close()));
    await closeOpenClawAgentDatabasesAsync();
    await closeOpenClawStateDatabaseAsync();
    cleanup();
  }),
);

const source: AgentDatabaseRequestExecutionSource = {
  assertCurrent: () => undefined,
  createAdmission(binding) {
    return () => ({
      nativeLocations: binding.nativeLocations,
      admission: createSqliteWorkerOperationAdmission((request, grant) => {
        binding.authorize(request);
        if (!grant()) {
          throw new Error("Workboard worker loss fixture lost admission");
        }
      }, binding.attachment),
    });
  },
};

it("the Workboard reads its cards again after a caller aborts an agent database open on its worker", async () => {
  const root = fs.realpathSync(tempDirs.make("workboard-worker-loss-"));
  const workerCount = Math.min(8, Math.max(2, Math.floor(availableParallelism() / 8)));
  for (let index = 0; index < workerCount; index += 1) {
    const board = createWorkboardSqliteStores({
      dbPath: path.join(root, `workboard-${index}.sqlite`),
      workerModuleUrl,
    });
    boards.push(board);
    await board.ready;
  }
  const caller = new AbortController();
  const abortingSource: AgentDatabaseRequestExecutionSource = {
    ...source,
    createAdmission(binding) {
      return source.createAdmission({
        ...binding,
        authorize(request) {
          if (
            request.stage === "prepare" &&
            request.facts &&
            typeof request.facts === "object" &&
            "kind" in request.facts &&
            request.facts.kind === "shared-owner"
          ) {
            caller.abort();
          }
          binding.authorize(request);
        },
      });
    },
  };
  const aborted = captureOpenClawAgentDatabaseExecution({
    agentId: "aborted",
    env: { OPENCLAW_STATE_DIR: root },
  });

  await expect(aborted.prepare(abortingSource, caller.signal)).rejects.toThrow(
    "This operation was aborted",
  );
  await aborted.release().catch(() => undefined);

  const versions = await Promise.all(boards.map((board) => board.ready));
  const firstReads = await Promise.allSettled(boards.map((board) => board.dataVersion()));
  expect(
    firstReads.filter((read) => read.status === "rejected").map((read) => String(read.reason)),
  ).toContain("SqliteWorkerError: This operation was aborted");
  for (const [index, board] of boards.entries()) {
    await expect(board.cards.lookup("missing")).resolves.toBeUndefined();
    if (firstReads[index]?.status === "rejected") {
      expect(await board.dataVersion()).not.toBe(versions[index]);
    }
  }
});
