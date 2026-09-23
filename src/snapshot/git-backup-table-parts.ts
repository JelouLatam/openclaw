import type { Hash } from "node:crypto";
import fsSync from "node:fs";
import fs, { type FileHandle } from "node:fs/promises";
import { finished } from "node:stream/promises";
import { decodeUtf8Chunks } from "../infra/utf8-input.js";

// Git hosts reject large blobs (GitHub at 100 MB), so a table is split at row
// boundaries; its digest still covers the whole logical table.
const TABLE_PART_MAX_BYTES = 64 * 1024 * 1024;
const TABLE_PART_LIMIT = 10_000;

/** Part 0 keeps the table's historical file name; later parts get a numbered suffix. */
export function gitBackupTablePartPath(tablePath: string, index: number): string {
  return index === 0
    ? tablePath
    : tablePath.replace(/\.jsonl$/u, `.part-${String(index).padStart(5, "0")}.jsonl`);
}

/** Every file of one table, in load order; a manifest entry without `parts` has one. */
export function gitBackupTablePartPaths(tablePath: string, parts: number | undefined): string[] {
  return Array.from({ length: parts ?? 1 }, (_, index) => gitBackupTablePartPath(tablePath, index));
}

/** A manifest names `parts` only for a split table, and never more than a writer produces. */
export function isValidGitBackupTableParts(parts: number | undefined): boolean {
  return (
    parts === undefined || (Number.isSafeInteger(parts) && parts >= 2 && parts <= TABLE_PART_LIMIT)
  );
}

export type GitBackupTablePartWriter = {
  /** Starts the next part when `line` would cross the limit, flushing pending lines first. */
  reserve(line: string, flush: () => Promise<void>): Promise<number>;
  write(text: string): Promise<void>;
  /** Manifest fields: `parts` only once the table was split. */
  digest(): { parts?: number };
  close(): Promise<void>;
};

/** Open the first part of one table; no output path serializes for the digest alone. */
export async function openGitBackupTablePartWriter(
  outputPath: string | undefined,
  table: string,
  partMaxBytes = TABLE_PART_MAX_BYTES,
): Promise<GitBackupTablePartWriter | undefined> {
  if (!outputPath) {
    return undefined;
  }
  let output: FileHandle | undefined = await fs.open(outputPath, "wx", 0o600);
  let parts = 1;
  let partBytes = 0;
  return {
    async reserve(line, flush) {
      const lineBytes = Buffer.byteLength(line);
      if (lineBytes > partMaxBytes) {
        throw new Error(`Git backup row exceeds the ${partMaxBytes}-byte part limit: ${table}`);
      }
      if (partBytes > 0 && partBytes + lineBytes > partMaxBytes) {
        await flush();
        await output?.close();
        output = undefined;
        if (parts >= TABLE_PART_LIMIT) {
          throw new Error(`Git backup table exceeds ${TABLE_PART_LIMIT} parts: ${table}`);
        }
        output = await fs.open(gitBackupTablePartPath(outputPath, parts), "wx", 0o600);
        parts += 1;
        partBytes = 0;
      }
      partBytes += lineBytes;
      return lineBytes;
    },
    async write(text) {
      await output?.writeFile(text);
    },
    digest: () => (parts > 1 ? { parts } : {}),
    async close() {
      await output?.close();
    },
  };
}

/**
 * Read the JSONL records of one table's parts in order, one batch per decoded chunk, hashing
 * the raw bytes. Parts split only at row boundaries; their concatenation is the logical table.
 */
export async function* readGitBackupTableRecords(
  inputPaths: readonly string[],
  hash: Hash,
): AsyncGenerator<string[]> {
  for (const inputPath of inputPaths) {
    const input = fsSync.createReadStream(inputPath);
    input.on("data", (chunk: Buffer) => hash.update(chunk));
    try {
      let remainder = "";
      // JSONL records end at LF. U+2028/U+2029 are valid JSON string contents.
      for await (const decoded of decodeUtf8Chunks(input, inputPath)) {
        remainder += decoded;
        const records: string[] = [];
        let start = 0;
        for (
          let newline = remainder.indexOf("\n");
          newline !== -1;
          newline = remainder.indexOf("\n", start)
        ) {
          records.push(remainder.slice(start, newline));
          start = newline + 1;
        }
        remainder = remainder.slice(start);
        yield records;
      }
      yield [remainder];
    } finally {
      input.destroy();
      await finished(input).catch(() => undefined);
    }
  }
}
