// The Edge Cache. It sits inside the firewall beside the app and is never reached by customers:
//   POST /push       a page from the app, checked exactly as a runner checks it, kept, and the runner sync woken
//   GET  /inventory  the link hashes held, so the app can send what the cache is missing (the app's refill)
//   GET  /status     each runner: when it was last compared, how many pages it holds and lacks, the last error
//   POST /sync       compare and fill every runner now, and answer with the status
// Every route answers only the addresses in appAddresses; anyone else gets the same 404 as an unknown address. The cache holds the
// app's public key only: it can check pages, never make them. Pages are never taken off a runner from here: each runner deletes a
// page itself when the expiry the app signed into it passes.
import { readFileSync } from "node:fs";
import { json, listen, Router, text, type Context } from "../http.ts";
import { PageStore } from "./page-store.ts";
import { addresses, httpUrl, inventory, port, requiredString, takePush } from "./runner.ts";
import { SealCheck } from "./seal-check.ts";
import { NOT_FOUND_TEXT } from "./state-relay.ts";

export interface RunnerTarget {
  name: string;
  /** The runner's push port, for example http://127.0.0.1:5302 */
  url: string;
}

export interface CacheSettings {
  host: string;
  port: number;
  storePath: string;
  publicKeyPath: string;
  appAddresses: string[];
  runners: RunnerTarget[];
  syncSeconds: number;
}

function fail(message: string): never {
  throw new Error(`Edge Cache settings: ${message}`);
}

export function readCacheSettings(value: unknown): CacheSettings {
  if (typeof value !== "object" || value === null) fail("the file holds no settings.");
  const v = value as Record<string, unknown>;
  const runners: RunnerTarget[] = [];
  if (v.runners !== undefined && !Array.isArray(v.runners)) fail("runners must be a list.");
  for (const [i, r] of ((v.runners as unknown[]) ?? []).entries()) {
    if (typeof r !== "object" || r === null) fail(`runners[${i}] must have a name and a url.`);
    const entry = r as Record<string, unknown>;
    const name = typeof entry.name === "string" ? entry.name.trim() : "";
    if (!name) fail(`runners[${i}] has no name.`);
    if (runners.some((x) => x.name.toLowerCase() === name.toLowerCase())) fail(`the runner name "${name}" is given twice.`);
    runners.push({ name, url: httpUrl(entry.url, `runners[${i}].url`, fail) });
  }
  const seconds = typeof v.syncSeconds === "number" && v.syncSeconds > 0 ? Math.max(v.syncSeconds, 5) : 60;
  return {
    host: typeof v.host === "string" && v.host.trim() ? v.host.trim() : "127.0.0.1",
    port: port(v, "port", fail),
    storePath: requiredString(v, "storePath", fail),
    publicKeyPath: requiredString(v, "publicKeyPath", fail),
    appAddresses: addresses(v, "appAddresses", fail, true),
    runners,
    syncSeconds: seconds,
  };
}

export interface RunnerStatus {
  name: string;
  url: string;
  comparedUtc: string | null;
  held: number | null;
  missing: number | null;
  sent: number;
  lastError: string | null;
}

const NOT_A_LIST = "It answered its inventory with something that is not a list of pages.";

/**
 * Keeps every runner holding every page the cache holds. A compare asks the runner for its inventory and pushes each missing page
 * exactly as the app signed it; the runner checks it itself. A runner that cannot be reached, or refuses, is noted and tried again
 * at the next compare: nothing is lost, as the cache keeps every page. One compare runs at a time.
 */
export class RunnerSync {
  private readonly store: PageStore;
  private readonly runners: RunnerTarget[];
  private readonly fetcher: typeof fetch;
  private readonly now: () => Date;
  private readonly status = new Map<string, RunnerStatus>();
  private running: Promise<RunnerStatus[]> | null = null;
  private again = false;
  private wakeUp: (() => void) | null = null;

  constructor(store: PageStore, runners: RunnerTarget[], fetcher: typeof fetch = fetch, now: () => Date = () => new Date()) {
    this.store = store;
    this.runners = runners;
    this.fetcher = fetcher;
    this.now = now;
    for (const r of runners) this.status.set(r.name, { name: r.name, url: r.url, comparedUtc: null, held: null, missing: null, sent: 0, lastError: null });
  }

  current(): RunnerStatus[] {
    return this.runners.map((r) => this.status.get(r.name)!);
  }

  /** Asks for a compare as soon as possible. Many wakes before it starts make one compare. */
  wake(): void {
    this.again = true;
    this.wakeUp?.();
  }

  /** Waits until woken or until the time is up. */
  wait(ms: number): Promise<void> {
    if (this.again) {
      this.again = false;
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      const timer = setTimeout(done, ms);
      timer.unref?.();
      const self = this;
      function done() {
        clearTimeout(timer);
        self.wakeUp = null;
        self.again = false;
        resolve();
      }
      this.wakeUp = done;
    });
  }

  /** Compares every runner and sends what each lacks. A compare asked for while one runs waits for it, then runs its own. */
  async runOnce(): Promise<RunnerStatus[]> {
    while (this.running) await this.running.catch(() => undefined);
    this.running = this.compareAll();
    try {
      return await this.running;
    } finally {
      this.running = null;
    }
  }

  private async compareAll(): Promise<RunnerStatus[]> {
    this.store.sweep(); // an expired page is never sent on
    const ours = this.store.tokenHashes();
    for (const runner of this.runners) {
      const status = await this.compare(runner, ours);
      this.status.set(runner.name, status);
      if (status.lastError) console.warn(`Edge Runner ${runner.name}: ${status.lastError}`);
    }
    return this.current();
  }

  private async compare(runner: RunnerTarget, ours: string[]): Promise<RunnerStatus> {
    let held: Set<string>;
    try {
      const response = await this.fetcher(`${runner.url}/inventory`, { signal: AbortSignal.timeout(15_000) });
      if (response.status !== 200) return this.failed(runner, refused(response.status, "its inventory"));
      const body = (await response.json().catch(() => null)) as { pages?: unknown } | null;
      if (!body || !Array.isArray(body.pages) || body.pages.some((p) => typeof p !== "string")) return this.failed(runner, NOT_A_LIST);
      held = new Set(body.pages as string[]);
    } catch (error) {
      return this.failed(runner, `It could not be reached (${(error as Error).name}).`);
    }
    const missing = ours.filter((h) => !held.has(h));
    let sent = 0;
    let lastError: string | null = null;
    for (const hash of missing) {
      const push = this.store.pushFor(hash);
      if (!push) {
        lastError ??= `The page ${hash.slice(0, 8)}... cannot be passed on: it is damaged here or has expired.`;
        continue;
      }
      try {
        const response = await this.fetcher(`${runner.url}/push`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(push),
          signal: AbortSignal.timeout(15_000),
        });
        await response.arrayBuffer();
        if (response.status === 201 || response.status === 200) sent++;
        else lastError ??= refused(response.status, `the page ${hash.slice(0, 8)}...`);
      } catch (error) {
        lastError ??= `It could not be reached while pages were sent (${(error as Error).name}).`;
        break;
      }
    }
    return { name: runner.name, url: runner.url, comparedUtc: this.now().toISOString(), held: held.size + sent, missing: missing.length - sent, sent, lastError };
  }

  private failed(runner: RunnerTarget, error: string): RunnerStatus {
    const before = this.status.get(runner.name)!;
    return { ...before, comparedUtc: this.now().toISOString(), sent: 0, lastError: error };
  }
}

function refused(status: number, what: string): string {
  return status === 404
    ? `It answered 404 for ${what}: its pushAllowedAddresses must name the Edge Cache, and the url must be its push port.`
    : `It refused ${what} (${status}).`;
}

export interface RunningCache {
  settings: CacheSettings;
  store: PageStore;
  sync: RunnerSync;
  port: number;
  close(): Promise<void>;
}

export async function startCache(settings: CacheSettings, options: { now?: () => Date; fetcher?: typeof fetch } = {}): Promise<RunningCache> {
  const seal = SealCheck.fromPemFile(settings.publicKeyPath);
  const store = new PageStore(settings.storePath, seal, options.now);
  const sync = new RunnerSync(store, settings.runners, options.fetcher, options.now);
  const notFound = (ctx: Context) => text(ctx.res, 404, NOT_FOUND_TEXT);

  const router = new Router()
    .use((ctx) => {
      if (settings.appAddresses.includes(ctx.remote)) return true;
      notFound(ctx);
      return false;
    })
    .post("/push", async (ctx) => {
      const outcome = await takePush(ctx, store);
      if (outcome !== "refused") sync.wake(); // kept or already held: either way the runners are compared now
    })
    .get("/inventory", (ctx) => inventory(ctx, store))
    .get("/status", (ctx) => json(ctx.res, 200, { pages: store.tokenHashes().length, runners: sync.current() }))
    .post("/sync", async (ctx) => json(ctx.res, 200, { pages: store.tokenHashes().length, runners: await sync.runOnce() }))
    .otherwise(notFound);

  const server = await listen(router, settings.port, settings.host);
  let stopped = false;
  if (settings.runners.length === 0) console.warn("No Edge Runners are set (runners): the Edge Cache only holds the pages.");
  const loop = (async () => {
    while (!stopped) {
      try {
        await sync.runOnce();
      } catch (error) {
        console.error("The Edge Runner compare failed; it is tried again.", error);
      }
      if (stopped) break;
      await sync.wait(settings.syncSeconds * 1000);
    }
  })();
  const sweeper = setInterval(() => store.sweep(), 60 * 60 * 1000);
  sweeper.unref();
  return {
    settings,
    store,
    sync,
    port: server.port,
    close: async () => {
      stopped = true;
      clearInterval(sweeper);
      sync.wake();
      await loop;
      await server.close();
    },
  };
}

export function cacheSettingsFromFile(file: string): CacheSettings {
  return readCacheSettings(JSON.parse(readFileSync(file, "utf8")));
}
