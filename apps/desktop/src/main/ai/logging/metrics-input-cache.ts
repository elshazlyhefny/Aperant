/**
 * zeenha fork: Delivery Metrics re-requests every task's inputs whenever the
 * period changes or the user clicks Refresh. This cache keeps each file's parsed
 * (or derived) value keyed by absolute path, and reuses it only while an async
 * stat still reports the same identity (dev + ino), mtimeMs and size. Every
 * request re-checks every file, so Refresh always revalidates.
 *
 * Only stable states are cached: a parsed value, including a parse that reports
 * corrupt content. A missing file or a read error is never cached, so a file
 * that appears later, or a transient error that clears, is picked up next time.
 */
import { readFile, stat } from 'node:fs/promises';

/**
 * Files modified within this window are never cached: two writes in the same
 * mtime tick with an unchanged size would otherwise be served stale.
 */
const RACY_WINDOW_MS = 2000;
const DEFAULT_MAX_PROJECTS = 4;

interface Entry {
  dev: number;
  ino: number;
  mtimeMs: number;
  size: number;
  value: unknown;
}

export type CachedRead<T> = { kind: 'value'; value: T } | { kind: 'missing' } | { kind: 'error' };

const isMissing = (error: unknown): boolean => (error as NodeJS.ErrnoException)?.code === 'ENOENT';

/** One project's entries. Values are shared between requests and must be treated as read-only. */
export class ProjectInputCache {
  private readonly entries = new Map<string, Entry>();
  readonly stats = { hits: 0, misses: 0 };

  get size(): number {
    return this.entries.size;
  }

  async read<T>(filePath: string, parse: (raw: string) => T): Promise<CachedRead<T>> {
    let info: Awaited<ReturnType<typeof stat>>;
    try {
      info = await stat(filePath);
    } catch (error) {
      this.entries.delete(filePath);
      return isMissing(error) ? { kind: 'missing' } : { kind: 'error' };
    }
    const { dev, ino, mtimeMs, size } = info;
    const cached = this.entries.get(filePath);
    if (cached && cached.dev === dev && cached.ino === ino && cached.mtimeMs === mtimeMs && cached.size === size) {
      this.stats.hits += 1;
      return { kind: 'value', value: cached.value as T };
    }

    this.stats.misses += 1;
    let raw: string;
    try {
      raw = await readFile(filePath, 'utf-8');
    } catch (error) {
      this.entries.delete(filePath);
      return isMissing(error) ? { kind: 'missing' } : { kind: 'error' };
    }
    const value = parse(raw);
    // If the file changed between stat and read, the next stat no longer matches
    // this identity, so the entry is re-read rather than served stale.
    if (Date.now() - mtimeMs > RACY_WINDOW_MS) {
      this.entries.set(filePath, { dev, ino, mtimeMs, size, value });
    } else {
      this.entries.delete(filePath);
    }
    return { kind: 'value', value };
  }

  /** Drops entries for files the latest request no longer asked for, such as removed or archived tasks. */
  retainOnly(keptPaths: ReadonlySet<string>): void {
    for (const key of [...this.entries.keys()]) {
      if (!keptPaths.has(key)) this.entries.delete(key);
    }
  }
}

/** Bounded set of per-project caches, evicting the least recently used project. */
export class MetricsInputCache {
  private readonly projects = new Map<string, ProjectInputCache>();

  constructor(private readonly maxProjects = DEFAULT_MAX_PROJECTS) {}

  project(projectKey: string): ProjectInputCache {
    const existing = this.projects.get(projectKey);
    const scope = existing ?? new ProjectInputCache();
    this.projects.delete(projectKey);
    this.projects.set(projectKey, scope);
    while (this.projects.size > Math.max(1, this.maxProjects)) {
      const oldest = this.projects.keys().next().value;
      if (oldest === undefined) break;
      this.projects.delete(oldest);
    }
    return scope;
  }

  has(projectKey: string): boolean {
    return this.projects.has(projectKey);
  }
}
