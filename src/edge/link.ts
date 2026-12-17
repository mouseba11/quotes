// A customer link's last part, "{label}-{guid}.html" (for example /q/Q000123-6f1c...e9.html). The guid is the secret; the label is
// for people to read and is only compared, never trusted. A page is kept under the SHA-256 of the guid alone, so a copy of a
// runner's disk holds no working link.
import { createHash } from "node:crypto";

export const PAGE_SUFFIX = ".html";
export const STATE_SUFFIX = ".state";
export const ACT_SUFFIX = ".act";

const LABEL = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,30}[A-Za-z0-9])?$/;
const HASH = /^[0-9a-f]{64}$/;
const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** Letters and digits, with dashes inside, at most 32 characters. */
export function isLabel(label: unknown): label is string {
  return typeof label === "string" && LABEL.test(label);
}

/** Lower-case hex SHA-256. */
export function isHash(hash: unknown): hash is string {
  return typeof hash === "string" && HASH.test(hash);
}

export function isGuid(guid: unknown): guid is string {
  return typeof guid === "string" && GUID.test(guid);
}

/** The label and the guid of a name ending in the suffix; null for anything else. One spelling per link: lower case only. */
export function parseLink(name: string | undefined, suffix = PAGE_SUFFIX): { label: string; guid: string } | null {
  if (!name || !name.endsWith(suffix)) return null;
  const stem = name.slice(0, -suffix.length);
  if (stem.length < 38 || stem[stem.length - 37] !== "-") return null;
  const guid = stem.slice(-36);
  const label = stem.slice(0, -37);
  if (!isGuid(guid) || !isLabel(label)) return null;
  return { label, guid };
}

/** The hash a page is kept under: lower-case hex SHA-256 of the guid as written in the link. */
export function tokenHash(guid: string): string {
  return createHash("sha256").update(guid, "utf8").digest("hex");
}

export function linkName(label: string, guid: string): string {
  return `${label}-${guid}${PAGE_SUFFIX}`;
}
