// A board's maxActivePerOwner decides how many cards one owner may run at once.
import { describe, expect, it, vi } from "vitest";
import { dispatchAndStartWorkboardCards } from "./dispatcher.js";
import { createWorkboardSqliteTestStore } from "./test/sqlite-store.js";

describe("dispatchAndStartWorkboardCards per-owner limit", () => {
  it("starts up to the board's per-owner limit and keeps the rest ready", async () => {
    const store = createWorkboardSqliteTestStore();
    await store.upsertBoard({ id: "support", orchestration: { maxActivePerOwner: 2 } });
    const create = (title: string) =>
      store.create({
        title,
        status: "ready",
        boardId: "support",
        agentId: "support",
        workspaceAccess: { unrestricted: true },
      });
    const first = await create("First case");
    const second = await create("Second case");
    const third = await create("Third case");
    const run = vi
      .fn()
      .mockImplementation(async ({ idempotencyKey }) => ({ runId: idempotencyKey }));

    const initial = await dispatchAndStartWorkboardCards({
      store,
      subagent: { run },
      options: { now: 10, maxStarts: 3, boardId: "support" },
    });
    const repeated = await dispatchAndStartWorkboardCards({
      store,
      subagent: { run },
      options: { now: 20, maxStarts: 3, boardId: "support" },
    });

    expect(initial.started.map((started) => started.cardId)).toEqual([first.id, second.id]);
    expect(initial.startFailures).toEqual([]);
    expect(repeated.started).toEqual([]);
    expect(run).toHaveBeenCalledTimes(2);
    await expect(store.get(first.id)).resolves.toMatchObject({ status: "running" });
    await expect(store.get(second.id)).resolves.toMatchObject({ status: "running" });
    await expect(store.get(third.id)).resolves.toMatchObject({ status: "ready" });
  });

  it("counts work the owner already runs against the board's per-owner limit", async () => {
    const store = createWorkboardSqliteTestStore();
    await store.upsertBoard({ id: "support", orchestration: { maxActivePerOwner: 2 } });
    const running = await store.create({
      title: "Case in progress",
      status: "ready",
      boardId: "support",
      agentId: "support",
      workspaceAccess: { unrestricted: true },
    });
    await store.claim(running.id, { ownerId: "support", token: "running-token" });
    const next = await store.create({
      title: "Next case",
      status: "ready",
      boardId: "support",
      agentId: "support",
      workspaceAccess: { unrestricted: true },
    });
    const waiting = await store.create({
      title: "Waiting case",
      status: "ready",
      boardId: "support",
      agentId: "support",
      workspaceAccess: { unrestricted: true },
    });
    const run = vi.fn().mockResolvedValue({ runId: "run-next" });

    const result = await dispatchAndStartWorkboardCards({
      store,
      subagent: { run },
      options: { now: 10, maxStarts: 3, boardId: "support" },
    });

    expect(result.started).toEqual([expect.objectContaining({ cardId: next.id })]);
    await expect(store.get(waiting.id)).resolves.toMatchObject({ status: "ready" });
  });

  it("keeps one card per owner on a board without a per-owner limit", async () => {
    const store = createWorkboardSqliteTestStore();
    const first = await store.create({
      title: "First default card",
      status: "ready",
      agentId: "support",
      workspaceAccess: { unrestricted: true },
    });
    const second = await store.create({
      title: "Second default card",
      status: "ready",
      agentId: "support",
      workspaceAccess: { unrestricted: true },
    });
    const run = vi.fn().mockResolvedValue({ runId: "run-default" });

    const result = await dispatchAndStartWorkboardCards({
      store,
      subagent: { run },
      options: { now: 10, maxStarts: 3 },
    });

    expect(result.started).toEqual([expect.objectContaining({ cardId: first.id })]);
    await expect(store.get(second.id)).resolves.toMatchObject({ status: "ready" });
  });
});
