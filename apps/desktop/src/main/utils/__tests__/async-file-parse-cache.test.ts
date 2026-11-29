// zeenha fork: exercise Delivery Metrics' async freshness checks on real files.
import {
  mkdirSync,
  mkdtempSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { type FileHandle, open } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AsyncFileParseCache } from '../async-file-parse-cache';

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return { ...actual, open: vi.fn(actual.open) };
});

const OLD = new Date(Date.now() - 60_000);

function trackNextClose(instrument?: (handle: FileHandle) => void) {
  const closed = vi.fn();
  vi.mocked(open).mockImplementationOnce(async (...args) => {
    const actual = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
    const handle = await actual.open(...args);
    const close = handle.close.bind(handle);
    vi.spyOn(handle, 'close').mockImplementation(async () => {
      await close();
      closed();
    });
    instrument?.(handle);
    return handle;
  });
  return closed;
}

function fsError(code: string): NodeJS.ErrnoException {
  return Object.assign(new Error(`injected ${code}`), { code });
}

describe('AsyncFileParseCache', () => {
  let dir: string;
  let cache: AsyncFileParseCache;

  const write = (name: string, content: string, mtime = OLD): string => {
    const p = path.join(dir, name);
    mkdirSync(path.dirname(p), { recursive: true });
    writeFileSync(p, content);
    utimesSync(p, mtime, mtime);
    return p;
  };

  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), 'afpc-'));
    cache = new AsyncFileParseCache();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.mocked(open).mockReset();
    rmSync(dir, { recursive: true, force: true });
  });

  it('closes on a miss and on a hit, and skips reading and parsing unchanged contents', async () => {
    const p = write('a.json', '{"a":1}');
    const parse = vi.fn(JSON.parse);
    const coldClosed = trackNextClose();
    const value = await cache.read(p, parse);
    expect(value).toEqual({ a: 1 });
    expect(coldClosed).toHaveBeenCalledTimes(1);
    expect(cache.stats).toEqual({ hits: 0, misses: 1 });

    const unexpectedRead = fsError('EIO');
    const warmClosed = trackNextClose((handle) => {
      vi.spyOn(handle, 'readFile').mockRejectedValue(unexpectedRead);
    });
    expect(await cache.read(p, parse)).toBe(value);
    expect(warmClosed).toHaveBeenCalledTimes(1);
    expect(parse).toHaveBeenCalledExactlyOnceWith('{"a":1}');
    expect(cache.stats).toEqual({ hits: 1, misses: 1 });
    expect(cache.size).toBe(1);
  });

  it.each([
    { field: 'size', raw: '12', mtime: OLD, expected: 12 },
    { field: 'mtime', raw: '2', mtime: new Date(OLD.getTime() + 5000), expected: 2 },
  ])('re-reads when $field changes', async ({ raw, mtime, expected }) => {
    const p = write('a.json', '1');
    expect(await cache.read(p, JSON.parse)).toBe(1);
    write('a.json', raw, mtime);
    expect(await cache.read(p, JSON.parse)).toBe(expected);
    expect(cache.stats).toEqual({ hits: 0, misses: 2 });
  });

  it('re-reads a same-size atomic replacement with the same mtime', async () => {
    const p = write('a.json', '1');
    const before = statSync(p);
    expect(await cache.read(p, JSON.parse)).toBe(1);

    renameSync(write('a.tmp', '2'), p);
    utimesSync(p, OLD, OLD);
    const after = statSync(p);
    expect(after.size).toBe(before.size);
    expect(after.mtimeMs).toBe(before.mtimeMs);
    expect(after.ino).not.toBe(before.ino);
    expect(await cache.read(p, JSON.parse)).toBe(2);
    expect(cache.stats).toEqual({ hits: 0, misses: 2 });
  });

  it('parses but does not store files inside the racy window', async () => {
    const recent = new Date(Math.floor(Date.now() / 1000) * 1000);
    // Freeze only the clock so a pause in test execution cannot age the file out of the window.
    vi.useFakeTimers({ toFake: ['Date'], now: recent.getTime() + 1000 });
    const p = write('a.json', '1');
    const parse = vi.fn(JSON.parse);
    expect(await cache.read(p, parse)).toBe(1);
    expect(cache.size).toBe(1);

    write('a.json', '2', recent);
    expect(await cache.read(p, parse)).toBe(2);
    expect(cache.size).toBe(0);
    expect(await cache.read(p, parse)).toBe(2);
    expect(cache.size).toBe(0);
    expect(parse).toHaveBeenCalledTimes(3);
    expect(cache.stats).toEqual({ hits: 0, misses: 3 });
  });

  it('returns undefined and evicts the entry after the file is deleted', async () => {
    const p = write('a.json', '1');
    expect(await cache.read(p, JSON.parse)).toBe(1);
    expect(cache.size).toBe(1);
    unlinkSync(p);

    expect(await cache.read(p, JSON.parse)).toBeUndefined();
    expect(cache.size).toBe(0);
    expect(cache.stats).toEqual({ hits: 0, misses: 1 });
  });

  it('reads a file that appears after ENOENT', async () => {
    const p = path.join(dir, 'a.json');
    const parse = vi.fn(JSON.parse);
    expect(await cache.read(p, parse)).toBeUndefined();
    expect(parse).not.toHaveBeenCalled();
    expect(cache.size).toBe(0);

    write('a.json', '1');
    expect(await cache.read(p, parse)).toBe(1);
    expect(cache.size).toBe(1);
    expect(cache.stats).toEqual({ hits: 0, misses: 1 });
  });

  it('caches a parse failure value', async () => {
    const p = write('a.json', 'garbage');
    const parse = vi.fn(() => null);
    expect(await cache.read(p, parse)).toBeNull();
    expect(await cache.read(p, parse)).toBeNull();
    expect(parse).toHaveBeenCalledTimes(1);
    expect(cache.stats).toEqual({ hits: 1, misses: 1 });
  });

  it('closes the handle and does not cache a throwing parse', async () => {
    const p = write('a.json', 'garbage');
    const closed = trackNextClose();
    await expect(cache.read(p, JSON.parse)).rejects.toBeInstanceOf(SyntaxError);
    expect(closed).toHaveBeenCalledTimes(1);
    expect(cache.size).toBe(0);

    await expect(cache.read(p, JSON.parse)).rejects.toBeInstanceOf(SyntaxError);
    expect(cache.stats).toEqual({ hits: 0, misses: 2 });
  });

  describe.each(['EMFILE', 'EACCES'])('transient %s errors', (code) => {
    it('propagates open errors and succeeds on retry', async () => {
      const p = write('a.json', '1');
      const parse = vi.fn(JSON.parse);
      const error = fsError(code);
      vi.mocked(open).mockRejectedValueOnce(error);
      await expect(cache.read(p, parse)).rejects.toBe(error);
      expect(parse).not.toHaveBeenCalled();
      expect(cache.size).toBe(0);
      expect(cache.stats).toEqual({ hits: 0, misses: 0 });

      expect(await cache.read(p, parse)).toBe(1);
      expect(cache.size).toBe(1);
    });

    it.each(['stat', 'readFile'] as const)(
      'propagates %s errors, closes the handle and succeeds on retry',
      async (operation) => {
        const p = write('a.json', '1');
        const parse = vi.fn(JSON.parse);
        const error = fsError(code);
        const closed = trackNextClose((handle) => {
          vi.spyOn(handle, operation).mockRejectedValue(error);
        });
        await expect(cache.read(p, parse)).rejects.toBe(error);
        expect(closed).toHaveBeenCalledTimes(1);
        expect(parse).not.toHaveBeenCalled();
        expect(cache.size).toBe(0);
        expect(cache.stats).toEqual({ hits: 0, misses: operation === 'stat' ? 0 : 1 });

        expect(await cache.read(p, parse)).toBe(1);
        expect(cache.size).toBe(1);
      }
    );
  });

  it('counts EISDIR as a miss and closes the handle without caching', async () => {
    const parse = vi.fn(JSON.parse);
    const closed = trackNextClose();
    await expect(cache.read(dir, parse)).rejects.toMatchObject({ code: 'EISDIR' });
    expect(closed).toHaveBeenCalledTimes(1);
    expect(parse).not.toHaveBeenCalled();
    expect(cache.size).toBe(0);
    expect(cache.stats).toEqual({ hits: 0, misses: 1 });
  });

  it('retains only kept entries in scope without affecting its sibling', async () => {
    const kept = write('a/keep.json', '1');
    const pruned = write('a/prune.json', '2');
    const sibling = write('ab/keep.json', '3');
    const parse = vi.fn(JSON.parse);
    for (const p of [kept, pruned, sibling]) await cache.read(p, parse);

    cache.retainOnly(path.join(dir, 'a'), new Set([kept]));
    expect(cache.size).toBe(2);
    parse.mockClear();
    for (const p of [kept, pruned, sibling]) await cache.read(p, parse);
    expect(parse).toHaveBeenCalledExactlyOnceWith('2');
    expect(cache.stats).toEqual({ hits: 2, misses: 4 });
  });

  it('evicts an entire scope without affecting its sibling', async () => {
    const first = write('a/x.json', '1');
    const second = write('a/nested/x.json', '2');
    const sibling = write('ab/x.json', '3');
    const parse = vi.fn(JSON.parse);
    for (const p of [first, second, sibling]) await cache.read(p, parse);

    cache.evictScope(path.join(dir, 'a') + path.sep);
    expect(cache.size).toBe(1);
    parse.mockClear();
    for (const p of [first, second, sibling]) await cache.read(p, parse);
    expect(parse.mock.calls).toEqual([['1'], ['2']]);
    expect(cache.stats).toEqual({ hits: 1, misses: 5 });
  });

  it('invalidates individual entries and can clear the cache', async () => {
    const p = write('a.json', '1');
    const other = write('b.json', '2');
    await cache.read(p, JSON.parse);
    await cache.read(other, JSON.parse);
    expect(cache.size).toBe(2);

    cache.invalidate(p);
    expect(cache.size).toBe(1);
    expect(await cache.read(p, JSON.parse)).toBe(1);
    expect(cache.stats).toEqual({ hits: 0, misses: 3 });
    expect(cache.size).toBe(2);

    cache.clear();
    expect(cache.size).toBe(0);
    expect(await cache.read(other, JSON.parse)).toBe(2);
    expect(cache.stats).toEqual({ hits: 0, misses: 4 });
  });
});
