import { mkdir, readFile, rename, writeFile, open, unlink, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { AzethError } from '@azeth/common';
import type { SlotAuthorization } from './slots.js';

/** A reserved batch as tracked by the SDK (bigints as decimal strings so the state is JSON). */
export interface SlotBatchRecord {
  batchId: string;
  token: `0x${string}`;
  /** Bound payee, or null for an unbound batch. */
  payee: `0x${string}` | null;
  maxValue: string;
  count: number;
  /** Unix seconds. */
  expiry: number;
  /** Next slot index to hand out; persisted BEFORE signing, so an index is never handed out twice. */
  nextIndex: number;
  domainName: string;
  domainVersion: string;
  reservedAt: number;
  /** Number of slots already released (== count when done). */
  releasedThrough: number;
}

/** A signed, not yet completed purchase: re-sent unchanged on a retry. */
export interface SlotPurchaseRecord {
  batchId: string;
  index: number;
  authorization: SlotAuthorization;
  signature: `0x${string}`;
  validBefore: number;
  createdAt: number;
}

/** Persisted slot state for one (chain, account, token). */
export interface SlotState {
  version: 1;
  /** Size of the next batch (starts at 5, doubles when a batch is used up within its lifetime). */
  nextCount: number;
  batches: SlotBatchRecord[];
  purchases: Record<string, SlotPurchaseRecord>;
}

/** Storage for slot allocation state. `withLock` must serialise all access to one key (across processes for
 *  a shared store), because handing out a slot index twice would let two purchases share one authorisation nonce. */
export interface SlotStore {
  load(key: string): Promise<SlotState | undefined>;
  save(key: string, state: SlotState): Promise<void>;
  withLock<T>(key: string, fn: () => Promise<T>): Promise<T>;
}

/** Serialise async work per key inside this process. */
class KeyedMutex {
  private readonly tails = new Map<string, Promise<unknown>>();

  run<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.tails.get(key) ?? Promise.resolve();
    const next = prev.then(fn, fn);
    const tail = next.catch(() => undefined);
    this.tails.set(key, tail);
    void tail.then(() => { if (this.tails.get(key) === tail) this.tails.delete(key); });
    return next;
  }
}

/** In-memory slot store (default for AzethKit). State is lost when the process exits; use
 *  {@link FileSlotStore} where calls run in short-lived processes (MCP, CLI). */
export class MemorySlotStore implements SlotStore {
  private readonly data = new Map<string, string>();
  private readonly mutex = new KeyedMutex();

  async load(key: string): Promise<SlotState | undefined> {
    const raw = this.data.get(key);
    return raw ? JSON.parse(raw) as SlotState : undefined;
  }

  async save(key: string, state: SlotState): Promise<void> {
    this.data.set(key, JSON.stringify(state));
  }

  withLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
    return this.mutex.run(key, fn);
  }
}

/** Lock files older than this are considered abandoned (a reservation UserOp can take a while). */
const STALE_LOCK_MS = 180_000;
const LOCK_WAIT_MS = 200_000;
const LOCK_POLL_MS = 50;

/** File-backed slot store: one JSON file per (chain, account, token) in `dir` (created 0o700, files 0o600),
 *  atomic writes (temp file + rename), and a cross-process lock file (`O_EXCL`). Nothing touches the disk
 *  until the first payment. */
export class FileSlotStore implements SlotStore {
  private readonly mutex = new KeyedMutex();

  constructor(private readonly dir: string) {}

  private file(key: string): string {
    return join(this.dir, `${key.replace(/[^0-9a-zA-Z-]/g, '_')}.json`);
  }

  async load(key: string): Promise<SlotState | undefined> {
    try {
      return JSON.parse(await readFile(this.file(key), 'utf8')) as SlotState;
    } catch (err: unknown) {
      if ((err as { code?: string }).code === 'ENOENT') return undefined;
      throw new AzethError('Payment slot state file is unreadable; refusing to allocate slots', 'INTERNAL_ERROR', {
        file: this.file(key), detail: err instanceof Error ? err.message : String(err),
      });
    }
  }

  async save(key: string, state: SlotState): Promise<void> {
    await mkdir(this.dir, { recursive: true, mode: 0o700 });
    const target = this.file(key);
    const tmp = `${target}.${process.pid}.${Date.now()}.tmp`;
    await writeFile(tmp, JSON.stringify(state, null, 2), { mode: 0o600 });
    await rename(tmp, target);
  }

  withLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
    return this.mutex.run(key, async () => {
      await mkdir(this.dir, { recursive: true, mode: 0o700 });
      const lock = `${this.file(key)}.lock`;
      const deadline = Date.now() + LOCK_WAIT_MS;
      for (;;) {
        try {
          const h = await open(lock, 'wx', 0o600);
          await h.writeFile(String(process.pid));
          await h.close();
          break;
        } catch (err: unknown) {
          if ((err as { code?: string }).code !== 'EEXIST') throw err;
          try {
            const st = await stat(lock);
            if (Date.now() - st.mtimeMs > STALE_LOCK_MS) { await unlink(lock).catch(() => undefined); continue; }
          } catch { continue; }
          if (Date.now() > deadline) {
            throw new AzethError('Timed out waiting for the payment slot lock', 'INTERNAL_ERROR', { lock });
          }
          await new Promise((r) => setTimeout(r, LOCK_POLL_MS));
        }
      }
      try {
        return await fn();
      } finally {
        await unlink(lock).catch(() => undefined);
      }
    });
  }
}
