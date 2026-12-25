import type { ProjectRecord } from "../../../../packages/gateway-protocol/src/index.js";
import type {
  ControlUiProjectCatalog,
  ControlUiProjectCatalogItem,
} from "../../../../src/plugin-sdk/control-ui.js";
import type { ControlUiPluginCapability } from "../../plugins/control-ui-capability.ts";

/** What the picker needs of a plugin's catalog, read once per plugin revision. */
export type ProjectCatalogView = {
  catalog: ControlUiProjectCatalog;
  items: readonly ControlUiProjectCatalogItem[];
  byRepository: ReadonlyMap<string, ControlUiProjectCatalogItem>;
};

/** One catalog leads the picker; a second plugin's never mixes into it. */
export function readProjectCatalog(
  plugins: Pick<ControlUiPluginCapability, "registrations" | "reportError"> | undefined,
): ProjectCatalogView | null {
  const entry = plugins?.registrations("projectCatalogs")[0];
  if (!plugins || !entry) {
    return null;
  }
  try {
    const items = [...entry.value.items()];
    return {
      catalog: entry.value,
      items,
      byRepository: new Map(items.map((item) => [item.repository.toLowerCase(), item])),
    };
  } catch (error) {
    plugins.reportError(entry.pluginId, error);
    return null;
  }
}

/** `owner/name` of an HTTPS or SSH clone URL, as catalogs and projects name a repository. */
export function repositoryOfUrl(url: string): string | undefined {
  return /[/:]([^/:]+\/[^/]+?)(?:\.git)?\/?$/u.exec(url)?.[1]?.toLowerCase();
}

export function catalogProject(
  item: ControlUiProjectCatalogItem,
  projects: readonly ProjectRecord[],
): ProjectRecord | undefined {
  const repository = item.repository.toLowerCase();
  return projects.find((project) => project.repositoryIdentity?.toLowerCase() === repository);
}

/** Case and accents do not matter; offsets lead back to the original text. */
function fold(text: string) {
  let folded = "";
  const offsets: number[] = [];
  let at = 0;
  for (const char of text) {
    const plain = char.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();
    offsets.push(...Array.from({ length: plain.length }, () => at));
    folded += plain;
    at += char.length;
  }
  offsets.push(at);
  return { folded, offsets };
}

export function filterCatalogItems(
  items: readonly ControlUiProjectCatalogItem[],
  query: string,
): readonly ControlUiProjectCatalogItem[] {
  const needle = fold(query.trim().normalize("NFC")).folded;
  return needle
    ? items.filter((item) =>
        [item.label, item.detail, item.repository].some(
          (value) => value && fold(value.normalize("NFC")).folded.includes(needle),
        ),
      )
    : items;
}

/** The first occurrence of the query, split out so a row can mark it. */
export function splitMatch(text: string, query: string): readonly [string, string, string] {
  const source = text.normalize("NFC");
  const needle = fold(query.trim().normalize("NFC")).folded;
  const { folded, offsets } = fold(source);
  const start = needle ? folded.indexOf(needle) : -1;
  if (start < 0) {
    return [source, "", ""];
  }
  const from = offsets[start]!;
  const to = offsets[start + needle.length]!;
  return [source.slice(0, from), source.slice(from, to), source.slice(to)];
}

export function catalogInitials(label: string): string {
  const words = label.match(/[\p{L}\p{N}]+/gu) ?? [];
  const letters =
    words.length > 1
      ? words.slice(0, 2).map((word) => [...word][0])
      : [...(words[0] ?? "")].slice(0, 2);
  return letters.join("").toUpperCase();
}

/** A stable hue per name, so a row keeps its color between visits. */
export function catalogHue(label: string): number {
  let hash = 0;
  for (const char of label) {
    hash = (hash * 31 + char.codePointAt(0)!) % 65_521;
  }
  // Steps of 30 degrees: closer hues read as the same color at avatar size.
  return (hash % 12) * 30;
}
