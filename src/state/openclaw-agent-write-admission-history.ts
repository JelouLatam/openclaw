import { performance } from "node:perf_hooks";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import type { AgentDatabaseWriteTiming } from "./openclaw-agent-write-admission-state.js";

type ExclusiveStoreWriter = { label: string; startedAt: number };

type StoreWriterHistory = {
  active?: ExclusiveStoreWriter;
  completed: Map<string, { count: number; ms: number }>;
  waiting: Set<QueuedWriteTiming>;
};

/** Write timing whose queue wait admission attributes to the exclusive writers ahead of it. */
export type QueuedWriteTiming = AgentDatabaseWriteTiming & {
  queueAttribution?: {
    history: StoreWriterHistory;
    queuedAt: number;
    completed: Map<string, { count: number; ms: number }>;
    active?: ExclusiveStoreWriter;
  };
};

// Admission turns serialize writers before the store queue, which is discarded after
// every drain. Exclusive writer durations therefore outlive both, keyed by store.
const storeWriterHistory = resolveGlobalSingleton(
  Symbol.for("openclaw.agentDatabaseWriterHistory"),
  () => new Map<string, StoreWriterHistory>(),
);

function getStoreWriterHistory(storePath: string): StoreWriterHistory {
  let history = storeWriterHistory.get(storePath);
  if (!history) {
    history = { completed: new Map(), waiting: new Set() };
    storeWriterHistory.set(storePath, history);
  }
  return history;
}

function storeWriterLabel(observed: QueuedWriteTiming, worker: boolean): string {
  return (
    observed.operationLabel ??
    observed.caller ??
    (worker ? "agent database worker write" : "agent database foreground write")
  );
}

/** Snapshot exclusive writer totals at enqueue, so admission can attribute the whole wait. */
export function captureQueueAttribution(
  storePath: string,
  observed: QueuedWriteTiming,
): () => void {
  const history = getStoreWriterHistory(storePath);
  if (observed.queueAttribution) {
    return () => {};
  }
  observed.queueAttribution = {
    history,
    queuedAt: performance.now(),
    completed: new Map([...history.completed].map(([label, value]) => [label, { ...value }])),
    ...(history.active ? { active: history.active } : {}),
  };
  observed.queueDepthAtEnqueue = history.waiting.size + (history.active ? 1 : 0);
  history.waiting.add(observed);
  return () => history.waiting.delete(observed);
}

export function recordQueueAdmission(observed: QueuedWriteTiming): void {
  const attribution = observed.queueAttribution;
  if (!attribution || observed.queuedMs !== undefined) {
    return;
  }
  const { history, queuedAt, active } = attribution;
  history.waiting.delete(observed);
  observed.queuedMs = Math.max(0, performance.now() - queuedAt);
  const blockers = [...history.completed].flatMap(([operation, completed]) => {
    const before = attribution.completed.get(operation);
    const count = completed.count - (before?.count ?? 0);
    const preEnqueueMs = active?.label === operation ? Math.max(0, queuedAt - active.startedAt) : 0;
    const ms = Math.max(0, completed.ms - (before?.ms ?? 0) - preEnqueueMs);
    return count > 0 ? [{ operation, count, ms }] : [];
  });
  observed.queueOccupiedMs = blockers.reduce((sum, blocker) => sum + blocker.ms, 0);
  observed.queueBlockers = blockers.toSorted((a, b) => b.ms - a.ms).slice(0, 3);
}

/** Marks an exclusive writer active on its store; the returned callback records its duration. */
export function beginExclusiveStoreWrite(
  storePath: string,
  observed: QueuedWriteTiming,
  worker: boolean,
): () => void {
  const history = getStoreWriterHistory(storePath);
  const exclusive = { label: storeWriterLabel(observed, worker), startedAt: performance.now() };
  history.active = exclusive;
  return () => {
    const elapsed = Math.max(0, performance.now() - exclusive.startedAt);
    const completed = history.completed.get(exclusive.label) ?? { count: 0, ms: 0 };
    completed.count++;
    completed.ms += elapsed;
    history.completed.set(exclusive.label, completed);
    if (history.active === exclusive) {
      history.active = undefined;
    }
  };
}
