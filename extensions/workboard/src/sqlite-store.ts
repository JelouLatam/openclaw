import { AsyncLocalStorage } from "node:async_hooks";
import path from "node:path";
import { extractErrorCode } from "openclaw/plugin-sdk/error-runtime";
import {
  isSqliteWorkerStoreAvailable,
  openSqliteWorkerStore,
  runSqliteWorkerStoreOperation,
  type SqliteWorkerStore,
} from "openclaw/plugin-sdk/sqlite-runtime";
import type {
  PersistedWorkboardAttachment,
  PersistedWorkboardBoard,
  WorkboardCardStore,
  WorkboardKeyedStore,
  WorkboardSubscriptionStore,
  WorkboardWriteAuthority,
} from "./persistence-types.js";
import type {
  WorkboardSqliteOperations,
  WorkboardSqliteWorkerOperations,
} from "./sqlite-store-contract.js";
import { unwrapWorkboardSqliteResult } from "./sqlite-store-errors.js";
import { resolveWorkboardSqlitePath } from "./sqlite-store-paths.js";

type WorkboardSqliteStores = {
  cards: WorkboardCardStore;
  boards: WorkboardKeyedStore<PersistedWorkboardBoard>;
  subscriptions: WorkboardSubscriptionStore;
  attachments: WorkboardKeyedStore<PersistedWorkboardAttachment>;
  ready: Promise<number>;
  dataVersion(this: void): Promise<number>;
  close(this: void): Promise<void>;
  runWithWriteAuthority: WorkboardWriteAuthority;
};

type WorkboardSqliteLink = {
  store: Promise<SqliteWorkerStore<WorkboardSqliteWorkerOperations>>;
  opened: Promise<WorkboardSqliteOperations["connection.open"]["output"]>;
  ownedConnection: number | undefined;
  brokerClosed: boolean;
  brokerCleanup: boolean;
  lost: boolean;
  generation: number;
};

export function createWorkboardSqliteStores(options: {
  dbPath?: string;
  env?: NodeJS.ProcessEnv;
  workerModuleUrl: URL;
}): WorkboardSqliteStores {
  const databasePath = path.resolve(options.dbPath ?? resolveWorkboardSqlitePath(options.env));
  let sealed = false;
  let openingFailure: { error: unknown } | undefined;
  let closing: Promise<void> | undefined;
  const operations = new Set<Promise<unknown>>();
  const lostLinks = new Set<WorkboardSqliteLink>();
  const writeAuthority = new AsyncLocalStorage<{ active: boolean; assertCurrent?: () => void }>();
  const linkScope = new AsyncLocalStorage<WorkboardSqliteLink>();
  async function cleanup(link: WorkboardSqliteLink) {
    // Rejected admission stays broker-owned; this facade received no lease to release.
    const store = await link.store.catch(() => undefined);
    if (!store) {
      return;
    }
    if (link.ownedConnection !== undefined && !link.brokerCleanup) {
      const result = await store
        .execute({ type: "connection.close", input: { connection: link.ownedConnection } })
        .catch((error: unknown) => {
          const code = extractErrorCode(error);
          if (code === "closed" || code === "unavailable" || code === "outcome-unknown") {
            // Terminal transport cleanup belongs to the broker's joined retirement.
            link.brokerCleanup = true;
            return undefined;
          }
          throw error;
        });
      if (result !== undefined) {
        unwrapWorkboardSqliteResult(result);
        link.ownedConnection = undefined;
      }
    }
    if (!link.brokerClosed) {
      await store.close();
      link.brokerClosed = true;
      link.ownedConnection = undefined;
    }
  }
  async function releaseLostLinks() {
    let failure: { error: unknown } | undefined;
    for (const lost of lostLinks) {
      try {
        await cleanup(lost);
        lostLinks.delete(lost);
      } catch (error) {
        failure ??= { error };
      }
    }
    if (failure) {
      throw failure.error;
    }
  }
  function openStore() {
    return openSqliteWorkerStore<WorkboardSqliteWorkerOperations>({
      moduleUrl: options.workerModuleUrl,
      databasePath,
      input: undefined,
    });
  }
  let generations = 0;
  function connect(replacement: boolean): WorkboardSqliteLink {
    const store = replacement ? releaseLostLinks().then(openStore) : openStore();
    const link: WorkboardSqliteLink = {
      store,
      opened: store
        .then(async (opened) => {
          const result = await opened.execute({ type: "connection.open", input: undefined });
          if (result.ok) {
            link.ownedConnection = result.value.connection;
            return result.value;
          }
          link.ownedConnection = result.failure.cleanupConnection;
          return unwrapWorkboardSqliteResult<
            WorkboardSqliteOperations["connection.open"]["output"]
          >(result);
        })
        .catch(async (error: unknown) => {
          if (replacement) {
            link.lost = true;
            throw error;
          }
          openingFailure = { error };
          sealed = true;
          if (link.ownedConnection === undefined) {
            try {
              await cleanup(link);
            } catch {
              /* Explicit close retains the failed broker cleanup. */
            }
          }
          throw error;
        }),
      ownedConnection: undefined,
      brokerClosed: false,
      brokerCleanup: false,
      lost: false,
      generation: replacement ? (generations += 1) : 0,
    };
    void link.opened.catch(() => {});
    return link;
  }
  let current = connect(false);
  function activeLink(): WorkboardSqliteLink {
    if (current.lost) {
      lostLinks.add(current);
      current = connect(true);
    }
    return current;
  }
  async function noteWorkerLoss(link: WorkboardSqliteLink, error: unknown) {
    const code = extractErrorCode(error);
    if (link.lost || (code !== "unavailable" && code !== "outcome-unknown")) {
      return;
    }
    const store = await link.store.catch(() => undefined);
    if (store && !isSqliteWorkerStoreAvailable(store)) {
      link.lost = true;
    }
  }
  const ready = current.opened.then((value) => value.dataVersion);
  void ready.catch(() => {});
  async function execute<K extends keyof WorkboardSqliteOperations>(
    type: K,
    input: WorkboardSqliteOperations[K]["input"],
    writes = false,
  ): Promise<WorkboardSqliteOperations[K]["output"]> {
    const authority = writes ? writeAuthority.getStore() : undefined;
    const store = await (linkScope.getStore() ?? current).store;
    if (!authority) {
      return unwrapWorkboardSqliteResult(await store.execute({ type, input }));
    }
    const result = unwrapWorkboardSqliteResult(
      await runSqliteWorkerStoreOperation(
        store,
        (scope) => scope.execute({ type, input }),
        undefined,
        () => {
          if (!authority.active) {
            throw new Error("Workboard mutation authority has settled.");
          }
          authority.assertCurrent?.();
        },
      ),
    );
    // A rejected comparison has accepted no mutation; a retry still needs authority.
    if (result !== false && result !== "conflict" && result !== "owner_busy") {
      authority.assertCurrent = undefined;
    }
    return result;
  }
  async function run<Args, T>(
    args: Args,
    operation: (connection: number, captured: Args) => Promise<T>,
  ): Promise<T> {
    if (openingFailure) {
      throw openingFailure.error;
    }
    if (sealed) {
      throw new Error("Workboard SQLite connection is closed.");
    }
    const captured = structuredClone(args);
    const link = activeLink();
    const pending = linkScope.run(link, () =>
      link.opened.then(({ connection }) => operation(connection, captured)),
    );
    operations.add(pending);
    try {
      return await pending;
    } catch (error) {
      await noteWorkerLoss(link, error);
      throw error;
    } finally {
      operations.delete(pending);
    }
  }
  function bindOperation<Args extends unknown[], Result>(
    operation: (connection: number, args: Args) => Promise<Result>,
  ): (...args: Args) => Promise<Result> {
    return (...args) => run(args, operation);
  }
  return {
    async runWithWriteAuthority(assertCurrent, operation) {
      const authority: { active: boolean; assertCurrent?: () => void } = {
        active: true,
        assertCurrent,
      };
      try {
        return await writeAuthority.run(authority, operation);
      } finally {
        authority.active = false;
      }
    },
    ready,
    dataVersion: () =>
      run(
        undefined,
        async (connection) =>
          (await execute("dataVersion", { connection })) +
          (linkScope.getStore()?.generation ?? 0) * 2 ** 32,
      ),
    cards: {
      register: bindOperation((connection, args) =>
        execute("cards.register", { connection, args }, true),
      ),
      registerIfAbsent: bindOperation((connection, args) =>
        execute("cards.registerIfAbsent", { connection, args }, true),
      ),
      registerIfUpdatedAt: bindOperation((connection, args) =>
        execute("cards.registerIfUpdatedAt", { connection, args }, true),
      ),
      claimIfOwnerAvailable: bindOperation((connection, args) =>
        execute("cards.claimIfOwnerAvailable", { connection, args }, true),
      ),
      deleteIfUpdatedAt: bindOperation((connection, args) =>
        execute("cards.deleteIfUpdatedAt", { connection, args }, true),
      ),
      lookup: bindOperation((connection, args) => execute("cards.lookup", { connection, args })),
      delete: bindOperation((connection, args) =>
        execute("cards.delete", { connection, args }, true),
      ),
      entries: (...args) =>
        run(args, (connection, captured) =>
          execute("cards.entries", { connection, args: captured }),
        ),
      listCardStatuses: bindOperation((connection, args) =>
        execute("cards.listCardStatuses", { connection, args }),
      ),
      listBoardAggregates: bindOperation((connection, args) =>
        execute("cards.listBoardAggregates", { connection, args }),
      ),
      listStatsAggregates: (...args) =>
        run(args, (connection, captured) =>
          execute("cards.listStatsAggregates", { connection, args: captured }),
        ),
      hasCards: bindOperation((connection, args) =>
        execute("cards.hasCards", { connection, args }),
      ),
    },
    boards: {
      register: bindOperation((connection, args) =>
        execute("boards.register", { connection, args }, true),
      ),
      lookup: bindOperation((connection, args) => execute("boards.lookup", { connection, args })),
      delete: bindOperation((connection, args) =>
        execute("boards.delete", { connection, args }, true),
      ),
      entries: bindOperation((connection, args) => execute("boards.entries", { connection, args })),
    },
    subscriptions: {
      register: bindOperation((connection, args) =>
        execute("subscriptions.register", { connection, args }, true),
      ),
      lookup: bindOperation((connection, args) =>
        execute("subscriptions.lookup", { connection, args }),
      ),
      delete: bindOperation((connection, args) =>
        execute("subscriptions.delete", { connection, args }, true),
      ),
      entries: (...args) =>
        run(args, (connection, captured) =>
          execute("subscriptions.entries", { connection, args: captured }),
        ),
    },
    attachments: {
      register: bindOperation((connection, args) =>
        execute("attachments.register", { connection, args }, true),
      ),
      lookup: bindOperation((connection, args) =>
        execute("attachments.lookup", { connection, args }),
      ),
      delete: bindOperation((connection, args) =>
        execute("attachments.delete", { connection, args }, true),
      ),
      entries: bindOperation((connection, args) =>
        execute("attachments.entries", { connection, args }),
      ),
    },
    close() {
      sealed = true;
      closing ??= Promise.resolve()
        .then(async () => {
          while (operations.size) {
            await Promise.allSettled(operations);
          }
          await current.opened.catch(() => undefined);
          await releaseLostLinks();
          await cleanup(current);
        })
        .catch((error: unknown) => {
          closing = undefined;
          throw error;
        });
      return closing;
    },
  };
}
