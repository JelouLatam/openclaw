import { lazy, Repeat, Show } from "solid-js";
import { MenuHeading } from "../../../components/solid/menu-heading.tsx";
import { registerChatComposerEnglish } from "../../../i18n/locales/en-chat-composer.ts";
import { MAX_HUMAN_MENTIONS } from "../../../lib/chat/human-mentions.ts";
import { focusComposerInput } from "../../../lib/composer-input.ts";
import { registerEnglishCatalog, t } from "../../../lib/reactive/i18n.ts";
import { paneDomId } from "./chat-composer-dom.ts";
import type { HumanMentionMenu, HumanMentionMenuHost } from "./chat-composer-mention-menu-state.ts";
import "../../../styles/chat/mention-menu.css";
import { ComposerMenu, ComposerMenuLoadingRows } from "./chat-composer-menu.tsx";
import { ChatLazyBoundary } from "./chat-lazy-boundary.tsx";

const HumanMentionMenuOptions = lazy(() => import("./chat-composer-mention-menu-options.tsx"), {
  export: "HumanMentionMenuOptions",
});
const AgentMentionMenuOptions = lazy(() => import("./chat-composer-mention-menu-options.tsx"), {
  export: "AgentMentionMenuOptions",
});

registerEnglishCatalog(registerChatComposerEnglish);

export function HumanMentionMenuView(props: { args: [HumanMentionMenu, HumanMentionMenuHost] }) {
  const menu = () => props.args[0];
  const host = () => props.args[1];
  const result = () => {
    const search = menu().state.search;
    return search?.kind === "ready" ? search.result : undefined;
  };
  const limited = () => host().getMentions().length >= MAX_HUMAN_MENTIONS;
  const loading = () => menu().state.search?.kind === "loading";
  const error = () => {
    const search = menu().state.search;
    return search?.kind === "error" ? search.reason : null;
  };
  const agents = () => menu().state.agents;
  const offset = () => agents().matches.length;
  const message = () =>
    limited()
      ? t("chat.mentions.limit")
      : error()
        ? t(`chat.mentions.${error()}`)
        : !loading() && !result()?.users.length
          ? t("chat.mentions.empty")
          : null;
  return (
    <Show when={menu().open}>
      <ComposerMenu
        id={paneDomId(host().paneId, "mention-menu-listbox")}
        class="mention-menu"
        label={
          !menu().peopleAvailable
            ? t("chat.mentions.agents")
            : offset() > 0
              ? t("chat.mentions.menuWithAgents")
              : t("chat.mentions.menu")
        }
        trackScroll={false}
        activeId={menu().activeId(host().paneId)}
        revision={[menu().state.search, agents()]}
      >
        <Show when={offset() > 0}>
          <div class="slash-menu-group">
            <MenuHeading label={t("chat.mentions.agents")} />
            <ChatLazyBoundary
              fallback={
                <ComposerMenuLoadingRows
                  activeId={menu().activeId(host().paneId)}
                  rows={agents().matches.map((match, index) => ({
                    id: paneDomId(host().paneId, `mention-agent-option-${index}`),
                    name: match.label,
                    description: `@${match.agent.id}`,
                    select: () => menu().selectAgent(match, host()),
                    hover: () => menu().hover(index, undefined),
                  }))}
                />
              }
              onClose={() => menu().close()}
            >
              <AgentMentionMenuOptions args={props.args} />
            </ChatLazyBoundary>
            <Show when={agents().overflow > 0}>
              <MenuHeading
                label={t("chat.mentions.agentsMore", { count: String(agents().overflow) })}
              />
            </Show>
          </div>
        </Show>
        <Show when={menu().peopleAvailable}>
          <div class="slash-menu-group" aria-busy={loading() ? "true" : "false"}>
            <div role="status">
              <MenuHeading label={message() ?? t("chat.mentions.menu")} />
            </div>
            <Show when={error() === "unavailable" && !limited()}>
              <button
                type="button"
                class="btn btn--sm mention-menu__retry"
                onClick={() => {
                  menu().retry();
                  focusComposerInput(host().getTextarea(), { preventScroll: true });
                }}
              >
                {t("common.retry")}
              </button>
            </Show>
            <Show when={!message() && !loading()}>
              <ChatLazyBoundary
                fallback={
                  <ComposerMenuLoadingRows
                    activeId={menu().activeId(host().paneId)}
                    rows={
                      result()?.users.map((person, index) => ({
                        id: paneDomId(host().paneId, `mention-option-${index}`),
                        name: person.displayName,
                        description: person.online ? t("chat.mentions.online") : undefined,
                        select: () => menu().select(person, host()),
                        hover: () => menu().hover(offset() + index, person.profileId),
                      })) ?? []
                    }
                  />
                }
                onClose={() => menu().close()}
              >
                <HumanMentionMenuOptions args={props.args} />
              </ChatLazyBoundary>
            </Show>
            <Show when={!message() && loading()}>
              <Repeat count={3}>
                {() => (
                  <div class="slash-menu-item mention-menu__loading" aria-hidden="true">
                    <span class="slash-menu-icon">
                      <span class="skeleton mention-menu__avatar" />
                    </span>
                    <span class="skeleton skeleton-line skeleton-line--medium" />
                  </div>
                )}
              </Repeat>
            </Show>
            <Show when={result()?.truncated}>
              <MenuHeading label={t("chat.mentions.truncated")} />
            </Show>
          </div>
        </Show>
      </ComposerMenu>
    </Show>
  );
}
