// Asks plugins about each host file an agent file tool is about to touch.
import { constants, type Dirent } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import {
  listAnchoredDirectory,
  makeAnchoredDirectory,
  openAnchoredFile,
  withAnchoredPath,
} from "../infra/anchored-path.js";
import { ignoreMissingPath } from "../infra/errno.js";
import { canonicalPathFromExistingAncestor, isPathInside } from "../infra/fs-safe.js";
import { getGlobalHookRunner } from "../plugins/hook-runner-global.js";
import type { PluginHookBeforeFileAccessEvent } from "../plugins/hook-types.js";

type HostFileAdmission = {
  /** The caller acts on a final symlink itself, as unlink does. */
  keepFinalLink?: boolean;
  /** The directory a confined tool must stay in. Asked only when a plugin asks. */
  within?: () => string | Promise<string>;
};

/**
 * The canonical path plugins admitted, or undefined when no plugin asks. Use it only with
 * infra/anchored-path: a path that is resolved again can lead somewhere else by then.
 */
export async function admitHostFile(
  filePath: string,
  access: PluginHookBeforeFileAccessEvent["access"],
  options: HostFileAdmission = {},
): Promise<string | undefined> {
  const hookRunner = getGlobalHookRunner();
  if (!hookRunner?.hasHooks("before_file_access")) {
    return undefined;
  }
  const requested = path.resolve(filePath);
  const canonical = options.keepFinalLink
    ? path.join(
        await canonicalPathFromExistingAncestor(path.dirname(requested)),
        path.basename(requested),
      )
    : await canonicalPathFromExistingAncestor(requested);
  if (options.within) {
    const root = await canonicalPathFromExistingAncestor(path.resolve(await options.within()));
    if (!isPathInside(root, canonical)) {
      throw new Error(`Path escapes workspace root: ${filePath}`);
    }
  }
  const result = await hookRunner.runBeforeFileAccess({ path: canonical, access }, {});
  if (result?.block) {
    throw new Error(result.blockReason ?? `A plugin blocked access to ${filePath}`);
  }
  return canonical;
}

/** The entries of an admitted directory, or undefined when no plugin asks. */
export async function listAdmittedDirectory(
  directory: string,
  within?: HostFileAdmission["within"],
): Promise<Dirent[] | undefined> {
  const admitted = await admitHostFile(directory, "read", { within });
  return admitted === undefined ? undefined : await listAnchoredDirectory(admitted);
}

export async function listHostDirectory(directory: string): Promise<Dirent[]> {
  return (
    (await listAdmittedDirectory(directory)) ??
    (await fs.readdir(directory, { withFileTypes: true }))
  );
}

export async function readAdmittedFile(canonicalPath: string): Promise<Buffer> {
  const handle = await openAnchoredFile(canonicalPath, constants.O_RDONLY);
  try {
    return await handle.readFile();
  } finally {
    await handle.close();
  }
}

type HostMutationOperations = {
  mkdir: (dir: string) => Promise<void>;
  writeFile: (filePath: string, content: string) => Promise<void>;
  readFile: (filePath: string) => Promise<Buffer>;
  statFile: (
    filePath: string,
  ) => Promise<{ type: "file" | "directory" | "other"; size: number; mtimeMs: number } | null>;
  access: (filePath: string) => Promise<void>;
};

/** Put plugin admission in front of write and edit; `base` runs only when no plugin asks. */
export function admitHostMutations(
  base: HostMutationOperations,
  params: {
    resolvePath: (filePath: string) => string;
    /** The directory the path must stay in, when the tool is confined. */
    resolveRoot?: (filePath: string) => Promise<string>;
    writeAdmitted: (canonicalPath: string, content: string) => Promise<void>;
    assertCurrent: () => void;
  },
): HostMutationOperations {
  const { resolveRoot } = params;
  const admit = async (filePath: string, access: "read" | "write") =>
    await admitHostFile(params.resolvePath(filePath), access, {
      within: resolveRoot && (() => resolveRoot(filePath)),
    });
  const stat = async (canonicalPath: string) =>
    await withAnchoredPath(canonicalPath, (target) => fs.lstat(target));
  return {
    mkdir: async (dir) => {
      const admitted = await admit(dir, "write");
      if (admitted === undefined) {
        return await base.mkdir(dir);
      }
      params.assertCurrent();
      await makeAnchoredDirectory(admitted);
    },
    writeFile: async (filePath, content) => {
      const admitted = await admit(filePath, "write");
      await (admitted === undefined
        ? base.writeFile(filePath, content)
        : params.writeAdmitted(admitted, content));
    },
    readFile: async (filePath) => {
      const admitted = await admit(filePath, "read");
      return await (admitted === undefined ? base.readFile(filePath) : readAdmittedFile(admitted));
    },
    statFile: async (filePath) => {
      const admitted = await admit(filePath, "read");
      if (admitted === undefined) {
        return await base.statFile(filePath);
      }
      const found = await stat(admitted).catch(ignoreMissingPath);
      return found
        ? {
            type: found.isFile() ? "file" : found.isDirectory() ? "directory" : "other",
            size: found.size,
            mtimeMs: found.mtimeMs,
          }
        : null;
    },
    access: async (filePath) => {
      const admitted = await admit(filePath, "read");
      await (admitted === undefined ? base.access(filePath) : stat(admitted));
    },
  };
}
