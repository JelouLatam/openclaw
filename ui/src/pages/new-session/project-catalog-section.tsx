import { createMemo, For, Show } from "solid-js";
import type { ProjectRecord } from "../../../../packages/gateway-protocol/src/index.js";
import type { ControlUiProjectCatalogItem } from "../../../../src/plugin-sdk/control-ui.js";
import { Icon } from "../../components/solid/icon.tsx";
import { formatRelativeTimestamp } from "../../lib/format.ts";
import { projectSource } from "../../lib/reactive/projection.ts";
import { nativeListener } from "../../lib/solid-native-listener.ts";
import { pickerOptionRef } from "./picker-navigation.ts";
import {
  catalogHue,
  catalogInitials,
  catalogProject,
  readProjectCatalog,
  splitMatch,
} from "./project-catalog.ts";
import type { NewSessionPlaceControlsOptions } from "./target-controls.ts";

/** Follows the plugin registry: a catalog may arrive, change or leave while the picker is open. */
export function createProjectCatalog(params: () => NewSessionPlaceControlsOptions) {
  const plugins = createMemo(() => params().context?.plugins);
  const source = createMemo(() =>
    projectSource(plugins(), {
      read: (owner) => owner,
      subscribe: (owner, notify) => owner?.subscribe(notify) ?? (() => {}),
      equality: "revision",
    }),
  );
  return createMemo(() => readProjectCatalog(source().read()));
}

function Marked(props: { text: string; query: string }) {
  const parts = createMemo(() => splitMatch(props.text, props.query));
  return (
    <>
      {parts()[0]}
      <Show when={parts()[1]}>
        <mark class="new-session-page__catalog-match">{parts()[1]}</mark>
      </Show>
      {parts()[2]}
    </>
  );
}

function CatalogRow(props: {
  item: ControlUiProjectCatalogItem;
  /** Recents and the catalog may show the same repository. */
  prefix: string;
  query: string;
  projects: readonly ProjectRecord[];
  /** Whether this operator may open a repository the Gateway has no project for. */
  canClone: boolean;
  params: NewSessionPlaceControlsOptions;
}) {
  const optionRef = pickerOptionRef();
  const project = () => catalogProject(props.item, props.projects);
  const checked = () => {
    const { projectId, remoteProject } = props.params.place.browser;
    return projectId
      ? projectId === project()?.id
      : remoteProject?.cloneUrl === props.item.cloneUrl;
  };
  const activity = () => Date.parse(props.item.activityAt ?? "");
  const select = nativeListener("click", () => {
    const local = project();
    if (local) {
      props.params.place.selectProjectId(local.id);
    } else {
      // The Gateway clones it when the session is created.
      props.params.place.selectRemoteProject({
        identity: props.item.repository,
        cloneUrl: props.item.cloneUrl,
      });
    }
  });
  return (
    <button
      type="button"
      class="session-menu__item new-session-page__catalog-row"
      data-value={`${props.prefix}:${props.item.id}`}
      data-popover="close"
      aria-pressed={checked() ? "true" : "false"}
      disabled={
        props.params.submitting || props.params.pendingPlacement || (!project() && !props.canClone)
      }
      ref={[select, optionRef]}
    >
      <span
        class="new-session-page__catalog-avatar"
        style={{ "--catalog-hue": String(catalogHue(props.item.label)) }}
        aria-hidden="true"
      >
        {catalogInitials(props.item.label)}
      </span>
      <span class="new-session-page__catalog-text">
        <span class="new-session-page__catalog-name">
          <span class="new-session-page__catalog-label">
            <Marked text={props.item.label} query={props.query} />
          </span>
          <Show when={props.item.badge}>
            <span class="new-session-page__catalog-badge">{props.item.badge}</span>
          </Show>
        </span>
        <Show when={props.item.detail}>
          {(detail) => (
            <span class="new-session-page__catalog-detail">
              <Marked text={detail()} query={props.query} />
            </span>
          )}
        </Show>
      </span>
      <Show
        when={checked()}
        fallback={
          <Show when={Number.isFinite(activity())}>
            <span class="session-menu__sub">{formatRelativeTimestamp(activity())}</span>
          </Show>
        }
      >
        <span class="session-menu__check" aria-hidden="true">
          <Icon name="check" />
        </span>
      </Show>
    </button>
  );
}

export function CatalogRows(props: {
  items: readonly ControlUiProjectCatalogItem[];
  prefix: string;
  query: string;
  projects: readonly ProjectRecord[];
  /** Whether this operator may open a repository the Gateway has no project for. */
  canClone: boolean;
  params: NewSessionPlaceControlsOptions;
}) {
  return (
    <For each={props.items} keyed={(item) => item.id}>
      {(item) => (
        <CatalogRow
          item={item()}
          prefix={props.prefix}
          query={props.query}
          projects={props.projects}
          canClone={props.canClone}
          params={props.params}
        />
      )}
    </For>
  );
}

/** A quiet row that acts on the picker itself and leaves it open. */
export function CatalogAction(props: { value: string; label: string; onSelect: () => void }) {
  const optionRef = pickerOptionRef();
  const select = nativeListener("click", () => props.onSelect());
  return (
    <button
      type="button"
      class="session-menu__item new-session-page__catalog-action"
      data-value={props.value}
      ref={[select, optionRef]}
    >
      <span class="session-menu__text">{props.label}</span>
      <span class="new-session-page__menu-chevron" aria-hidden="true">
        <Icon name="chevronRight" />
      </span>
    </button>
  );
}
