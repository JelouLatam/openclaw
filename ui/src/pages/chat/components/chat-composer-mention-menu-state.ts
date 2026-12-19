import type { UsersMentionableParams, UsersMentionableResult } from "@openclaw/gateway-protocol";
import { createStore } from "solid-js";
import { findMarkdownCodeRegions } from "../../../../../packages/markdown-core/src/markdown-code-regions.js";
import type { GatewayBrowserClient } from "../../../api/gateway.ts";
import { handleComposerMenuKeydown } from "../../../components/composer-menu.ts";
import {
  NO_AGENT_MENTIONS,
  rankAgentMentions,
  type AgentMentionMatch,
  type AgentMentionRanking,
  type AgentMentionRoster,
} from "../../../lib/chat/agent-mentions.ts";
import type { HumanMention } from "../../../lib/chat/chat-types.ts";
import { updateHumanMentions } from "../../../lib/chat/human-mentions.ts";
import { focusComposerInput, selectComposerInput } from "../../../lib/composer-input.ts";
import { createIdleImport } from "../../../lib/idle-import.ts";
import { paneDomId } from "./chat-composer-dom.ts";

export type HumanMentionDirectory = {
  client: GatewayBrowserClient;
  ownerKey: string;
  params: UsersMentionableParams;
};

export type HumanMentionMenuHost = {
  paneId: string;
  getDraft: () => string;
  getMentions: () => readonly HumanMention[];
  getTextarea: () => HTMLTextAreaElement | null;
  commitDraft: (value: string, mentions: readonly HumanMention[]) => void;
};

export type HumanMentionRead = {
  result: UsersMentionableResult;
  /** False means the scope/entry/editor is no longer eligible; nothing was inserted. */
  insert: (profileId: string) => boolean;
};

export type HumanMentionAccess = {
  read: (query?: string) => HumanMentionRead | null;
  /** Explicit interaction only. Rejects on lookup failure; null for a retired scope. */
  request: (query?: string) => Promise<HumanMentionRead | null>;
};

export type MentionTarget = { start: number; end: number; query: string; value: string };
type MentionSearch =
  | { kind: "loading" }
  | { kind: "ready"; result: UsersMentionableResult }
  | {
      kind: "error";
      reason: "unavailable" | "accessDenied" | "profileUnavailable" | "rejected";
    };

export function findMentionTarget(value: string, caret: number): MentionTarget | null {
  if (value.trimStart().startsWith("/")) {
    return null;
  }
  const beforeCaret = value.slice(0, caret);
  const line = beforeCaret.slice(beforeCaret.lastIndexOf("\n") + 1);
  if (/^\s*>/u.test(line)) {
    return null;
  }
  // Spaces can separate name parts, but a space immediately after @ ends the
  // invocation so literal at-signs cannot turn the rest of a prompt into a query.
  const match = /(?:^|[\s([{])@(?! )([\p{L}\p{N}\p{M}_. -]{0,128})$/u.exec(beforeCaret);
  if (!match) {
    return null;
  }
  const query = match[1] ?? "";
  const start = caret - query.length - 1;
  // Unmatched inline backticks are prose, not a fence extending through the draft.
  // Parse the full value so a closing delimiter after the caret still protects code.
  if (
    findMarkdownCodeRegions(value).some((region) => region.start <= start && start < region.end)
  ) {
    return null;
  }
  let end = caret;
  // Replace the rest of the current word, not later words that may be ordinary prose.
  while (end < value.length && /[\p{L}\p{N}\p{M}_.-]/u.test(value[end] ?? "")) {
    end += 1;
  }
  return { start, end, query, value };
}

export type MentionPerson = UsersMentionableResult["users"][number];
export type MentionInput = Pick<HTMLTextAreaElement, "value" | "selectionStart" | "selectionEnd">;
export type MentionIntent = "input" | "trigger" | "selection";
export type MentionMenuState = {
  target: MentionTarget | null;
  search: MentionSearch | null;
  /** Agent rows precede people; `index` counts them first. */
  agents: AgentMentionRanking;
  index: number;
  selectedProfileId: string | undefined;
};

/**
 * One bounded suggestion lifecycle shared by existing- and new-session composers.
 * Agents rank locally above the people directory; choosing one inserts plain `@id` text.
 */
export function createHumanMentionMenu(onOpenChange?: (nextOpen: boolean) => void) {
  let directory: HumanMentionDirectory | undefined;
  let agentRoster: AgentMentionRoster | undefined;
  let generation = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const [state, setState] = createStore<MentionMenuState>({
    target: null,
    search: null,
    agents: NO_AGENT_MENTIONS,
    index: 0,
    selectedProfileId: undefined,
  });
  const selectedAvatars = new Map<string, string>();
  const selectedAvatarUrls: ReadonlyMap<string, string> = selectedAvatars;
  let latestInput: MentionInput | undefined;
  let engine:
    | ReturnType<typeof import("./chat-composer-mention-menu-engine.ts").createHumanMentionEngine>
    | undefined;
  const engineImport = createIdleImport(
    () => import("./chat-composer-mention-menu-engine.ts"),
    (loaded) => {
      engine = loaded.createHumanMentionEngine({
        get directory() {
          return directory;
        },
        set directory(next) {
          directory = next;
        },
        get generation() {
          return generation;
        },
        set timer(next: ReturnType<typeof setTimeout> | undefined) {
          timer = next;
        },
        setState,
        selectedAvatars,
        cancelSearch,
        update,
        close,
        syncDirectory,
        matchesDirectory,
      });
    },
  );

  function matchesDirectory(next: HumanMentionDirectory | undefined) {
    return (
      directory?.client === next?.client &&
      directory?.ownerKey === next?.ownerKey &&
      JSON.stringify(directory?.params) === JSON.stringify(next?.params)
    );
  }

  function syncDirectory(next: HumanMentionDirectory | undefined) {
    // Results are query snapshots: unrelated session/presence traffic must not cancel typing.
    // Owner changes fence them here; admission rechecks current recipient visibility.
    if (matchesDirectory(next)) {
      return;
    }
    setState(close);
    engine?.clear();
    selectedAvatars.clear();
    // Each lifetime owns a fresh descriptor, even if a caller reuses A after A → B → A.
    // Old requests must never become current again or retire a replacement query.
    directory = next ? { ...next } : undefined;
  }

  function syncAgents(roster: AgentMentionRoster | undefined) {
    if (
      agentRoster?.agents === roster?.agents &&
      agentRoster?.currentAgentId === roster?.currentAgentId
    ) {
      return;
    }
    agentRoster = roster;
    setState((draft) => {
      if (draft.target) {
        draft.index = 0;
        draft.selectedProfileId = undefined;
        draft.agents = rankAgentMentions(roster, draft.target.query);
      }
    });
  }

  function cancelSearch() {
    generation += 1;
    clearTimeout(timer);
    timer = undefined;
  }

  function close(draft: MentionMenuState) {
    const wasOpen = draft.target !== null;
    cancelSearch();
    latestInput = undefined;
    Object.assign(draft, {
      target: null,
      search: null,
      agents: NO_AGENT_MENTIONS,
      index: 0,
      selectedProfileId: undefined,
    });
    if (wasOpen) {
      onOpenChange?.(false);
    }
  }

  function dispose() {
    cancelSearch();
    directory = undefined;
    agentRoster = undefined;
    latestInput = undefined;
    engineImport.dispose();
    engine?.clear();
    selectedAvatars.clear();
  }

  function update(
    draft: MentionMenuState,
    input: MentionInput,
    intent: MentionIntent = "selection",
  ) {
    latestInput = input;
    const { value, selectionStart: caret, selectionEnd } = input;
    const target = directory || agentRoster ? findMentionTarget(value, caret) : null;
    // Only typing may extend a full-name query. Moving into untouched prose or
    // another @ must retire the current invocation, not start a different search.
    const previous = draft.target;
    const leftTarget =
      intent === "selection" &&
      previous !== null &&
      (value !== previous.value || target?.start !== previous.start || selectionEnd > previous.end);
    if (!target || leftTarget || (!previous && intent !== "trigger")) {
      if (previous) {
        close(draft);
      }
      return;
    }
    if (previous?.start === target.start && intent !== "trigger") {
      // Keep later name parts in the replacement range when navigating or editing
      // an earlier part. Input shifts that range; selection never changes its extent.
      target.end = Math.max(target.end, previous.end + value.length - previous.value.length);
    }
    if (previous?.start !== target.start) {
      draft.selectedProfileId = undefined;
    }
    draft.target = target;
    if (previous?.start !== target.start || previous.query !== target.query) {
      const previousOffset = draft.agents.matches.length;
      draft.agents = rankAgentMentions(agentRoster, target.query);
      draft.index =
        draft.selectedProfileId !== undefined && draft.index >= previousOffset
          ? draft.agents.matches.length + draft.index - previousOffset
          : 0;
      if (directory) {
        searchPeople(draft);
      } else {
        draft.search = null;
      }
    }
    if (!previous) {
      onOpenChange?.(true);
    }
  }

  function searchPeople(draft: MentionMenuState) {
    if (engine) {
      engine.searchPeople(draft);
      return;
    }
    const target = draft.target;
    const source = directory;
    if (!target || !source) {
      return;
    }
    cancelSearch();
    draft.search = { kind: "loading" };
    const requestGeneration = generation;
    const deadline = Date.now() + 150;
    void engineImport.load().then(
      () => {
        if (requestGeneration !== generation || directory !== source || !latestInput) {
          return;
        }
        const input = latestInput;
        setState((next) => {
          const current = findMentionTarget(input.value, input.selectionStart);
          if (
            !next.target ||
            !current ||
            current.start !== next.target.start ||
            current.query !== next.target.query ||
            input.value !== next.target.value ||
            input.selectionEnd > next.target.end
          ) {
            close(next);
            return;
          }
          // Import time overlaps the original debounce; never start a second 150 ms wait.
          engine!.searchPeople(next, Math.max(0, deadline - Date.now()));
        });
      },
      () => {
        if (requestGeneration === generation && directory === source) {
          setState((next) => {
            next.search = { kind: "error", reason: "unavailable" };
          });
        }
      },
    );
  }

  function isOpen(draft: MentionMenuState) {
    return draft.target !== null && (directory !== undefined || draft.agents.matches.length > 0);
  }

  function activeOptionId(draft: MentionMenuState, paneId: string) {
    const offset = draft.agents.matches.length;
    if (draft.index < offset) {
      return paneDomId(paneId, `mention-agent-option-${draft.index}`);
    }
    return draft.search?.kind === "ready" && draft.search.result.users[draft.index - offset]
      ? paneDomId(paneId, `mention-option-${draft.index - offset}`)
      : null;
  }

  /** Only a person becomes a recipient; an agent mention stays plain text. */
  function selectAgent(
    draft: MentionMenuState,
    match: AgentMentionMatch,
    host: HumanMentionMenuHost,
  ) {
    const textarea = host.getTextarea();
    const current = textarea?.value ?? host.getDraft();
    update(
      draft,
      textarea ?? { value: current, selectionStart: current.length, selectionEnd: current.length },
    );
    const target = draft.target;
    if (!target) {
      return;
    }
    const replacement = `@${match.agent.id} `;
    const next = `${current.slice(0, target.start)}${replacement}${current.slice(target.end)}`;
    const mentions = updateHumanMentions(current, next, host.getMentions(), {
      value: current,
      start: target.start,
      end: target.end,
      inputType: "insertReplacementText",
    });
    for (const profileId of selectedAvatars.keys()) {
      if (!mentions.some((mention) => mention.profileId === profileId)) {
        selectedAvatars.delete(profileId);
      }
    }
    host.commitDraft(next, mentions);
    const caret = target.start + replacement.length;
    close(draft);
    queueMicrotask(() => {
      if (host.getTextarea() !== textarea) {
        return;
      }
      const currentTextarea = host.getTextarea();
      focusComposerInput(currentTextarea, { preventScroll: true });
      selectComposerInput(currentTextarea, caret, caret);
    });
  }

  function handleKeydown(event: KeyboardEvent, host: HumanMentionMenuHost) {
    let handled = false;
    setState((draft) => {
      if (!isOpen(draft) || event.defaultPrevented || event.isComposing || event.keyCode === 229) {
        return;
      }
      if (draft.search?.kind === "error" && event.key === "Tab") {
        return;
      }
      const agents = draft.agents.matches;
      const offset = agents.length;
      const users = draft.search?.kind === "ready" ? draft.search.result.users : [];
      handled = handleComposerMenuKeydown(event, {
        count: offset + users.length,
        index: draft.index,
        consumeEmpty: true,
        close: () => close(draft),
        move: (index) => {
          draft.index = index;
          draft.selectedProfileId = users[index - offset]?.profileId;
          return activeOptionId(draft, host.paneId);
        },
        select: () => {
          const match = agents[draft.index];
          if (match) {
            selectAgent(draft, match, host);
            return;
          }
          const person = users[draft.index - offset];
          if (person) {
            engine?.select(draft, person, host);
          }
        },
      });
    });
    return handled;
  }

  function externalAccess(
    getCurrent: () =>
      | { directory: HumanMentionDirectory | undefined; host: HumanMentionMenuHost | undefined }
      | undefined,
  ): HumanMentionAccess {
    return {
      read: (query) => engine?.externalAccess(getCurrent).read(query) ?? null,
      request: async (query) => {
        if (!engine) {
          const current = getCurrent();
          if (!current?.host) {
            return null;
          }
          syncDirectory(current.directory);
          const source = directory;
          if (!source) {
            return null;
          }
          await engineImport.load();
          if (directory !== source || !matchesDirectory(getCurrent()?.directory)) {
            return null;
          }
        }
        return engine!.externalAccess(getCurrent).request(query);
      },
    };
  }

  return {
    get open() {
      return isOpen(state);
    },
    /** Whether a people directory backs the menu; without one it offers agents only. */
    get peopleAvailable() {
      return directory !== undefined;
    },
    state,
    selectedAvatarUrls,
    externalAccess,
    syncDirectory,
    syncAgents,
    update: (input: MentionInput, intent: MentionIntent = "selection") =>
      setState((draft) => update(draft, input, intent)),
    close: () => setState(close),
    dispose,
    handleKeydown,
    activeId: (paneId: string) => activeOptionId(state, paneId),
    activeLabel: () => {
      const offset = state.agents.matches.length;
      if (state.index < offset) {
        return state.agents.matches[state.index]!.label;
      }
      return state.search?.kind === "ready"
        ? (state.search.result.users[state.index - offset]?.displayName ?? "")
        : "";
    },
    select: (person: MentionPerson, host: HumanMentionMenuHost) =>
      setState((draft) => engine?.select(draft, person, host)),
    selectAgent: (match: AgentMentionMatch, host: HumanMentionMenuHost) =>
      setState((draft) => selectAgent(draft, match, host)),
    /** `index` counts agent rows first; a person row passes its profile id. */
    hover: (index: number, profileId: string | undefined) =>
      setState((draft) => Object.assign(draft, { index, selectedProfileId: profileId })),
    retry: () => setState(searchPeople),
  };
}

export type HumanMentionMenu = ReturnType<typeof createHumanMentionMenu>;
