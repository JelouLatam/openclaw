import type { SessionsListParams } from "../../packages/gateway-protocol/src/index.js";
import type {
  SessionEntrySelection,
  SessionListFilterParams,
  SessionListFilteredEntries,
} from "./session-list-filters.js";

type SessionListView = {
  select(
    opts: SessionsListParams,
    select: (retained?: Map<object, SessionListFilteredEntries>) => SessionEntrySelection,
  ): SessionEntrySelection;
};

// The shared list view is keyed by sharing authority, not by this Control UI rule;
// a filtered selection must neither read nor populate it.
const UNSHARED_LIST_VIEW: SessionListView = { select: (_opts, select) => select() };

/**
 * Drops rows under the Control UI's hidden session key prefixes from a list selection,
 * bypassing the shared view when it does.
 */
export function hideSessionKeys<Filters extends SessionListFilterParams>(
  filters: Filters,
  view: SessionListView,
  prefixes: readonly string[] | undefined,
): { filters: Filters; view: SessionListView } {
  if (!prefixes?.length) {
    return { filters, view };
  }
  return {
    filters: {
      ...filters,
      entryFilter: (key, entry, row) =>
        filters.entryFilter?.(key, entry, row) !== false &&
        !prefixes.some((prefix) => key.startsWith(prefix)),
    },
    view: UNSHARED_LIST_VIEW,
  };
}
