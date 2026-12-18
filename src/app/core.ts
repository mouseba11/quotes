// The app's shared pieces: its settings file, the business details kept in the database, money, dates, numbering and the audit.
import { readFileSync } from "node:fs";
import type { Db } from "./db.ts";
import { Keys, KeysError } from "./keys.ts";

/** A refusal for staff or a customer, in plain words. Nothing was changed. */
export class Refused extends Error {
  readonly status: number;
  constructor(message: string, status = 400) {
    super(message);
    this.status = status;
  }
}

// ---------------------------------------------------------------- the settings file

export interface AppSettings {
  host: string;
  port: number;
  databasePath: string;
  /** Both or neither: without them the app runs, but sending a quote is refused with the reason. */
  signingKeyPath: string | null;
  linkKeyPath: string | null;
  /** Where customers open their links, for example https://quote.example.com (the runners' public address). */
  publicBaseUrl: string | null;
  /** The Edge Cache's address; without it a sent page is kept here but not published. */
  edgeCacheUrl: string | null;
  /** Who may ask for a page's state or pass on a customer's tap (the runners' addresses). */
  relayAllowedAddresses: string[];
  cacheSyncMinutes: number;
  sessionHours: number;
  /** Set when staff reach the app over https, so the sign-in cookie is sent over https only. */
  secureCookies: boolean;
  /** For running on this computer only: no sign-in, every page is used as one built-in local account. Refused unless the app
   *  listens on a loopback address. `node src/cli.ts dev` writes it; a real install never sets it. */
  devMode: boolean;
}

const LOOPBACK = new Set(["127.0.0.1", "::1", "localhost"]);

function fail(message: string): never {
  throw new Error(`App settings: ${message}`);
}

function optionalString(v: Record<string, unknown>, key: string): string | null {
  const value = v[key];
  if (value === undefined || value === null || value === "") return null;
  if (typeof value !== "string") fail(`${key} must be text.`);
  return value.trim();
}

export function readAppSettings(value: unknown): AppSettings {
  if (typeof value !== "object" || value === null) fail("the file holds no settings.");
  const v = value as Record<string, unknown>;
  if (typeof v.port !== "number" || !Number.isInteger(v.port) || v.port < 0 || v.port > 65535) fail("port must be a port number.");
  const databasePath = optionalString(v, "databasePath") ?? fail("databasePath is required.");
  const signingKeyPath = optionalString(v, "signingKeyPath");
  const linkKeyPath = optionalString(v, "linkKeyPath");
  if ((signingKeyPath === null) !== (linkKeyPath === null)) fail("signingKeyPath and linkKeyPath go together: set both, or neither.");
  const url = (key: string) => {
    const text = optionalString(v, key);
    if (text === null) return null;
    let parsed: URL;
    try {
      parsed = new URL(text);
    } catch {
      return fail(`${key}: "${text}" is not an http or https address.`);
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") fail(`${key}: "${text}" is not an http or https address.`);
    return text.replace(/\/+$/, "");
  };
  const relay = v.relayAllowedAddresses ?? [];
  if (!Array.isArray(relay) || relay.some((a) => typeof a !== "string")) fail("relayAllowedAddresses must be a list of IP addresses.");
  const host = optionalString(v, "host") ?? "127.0.0.1";
  const devMode = v.devMode === true;
  if (devMode && !LOOPBACK.has(host)) fail(`devMode turns off sign-in, so it is for this computer only: host must be 127.0.0.1, ::1 or localhost, not "${host}".`);
  return {
    host,
    port: v.port as number,
    databasePath,
    signingKeyPath,
    linkKeyPath,
    publicBaseUrl: url("publicBaseUrl"),
    edgeCacheUrl: url("edgeCacheUrl"),
    relayAllowedAddresses: relay as string[],
    cacheSyncMinutes: typeof v.cacheSyncMinutes === "number" && v.cacheSyncMinutes > 0 ? v.cacheSyncMinutes : 10,
    sessionHours: typeof v.sessionHours === "number" && v.sessionHours > 0 ? v.sessionHours : 12,
    secureCookies: v.secureCookies === true,
    devMode,
  };
}

export function appSettingsFromFile(file: string): AppSettings {
  return readAppSettings(JSON.parse(readFileSync(file, "utf8")));
}

export const SENDING_NOT_SET_UP = "Sending is not set up on this server: signingKeyPath and linkKeyPath must name the key files. Nothing was sent.";
export const NO_PUBLIC_ADDRESS = "Sending is not set up on this server: publicBaseUrl must give the address customers open their links at. Nothing was sent.";

/** Everything the app's parts share. The clock can be replaced in tests. */
export class App {
  readonly db: Db;
  readonly settings: AppSettings;
  readonly now: () => Date;
  readonly fetcher: typeof fetch;
  private keysCache: Keys | null = null;
  private readonly givenKeys: Keys | null;

  constructor(db: Db, settings: AppSettings, options: { now?: () => Date; keys?: Keys; fetcher?: typeof fetch } = {}) {
    this.db = db;
    this.settings = settings;
    this.now = options.now ?? (() => new Date());
    this.givenKeys = options.keys ?? null;
    this.fetcher = options.fetcher ?? fetch;
  }

  /** The keys, read on first use. A server without them still does everything else; only sending is refused. */
  keys(): Keys {
    if (this.givenKeys) return this.givenKeys;
    if (this.keysCache) return this.keysCache;
    if (!this.settings.signingKeyPath || !this.settings.linkKeyPath) throw new KeysError(SENDING_NOT_SET_UP);
    this.keysCache = Keys.fromFiles(this.settings.signingKeyPath, this.settings.linkKeyPath);
    return this.keysCache;
  }

  nowUtc(): string {
    return this.now().toISOString();
  }

  audit(userId: number | null, what: string, detail = ""): void {
    this.db.run("INSERT INTO audit (at_utc, user_id, what, detail) VALUES (?, ?, ?, ?)", this.nowUtc(), userId, what, detail);
  }
}

// ---------------------------------------------------------------- business details

export interface Business {
  name: string;
  address: string;
  email: string;
  phone: string;
  /** The name of the business's registration or tax number where it trades (for example "Company number"), and the number. */
  registrationLabel: string;
  registrationNumber: string;
  currencySymbol: string;
  timeZone: string;
  quotePrefix: string;
  invoicePrefix: string;
  purchaseOrderPrefix: string;
  paymentTermsDays: number;
  /** How to pay, printed on every invoice. */
  paymentDetails: string;
  /** Printed under every quote. */
  quoteTerms: string;
}

export const BUSINESS_DEFAULTS: Business = {
  name: "",
  address: "",
  email: "",
  phone: "",
  registrationLabel: "",
  registrationNumber: "",
  currencySymbol: "$",
  timeZone: "UTC",
  quotePrefix: "Q",
  invoicePrefix: "INV",
  purchaseOrderPrefix: "PO",
  paymentTermsDays: 14,
  paymentDetails: "",
  quoteTerms: "",
};

export function getBusiness(db: Db): Business {
  const rows = db.all<{ key: string; value: string }>("SELECT key, value FROM settings WHERE key LIKE 'business.%'");
  const business: Business = { ...BUSINESS_DEFAULTS };
  for (const row of rows) {
    const key = row.key.slice("business.".length) as keyof Business;
    if (!(key in BUSINESS_DEFAULTS)) continue;
    if (key === "paymentTermsDays") business.paymentTermsDays = Number(row.value);
    else (business as unknown as Record<string, string>)[key] = row.value;
  }
  return business;
}

const PREFIX = /^[A-Za-z][A-Za-z0-9]{0,9}$/;

/** Checks and saves the business details; answers the problems in words, saving nothing when there are any. */
export function saveBusiness(db: Db, values: Record<string, string>): string[] {
  const problems: string[] = [];
  const next: Business = { ...getBusiness(db) };
  for (const key of Object.keys(BUSINESS_DEFAULTS) as (keyof Business)[]) {
    const raw = values[key];
    if (raw === undefined) continue;
    if (key === "paymentTermsDays") {
      const days = Number(raw);
      if (!Number.isInteger(days) || days < 0 || days > 365) problems.push("Payment terms must be a whole number of days from 0 to 365.");
      else next.paymentTermsDays = days;
    } else {
      (next as unknown as Record<string, string>)[key] = raw.trim();
    }
  }
  if (!next.name) problems.push("The business name is required: it is printed on every document.");
  for (const [key, label] of [["quotePrefix", "Quote"], ["invoicePrefix", "Invoice"], ["purchaseOrderPrefix", "Purchase order"]] as const) {
    if (!PREFIX.test(next[key])) problems.push(`${label} numbers must start with 1 to 10 letters or digits, beginning with a letter.`);
  }
  if (new Set([next.quotePrefix.toUpperCase(), next.invoicePrefix.toUpperCase(), next.purchaseOrderPrefix.toUpperCase()]).size < 3) {
    problems.push("Quotes, invoices and purchase orders need different number prefixes.");
  }
  try {
    new Intl.DateTimeFormat("en", { timeZone: next.timeZone });
  } catch {
    problems.push(`"${next.timeZone}" is not a time zone (for example Europe/London or America/New_York).`);
  }
  if (next.currencySymbol.length > 4) problems.push("The currency symbol can be at most 4 characters.");
  if (problems.length) return problems;
  db.transaction(() => {
    for (const [key, value] of Object.entries(next)) {
      db.run("INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value", `business.${key}`, String(value));
    }
  });
  return [];
}

/** Documents cannot be made until the business has a name; the message says where to set it. */
export function requireBusiness(db: Db): Business {
  const business = getBusiness(db);
  if (!business.name) throw new Refused("Set the business name in Settings first: it is printed on every document.");
  return business;
}

// ---------------------------------------------------------------- money and dates

/** Money is kept in cents. "1,234.5" and "$1234.50" are 123450; anything else, or below 0, is refused. */
export function parseMoney(text: string, what = "The price"): number {
  const cleaned = text.trim().replace(/[,\s]/g, "").replace(/^[^\d.-]{1,4}/, "");
  if (!/^\d+(\.\d{1,2})?$/.test(cleaned)) throw new Refused(`${what} must be an amount such as 1250 or 1250.50.`);
  const [whole, fraction = ""] = cleaned.split(".");
  const cents = Number(whole) * 100 + Number(fraction.padEnd(2, "0"));
  if (!Number.isSafeInteger(cents) || cents > 1e13) throw new Refused(`${what} is too large.`);
  return cents;
}

export function formatMoney(cents: number, symbol: string): string {
  const whole = Math.floor(cents / 100).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  return `${symbol}${whole}.${String(cents % 100).padStart(2, "0")}`;
}

/** The calendar date at an instant where the business is, "yyyy-mm-dd". */
export function localDate(at: Date, timeZone: string): string {
  const parts = new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(at);
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? "";
  return `${get("year")}-${get("month")}-${get("day")}`;
}

export function addDays(date: string, days: number): string {
  const at = new Date(`${date}T00:00:00Z`);
  at.setUTCDate(at.getUTCDate() + days);
  return at.toISOString().slice(0, 10);
}

/** "2026-12-17" as "17 Dec 2026". */
export function showDate(date: string): string {
  const at = new Date(`${date.slice(0, 10)}T00:00:00Z`);
  return new Intl.DateTimeFormat("en-GB", { timeZone: "UTC", day: "numeric", month: "short", year: "numeric" }).format(at);
}

/** An instant as the business's local date and time, "17 Dec 2026, 14:05". */
export function showTime(utc: string, timeZone: string): string {
  return new Intl.DateTimeFormat("en-GB", { timeZone, day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit", hour12: false }).format(new Date(utc));
}

// ---------------------------------------------------------------- numbering

export type NumberKind = "quote" | "invoice" | "purchaseOrder";

/** The next number for a kind of document, as the prefix and 6 digits (Q000001). Run inside the transaction that uses it. */
export function nextNumber(app: App, kind: NumberKind): string {
  const business = getBusiness(app.db);
  const prefix = kind === "quote" ? business.quotePrefix : kind === "invoice" ? business.invoicePrefix : business.purchaseOrderPrefix;
  return app.db.transaction(() => {
    app.db.run("INSERT INTO counters (name, next) VALUES (?, 1) ON CONFLICT(name) DO NOTHING", kind);
    const row = app.db.get<{ next: number }>("SELECT next FROM counters WHERE name = ?", kind)!;
    for (let n = row.next; ; n++) {
      const number = `${prefix}${String(n).padStart(6, "0")}`;
      const table = kind === "quote" ? "quotes" : kind === "invoice" ? "invoices" : "purchase_orders";
      // a prefix changed back to an earlier one must not reuse a number
      if (!app.db.get(`SELECT 1 FROM ${table} WHERE number = ?`, number)) {
        app.db.run("UPDATE counters SET next = ? WHERE name = ?", n + 1, kind);
        return number;
      }
    }
  });
}

// ---------------------------------------------------------------- message templates

export interface Template {
  name: string;
  subject: string;
  body: string;
  active: number;
}

/** A template with its {{Token}}s filled. Fails closed on a missing or inactive template, or a token with no value. */
export function compose(db: Db, name: string, values: Record<string, string>): { subject: string; body: string } {
  const template = db.get<Template>("SELECT name, subject, body, active FROM templates WHERE name = ?", name);
  if (!template || !template.active) throw new Refused(`The message template ${name} is missing or switched off, so no message was made.`);
  if (!template.subject.trim() || !template.body.trim()) throw new Refused(`The message template ${name} is empty, so no message was made.`);
  const fill = (text: string) =>
    text.replace(/\{\{(\w+)\}\}/g, (_, token: string) => {
      const value = values[token];
      if (value === undefined) throw new Refused(`The message template ${name} uses {{${token}}}, which has no value here, so no message was made.`);
      return value;
    });
  return { subject: fill(template.subject), body: fill(template.body) };
}
