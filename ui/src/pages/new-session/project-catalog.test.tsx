import { expect, it, onTestFinished, vi } from "vitest";
import type { ControlUiProjectCatalog } from "../../../../src/plugin-sdk/control-ui.js";
import { flush, waitForSolid } from "../../test-helpers/solid-settle.ts";
import { createRepositoryFixture } from "./draft-place-state.test-support.ts";
import {
  catalogHue,
  catalogInitials,
  filterCatalogItems,
  repositoryOfUrl,
  splitMatch,
} from "./project-catalog.ts";
import { mountProjectChip, openProjectSearch } from "./project-chip.test-support.tsx";

const item = (id: string, label: string, more = {}) => ({
  id,
  label,
  repository: `acme-labs/${id}`,
  cloneUrl: `https://github.com/acme-labs/${id}.git`,
  detail: `${id} · company 7`,
  ...more,
});
const ITEMS = [
  item("union", "Casa Unión", { badge: "Partner", activityAt: new Date().toISOString() }),
  item("beta", "Beta Foods"),
  item("gamma", "Gamma"),
];

it("finds and marks text whatever its case and accents", () => {
  expect(filterCatalogItems(ITEMS, " UNION ").map((entry) => entry.id)).toEqual(["union"]);
  expect(filterCatalogItems(ITEMS, "company 7")).toHaveLength(3);
  expect(filterCatalogItems(ITEMS, "acme-labs/ga").map((entry) => entry.id)).toEqual(["gamma"]);
  expect(filterCatalogItems(ITEMS, "")).toBe(ITEMS);
  expect(splitMatch("Casa Unión S.A.", "union")).toEqual(["Casa ", "Unión", " S.A."]);
  expect(splitMatch("Casa Unio\u0301n", "unión")).toEqual(["Casa ", "Unión", ""]);
  expect(splitMatch("🏦 Unión", "uni")).toEqual(["🏦 ", "Uni", "ón"]);
  expect(splitMatch("Beta", "x")).toEqual(["Beta", "", ""]);
});

it("names a repository the same way from any clone URL", () => {
  for (const url of [
    "https://github.com/Acme-Labs/Beta.git",
    "https://github.com/acme-labs/beta/",
    "git@github.com:acme-labs/beta.git",
  ]) {
    expect(repositoryOfUrl(url)).toBe("acme-labs/beta");
  }
  expect(repositoryOfUrl("beta")).toBeUndefined();
  expect(catalogInitials("Casa Unión")).toBe("CU");
  expect(catalogInitials("gamma")).toBe("GA");
  expect(catalogInitials("—")).toBe("");
  expect(catalogHue("Gamma")).toBe(catalogHue("Gamma"));
  const hues = new Set(Array.from({ length: 100 }, (_, at) => catalogHue(`Client ${at}`)));
  expect(hues.size).toBe(12);
});

function mount(
  catalog: Partial<ControlUiProjectCatalog> | null,
  options: { scopes?: string[] } = {},
) {
  const fixture = createRepositoryFixture();
  const { browser, state: place, context, gateway, request } = fixture;
  Object.assign(gateway, {
    connected: true,
    client: context.gateway.snapshot.client,
    connectionEpoch: 1,
  });
  Object.assign(context.gateway.snapshot.hello!, {
    auth: { role: "operator", scopes: options.scopes ?? ["operator.read", "operator.write"] },
    features: { methods: ["projects.list", "projects.searchRemote", "sessions.create"] },
  });
  let current = catalog;
  const listeners = new Set<() => void>();
  const reportError = vi.fn();
  Object.assign(context, {
    plugins: {
      registrations: (kind: string) =>
        kind === "projectCatalogs" && current
          ? [
              {
                key: "crm/clients",
                pluginId: "crm",
                value: { id: "clients", label: "Clients", items: () => ITEMS, ...current },
              },
            ]
          : [],
      reportError,
      subscribe: (listener: () => void) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    },
  });
  request.mockResolvedValue({
    projects: [
      { id: "p-beta", displayName: "beta", repositoryIdentity: "acme-labs/beta", source: "cloned" },
      { id: "p-old", displayName: "old", repositoryIdentity: "acme-labs/old", source: "cloned" },
      { id: "p-main", displayName: "Main agent", source: "workspace" },
    ],
  });
  vi.spyOn(browser, "popoverOpen").mockReturnValue(true);
  vi.spyOn(place, "folder", "get").mockReturnValue("");
  vi.spyOn(place, "workspacePath").mockReturnValue("");
  vi.spyOn(place, "browseAvailable").mockReturnValue(true);
  vi.spyOn(place, "isAdmin").mockReturnValue(true);
  vi.spyOn(place, "canWrite").mockReturnValue(true);
  vi.spyOn(place, "deviceFolderAvailable", "get").mockReturnValue(false);
  onTestFinished(() => browser.disconnect());
  browser.synchronize();
  const recents = [
    { kind: "project" as const, projectId: "p-beta", displayName: "beta" },
    { kind: "repository" as const, url: ITEMS[2]!.cloneUrl, displayName: "acme-labs/gamma" },
    { kind: "repository" as const, url: "https://github.com/x/tool.git", displayName: "x/tool" },
  ];
  const { container } = mountProjectChip(fixture, () => ({
    folder: "",
    workspace: "",
    projectId: browser.projectId,
    selectedRemoteProject: browser.remoteProject,
    projects: browser.projects,
    recents,
    projectQuery: browser.projectQuery,
  }));
  return {
    fixture,
    container,
    reportError,
    publish(next: typeof current) {
      current = next;
      for (const listener of listeners) {
        listener();
      }
      flush();
    },
    values: () =>
      Array.from(
        container.querySelectorAll<HTMLElement>("[data-value]"),
        (row) => row.dataset.value,
      ),
    row: (value: string) => container.querySelector<HTMLButtonElement>(`[data-value="${value}"]`),
    type(value: string) {
      const input = container.querySelector<HTMLInputElement>('input[type="search"]')!;
      input.value = value;
      input.dispatchEvent(new Event("input", { bubbles: true }));
      flush();
    },
  };
}

it("leads with the catalog, keeps the other projects apart and folds the clones into it", async () => {
  const view = mount({
    collapsedCount: 2,
    expandLabel: (count) => `Show all ${count}`,
    otherProjects: { label: "Agents", clones: false },
    pasteUrlLabel: "Paste a Git URL",
  });
  await openProjectSearch(view.container);
  await waitForSolid(() => expect(view.row("project:p-main")).not.toBeNull());
  expect(view.values()).toEqual([
    "catalog-recent:beta",
    "catalog-recent:gamma",
    "repository:https://github.com/x/tool.git",
    "catalog:union",
    "catalog:beta",
    "catalog-expand",
    "project:p-main",
    "paste-url",
    "browse",
  ]);
  const headings = Array.from(
    view.container.querySelectorAll(".new-session-page__menu-title"),
    (heading) => heading.textContent,
  );
  expect(headings.slice(1)).toEqual(["Clients3", "Agents"]);
  const union = view.row("catalog:union")!;
  expect(union.textContent).toContain("CU");
  expect(union.textContent).toContain("Partner");
  expect(union.textContent).toContain("union · company 7");
  view.row("catalog-expand")!.click();
  flush();
  expect(view.row("catalog:gamma")).not.toBeNull();
  expect(view.row("catalog-expand")).toBeNull();
});

it("searches the whole catalog, marks the match and offers no public results when told so", async () => {
  const view = mount({ collapsedCount: 1, expandLabel: () => "All", publicSearch: false });
  await openProjectSearch(view.container);
  await waitForSolid(() => expect(view.row("project:p-main")).not.toBeNull());
  view.type("gam");
  expect(view.values()).toEqual(["catalog:gamma", "browse"]);
  expect(view.row("catalog:gamma")!.querySelector("mark")?.textContent).toBe("Gam");
  expect(view.container.textContent).not.toContain("GitHub");
  view.type("main");
  expect(view.values()).toEqual(["project:p-main", "browse"]);
});

it("opens the project the Gateway has, or asks it to clone the repository", async () => {
  const view = mount({});
  await openProjectSearch(view.container);
  await waitForSolid(() => expect(view.row("project:p-main")).not.toBeNull());
  const { state: place } = view.fixture;
  const local = vi.spyOn(place, "selectProjectId").mockReturnValue();
  const remote = vi.spyOn(place, "selectRemoteProject").mockReturnValue();
  view.row("catalog:beta")!.click();
  expect(local).toHaveBeenCalledExactlyOnceWith("p-beta");
  view.row("catalog:gamma")!.click();
  expect(remote).toHaveBeenCalledExactlyOnceWith({
    identity: "acme-labs/gamma",
    cloneUrl: ITEMS[2]!.cloneUrl,
  });
});

it("offers a reader only what the Gateway already has", async () => {
  const view = mount({ pasteUrlLabel: "Paste a Git URL" }, { scopes: ["operator.read"] });
  await openProjectSearch(view.container);
  await waitForSolid(() => expect(view.row("project:p-main")).not.toBeNull());
  expect(view.row("catalog:beta")!.disabled).toBe(false);
  expect(view.row("catalog:gamma")!.disabled).toBe(true);
  expect(view.row("paste-url")).toBeNull();
});

it("follows the plugin, and a broken catalog leaves the ordinary picker", async () => {
  const view = mount(null);
  await openProjectSearch(view.container);
  await waitForSolid(() => expect(view.row("project:p-old")).not.toBeNull());
  expect(view.values().some((value) => value?.startsWith("catalog"))).toBe(false);
  view.publish({});
  await waitForSolid(() => expect(view.row("catalog:union")).not.toBeNull());
  view.publish({
    items: () => {
      throw new Error("no list");
    },
  });
  await waitForSolid(() => expect(view.row("catalog:union")).toBeNull());
  expect(view.row("project:p-beta")).not.toBeNull();
  expect(view.reportError).toHaveBeenCalledWith("crm", expect.any(Error));
});
