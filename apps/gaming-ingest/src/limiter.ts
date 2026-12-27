import type { RateLimitBucket, RateLimitType, RiotRateLimits } from "@mytuums-gaming/providers";

export type Priority = "interactive" | "background";

/** One call to `method`, by the name that the Riot client gives it, such as "lol_match". */
export interface LeaseRequest {
  method: string;
  priority: Priority;
}
export type Lease = { granted: true } | { granted: false; retryAfterMs: number };

/** What Riot said of its limits, with an answer or with an error. */
export interface LimitReport extends RiotRateLimits {
  method: string;
  /** Set on a 429. */
  refused?: { type: RateLimitType; retryAfterSeconds?: number };
}

/** A window is cut in this many slots. A call counts until the end of its slot leaves the window. */
const SLOTS = 50;
/** Everything saved is at most this old when the next call is granted. */
const SAVE_AFTER_MS = 1_000;
/** For a 429 without `Retry-After`: the service behind the API refused, and Riot does not say. */
const DEFAULT_WAIT_SECONDS = 10;
/** Riot's count of a shorter window is over before it arrives here. */
const MIN_COUNTED_SECONDS = 10;

/** Until Riot has named the real limits: those of a Development or Personal key, the smallest there are. */
const APP_DEFAULT: RateLimitBucket[] = [
  { count: 20, windowSeconds: 1 },
  { count: 100, windowSeconds: 120 },
];
const METHOD_DEFAULT: RateLimitBucket[] = [{ count: 20, windowSeconds: 10 }];

interface Bucket {
  limit: number;
  windowMs: number;
  /** Oldest first, and only those with calls. */
  slots: { index: number; calls: number }[];
}
interface Meter {
  buckets: Bucket[];
  /** Epoch milliseconds, from a 429. */
  blockedUntil: number;
}
interface Checkpoint {
  savedAt: number;
  /** How many calls can have been granted after it without being saved. */
  gap: number;
  meters: [name: string, meter: Meter][];
}

/** The meter of the whole key. No Riot method has this name. */
const APP = "app";

const slotMs = ({ windowMs }: Bucket) => windowMs / SLOTS;
const expiryOf = (bucket: Bucket, index: number) => (index + 1 + SLOTS) * slotMs(bucket);

/** The calls that still count, once the slots that have left the window are gone. */
function callsIn(bucket: Bucket, now: number): number {
  bucket.slots = bucket.slots.filter(({ index }) => expiryOf(bucket, index) > now);
  return bucket.slots.reduce((total, { calls }) => total + calls, 0);
}

function count(bucket: Bucket, calls: number, now: number): void {
  if (calls <= 0) return;
  const index = Math.floor(now / slotMs(bucket));
  const last = bucket.slots.at(-1);
  // `>=`: the clock can be a little behind after the object has moved to another machine.
  if (last && last.index >= index) last.calls += calls;
  else bucket.slots.push({ index, calls });
}

/** Background work leaves the last fifth of every bucket to the people who wait. */
const shareOf = ({ limit }: Bucket, priority: Priority) =>
  priority === "interactive" ? limit : Math.max(1, Math.floor((limit * 4) / 5));

/** How long until one more call fits. Not positive when it fits now. */
function waitFor(bucket: Bucket, priority: Priority, now: number): number {
  let excess = callsIn(bucket, now) + 1 - shareOf(bucket, priority);
  let wait = 0;
  for (const { index, calls } of bucket.slots) {
    if (excess <= 0) break;
    excess -= calls;
    wait = expiryOf(bucket, index) - now;
  }
  return wait;
}

/**
 * Counts the calls of one key to one Riot host, for the whole key and for each method, so that they stay
 * within the limits that Riot reports. It has no timer: old slots go when the next request looks.
 *
 * It counts in memory and saves now and then. A restart assumes that every call which may have been
 * granted since the last save was, so it can grant too few for a moment and never too many.
 */
export class RateLimiter {
  readonly #meters: Map<string, Meter>;
  readonly #save: (state: string) => void;
  #savedAt: number;
  #unsaved: number;

  constructor(save: (state: string) => void, saved: string | undefined, now: number) {
    this.#save = save;
    if (saved === undefined) {
      this.#meters = new Map([[APP, { buckets: [], blockedUntil: 0 }]]);
      this.#adopt(APP, APP_DEFAULT, now);
      this.#savedAt = 0;
      this.#unsaved = 0;
      return;
    }
    // SAFETY: only `#checkpoint` writes this text, and a change of its shape needs a new table.
    const { savedAt, gap, meters } = JSON.parse(saved) as Checkpoint;
    this.#meters = new Map(meters);
    this.#savedAt = savedAt;
    // They count as unsaved again, so the first grant writes them down.
    this.#unsaved = gap;
    const latest = Math.min(now, savedAt + SAVE_AFTER_MS);
    for (const bucket of this.#buckets()) count(bucket, gap, latest);
  }

  acquire({ method, priority }: LeaseRequest, now: number): Lease {
    // A restart knows only the methods that were saved, so its first call is saved too.
    if (this.#open(method, now)) this.#unsaved = Infinity;
    const meters = [this.#meter(APP), this.#meter(method)];
    const buckets = meters.flatMap((meter) => meter.buckets);
    const retryAfterMs = Math.max(
      ...meters.map((meter) => meter.blockedUntil - now),
      ...buckets.map((bucket) => waitFor(bucket, priority, now)),
    );
    if (retryAfterMs > 0) return { granted: false, retryAfterMs };
    for (const bucket of buckets) count(bucket, 1, now);
    this.#spent(1, now);
    return { granted: true };
  }

  report(report: LimitReport, now: number): void {
    const { method, refused } = report;
    const changed = [
      this.#open(method, now),
      this.#adopt(APP, report.appRateLimit, now),
      this.#adopt(method, report.methodRateLimit, now),
    ].includes(true);
    if (refused) {
      const meter = this.#meter(refused.type === "application" ? APP : method);
      const waitMs = Math.max(1, refused.retryAfterSeconds ?? DEFAULT_WAIT_SECONDS) * 1000;
      meter.blockedUntil = Math.max(meter.blockedUntil, now + waitMs);
      this.#checkpoint(now);
      // The wait covers what Riot has counted. Counting it here as well would only prolong it.
      return;
    }
    const missed = Math.max(
      this.#catchUp(APP, report.appRateLimitCount, now),
      this.#catchUp(method, report.methodRateLimitCount, now),
    );
    if (changed) this.#checkpoint(now);
    else if (missed > 0) this.#spent(missed, now);
  }

  /** Starts to count a method. False when it was counted already. */
  #open(method: string, now: number): boolean {
    if (this.#meters.has(method)) return false;
    this.#meters.set(method, { buckets: [], blockedUntil: 0 });
    return this.#adopt(method, METHOD_DEFAULT, now);
  }

  #meter(name: string): Meter {
    const meter = this.#meters.get(name);
    if (!meter) throw new Error("This meter does not exist.");
    return meter;
  }

  #buckets(): Bucket[] {
    return [...this.#meters.values()].flatMap((meter) => meter.buckets);
  }

  /** Takes new limits, and keeps what was counted under the old ones. True when they changed. */
  #adopt(name: string, limits: RateLimitBucket[] | undefined, now: number): boolean {
    const meter = this.#meter(name);
    const valid = (limits ?? []).filter((it) => it.count > 0 && it.windowSeconds > 0);
    const isSame =
      valid.length === meter.buckets.length &&
      valid.every(({ count: limit, windowSeconds }, at) => {
        const bucket = meter.buckets[at];
        return bucket?.limit === limit && bucket.windowMs === windowSeconds * 1000;
      });
    if (valid.length === 0 || isSame) return false;
    const before = Math.max(0, ...meter.buckets.map((bucket) => callsIn(bucket, now)));
    meter.buckets = valid.map(({ count: limit, windowSeconds }) => {
      const windowMs = windowSeconds * 1000;
      const known = meter.buckets.find((bucket) => bucket.windowMs === windowMs);
      if (known) return { ...known, limit };
      const bucket: Bucket = { limit, windowMs, slots: [] };
      count(bucket, before, now);
      return bucket;
    });
    return true;
  }

  /** Counts the calls that Riot knows of and we do not. Returns how many at most. */
  #catchUp(name: string, counts: RateLimitBucket[] | undefined, now: number): number {
    let most = 0;
    for (const { count: calls, windowSeconds } of counts ?? []) {
      const bucket = this.#meter(name).buckets.find((it) => it.windowMs === windowSeconds * 1000);
      if (!bucket || windowSeconds < MIN_COUNTED_SECONDS) continue;
      const missed = calls - callsIn(bucket, now);
      count(bucket, missed, now);
      most = Math.max(most, missed);
    }
    return most;
  }

  /** A tenth of the smallest bucket may be granted between two saves. */
  #saveEvery(): number {
    const smallest = Math.min(...this.#buckets().map(({ limit }) => limit));
    return Math.max(1, Math.floor(smallest / 10));
  }

  #spent(calls: number, now: number): void {
    this.#unsaved += calls;
    if (this.#unsaved >= this.#saveEvery() || now - this.#savedAt >= SAVE_AFTER_MS) {
      this.#checkpoint(now);
    }
  }

  #checkpoint(now: number): void {
    for (const bucket of this.#buckets()) callsIn(bucket, now);
    const checkpoint: Checkpoint = {
      savedAt: now,
      gap: this.#saveEvery() - 1,
      meters: [...this.#meters],
    };
    this.#save(JSON.stringify(checkpoint));
    this.#savedAt = now;
    this.#unsaved = 0;
  }
}
