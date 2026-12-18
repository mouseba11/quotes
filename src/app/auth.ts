// Staff sign-in. Passwords are kept as scrypt hashes; a sign-in makes a random session token, of which only the hash is kept, sent
// as an HttpOnly, SameSite=Strict cookie. Every form post must also come from the app's own pages (Origin or Referer), so another
// site cannot post on a signed-in person's behalf.
import { createHash, randomBytes, scryptSync, timingSafeEqual } from "node:crypto";
import type { App } from "./core.ts";
import { Refused } from "./core.ts";

export const COOKIE = "quotes_session";
export const MIN_PASSWORD = 12;
export const SIGN_IN_FAILED = "That email and password do not match an active account.";

export interface User {
  id: number;
  email: string;
  name: string;
  active: number;
  /** Set only on dev mode's built-in local account. */
  local?: boolean;
}

const N = 16384;

export function hashPassword(password: string): string {
  const salt = randomBytes(16);
  const key = scryptSync(password, salt, 32, { N, r: 8, p: 1 });
  return `scrypt$${N}$${salt.toString("base64")}$${key.toString("base64")}`;
}

export function passwordMatches(password: string, stored: string): boolean {
  const [scheme, n, salt, key] = stored.split("$");
  if (scheme !== "scrypt" || !n || !salt || !key) return false;
  const expected = Buffer.from(key, "base64");
  const actual = scryptSync(password, Buffer.from(salt, "base64"), expected.length, { N: Number(n), r: 8, p: 1 });
  return timingSafeEqual(actual, expected);
}

export function addUser(app: App, email: string, name: string, password: string): number {
  const cleanEmail = email.trim();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) throw new Refused(`"${email}" is not an email address.`);
  if (!name.trim()) throw new Refused("A name is required.");
  if (password.length < MIN_PASSWORD) throw new Refused(`The password must be at least ${MIN_PASSWORD} characters.`);
  if (app.db.get("SELECT 1 FROM users WHERE email = ?", cleanEmail)) throw new Refused(`There is already an account for ${cleanEmail}.`);
  const { lastId } = app.db.run("INSERT INTO users (email, name, password_hash, created_utc) VALUES (?, ?, ?, ?)", cleanEmail, name.trim(), hashPassword(password), app.nowUtc());
  app.audit(null, "user added", cleanEmail);
  return lastId;
}

export function setPassword(app: App, userId: number, password: string): void {
  if (password.length < MIN_PASSWORD) throw new Refused(`The password must be at least ${MIN_PASSWORD} characters.`);
  app.db.run("UPDATE users SET password_hash = ? WHERE id = ?", hashPassword(password), userId);
  app.db.run("DELETE FROM sessions WHERE user_id = ?", userId);
  app.audit(userId, "password changed");
}

function tokenHash(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

/** Signs in; answers the session token for the cookie. The same refusal whether the email or the password was wrong. */
export function signIn(app: App, email: string, password: string): string {
  const row = app.db.get<User & { password_hash: string }>("SELECT * FROM users WHERE email = ?", email.trim());
  // a hash is worked out even for an unknown email, so the answer takes as long either way
  const ok = passwordMatches(password, row?.password_hash ?? "scrypt$16384$AAAAAAAAAAAAAAAAAAAAAA==$AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=");
  if (!row || !ok || !row.active) throw new Refused(SIGN_IN_FAILED, 401);
  const token = randomBytes(32).toString("base64url");
  const now = app.now();
  const expires = new Date(now.getTime() + app.settings.sessionHours * 3_600_000);
  app.db.run("DELETE FROM sessions WHERE expires_utc <= ?", now.toISOString());
  app.db.run("INSERT INTO sessions (token_hash, user_id, created_utc, expires_utc) VALUES (?, ?, ?, ?)", tokenHash(token), row.id, now.toISOString(), expires.toISOString());
  app.audit(row.id, "signed in");
  return token;
}

export function signOut(app: App, token: string | null): void {
  if (token) app.db.run("DELETE FROM sessions WHERE token_hash = ?", tokenHash(token));
}

/** The signed-in person for a session token, or null when there is none, it has expired, or the account is switched off. */
export function userFor(app: App, token: string | null): User | null {
  if (!token) return null;
  const row = app.db.get<User & { expires_utc: string }>(
    "SELECT u.id, u.email, u.name, u.active, s.expires_utc FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token_hash = ?",
    tokenHash(token),
  );
  if (!row || !row.active || row.expires_utc <= app.nowUtc()) return null;
  return { id: row.id, email: row.email, name: row.name, active: row.active };
}

/** The account dev mode works as. Its password hash is no scrypt hash, so nobody can sign in as it on a real install. */
export const LOCAL_EMAIL = "local@quotes.invalid";

/** In dev mode, the built-in local account, made on first use; it is marked `local` so the pages leave out sign-out and password. */
export function localUser(app: App): User & { local: true } {
  let row = app.db.get<User>("SELECT id, email, name, active FROM users WHERE email = ?", LOCAL_EMAIL);
  if (!row) {
    app.db.run("INSERT INTO users (email, name, password_hash, created_utc) VALUES (?, ?, '!dev mode: no password', ?)", LOCAL_EMAIL, "Local (dev mode)", app.nowUtc());
    app.audit(null, "user added", `${LOCAL_EMAIL} (dev mode)`);
    row = app.db.get<User>("SELECT id, email, name, active FROM users WHERE email = ?", LOCAL_EMAIL)!;
  }
  return { id: row.id, email: row.email, name: row.name, active: row.active, local: true };
}

export function cookieValue(header: string | undefined, name = COOKIE): string | null {
  for (const part of (header ?? "").split(";")) {
    const [key, ...rest] = part.trim().split("=");
    if (key === name) return rest.join("=") || null;
  }
  return null;
}

export function sessionCookie(app: App, token: string): string {
  return `${COOKIE}=${token}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${app.settings.sessionHours * 3600}${app.settings.secureCookies ? "; Secure" : ""}`;
}

export function clearCookie(app: App): string {
  return `${COOKIE}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0${app.settings.secureCookies ? "; Secure" : ""}`;
}

/** True when a post comes from the app's own pages: its Origin (or, without one, its Referer) names the host it was sent to. */
export function sameOrigin(headers: { origin?: string; referer?: string; host?: string }): boolean {
  const host = headers.host;
  if (!host) return false;
  const from = headers.origin ?? headers.referer;
  if (!from) return false;
  try {
    return new URL(from).host === host;
  } catch {
    return false;
  }
}
