// The runner's half of the customer's taps. The page's script reads its state ("{label}-{guid}.state") and sends taps
// ("{label}-{guid}.act") to the runner it came from. The runner checks what it can (the first gate) and passes them to the app
// over the private link (appUrl), then checks the app's answer before passing it back:
//  - first gate: the link is a page the runner holds, under its label; a tap is small, a known action, made from a state hash,
//    and is sent on with the hash of the page the runner holds (the page cannot carry its own hash);
//  - the app's answer: a state is passed on and kept only when the app signed it and it names this page. A state older than
//    the one kept is not kept; the newer one kept is shown instead.
// When the app cannot be reached, or answers what the runner cannot check, the page gets 503 and the last state kept, so it still
// shows what the customer did. The runner never makes or changes a state itself.
import { isHash } from "./link.ts";
import { PageDamagedError, type PageStore, type SignedState, type StoredPage } from "./page-store.ts";
import { stateDocText, type SealCheck } from "./seal-check.ts";

export const UNAVAILABLE = "Changes cannot be made just now. Please try again in a few minutes, or contact us.";
export const UNREADABLE = "This change could not be read. Please reload the page and try again.";
export const NOT_FOUND_TEXT = "This link is not known. Please check it, or ask us to send it again.";
export const DAMAGED_TEXT = "This page cannot be shown just now. Please try again later.";
export const MAX_TAP_BYTES = 1024;
/** What a customer can do on a page. */
export const ACTIONS = ["accept"] as const;

export interface RelayAnswer {
  status: number;
  error: string | null;
  document: string | null;
}

export interface Tap {
  fromState: string;
  action: string;
}

/** The tap, when it is small, a known action and made from a state hash; null for anything else. */
export function readTap(body: Buffer): Tap | null {
  if (body.length === 0 || body.length > MAX_TAP_BYTES) return null;
  let value: unknown;
  try {
    value = JSON.parse(body.toString("utf8"));
  } catch {
    return null;
  }
  if (typeof value !== "object" || value === null) return null;
  const tap = value as Record<string, unknown>;
  if (typeof tap.action !== "string" || !(ACTIONS as readonly string[]).includes(tap.action) || !isHash(tap.fromState)) return null;
  return { fromState: tap.fromState, action: tap.action };
}

interface AppAnswer {
  status: number;
  error: string | null;
  state: SignedState | null;
}

export type Fetch = typeof fetch;

export class StateRelay {
  private readonly seal: SealCheck;
  private readonly store: PageStore;
  private readonly appUrl: string | null;
  private readonly fetcher: Fetch;
  private readonly timeoutMs: number;

  constructor(seal: SealCheck, store: PageStore, appUrl: string | null, fetcher: Fetch = fetch, timeoutMs = 15_000) {
    this.seal = seal;
    this.store = store;
    this.appUrl = appUrl ? appUrl.trim().replace(/\/+$/, "") : null;
    this.fetcher = fetcher;
    this.timeoutMs = timeoutMs;
  }

  async state(label: string, guid: string, hash: string): Promise<RelayAnswer> {
    const page = this.page(label, hash);
    if ("status" in page) return page;
    return this.settle(hash, page, await this.ask("GET", guid, null));
  }

  async act(label: string, guid: string, hash: string, body: Buffer): Promise<RelayAnswer> {
    const page = this.page(label, hash);
    if ("status" in page) return page;
    const tap = readTap(body);
    if (!tap) return { status: 400, error: UNREADABLE, document: null };
    const forward = JSON.stringify({ pageHash: page.pageHash, fromState: tap.fromState, action: tap.action });
    return this.settle(hash, page, await this.ask("POST", guid, forward));
  }

  private page(label: string, hash: string): StoredPage | RelayAnswer {
    try {
      const found = this.store.get(hash);
      if (found && found.meta.label === label) return found.meta;
    } catch (error) {
      if (error instanceof PageDamagedError) {
        console.error(error.message);
        return { status: 503, error: DAMAGED_TEXT, document: null };
      }
      throw error;
    }
    return { status: 404, error: NOT_FOUND_TEXT, document: null };
  }

  /** The app's status and answer; null when it is not set up, cannot be reached, or answers something that is not its answer. */
  private async ask(method: "GET" | "POST", guid: string, body: string | null): Promise<AppAnswer | null> {
    if (!this.appUrl) {
      console.warn("The runner has no appUrl, so a customer's page cannot reach the app.");
      return null;
    }
    try {
      const response = await this.fetcher(`${this.appUrl}/api/sealed/${guid}${body === null ? "" : "/act"}`, {
        method,
        headers: body === null ? {} : { "Content-Type": "application/json" },
        body,
        signal: AbortSignal.timeout(this.timeoutMs),
      });
      const value = (await response.json()) as Record<string, unknown> | null;
      if (typeof value !== "object" || value === null) return null;
      const state = value.state as Record<string, unknown> | null | undefined;
      const signed =
        state && typeof state === "object" && typeof state.document === "string" && typeof state.signature === "string"
          ? { document: state.document, signature: state.signature }
          : null;
      if (state && !signed) return null;
      return { status: response.status, error: typeof value.error === "string" ? value.error : null, state: signed };
    } catch (error) {
      console.warn(`The app could not be reached or did not answer as itself (${(error as Error).name}).`);
      return null;
    }
  }

  private settle(hash: string, page: StoredPage, asked: AppAnswer | null): RelayAnswer {
    if (!asked) return this.fallback(hash, page, UNAVAILABLE);
    if (!asked.state) {
      // the app answers every success with a state: a success without one is not an answer the page can use
      return asked.status >= 500 || asked.status < 300
        ? this.fallback(hash, page, asked.error ?? UNAVAILABLE)
        : { status: asked.status, error: asked.error, document: null };
    }
    const seq = this.seq(asked.state, page);
    if (seq === null) {
      console.error(`The app's answer for a page under ${hash.slice(0, 8)}... was not signed by it or names another page.`);
      return this.fallback(hash, page, UNAVAILABLE);
    }
    return { status: asked.status, error: asked.error, document: this.keep(hash, page, asked.state, seq).document };
  }

  private fallback(hash: string, page: StoredPage, error: string): RelayAnswer {
    return { status: 503, error, document: this.kept(hash, page)?.state.document ?? null };
  }

  /** The state's step number, when the app signed it and it is the state of this page; null otherwise. */
  private seq(state: SignedState, page: StoredPage): number | null {
    if (!this.seal.verify(stateDocText(state.document), state.signature)) return null;
    try {
      const doc = JSON.parse(state.document) as Record<string, unknown>;
      if (typeof doc !== "object" || doc === null || doc.pageHash !== page.pageHash) return null;
      return Number.isInteger(doc.seq) ? (doc.seq as number) : null;
    } catch {
      return null;
    }
  }

  private kept(hash: string, page: StoredPage): { state: SignedState; seq: number } | null {
    const state = this.store.getState(hash);
    if (!state) return null;
    const seq = this.seq(state, page);
    return seq === null ? null : { state, seq };
  }

  private keep(hash: string, page: StoredPage, state: SignedState, seq: number): SignedState {
    const kept = this.kept(hash, page);
    if (kept && kept.seq > seq) return kept.state;
    this.store.putState(hash, state);
    return state;
  }
}
