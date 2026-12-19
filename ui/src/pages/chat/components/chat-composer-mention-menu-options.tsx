import { For } from "solid-js";
import { resolveAgentTextAvatar } from "../../../lib/agents/display.ts";
import { resolveAgentAvatarUrl } from "../../../lib/avatar.ts";
import { t } from "../../../lib/reactive/i18n.ts";
import { ChatAuthorAvatar } from "./chat-author-avatar.ts";
import { paneDomId } from "./chat-composer-dom.ts";
import type { HumanMentionMenu, HumanMentionMenuHost } from "./chat-composer-mention-menu-state.ts";
import { renderComposerMenuOption as ComposerMenuOption } from "./chat-composer-menu.tsx";

export function HumanMentionMenuOptions(props: { args: [HumanMentionMenu, HumanMentionMenuHost] }) {
  const menu = () => props.args[0];
  const host = () => props.args[1];
  const result = () => {
    const search = menu().state.search;
    return search?.kind === "ready" ? search.result : undefined;
  };
  return (
    <For each={result()?.users}>
      {(person, index) => (
        <ComposerMenuOption
          id={paneDomId(host().paneId, `mention-option-${index()}`)}
          active={menu().state.agents.matches.length + index() === menu().state.index}
          select={() => menu().select(person, host())}
          hover={() => menu().hover(menu().state.agents.matches.length + index(), person.profileId)}
          icon={
            <ChatAuthorAvatar
              sender={{
                id: person.profileId,
                name: person.displayName,
                identity: { type: "profile", id: person.profileId },
                profileAvatarUrl: person.avatarUrl,
              }}
            />
          }
          iconHidden={true}
          name={person.displayName}
          description={person.online ? t("chat.mentions.online") : null}
        />
      )}
    </For>
  );
}

/** Agents the `@query` names; choosing one inserts plain `@id` text, never a recipient. */
export function AgentMentionMenuOptions(props: { args: [HumanMentionMenu, HumanMentionMenuHost] }) {
  const menu = () => props.args[0];
  const host = () => props.args[1];
  return (
    <For each={menu().state.agents.matches}>
      {(match, index) => (
        <ComposerMenuOption
          id={paneDomId(host().paneId, `mention-agent-option-${index()}`)}
          active={index() === menu().state.index}
          select={() => menu().selectAgent(match, host())}
          hover={() => menu().hover(index(), undefined)}
          icon={
            <ChatAuthorAvatar
              sender={{
                id: match.agent.id,
                name: match.label,
                identity: { type: "agent", id: match.agent.id },
              }}
              agentAvatar={{
                avatar: resolveAgentAvatarUrl(match.agent),
                textAvatar: resolveAgentTextAvatar(match.agent),
              }}
            />
          }
          iconHidden={true}
          name={match.label}
          description={`@${match.agent.id}`}
        />
      )}
    </For>
  );
}
