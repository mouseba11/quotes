// The seal of a sent quote. Two hashes, two signatures:
//  - the CONTENT hash is the SHA-256 of the manifest (what was sent, as stored). The SEAL is the app's signature over a short
//    text naming the issue, the quote, that hash and the key. The page shows a stamp made from it.
//  - the PAGE hash is the SHA-256 of the whole page as served. The page signature over it travels with the page to the Edge Cache
//    and the runners, which serve only a page that still matches; the app checks its own stored copy the same way.
// The texts that the cache and runners check are written again, apart, in src/edge/seal-check.ts; a test checks the two agree.
import { createHash } from "node:crypto";
import type { Keys } from "./keys.ts";

export const SEAL_VERSION = "quotes-seal-v1";
export const PAGE_VERSION = "quotes-page-v1";
export const PUSH_VERSION = "quotes-push-v1";
export const STATEDOC_VERSION = "quotes-statedoc-v1";
export const STEP_VERSION = "quotes-step-v1";

export function hash(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

export function sealText(issueId: string, quoteId: number, contentHash: string, keyId: string): string {
  return `${SEAL_VERSION}|${issueId}|${quoteId}|${contentHash}|${keyId}`;
}

export function pageText(pageHash: string): string {
  return `${PAGE_VERSION}|${pageHash}`;
}

export function pushText(tokenHash: string, label: string, pageHash: string, policyHash: string, keyId: string, expires: string): string {
  return `${PUSH_VERSION}|${tokenHash}|${label}|${pageHash}|${policyHash}|${keyId}|${expires}`;
}

export function stateDocText(document: string): string {
  return `${STATEDOC_VERSION}|${hash(document)}`;
}

/** The stamp shown on the page and the PDF: the reference and the first 8 characters of the content hash, in two fours. */
export function stamp(reference: string, contentHash: string): string {
  return `${reference} · ${contentHash.slice(0, 4).toUpperCase()} ${contentHash.slice(4, 8).toUpperCase()}`;
}

export interface SealedIssue {
  id: string;
  quoteId: number;
  manifest: string;
  contentHash: string;
  html: string;
  pageHash: string;
  sealSignature: string;
  pageSignature: string;
  keyId: string;
}

/** True when a stored issue is intact: manifest and page still hash to what was stored, and both signatures are the app's. */
export function isIntact(keys: Keys, issue: SealedIssue): boolean {
  return (
    hash(issue.manifest) === issue.contentHash &&
    hash(issue.html) === issue.pageHash &&
    keys.verify(sealText(issue.id, issue.quoteId, issue.contentHash, issue.keyId), issue.sealSignature) &&
    keys.verify(pageText(issue.pageHash), issue.pageSignature)
  );
}

/** When a customer's link stops working: 90 days after the quote was sent, to the second. */
export const LINK_DAYS = 90;

export function expiresAt(mintedUtc: string): Date {
  const at = new Date(new Date(mintedUtc).getTime() + LINK_DAYS * 86_400_000);
  at.setUTCMilliseconds(0);
  return at;
}

export function expiryText(at: Date): string {
  return at.toISOString().slice(0, 19) + "Z";
}

export const LINK_EXPIRED = "This link has expired. Please contact us if you would like your quote sent again.";
