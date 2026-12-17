// Shared test set-up: a fresh app on an in-memory database with fresh keys, and a whole local set (app, Edge Cache, two runners) on
// free ports in temporary folders.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { addUser } from "../src/app/auth.ts";
import { App, readAppSettings, saveBusiness, type AppSettings } from "../src/app/core.ts";
import { Db } from "../src/app/db.ts";
import { generateKeys, Keys } from "../src/app/keys.ts";
import { startApp, type RunningApp } from "../src/app/server.ts";
import { startCache, type RunningCache } from "../src/edge/cache.ts";
import { readRunnerSettings, startRunner, type RunningRunner } from "../src/edge/runner.ts";
import { readCacheSettings } from "../src/edge/cache.ts";

export function tempDir(): { dir: string; remove(): void } {
  const dir = mkdtempSync(path.join(tmpdir(), "quotes-test-"));
  return { dir, remove: () => rmSync(dir, { recursive: true, force: true }) };
}

export function makeKeys(dir: string): { keys: Keys; files: ReturnType<typeof generateKeys> } {
  const files = generateKeys(path.join(dir, "keys"));
  return { keys: Keys.fromFiles(files.signing, files.link), files };
}

export interface Clock {
  now: () => Date;
  set(at: string | Date): void;
  advanceDays(days: number): void;
}

export function clock(start = "2026-12-17T01:00:00Z"): Clock {
  let at = new Date(start);
  return {
    now: () => new Date(at),
    set: (value) => {
      at = new Date(value);
    },
    advanceDays: (days) => {
      at = new Date(at.getTime() + days * 86_400_000);
    },
  };
}

export function settings(overrides: Partial<AppSettings> = {}): AppSettings {
  return { ...readAppSettings({ port: 0, databasePath: ":memory:" }), ...overrides };
}

/** An app with a business set up, a customer and a staff account (id 1). */
export function makeApp(options: { keys?: Keys; now?: () => Date; settings?: Partial<AppSettings>; fetcher?: typeof fetch } = {}): App {
  const app = new App(new Db(":memory:"), settings({ publicBaseUrl: "https://quote.example.test", ...options.settings }), options);
  const problems = saveBusiness(app.db, {
    name: "Acme Services", address: "1 High Street\nSpringfield", email: "office@acme.test", phone: "555 0100",
    paymentDetails: "Bank transfer to account 12345678", timeZone: "Europe/London",
  });
  if (problems.length) throw new Error(problems.join(" "));
  addUser(app, "staff@acme.test", "Sam Staff", "correct horse battery");
  app.db.run("INSERT INTO customers (name, email, created_utc, updated_utc) VALUES ('Pat Customer', 'pat@example.test', ?, ?)", app.nowUtc(), app.nowUtc());
  app.db.run("INSERT INTO suppliers (name, email, created_utc, updated_utc) VALUES ('Parts Ltd', 'orders@parts.test', ?, ?)", app.nowUtc(), app.nowUtc());
  return app;
}

export interface Stack {
  app: App;
  running: RunningApp;
  cache: RunningCache;
  runners: RunningRunner[];
  baseUrl: string;
  close(): Promise<void>;
}

/** The whole set on free ports: app, then the runners (which need the app's address), then the cache (which needs theirs). */
export async function startStack(dir: string, now?: () => Date): Promise<Stack> {
  const { keys, files } = makeKeys(dir);
  const app = makeApp({ keys, now });
  const running = await startApp(app, { refill: false });
  app.settings.relayAllowedAddresses = ["127.0.0.1"];
  const runners: RunningRunner[] = [];
  for (const name of ["runner1", "runner2"]) {
    runners.push(await startRunner(readRunnerSettings({
      name, publicPort: 0, pushPort: 0, storePath: path.join(dir, name), publicKeyPath: files.publicKey,
      pushAllowedAddresses: ["127.0.0.1"], appUrl: `http://127.0.0.1:${running.port}`,
    }), { now }));
  }
  const cache = await startCache(readCacheSettings({
    port: 0, storePath: path.join(dir, "cache"), publicKeyPath: files.publicKey, appAddresses: ["127.0.0.1"],
    runners: runners.map((r) => ({ name: r.settings.name, url: `http://127.0.0.1:${r.pushPort}` })), syncSeconds: 3600,
  }), { now });
  app.settings.edgeCacheUrl = `http://127.0.0.1:${cache.port}`;
  app.settings.publicBaseUrl = `http://127.0.0.1:${runners[0]!.publicPort}`;
  return {
    app, running, cache, runners, baseUrl: `http://127.0.0.1:${running.port}`,
    close: async () => {
      await running.close();
      await cache.close();
      for (const r of runners) await r.close();
      app.db.close();
    },
  };
}

/** Signs in through the real form; answers the cookie header to send. */
export async function signInCookie(baseUrl: string): Promise<string> {
  const response = await fetch(`${baseUrl}/login`, {
    method: "POST", redirect: "manual",
    headers: { "Content-Type": "application/x-www-form-urlencoded", Origin: baseUrl },
    body: new URLSearchParams({ email: "staff@acme.test", password: "correct horse battery", next: "/" }),
  });
  const cookie = response.headers.get("set-cookie");
  if (response.status !== 303 || !cookie) throw new Error(`sign-in failed: ${response.status}`);
  return cookie.split(";")[0]!;
}

export async function post(baseUrl: string, cookie: string, pathName: string, form: Record<string, string> = {}): Promise<Response> {
  return fetch(`${baseUrl}${pathName}`, {
    method: "POST", redirect: "manual",
    headers: { "Content-Type": "application/x-www-form-urlencoded", Origin: baseUrl, Referer: `${baseUrl}/`, Cookie: cookie },
    body: new URLSearchParams(form),
  });
}

export async function waitFor(check: () => boolean | Promise<boolean>, ms = 5000): Promise<void> {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    if (await check()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error("waited too long");
}
