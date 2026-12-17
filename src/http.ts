// A small HTTP layer over node:http, shared by the app, the Edge Cache and the Edge Runners. No framework: each role needs only a
// handful of routes, and keeping it small keeps what runs in the DMZ easy to read.
import http from "node:http";
import type { AddressInfo } from "node:net";

export type Request = http.IncomingMessage;
export type Response = http.ServerResponse;

export interface Context {
  req: Request;
  res: Response;
  url: URL;
  params: Record<string, string>;
  /** The connection's own address, IPv4-mapped IPv6 written as plain IPv4. */
  remote: string;
  /** The local port the request arrived on (a server may listen on more than one). */
  localPort: number;
}

export type Handler = (ctx: Context) => Promise<void> | void;

interface Route {
  method: string;
  pattern: RegExp;
  names: string[];
  handler: Handler;
}

/** "/quotes/:id/pdf" to a pattern; a parameter matches one path segment. */
function compile(path: string): { pattern: RegExp; names: string[] } {
  const names: string[] = [];
  const source = path
    .split("/")
    .map((part) => {
      if (part.startsWith(":")) {
        names.push(part.slice(1));
        return "([^/]+)";
      }
      return part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    })
    .join("/");
  return { pattern: new RegExp(`^${source}$`), names };
}

export class Router {
  private readonly routes: Route[] = [];
  private fallback: Handler = (ctx) => text(ctx.res, 404, "Not found.");
  private readonly before: ((ctx: Context) => Promise<boolean> | boolean)[] = [];

  get(path: string, handler: Handler): this {
    return this.add("GET", path, handler);
  }

  post(path: string, handler: Handler): this {
    return this.add("POST", path, handler);
  }

  add(method: string, path: string, handler: Handler): this {
    const { pattern, names } = compile(path);
    this.routes.push({ method, pattern, names, handler });
    return this;
  }

  /** Runs before every route; answering false means it has answered the request itself. */
  use(step: (ctx: Context) => Promise<boolean> | boolean): this {
    this.before.push(step);
    return this;
  }

  otherwise(handler: Handler): this {
    this.fallback = handler;
    return this;
  }

  async handle(req: Request, res: Response): Promise<void> {
    const url = new URL(req.url ?? "/", "http://local");
    const ctx: Context = { req, res, url, params: {}, remote: plainAddress(req.socket.remoteAddress), localPort: req.socket.localPort ?? 0 };
    try {
      for (const step of this.before) {
        if (!(await step(ctx))) return;
      }
      for (const route of this.routes) {
        if (route.method !== req.method && !(route.method === "GET" && req.method === "HEAD")) continue;
        const match = route.pattern.exec(url.pathname);
        if (!match) continue;
        route.names.forEach((name, i) => {
          ctx.params[name] = decodeURIComponent(match[i + 1] ?? "");
        });
        await route.handler(ctx);
        return;
      }
      await this.fallback(ctx);
    } catch (error) {
      if (error instanceof HttpError) {
        if (!res.headersSent) text(res, error.status, error.message);
        return;
      }
      console.error(error);
      if (!res.headersSent) text(res, 500, "Something went wrong. Nothing was changed by this request.");
      else res.end();
    }
  }
}

/** A refusal with a status and a reason in plain words; the router answers it as text. */
export class HttpError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export function plainAddress(address: string | undefined): string {
  if (!address) return "unknown";
  return address.startsWith("::ffff:") && address.includes(".") ? address.slice(7) : address;
}

export function text(res: Response, status: number, body: string, headers: Record<string, string> = {}): void {
  res.writeHead(status, { "Content-Type": "text/plain; charset=utf-8", ...headers });
  res.end(body);
}

export function json(res: Response, status: number, body: unknown, headers: Record<string, string> = {}): void {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", ...headers });
  res.end(JSON.stringify(body));
}

export function html(res: Response, status: number, body: string, headers: Record<string, string> = {}): void {
  res.writeHead(status, { "Content-Type": "text/html; charset=utf-8", ...headers });
  res.end(body);
}

export function redirect(res: Response, location: string, headers: Record<string, string | string[]> = {}): void {
  res.writeHead(303, { Location: location, ...headers });
  res.end();
}

/** The body, refused (413) when larger than the limit, so a large upload is never held whole. */
export async function readBody(req: Request, limit: number): Promise<Buffer> {
  const declared = Number(req.headers["content-length"]);
  if (Number.isFinite(declared) && declared > limit) throw new HttpError(413, "The request is too large.");
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > limit) throw new HttpError(413, "The request is too large.");
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks);
}

export async function readJson(req: Request, limit: number): Promise<unknown> {
  const body = await readBody(req, limit);
  try {
    return JSON.parse(body.toString("utf8"));
  } catch {
    return undefined;
  }
}

/** A form post as name to value; a repeated name keeps its last value. */
export async function readForm(req: Request, limit = 256 * 1024): Promise<Record<string, string>> {
  const body = await readBody(req, limit);
  const form: Record<string, string> = {};
  for (const [name, value] of new URLSearchParams(body.toString("utf8"))) form[name] = value;
  return form;
}

export interface Listening {
  server: http.Server;
  port: number;
  close(): Promise<void>;
}

/** Listens on host:port (port 0 picks a free one, for tests). */
export function listen(router: Router, port: number, host = "127.0.0.1"): Promise<Listening> {
  const server = http.createServer((req, res) => {
    void router.handle(req, res);
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => {
      server.off("error", reject);
      const actual = (server.address() as AddressInfo).port;
      resolve({
        server,
        port: actual,
        close: () =>
          new Promise<void>((done) => {
            server.closeAllConnections();
            server.close(() => done());
          }),
      });
    });
  });
}

/** Fixed one-minute windows per key (an address), as the Edge Runner's limits. */
export class RateLimit {
  private readonly perMinute: number;
  private readonly now: () => number;
  private window = -1;
  private counts = new Map<string, number>();

  constructor(perMinute: number, now: () => number = Date.now) {
    this.perMinute = perMinute;
    this.now = now;
  }

  /** True when the key may go ahead; counts the request. */
  take(key: string): boolean {
    const window = Math.floor(this.now() / 60_000);
    if (window !== this.window) {
      this.window = window;
      this.counts = new Map();
    }
    const count = (this.counts.get(key) ?? 0) + 1;
    this.counts.set(key, count);
    return count <= this.perMinute;
  }
}
