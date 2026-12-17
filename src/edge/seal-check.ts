// Checks the app's signatures with the app's PUBLIC key only: the Edge Cache and the Edge Runners hold nothing that can make a page.
// Written apart from the app's seal code on purpose, so nothing in the DMZ imports the app; a test checks the two agree.
// Texts:
//   "quotes-page-v1|{page hash}"                                                    the page signature, made when the quote is sent
//   "quotes-push-v1|{token hash}|{label}|{page hash}|{policy hash}|{key id}|{expires}" the push signature, made when the page is pushed
//   "quotes-statedoc-v1|{document hash}"                                            a state document the app answers a page with
// Hashes are lower-case hex SHA-256; signatures are base64 ECDSA P-256 over SHA-256 in the IEEE P1363 form (64 bytes).
import { createHash, createPublicKey, verify, type KeyObject } from "node:crypto";
import { readFileSync } from "node:fs";

export const PAGE_VERSION = "quotes-page-v1";
export const PUSH_VERSION = "quotes-push-v1";
export const STATEDOC_VERSION = "quotes-statedoc-v1";
const EXPIRY = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})Z$/;

export function sha256(data: string | Uint8Array): string {
  return createHash("sha256").update(data).digest("hex");
}

export function pageText(pageHash: string): string {
  return `${PAGE_VERSION}|${pageHash}`;
}

export function pushText(tokenHash: string, label: string, pageHash: string, policyHash: string, keyId: string, expires: string): string {
  return `${PUSH_VERSION}|${tokenHash}|${label}|${pageHash}|${policyHash}|${keyId}|${expires}`;
}

export function stateDocText(document: string): string {
  return `${STATEDOC_VERSION}|${sha256(document)}`;
}

/** The expiry as signed: UTC to the second, "yyyy-MM-ddTHH:mm:ssZ". */
export function expiryText(at: Date): string {
  return at.toISOString().slice(0, 19) + "Z";
}

/** The expiry read back, only in exactly the signed form; null for anything else (a page without one is not kept). */
export function readExpiry(value: unknown): Date | null {
  if (typeof value !== "string") return null;
  const m = EXPIRY.exec(value);
  if (!m) return null;
  const at = new Date(value);
  return Number.isNaN(at.getTime()) || expiryText(at) !== value ? null : at;
}

export class SealCheck {
  readonly keyId: string;
  private readonly key: KeyObject;

  constructor(publicKey: KeyObject) {
    if (publicKey.asymmetricKeyType !== "ec" || publicKey.asymmetricKeyDetails?.namedCurve !== "prime256v1") {
      throw new Error("The app's public key must be an ECDSA P-256 key.");
    }
    this.key = publicKey;
    this.keyId = sha256(publicKey.export({ type: "spki", format: "der" })).slice(0, 16);
  }

  static fromPemFile(path: string): SealCheck {
    return new SealCheck(createPublicKey(readFileSync(path, "utf8")));
  }

  verify(text: string, signature: unknown): boolean {
    if (typeof signature !== "string" || signature.length === 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(signature)) return false;
    try {
      return verify("sha256", Buffer.from(text, "utf8"), { key: this.key, dsaEncoding: "ieee-p1363" }, Buffer.from(signature, "base64"));
    } catch {
      return false;
    }
  }

  /** True when the page's bytes still hash to the page hash and the app signed that hash. */
  pageIsOurs(html: Uint8Array, pageHash: string, pageSignature: string): boolean {
    return sha256(html) === pageHash && this.verify(pageText(pageHash), pageSignature);
  }
}
