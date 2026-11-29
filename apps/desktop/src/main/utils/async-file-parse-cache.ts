/**
 * zeenha fork: async counterpart of FileParseCache so Delivery Metrics can
 * reuse unchanged per-task files while keeping bounded, yielding reads.
 */
import { type FileHandle, open } from 'node:fs/promises';
import path from 'node:path';
import { RACY_WINDOW_MS } from './file-parse-cache';

interface CacheEntry {
  dev: number;
  ino: number;
  mtimeMs: number;
  size: number;
  value: unknown;
}

/**
 * Parsed-file cache. Returned values are SHARED between callers and MUST be
 * treated as read-only; clone before mutating.
 */
export class AsyncFileParseCache {
  private readonly entries = new Map<string, CacheEntry>();
  readonly stats = { hits: 0, misses: 0 };

  /**
   * Returns the parsed contents of filePath, or undefined if it does not exist.
   * Other fs errors and thrown parse errors propagate and are not cached.
   */
  async read<T>(filePath: string, parse: (raw: string) => T): Promise<T | undefined> {
    // Use the same handle for stat and read even if the path is replaced in between.
    let handle: FileHandle;
    try {
      handle = await open(filePath, 'r');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        this.entries.delete(filePath);
        return undefined;
      }
      throw error;
    }

    try {
      const { dev, ino, mtimeMs, size } = await handle.stat();
      const cached = this.entries.get(filePath);
      if (
        cached &&
        cached.dev === dev &&
        cached.ino === ino &&
        cached.mtimeMs === mtimeMs &&
        cached.size === size
      ) {
        this.stats.hits++;
        return cached.value as T;
      }

      this.stats.misses++;
      const value = parse(await handle.readFile('utf-8'));
      if (Date.now() - mtimeMs > RACY_WINDOW_MS) {
        this.entries.set(filePath, { dev, ino, mtimeMs, size, value });
      } else {
        this.entries.delete(filePath);
      }
      return value;
    } finally {
      await handle.close();
    }
  }

  invalidate(filePath: string): void {
    this.entries.delete(filePath);
  }

  /** Drops entries under scopeDir that are not in keptPaths. */
  retainOnly(scopeDir: string, keptPaths: ReadonlySet<string>): void {
    for (const key of this.entries.keys()) {
      if (this.isUnder(scopeDir, key) && !keptPaths.has(key)) this.entries.delete(key);
    }
  }

  /** Drops every entry under scopeDir. */
  evictScope(scopeDir: string): void {
    for (const key of this.entries.keys()) {
      if (this.isUnder(scopeDir, key)) this.entries.delete(key);
    }
  }

  clear(): void {
    this.entries.clear();
  }

  get size(): number {
    return this.entries.size;
  }

  private isUnder(scopeDir: string, filePath: string): boolean {
    const prefix = scopeDir.endsWith(path.sep) ? scopeDir : scopeDir + path.sep;
    return filePath.startsWith(prefix);
  }
}
