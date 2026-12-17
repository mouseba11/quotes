// The pages on disk, shared by the Edge Cache and every Edge Runner:
//   {store}/{first two of the hash}/{token hash}.html        the page exactly as the app signed it
//   {store}/{first two of the hash}/{token hash}.json        what is kept beside it (StoredPage)
//   {store}/{first two of the hash}/{token hash}.state.json  the page's last state from the app
// Pages never change: a page once kept is never replaced by a different one. Writes go to a temporary file and are then moved
// into place, so a page is never half written. A page stops working when the expiry the app signed into its push has passed: from
// then on it is not served, listed or passed on, and sweep() deletes it from the disk with its state.
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { isHash, isLabel } from "./link.ts";
import { pushText, readExpiry, sha256, type SealCheck } from "./seal-check.ts";

/** What the app pushes for one page. Every field is covered by the push signature. */
export interface PushedPage {
  tokenHash: string;
  label: string;
  html: string;
  pageHash: string;
  pageSignature: string;
  policy: string;
  keyId: string;
  pushSignature: string;
  expiresUtc: string;
}

/** What is kept beside a page: enough to check it again, serve it and pass it on unchanged, and nothing that opens it. */
export interface StoredPage {
  label: string;
  pageHash: string;
  pageSignature: string;
  policy: string;
  keyId: string;
  storedUtc: string;
  pushSignature: string;
  expiresUtc: string;
}

/** A state document exactly as the app signed it, and the signature. */
export interface SignedState {
  document: string;
  signature: string;
}

export type PushOutcome = "stored" | "already" | "refused";

export const EXPIRED = "The link of this page has expired, so it is not kept.";
export const DIFFERENT_PAGE = "A different page is already kept for this link; pages are never replaced.";

/** A page on disk no longer matches what the app signed: it is never served and never passed on. */
export class PageDamagedError extends Error {
  constructor(hash: string) {
    super(`The page kept under ${hash.slice(0, 8)}... no longer matches its seal.`);
  }
}

const FIELDS: (keyof PushedPage)[] = ["tokenHash", "label", "html", "pageHash", "pageSignature", "policy", "keyId", "pushSignature", "expiresUtc"];

/** A push as read from JSON: every field a string, nothing else trusted yet. */
export function asPush(value: unknown): PushedPage | null {
  if (typeof value !== "object" || value === null) return null;
  const record = value as Record<string, unknown>;
  for (const field of FIELDS) if (typeof record[field] !== "string") return null;
  const push = {} as PushedPage;
  for (const field of FIELDS) push[field] = record[field] as string;
  return push;
}

export class PageStore {
  readonly root: string;
  private readonly seal: SealCheck;
  private readonly now: () => Date;

  constructor(root: string, seal: SealCheck, now: () => Date = () => new Date()) {
    this.root = path.resolve(root);
    this.seal = seal;
    this.now = now;
    mkdirSync(this.root, { recursive: true });
  }

  /** Why a push is refused, in plain words; null when it may be kept. Nothing is written. */
  refusal(push: PushedPage): string | null {
    if (!isHash(push.tokenHash)) return "The link hash is not a SHA-256 hash.";
    if (!isLabel(push.label)) return "The label is not a document number.";
    if (push.html.length === 0) return "The page is empty.";
    if (push.policy.trim().length === 0) return "The page came without its security policy.";
    if (push.keyId !== this.seal.keyId) return "The page was signed with a key this server does not hold.";
    if (!this.seal.pageIsOurs(Buffer.from(push.html, "utf8"), push.pageHash, push.pageSignature)) return "The page does not match its seal.";
    const expires = readExpiry(push.expiresUtc);
    if (!expires) return "The push came without the date its link stops working.";
    const text = pushText(push.tokenHash, push.label, push.pageHash, sha256(push.policy), push.keyId, push.expiresUtc);
    if (!this.seal.verify(text, push.pushSignature)) return "The push was not signed by the app.";
    if (expires <= this.now()) return EXPIRED;
    return null;
  }

  put(push: PushedPage): { outcome: PushOutcome; reason?: string } {
    const refusal = this.refusal(push);
    if (refusal) return { outcome: "refused", reason: refusal };
    const { htmlPath, metaPath } = this.paths(push.tokenHash);
    if (existsSync(metaPath)) {
      const stored = this.readMeta(metaPath);
      if (stored && (stored.pageHash !== push.pageHash || stored.label !== push.label || stored.policy !== push.policy)) {
        return { outcome: "refused", reason: DIFFERENT_PAGE };
      }
      if (stored && this.isSound(push.tokenHash)) return { outcome: "already" };
      // the same page again, and the copy on disk is damaged or half there: the signed bytes put it back
    }
    mkdirSync(path.dirname(htmlPath), { recursive: true });
    writeAtomically(htmlPath, Buffer.from(push.html, "utf8"));
    const meta: StoredPage = {
      label: push.label,
      pageHash: push.pageHash,
      pageSignature: push.pageSignature,
      policy: push.policy,
      keyId: push.keyId,
      storedUtc: this.now().toISOString(),
      pushSignature: push.pushSignature,
      expiresUtc: push.expiresUtc,
    };
    writeAtomically(metaPath, Buffer.from(JSON.stringify(meta), "utf8")); // the record last: a page counts once it is there
    return { outcome: "stored" };
  }

  /** The page kept for a link hash, checked again, or null when there is none or its link has expired. Throws PageDamagedError. */
  get(hash: string): { html: Buffer; meta: StoredPage } | null {
    if (!isHash(hash)) return null;
    const { htmlPath, metaPath } = this.paths(hash);
    if (!existsSync(metaPath)) return null;
    const meta = this.readMeta(metaPath);
    if (!meta) throw new PageDamagedError(hash);
    if (!this.isLive(meta)) return null;
    let page: Buffer;
    try {
      page = readFileSync(htmlPath);
    } catch {
      throw new PageDamagedError(hash);
    }
    if (!this.seal.pageIsOurs(page, meta.pageHash, meta.pageSignature)) throw new PageDamagedError(hash);
    return { html: page, meta };
  }

  /** The link hashes of every page kept, sorted. Not checked here. */
  tokenHashes(): string[] {
    const hashes: string[] = [];
    for (const folder of readdirSync(this.root, { withFileTypes: true })) {
      if (!folder.isDirectory()) continue;
      for (const file of readdirSync(path.join(this.root, folder.name))) {
        if (!file.endsWith(".json") || file.endsWith(".state.json")) continue;
        const hash = file.slice(0, -".json".length);
        if (isHash(hash)) hashes.push(hash);
      }
    }
    return hashes.sort();
  }

  /** The page as the app pushed it, to pass on unchanged; null when missing, expired or damaged. */
  pushFor(hash: string): PushedPage | null {
    let found: { html: Buffer; meta: StoredPage } | null;
    try {
      found = this.get(hash);
    } catch {
      return null;
    }
    if (!found) return null;
    const { meta } = found;
    return {
      tokenHash: hash,
      label: meta.label,
      html: found.html.toString("utf8"),
      pageHash: meta.pageHash,
      pageSignature: meta.pageSignature,
      policy: meta.policy,
      keyId: meta.keyId,
      pushSignature: meta.pushSignature,
      expiresUtc: meta.expiresUtc,
    };
  }

  isLive(meta: StoredPage): boolean {
    const expires = readExpiry(meta.expiresUtc);
    return expires !== null && expires > this.now();
  }

  /** Deletes every page whose link has expired, with its state. A record that cannot be read is left for a person. */
  sweep(): number {
    let deleted = 0;
    for (const hash of this.tokenHashes()) {
      const { htmlPath, metaPath } = this.paths(hash);
      const meta = this.readMeta(metaPath);
      if (!meta || this.isLive(meta)) continue;
      rmSync(metaPath, { force: true }); // the record first: from here the page no longer counts
      rmSync(htmlPath, { force: true });
      rmSync(this.statePath(hash), { force: true });
      deleted++;
    }
    return deleted;
  }

  getState(hash: string): SignedState | null {
    if (!isHash(hash)) return null;
    try {
      const value = JSON.parse(readFileSync(this.statePath(hash), "utf8")) as Record<string, unknown>;
      return typeof value.document === "string" && typeof value.signature === "string" ? { document: value.document, signature: value.signature } : null;
    } catch {
      return null;
    }
  }

  /** Keeps a page's state, replacing the one before (states change; pages never do). */
  putState(hash: string, state: SignedState): void {
    if (!isHash(hash)) throw new Error("The link hash is not a SHA-256 hash.");
    const file = this.statePath(hash);
    mkdirSync(path.dirname(file), { recursive: true });
    writeAtomically(file, Buffer.from(JSON.stringify(state), "utf8"));
  }

  private isSound(hash: string): boolean {
    try {
      return this.get(hash) !== null;
    } catch {
      return false;
    }
  }

  private statePath(hash: string): string {
    return path.join(this.root, hash.slice(0, 2), `${hash}.state.json`);
  }

  private paths(hash: string): { htmlPath: string; metaPath: string } {
    const folder = path.join(this.root, hash.slice(0, 2));
    return { htmlPath: path.join(folder, `${hash}.html`), metaPath: path.join(folder, `${hash}.json`) };
  }

  private readMeta(file: string): StoredPage | null {
    try {
      const value = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
      const keys: (keyof StoredPage)[] = ["label", "pageHash", "pageSignature", "policy", "keyId", "storedUtc", "pushSignature", "expiresUtc"];
      return keys.every((k) => typeof value[k] === "string") ? (value as unknown as StoredPage) : null;
    } catch {
      return null;
    }
  }
}

function writeAtomically(file: string, bytes: Buffer): void {
  const temporary = `${file}.${randomUUID()}.tmp`;
  writeFileSync(temporary, bytes);
  renameSync(temporary, file);
}
