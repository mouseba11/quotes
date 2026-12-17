// The app's two keys for sent documents:
//  - the SIGNING key (ECDSA P-256) never leaves the app. It signs each page, each push and each state; the Edge Cache and the
//    runners only ever get its public half, so a break-in there cannot make a page the app accepts.
//  - the LINK key makes each customer link's secret from the issue id (HMAC-SHA256). The secret is never stored, only its hash,
//    so a copy of the database holds no working links, and staff can still be shown a link at any time.
import { createHash, createHmac, createPrivateKey, createPublicKey, generateKeyPairSync, randomBytes, sign, verify, type KeyObject } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

export const LINK_VERSION = "quotes-link-v1";
export const MIN_LINK_KEY_BYTES = 32;

/** Sending is not set up, or the keys cannot be read. The message is for staff and names no secret. */
export class KeysError extends Error {}

export class Keys {
  readonly keyId: string;
  readonly publicKeyPem: string;
  private readonly signing: KeyObject;
  private readonly publicKey: KeyObject;
  private readonly linkKey: Buffer;

  constructor(signing: KeyObject, linkKey: Buffer) {
    if (signing.asymmetricKeyType !== "ec" || signing.asymmetricKeyDetails?.namedCurve !== "prime256v1") {
      throw new KeysError("The signing key must be an ECDSA P-256 key.");
    }
    if (linkKey.length < MIN_LINK_KEY_BYTES) throw new KeysError(`The link key must be at least ${MIN_LINK_KEY_BYTES} bytes.`);
    this.signing = signing;
    this.linkKey = linkKey;
    this.publicKey = createPublicKey(signing);
    this.keyId = createHash("sha256").update(this.publicKey.export({ type: "spki", format: "der" })).digest("hex").slice(0, 16);
    this.publicKeyPem = this.publicKey.export({ type: "spki", format: "pem" }).toString();
  }

  /** Base64 ECDSA P-256 over SHA-256 of the text, IEEE P1363 form. */
  sign(text: string): string {
    return sign("sha256", Buffer.from(text, "utf8"), { key: this.signing, dsaEncoding: "ieee-p1363" }).toString("base64");
  }

  verify(text: string, signature: string): boolean {
    try {
      return verify("sha256", Buffer.from(text, "utf8"), { key: this.publicKey, dsaEncoding: "ieee-p1363" }, Buffer.from(signature, "base64"));
    } catch {
      return false;
    }
  }

  /** The secret part of an issue's link: a guid made of the first 128 bits of an HMAC of the issue id. */
  linkToken(issueId: string): string {
    const hex = createHmac("sha256", this.linkKey).update(`${LINK_VERSION}|${issueId}`, "utf8").digest("hex").slice(0, 32);
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
  }

  static fromFiles(signingKeyPath: string, linkKeyPath: string): Keys {
    let signing: KeyObject;
    try {
      signing = createPrivateKey(readFileSync(signingKeyPath, "utf8"));
    } catch (error) {
      throw new KeysError(`The signing key file could not be read (${(error as Error).name}). Nothing was sent.`);
    }
    let link: Buffer;
    try {
      link = Buffer.from(readFileSync(linkKeyPath, "utf8").replace(/\s+/g, ""), "base64");
    } catch (error) {
      throw new KeysError(`The link key file could not be read (${(error as Error).name}). Nothing was sent.`);
    }
    return new Keys(signing, link);
  }
}

/** Writes a new key set to a folder: signing.pem (secret), public.pem (for the cache and runners), link.key (secret). Never overwrites. */
export function generateKeys(folder: string): { signing: string; publicKey: string; link: string } {
  mkdirSync(folder, { recursive: true });
  const files = { signing: path.join(folder, "signing.pem"), publicKey: path.join(folder, "public.pem"), link: path.join(folder, "link.key") };
  for (const file of Object.values(files)) if (existsSync(file)) throw new KeysError(`${file} already exists; keys are never overwritten.`);
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  writeFileSync(files.signing, privateKey.export({ type: "pkcs8", format: "pem" }), { mode: 0o600 });
  writeFileSync(files.publicKey, publicKey.export({ type: "spki", format: "pem" }));
  writeFileSync(files.link, randomBytes(32).toString("base64") + "\n", { mode: 0o600 });
  chmodSync(files.signing, 0o600);
  chmodSync(files.link, 0o600);
  return files;
}
