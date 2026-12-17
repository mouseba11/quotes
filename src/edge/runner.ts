// The Edge Runner: a small, disposable server that holds signed pages and nothing that can make one. It listens on two ports:
//  - the PUBLIC port, for customers:
//      GET  /q/{label}-{guid}.html    the page, exactly as the app signed it, checked again, with strict headers
//      GET  /q/{label}-{guid}.state   the page's state, through the app (StateRelay)
//      POST /q/{label}-{guid}.act     a customer's tap, through the app
//    Any link it does not hold gets the same "not found" (no hint whether the label or the guid was wrong).
//  - the PUSH port, for the Edge Cache only (addresses in pushAllowedAddresses; anyone else gets the same 404):
//      POST /push        a page, refused unless the app signed it (PageStore.refusal)
//      GET  /inventory   the link hashes of the pages held, so the Edge Cache sends only what is missing
// Expired pages are answered as not found and deleted at start, every hour and before every inventory.
import { readFileSync } from "node:fs";
import { HttpError, json, listen, RateLimit, readBody, readJson, Router, text, type Context, type Listening } from "../http.ts";
import { ACT_SUFFIX, PAGE_SUFFIX, parseLink, STATE_SUFFIX, tokenHash } from "./link.ts";
import { asPush, DIFFERENT_PAGE, PageDamagedError, PageStore } from "./page-store.ts";
import { SealCheck } from "./seal-check.ts";
import { DAMAGED_TEXT, MAX_TAP_BYTES, NOT_FOUND_TEXT, StateRelay, type Fetch, type RelayAnswer } from "./state-relay.ts";

export const MAX_PUSH_BYTES = 4 * 1024 * 1024;
export const BAD_CLIENT_TEXT = "This request cannot be answered.";
const SWEEP_MS = 60 * 60 * 1000;

export interface RunnerSettings {
  name: string;
  host: string;
  publicPort: number;
  pushPort: number;
  storePath: string;
  publicKeyPath: string;
  pushAllowedAddresses: string[];
  /** The app's address over the private link; without it pages are served but taps cannot be made. */
  appUrl: string | null;
  requestsPerMinute: number;
  actionsPerMinute: number;
  /** When customers come through a tunnel on this machine: the header holding the customer's address, and who may set it. */
  clientAddressHeader: string | null;
  clientAddressFrom: string[];
}

function fail(message: string): never {
  throw new Error(`Runner settings: ${message}`);
}

export function requiredString(value: Record<string, unknown>, key: string, who: (m: string) => never): string {
  const v = value[key];
  if (typeof v !== "string" || v.trim() === "") who(`${key} is required.`);
  return (v as string).trim();
}

export function port(value: Record<string, unknown>, key: string, who: (m: string) => never): number {
  const v = value[key];
  if (typeof v !== "number" || !Number.isInteger(v) || v < 0 || v > 65535) who(`${key} must be a port number.`);
  return v as number;
}

export function addresses(value: Record<string, unknown>, key: string, who: (m: string) => never, required: boolean): string[] {
  const v = value[key];
  if (v === undefined && !required) return [];
  if (!Array.isArray(v) || v.some((a) => typeof a !== "string" || !/^[0-9a-fA-F:.]+$/.test(a))) who(`${key} must be a list of IP addresses.`);
  if (required && (v as string[]).length === 0) who(`${key} must name at least one address.`);
  return v as string[];
}

export function httpUrl(value: unknown, key: string, who: (m: string) => never): string {
  if (typeof value !== "string") who(`${key} must be an http or https address.`);
  let url: URL;
  try {
    url = new URL(value as string);
  } catch {
    return who(`${key}: "${value as string}" is not an http or https address.`);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") who(`${key}: "${value as string}" is not an http or https address.`);
  return (value as string).replace(/\/+$/, "");
}

/** The settings, checked once at start; anything missing or wrong stops the runner (fail closed). */
export function readRunnerSettings(value: unknown): RunnerSettings {
  if (typeof value !== "object" || value === null) fail("the file holds no settings.");
  const v = value as Record<string, unknown>;
  const header = typeof v.clientAddressHeader === "string" && v.clientAddressHeader.trim() !== "" ? v.clientAddressHeader.trim().toLowerCase() : null;
  const from = addresses(v, "clientAddressFrom", fail, false);
  if ((header === null) !== (from.length === 0)) fail("clientAddressHeader and clientAddressFrom go together: set both, or neither.");
  const settings: RunnerSettings = {
    name: typeof v.name === "string" && v.name.trim() ? v.name.trim() : "runner",
    host: typeof v.host === "string" && v.host.trim() ? v.host.trim() : "127.0.0.1",
    publicPort: port(v, "publicPort", fail),
    pushPort: port(v, "pushPort", fail),
    storePath: requiredString(v, "storePath", fail),
    publicKeyPath: requiredString(v, "publicKeyPath", fail),
    pushAllowedAddresses: addresses(v, "pushAllowedAddresses", fail, true),
    appUrl: v.appUrl === undefined || v.appUrl === null || v.appUrl === "" ? null : httpUrl(v.appUrl, "appUrl", fail),
    requestsPerMinute: typeof v.requestsPerMinute === "number" && v.requestsPerMinute > 0 ? v.requestsPerMinute : 60,
    actionsPerMinute: typeof v.actionsPerMinute === "number" && v.actionsPerMinute > 0 ? v.actionsPerMinute : 20,
    clientAddressHeader: header,
    clientAddressFrom: from,
  };
  if (settings.publicPort !== 0 && settings.publicPort === settings.pushPort) fail("publicPort and pushPort must differ.");
  return settings;
}

/** Who the customer is, for the limits: the connection's address, or the tunnel's header from an address allowed to set it (null: refuse). */
export function clientAddress(settings: RunnerSettings, remote: string, header: string | string[] | undefined): string | null {
  if (!settings.clientAddressHeader || !settings.clientAddressFrom.includes(remote)) return remote;
  const value = typeof header === "string" ? header.trim() : "";
  const looksRight = value.includes(":") ? /^[0-9a-fA-F:.]+$/.test(value) : /^\d{1,3}(\.\d{1,3}){3}$/.test(value);
  return looksRight ? value : null;
}

const SECURITY_HEADERS = {
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
  "X-Robots-Tag": "noindex, nofollow",
  "X-Frame-Options": "DENY",
};

function notFound(ctx: Context): void {
  text(ctx.res, 404, NOT_FOUND_TEXT, SECURITY_HEADERS);
}

/** Answers a push the same way on a runner and on the Edge Cache: 201 kept, 200 already held, 409 a different page, 400 refused. */
export async function takePush(ctx: Context, store: PageStore): Promise<"stored" | "already" | "refused"> {
  const push = asPush(await readJson(ctx.req, MAX_PUSH_BYTES));
  if (!push) {
    json(ctx.res, 400, { error: "The push could not be read." });
    return "refused";
  }
  const { outcome, reason } = store.put(push);
  if (outcome === "stored") json(ctx.res, 201, { stored: true });
  else if (outcome === "already") json(ctx.res, 200, { stored: false });
  else json(ctx.res, reason === DIFFERENT_PAGE ? 409 : 400, { error: reason });
  return outcome;
}

export function inventory(ctx: Context, store: PageStore): void {
  store.sweep();
  json(ctx.res, 200, { pages: store.tokenHashes() });
}

export interface RunningRunner {
  settings: RunnerSettings;
  store: PageStore;
  publicPort: number;
  pushPort: number;
  close(): Promise<void>;
}

export interface RunnerOptions {
  now?: () => Date;
  fetcher?: Fetch;
}

export async function startRunner(settings: RunnerSettings, options: RunnerOptions = {}): Promise<RunningRunner> {
  const seal = SealCheck.fromPemFile(settings.publicKeyPath);
  const store = new PageStore(settings.storePath, seal, options.now);
  const relay = new StateRelay(seal, store, settings.appUrl, options.fetcher);
  const pageLimit = new RateLimit(settings.requestsPerMinute);
  const tapLimit = new RateLimit(settings.actionsPerMinute);
  store.sweep();

  const publicRouter = new Router()
    .use((ctx) => {
      for (const [name, value] of Object.entries(SECURITY_HEADERS)) ctx.res.setHeader(name, value);
      return true;
    })
    .get("/q/:name", (ctx) => {
      const client = clientAddress(settings, ctx.remote, ctx.req.headers[settings.clientAddressHeader ?? ""]);
      if (!client) return text(ctx.res, 400, BAD_CLIENT_TEXT);
      if (!pageLimit.take(client)) return text(ctx.res, 429, "Too many requests. Please wait a minute and try again.");
      const name = ctx.params.name ?? "";
      if (name.endsWith(STATE_SUFFIX)) return relayState(ctx, name);
      return servePage(ctx, name);
    })
    .post("/q/:name", async (ctx) => {
      const client = clientAddress(settings, ctx.remote, ctx.req.headers[settings.clientAddressHeader ?? ""]);
      if (!client) return text(ctx.res, 400, BAD_CLIENT_TEXT);
      if (!tapLimit.take(client)) return text(ctx.res, 429, "Too many requests. Please wait a minute and try again.");
      const link = parseLink(ctx.params.name, ACT_SUFFIX);
      if (!link) return notFound(ctx);
      let body: Buffer;
      try {
        body = await readBody(ctx.req, MAX_TAP_BYTES);
      } catch (error) {
        if (error instanceof HttpError) body = Buffer.alloc(MAX_TAP_BYTES + 1);
        else throw error;
      }
      answer(ctx, await relay.act(link.label, link.guid, tokenHash(link.guid), body));
    })
    .otherwise(notFound);

  function servePage(ctx: Context, name: string): void {
    const link = parseLink(name, PAGE_SUFFIX);
    if (!link) return notFound(ctx);
    let found;
    try {
      found = store.get(tokenHash(link.guid));
    } catch (error) {
      if (error instanceof PageDamagedError) {
        console.error(error.message);
        return text(ctx.res, 503, DAMAGED_TEXT);
      }
      throw error;
    }
    if (!found || found.meta.label !== link.label) return notFound(ctx);
    const etag = `"${found.meta.pageHash}"`;
    const headers = {
      "Content-Security-Policy": `${found.meta.policy}; frame-ancestors 'none'`,
      "Cache-Control": "private, no-cache",
      ETag: etag,
    };
    if (ctx.req.headers["if-none-match"] === etag) {
      ctx.res.writeHead(304, headers);
      ctx.res.end();
      return;
    }
    ctx.res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", ...headers });
    ctx.res.end(ctx.req.method === "HEAD" ? undefined : found.html);
  }

  async function relayState(ctx: Context, name: string): Promise<void> {
    const link = parseLink(name, STATE_SUFFIX);
    if (!link) return notFound(ctx);
    answer(ctx, await relay.state(link.label, link.guid, tokenHash(link.guid)));
  }

  function answer(ctx: Context, a: RelayAnswer): void {
    if (a.status === 404 && a.document === null && (a.error === null || a.error === NOT_FOUND_TEXT)) return notFound(ctx);
    const state = a.document === null ? null : (JSON.parse(a.document) as unknown);
    json(ctx.res, a.status, { error: a.error, state }, { "Cache-Control": "no-store" });
  }

  const pushRouter = new Router()
    .use((ctx) => {
      if (settings.pushAllowedAddresses.includes(ctx.remote)) return true;
      notFound(ctx); // as if there were no such address
      return false;
    })
    .post("/push", async (ctx) => {
      await takePush(ctx, store);
    })
    .get("/inventory", (ctx) => inventory(ctx, store))
    .otherwise(notFound);

  const pub = await listen(publicRouter, settings.publicPort, settings.host);
  let push: Listening;
  try {
    push = await listen(pushRouter, settings.pushPort, settings.host);
  } catch (error) {
    await pub.close();
    throw error;
  }
  const sweeper = setInterval(() => store.sweep(), SWEEP_MS);
  sweeper.unref();
  return {
    settings,
    store,
    publicPort: pub.port,
    pushPort: push.port,
    close: async () => {
      clearInterval(sweeper);
      await Promise.all([pub.close(), push.close()]);
    },
  };
}

export function runnerSettingsFromFile(file: string): RunnerSettings {
  return readRunnerSettings(JSON.parse(readFileSync(file, "utf8")));
}
