// Opens a canonical path without letting a concurrent rename or symlink swap redirect it.
import { constants } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { hasErrnoCode } from "./errors.js";

// Linux names an open directory by its descriptor, so what is reached through it cannot
// move. Elsewhere the path is compared before use, which narrows the window only.
const anchored = process.platform === "linux";
const O_PATH = 0o10000000;
const DIRECTORY_FLAGS = anchored
  ? O_PATH | constants.O_DIRECTORY | constants.O_NOFOLLOW
  : constants.O_RDONLY;

function pathChangedError(filePath: string): Error {
  return Object.assign(new Error(`Path changed while it was being opened: ${filePath}`), {
    code: "ESTALE",
  });
}

async function openAnchoredDirectory(directory: string, create: boolean) {
  const missing: string[] = [];
  let existing = directory;
  let handle: fs.FileHandle | undefined;
  while (!handle) {
    try {
      handle = await fs.open(existing, DIRECTORY_FLAGS);
    } catch (error) {
      const parent = path.dirname(existing);
      if (!create || !hasErrnoCode(error, "ENOENT") || parent === existing) {
        throw error;
      }
      missing.unshift(path.basename(existing));
      existing = parent;
    }
  }
  const locate = () => (anchored ? `/proc/self/fd/${handle!.fd}` : existing);
  try {
    const actual = anchored ? await fs.readlink(locate()) : await fs.realpath(existing);
    if (actual !== existing) {
      throw pathChangedError(existing);
    }
    for (const name of missing) {
      const child = path.join(locate(), name);
      await fs.mkdir(child).catch((error: unknown) => {
        if (!hasErrnoCode(error, "EEXIST")) {
          throw error;
        }
      });
      const next = await fs.open(child, DIRECTORY_FLAGS);
      await handle.close();
      handle = next;
      existing = path.join(existing, name);
    }
    return { path: locate(), handle };
  } catch (error) {
    await handle.close();
    throw error;
  }
}

/**
 * Run `use` on a name for `canonicalPath` whose parents cannot be redirected. The last
 * component can still be a link: open it with O_NOFOLLOW, or use a call that never follows.
 */
export async function withAnchoredPath<T>(
  canonicalPath: string,
  use: (anchoredPath: string) => Promise<T>,
  options: { createParents?: boolean } = {},
): Promise<T> {
  const parent = await openAnchoredDirectory(
    path.dirname(canonicalPath),
    options.createParents === true,
  );
  try {
    return await use(path.join(parent.path, path.basename(canonicalPath)));
  } finally {
    await parent.handle.close();
  }
}

/** Open the regular file at `canonicalPath`; a link or another kind of file is refused. */
export async function openAnchoredFile(
  canonicalPath: string,
  flags: number,
  options?: { createParents?: boolean },
): Promise<fs.FileHandle> {
  // Windows has neither flag; undefined leaves the others unchanged.
  const guards = (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
  const handle = await withAnchoredPath(
    canonicalPath,
    (target) => fs.open(target, flags | guards),
    options,
  );
  if ((await handle.stat()).isFile()) {
    return handle;
  }
  await handle.close();
  throw new Error(`Not a regular file: ${canonicalPath}`);
}

export async function makeAnchoredDirectory(canonicalPath: string): Promise<void> {
  await (await openAnchoredDirectory(canonicalPath, true)).handle.close();
}

export async function listAnchoredDirectory(canonicalPath: string) {
  const directory = await openAnchoredDirectory(canonicalPath, false);
  try {
    return await fs.readdir(directory.path, { withFileTypes: true });
  } finally {
    await directory.handle.close();
  }
}
