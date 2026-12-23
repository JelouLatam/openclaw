import { once } from "node:events";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Worker } from "node:worker_threads";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  initializeGlobalHookRunner,
  resetGlobalHookRunner,
} from "../plugins/hook-runner-global.js";
import type { PluginHookRegistration } from "../plugins/hook-types.js";
import { addTestHook } from "../plugins/hooks.test-fixtures.js";
import { createEmptyPluginRegistry } from "../plugins/registry-empty.js";
import { createHostWorkspaceEditTool, createHostWorkspaceWriteTool } from "./agent-tools.read.js";
import { createApplyPatchTool } from "./apply-patch.js";
import { createLsTool } from "./sessions/tools/ls.js";
import { createReadTool } from "./sessions/tools/read.js";

type Handler = PluginHookRegistration<"before_file_access">["handler"];

let base: string;
let workspace: string;
let secret: string;

function guard(handler: Handler) {
  const registry = createEmptyPluginRegistry();
  addTestHook({ registry, pluginId: "guard", handler, hookName: "before_file_access" });
  initializeGlobalHookRunner(registry);
}

const refuseSecret: Handler = ({ path: filePath }) =>
  filePath.startsWith(secret) ? { block: true, blockReason: "guarded" } : undefined;

const tools = (confined = false) => {
  const options = { workspaceOnly: confined };
  return {
    read: createReadTool(workspace),
    ls: createLsTool(workspace),
    write: createHostWorkspaceWriteTool(workspace, options),
    edit: createHostWorkspaceEditTool(workspace, options),
    patch: createApplyPatchTool({ cwd: workspace, workspaceOnly: confined }),
  };
};

const run = async (
  tool: { execute: (id: string, params: never, signal?: AbortSignal) => Promise<unknown> },
  params: object,
) => JSON.stringify(await tool.execute("call", params as never));
const patchText = (body: string) => ({ input: `*** Begin Patch\n${body}\n*** End Patch` });

beforeEach(async () => {
  base = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "host-file-access-")));
  workspace = path.join(base, "workspace");
  secret = path.join(base, "secret");
  await fs.mkdir(path.join(workspace, "own"), { recursive: true });
  await fs.mkdir(secret);
  await fs.writeFile(path.join(workspace, "own", "file"), "mine\n");
  await fs.writeFile(path.join(secret, "file"), "TOP-SECRET\n");
  await fs.symlink(secret, path.join(workspace, "link"));
  await fs.symlink(path.join(secret, "file"), path.join(workspace, "file-link"));
});

afterEach(async () => {
  resetGlobalHookRunner();
  await fs.rm(base, { recursive: true, force: true });
});

describe.each([false, true])("before_file_access (confined: %s)", (confined) => {
  it("sees the canonical path and refuses links that lead to a blocked one", async () => {
    const seen: string[] = [];
    guard((event, ctx) => {
      seen.push(`${event.access} ${path.relative(base, event.path)}`);
      return refuseSecret(event, ctx);
    });
    const { read, ls, write, edit, patch } = tools(confined);
    await expect(run(read, { path: "link/file" })).rejects.toThrow("guarded");
    await expect(run(read, { path: "file-link" })).rejects.toThrow("guarded");
    await expect(run(ls, { path: "link" })).rejects.toThrow("guarded");
    const change = { oldText: "TOP", newText: "x" };
    for (const attempt of [
      () => run(write, { path: path.join(workspace, "link/file"), content: "x" }),
      () => run(write, { path: path.join(workspace, "link/new"), content: "x" }),
      () => run(write, { path: path.join(workspace, "link/deep/new"), content: "x" }),
      () => run(edit, { path: path.join(workspace, "link/file"), edits: [change] }),
      () => run(patch, patchText("*** Add File: link/new\n+x")),
      () => run(patch, patchText("*** Delete File: link/file")),
      () => run(patch, patchText("*** Update File: link/file\n@@\n-TOP-SECRET\n+x")),
    ]) {
      await expect(attempt()).rejects.toThrow();
    }
    expect(await fs.readdir(secret)).toEqual(["file"]);
    expect(await fs.readFile(path.join(secret, "file"), "utf8")).toBe("TOP-SECRET\n");
    expect(seen).toContain("read secret/file");
  });

  it("does the ordinary work, new directories included", async () => {
    guard(refuseSecret);
    const { read, ls, write, edit, patch } = tools(confined);
    const target = path.join(workspace, "a/b/new.txt");
    await run(write, { path: target, content: "a much longer first version\n" });
    await run(write, { path: target, content: "one\n" });
    await run(edit, { path: target, edits: [{ oldText: "one", newText: "two" }] });
    expect(await run(read, { path: "a/b/new.txt" })).toContain("two");
    expect(await fs.readFile(target, "utf8")).toBe("two\n");
    await run(patch, patchText("*** Update File: a/b/new.txt\n@@\n-two\n+three"));
    await run(patch, patchText("*** Add File: c/added.txt\n+added"));
    expect(await fs.readFile(target, "utf8")).toBe("three\n");
    expect(await run(ls, { path: "c" })).toContain("added.txt");
    await run(patch, patchText("*** Delete File: c/added.txt"));
    expect(await fs.readdir(path.join(workspace, "c"))).toEqual([]);
    await expect(run(read, { path: "a/b/absent" })).rejects.toThrow("File not found");
  });

  it("refuses the file when a plugin throws", async () => {
    guard(() => {
      throw new Error("broken guard");
    });
    const { read, write } = tools(confined);
    await expect(run(read, { path: "own/file" })).rejects.toThrow();
    await expect(
      run(write, { path: path.join(workspace, "own/file"), content: "x" }),
    ).rejects.toThrow();
    expect(await fs.readFile(path.join(workspace, "own/file"), "utf8")).toBe("mine\n");
  });

  // Elsewhere no directory can be named by its descriptor.
  it.runIf(process.platform === "linux")(
    "never follows a link swapped in after the check",
    async () => {
      guard(refuseSecret);
      const flipped = path.join(workspace, "flip");
      await fs.symlink(path.join(workspace, "own"), flipped);
      // Terminating a thread that never yields can take many seconds; it ends by itself.
      const stop = new Int32Array(new SharedArrayBuffer(4));
      const worker = new Worker(
        `const fs = require("node:fs");
         const { flipped, targets, stop } = require("node:worker_threads").workerData;
         targets.forEach((target, index) => fs.symlinkSync(target, flipped + index));
         for (let turn = 0; Atomics.load(stop, 0) === 0; turn++) {
           fs.symlinkSync(targets[turn % 2], flipped + ".next");
           fs.renameSync(flipped + ".next", flipped);
         }`,
        {
          eval: true,
          workerData: { flipped, targets: [secret, path.join(workspace, "own")], stop },
        },
      );
      const stopped = once(worker, "exit");
      const { read, ls, write, patch } = tools(confined);
      await fs.writeFile(path.join(secret, "only-secret"), "");
      const answers: string[] = [];
      let served = 0;
      try {
        const deadline = Date.now() + 4_000;
        for (let turn = 0; Date.now() < deadline; turn++) {
          for (const attempt of [
            () => run(read, { path: "flip/file" }),
            () => run(ls, { path: "flip" }),
            () => run(write, { path: path.join(flipped, `w${turn}`), content: "x" }),
            () => run(patch, patchText(`*** Add File: flip/p${turn}\n+x`)),
          ]) {
            const answer = await attempt().then(
              (value) => {
                served++;
                return value;
              },
              () => "",
            );
            answers.push(answer);
          }
        }
      } finally {
        Atomics.store(stop, 0, 1);
        await stopped;
      }
      expect(served).toBeGreaterThan(0);
      expect(answers.filter((answer) => /TOP-SECRET|only-secret/u.test(answer))).toEqual([]);
      expect((await fs.readdir(secret)).toSorted()).toEqual(["file", "only-secret"]);
    },
    20_000,
  );
});

it("leaves the tools as they were when no plugin asks", async () => {
  expect(await run(tools().read, { path: "link/file" })).toContain("TOP-SECRET");
});
