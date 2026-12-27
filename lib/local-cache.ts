import { setTimeoutPromise } from "./util.ts";
import { get, set } from "./cache.ts";
import { acquireLock, releaseLock } from "./lock.ts";
import * as logger from "./logger.ts";

const REFRESH = 5000;
const EVICT_TIMEOUT = 120000;

// A record that can't be used is left out rather than affecting all others
export function forEachUsable<T extends { _id: unknown }>(
  type: string,
  records: T[],
  callback: (record: T) => void,
): void {
  for (const record of records) {
    try {
      callback(record);
    } catch (err) {
      logger.warn({
        message: `Ignoring invalid ${type}`,
        id: `${record._id}`,
        error: (err as Error).message,
      });
    }
  }
}

export class LocalCache<T> {
  private nextRefresh = 1;
  private currentRevision: string = "";
  private snapshots: Map<string, T> = new Map();

  constructor(
    private cacheKey: string,
    private callback: () => Promise<[string, T]>,
  ) {}

  async getRevision(): Promise<string> {
    if (Date.now() > this.nextRefresh) await this.refresh();
    return this.currentRevision;
  }

  hasRevision(revision: string): boolean {
    return this.snapshots.has(revision);
  }

  get(revision: string): T {
    const snapshot = this.snapshots.get(revision);
    if (!snapshot) throw new Error("Cache snapshot does not exist");
    return snapshot;
  }

  async refresh(): Promise<void> {
    if (!this.nextRefresh) {
      await setTimeoutPromise(20);
      await this.refresh();
      return;
    }

    const now = Date.now();
    if (now < this.nextRefresh) return;
    this.nextRefresh = 0;
    // Others are waiting for this, so let them try again if it fails
    let nextRefresh = 1;
    try {
      await this.load();
      nextRefresh = now + (REFRESH - (now % REFRESH));
    } finally {
      this.nextRefresh = nextRefresh;
    }
  }

  private async load(): Promise<void> {
    const dbHash = await get(this.cacheKey);
    if (this.currentRevision && dbHash === this.currentRevision) return;

    const lockToken = await acquireLock(this.cacheKey, 5000);
    try {
      const [hash, snapshot] = await this.callback();

      if (this.currentRevision) {
        const r = this.currentRevision;
        const s = this.snapshots.get(r);
        setTimeout(() => {
          if (this.snapshots.get(r) === s) this.snapshots.delete(r);
        }, EVICT_TIMEOUT).unref();
      }

      this.currentRevision = hash;
      this.snapshots.set(hash, snapshot);

      if (lockToken && hash !== dbHash) await set(this.cacheKey, hash, 300);
    } finally {
      if (lockToken) await releaseLock(this.cacheKey, lockToken);
    }
  }
}
