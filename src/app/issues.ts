// Sending a quote to its customer, and everything that follows on the customer's page.
//
// SEND: the quote is frozen into a manifest, sealed, made into the customer's page and signed; the app keeps that master copy (an
// "issue") and pushes it to the Edge Cache, which fills every runner. A quote sent again gets a new issue and a new link; the
// earlier issue is marked replaced, and its page says so.
//
// THE CHAIN: each issue has numbered steps. Step 0 is the state the page was sent in; each later step is one thing the customer
// did, with the whole state it led to. Each step's hash covers the one before (step 0's covers the manifest's hash), so the record
// links back, unbroken, to what was sent, and the app signs each one.
//
// THE PAGE'S STATE AND TAPS reach the app only through a runner (relayAllowedAddresses); answers are signed state documents that
// the runner checks before passing them back.
import { randomUUID } from "node:crypto";
import { App, NO_PUBLIC_ADDRESS, Refused, compose, getBusiness, requireBusiness, showDate, showTime, localDate } from "./core.ts";
import { POLICY, customerPage, type Manifest } from "./customer-page.ts";
import { KeysError, type Keys } from "./keys.ts";
import { getParty, getQuote, priceText } from "./records.ts";
import { LINK_EXPIRED, STEP_VERSION, expiresAt, expiryText, hash, isIntact, pageText, pushText, sealText, stamp, stateDocText } from "./seal.ts";

export interface Issue {
  id: string;
  quote_id: number;
  label: string;
  minted_utc: string;
  manifest: string;
  content_hash: string;
  html: string;
  page_hash: string;
  policy: string;
  seal_signature: string;
  page_signature: string;
  key_id: string;
  token_hash: string;
  sent_by: number | null;
  replaced_utc: string | null;
  published_utc: string | null;
  publish_error: string | null;
}

export interface Step {
  issue_id: string;
  seq: number;
  action: string;
  at_utc: string;
  state_json: string;
  prev_hash: string;
  state_hash: string;
  signature: string;
}

export interface PageState {
  acceptedAt: string | null;
}

export const ACTIONS = { minted: "minted", accept: "accept" } as const;
export const NOT_FOUND = "This link is not known. Please check it, or ask us to send it again.";
export const ALREADY_ACCEPTED = "This quote has already been accepted.";
export const STALE = "This quote changed since the page was loaded. The page now shows the latest; please check it and try again.";
export const REPLACED = "This quote has been replaced by a newer one. Please use the latest link we sent you.";
export const DAMAGED = "This quote cannot be changed just now. Please contact us.";
export const UNKNOWN_ACTION = "This is not something that can be done on a quote.";

function sealed(issue: Issue) {
  return {
    id: issue.id, quoteId: issue.quote_id, manifest: issue.manifest, contentHash: issue.content_hash, html: issue.html,
    pageHash: issue.page_hash, sealSignature: issue.seal_signature, pageSignature: issue.page_signature, keyId: issue.key_id,
  };
}

export function stateJson(state: PageState): string {
  return JSON.stringify({ acceptedAt: state.acceptedAt });
}

export function stepHash(issueId: string, seq: number, prevHash: string, action: string, at: string, json: string): string {
  return hash(`${STEP_VERSION}|${issueId}|${seq}|${prevHash}|${action}|${at}|${hash(json)}`);
}

export function stepText(issueId: string, seq: number, stateHash: string): string {
  return `${STEP_VERSION}|${issueId}|${seq}|${stateHash}`;
}

export function makeStep(keys: Keys, issueId: string, seq: number, prevHash: string, action: string, at: string, state: PageState): Step {
  const json = stateJson(state);
  const stateHash = stepHash(issueId, seq, prevHash, action, at, json);
  return { issue_id: issueId, seq, action, at_utc: at, state_json: json, prev_hash: prevHash, state_hash: stateHash, signature: keys.sign(stepText(issueId, seq, stateHash)) };
}

/** True when the steps are the issue's whole chain, unbroken, each worked out again and signed by the app. */
export function chainIsIntact(keys: Keys, issue: Issue, steps: Step[]): boolean {
  if (steps.length === 0) return false;
  let prev = issue.content_hash;
  for (const [i, s] of steps.entries()) {
    if (s.issue_id !== issue.id || s.seq !== i || s.prev_hash !== prev) return false;
    if (s.state_hash !== stepHash(s.issue_id, s.seq, s.prev_hash, s.action, s.at_utc, s.state_json)) return false;
    if (!keys.verify(stepText(s.issue_id, s.seq, s.state_hash), s.signature)) return false;
    prev = s.state_hash;
  }
  return true;
}

export function steps(app: App, issueId: string): Step[] {
  return app.db.all<Step>("SELECT * FROM issue_steps WHERE issue_id = ? ORDER BY seq", issueId);
}

export function issuesOf(app: App, quoteId: number): Issue[] {
  return app.db.all<Issue>("SELECT * FROM issues WHERE quote_id = ? ORDER BY minted_utc DESC", quoteId);
}

export function getIssue(app: App, id: string): Issue {
  const issue = app.db.get<Issue>("SELECT * FROM issues WHERE id = ?", id);
  if (!issue) throw new Refused("There is no such sent page.", 404);
  return issue;
}

export function isExpired(app: App, issue: Issue): boolean {
  return expiresAt(issue.minted_utc) <= app.now();
}

/** The customer's link for an issue, worked out again from the link key (it is never stored). */
export function linkFor(app: App, issue: Issue): string {
  if (!app.settings.publicBaseUrl) throw new Refused(NO_PUBLIC_ADDRESS);
  return `${app.settings.publicBaseUrl}/q/${issue.label}-${app.keys().linkToken(issue.id)}.html`;
}

export interface SendResult {
  issue: Issue;
  link: string;
  published: boolean;
  publishError: string | null;
  message: { subject: string; body: string } | null;
  messageError: string | null;
}

/**
 * Sends a quote: refuses an accepted quote, one without text or a customer, or a server not set up to send; otherwise mints and
 * keeps the page (in one transaction) and then publishes it. A page that could not be published is kept and can be published again.
 */
export async function sendQuote(app: App, quoteId: number, userId: number): Promise<SendResult> {
  let keys: Keys;
  try {
    keys = app.keys();
  } catch (error) {
    if (error instanceof KeysError) throw new Refused(error.message);
    throw error;
  }
  if (!app.settings.publicBaseUrl) throw new Refused(NO_PUBLIC_ADDRESS);
  const business = requireBusiness(app.db);
  const issue = app.db.transaction(() => {
    const quote = getQuote(app, quoteId);
    if (quote.status === "accepted") throw new Refused("This quote has been accepted, so it is not sent again.", 409);
    const customer = getParty(app, "customer", quote.customer_id);
    const id = randomUUID();
    const minted = app.nowUtc();
    const expires = expiresAt(minted);
    const manifest: Manifest = {
      version: 1,
      issueId: id,
      quoteNumber: quote.number,
      sentUtc: minted,
      expiresUtc: expiryText(expires),
      business: {
        name: business.name, address: business.address, email: business.email, phone: business.phone,
        registrationLabel: business.registrationLabel, registrationNumber: business.registrationNumber, terms: business.quoteTerms,
      },
      customer: { name: customer.name },
      body: quote.body,
      priceText: priceText(app, quote.price_cents),
      sentText: showDate(localDate(new Date(minted), business.timeZone)),
      expiresText: showDate(localDate(expires, business.timeZone)),
    };
    const manifestText = JSON.stringify(manifest);
    const contentHash = hash(manifestText);
    const html = customerPage(manifest, stamp(quote.number, contentHash));
    const pageHash = hash(html);
    const token = keys.linkToken(id);
    const row: Issue = {
      id, quote_id: quote.id, label: quote.number, minted_utc: minted, manifest: manifestText, content_hash: contentHash, html,
      page_hash: pageHash, policy: POLICY, seal_signature: keys.sign(sealText(id, quote.id, contentHash, keys.keyId)),
      page_signature: keys.sign(pageText(pageHash)), key_id: keys.keyId, token_hash: hash(token), sent_by: userId,
      replaced_utc: null, published_utc: null, publish_error: null,
    };
    app.db.run("UPDATE issues SET replaced_utc = ? WHERE quote_id = ? AND replaced_utc IS NULL", minted, quote.id);
    app.db.run(
      `INSERT INTO issues (id, quote_id, label, minted_utc, manifest, content_hash, html, page_hash, policy, seal_signature, page_signature, key_id, token_hash, sent_by)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      row.id, row.quote_id, row.label, row.minted_utc, row.manifest, row.content_hash, row.html, row.page_hash, row.policy,
      row.seal_signature, row.page_signature, row.key_id, row.token_hash, row.sent_by,
    );
    insertStep(app, makeStep(keys, id, 0, contentHash, ACTIONS.minted, minted, { acceptedAt: null }));
    app.db.run("UPDATE quotes SET status = 'sent' WHERE id = ?", quote.id);
    app.audit(userId, "quote sent", `${quote.number} issue ${id}`);
    return row;
  });

  const outcome = await publish(app, issue.id);
  const link = linkFor(app, issue);
  let message: SendResult["message"] = null;
  let messageError: string | null = null;
  try {
    const customer = getParty(app, "customer", getQuote(app, quoteId).customer_id);
    message = compose(app.db, "QuoteSent", {
      CustomerName: customer.name, QuoteNumber: issue.label, QuoteLink: link, BusinessName: business.name,
      LinkExpires: showDate(localDate(expiresAt(issue.minted_utc), business.timeZone)),
    });
  } catch (error) {
    if (!(error instanceof Refused)) throw error;
    messageError = error.message;
  }
  return { issue: getIssue(app, issue.id), link, published: outcome.ok, publishError: outcome.error, message, messageError };
}

function insertStep(app: App, s: Step): void {
  app.db.run(
    "INSERT INTO issue_steps (issue_id, seq, action, at_utc, state_json, prev_hash, state_hash, signature) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    s.issue_id, s.seq, s.action, s.at_utc, s.state_json, s.prev_hash, s.state_hash, s.signature,
  );
}

// ---------------------------------------------------------------- publishing to the Edge Cache

export const NO_CACHE = "No Edge Cache is set up (edgeCacheUrl), so the page is kept here but customers cannot open it yet.";

/** The push for an issue: the page and everything the runners check, signed with the link's hash and expiry. */
export function pushFor(app: App, issue: Issue): Record<string, string> {
  const keys = app.keys();
  const token = keys.linkToken(issue.id);
  const tokenHash = hash(token);
  const expires = expiryText(expiresAt(issue.minted_utc));
  return {
    tokenHash, label: issue.label, html: issue.html, pageHash: issue.page_hash, pageSignature: issue.page_signature, policy: issue.policy,
    keyId: issue.key_id, pushSignature: keys.sign(pushText(tokenHash, issue.label, issue.page_hash, hash(issue.policy), issue.key_id, expires)), expiresUtc: expires,
  };
}

/** Pushes one issue's page to the Edge Cache and records the outcome. A page that no longer matches its seal is never pushed. */
export async function publish(app: App, issueId: string): Promise<{ ok: boolean; error: string | null }> {
  const issue = getIssue(app, issueId);
  const record = (error: string | null) => {
    app.db.run("UPDATE issues SET published_utc = ?, publish_error = ? WHERE id = ?", error ? issue.published_utc : app.nowUtc(), error, issue.id);
    return { ok: error === null, error };
  };
  if (isExpired(app, issue)) return record(`The customer link expired on ${expiryText(expiresAt(issue.minted_utc)).slice(0, 10)}, so the page is not published again.`);
  if (!isIntact(app.keys(), sealed(issue))) return record("The kept page no longer matches its seal, so it was not published.");
  if (!app.settings.edgeCacheUrl) return record(NO_CACHE);
  try {
    const response = await app.fetcher(`${app.settings.edgeCacheUrl}/push`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(pushFor(app, issue)),
      signal: AbortSignal.timeout(15_000),
    });
    const body = (await response.json().catch(() => ({}))) as { error?: string };
    if (response.status === 201 || response.status === 200) return record(null);
    return record(`The Edge Cache refused the page (${response.status}${body.error ? `: ${body.error}` : ""}).`);
  } catch (error) {
    return record(`The Edge Cache could not be reached (${(error as Error).name}). The page is kept here and is published again by itself.`);
  }
}

/** Sends the Edge Cache every live page it lacks (at start and every cacheSyncMinutes), so an emptied cache fills again. */
export async function refillCache(app: App): Promise<{ checked: number; sent: number; error: string | null }> {
  if (!app.settings.edgeCacheUrl) return { checked: 0, sent: 0, error: NO_CACHE };
  let held: Set<string>;
  try {
    const response = await app.fetcher(`${app.settings.edgeCacheUrl}/inventory`, { signal: AbortSignal.timeout(15_000) });
    const body = (await response.json()) as { pages?: unknown };
    if (response.status !== 200 || !Array.isArray(body.pages)) return { checked: 0, sent: 0, error: `The Edge Cache answered its inventory with ${response.status}.` };
    held = new Set(body.pages as string[]);
  } catch (error) {
    return { checked: 0, sent: 0, error: `The Edge Cache could not be reached (${(error as Error).name}).` };
  }
  const keys = app.keys();
  const live = app.db.all<Issue>("SELECT * FROM issues ORDER BY minted_utc").filter((i) => !isExpired(app, i));
  let sent = 0;
  for (const issue of live) {
    if (held.has(hash(keys.linkToken(issue.id)))) continue;
    if ((await publish(app, issue.id)).ok) sent++;
  }
  return { checked: live.length, sent, error: null };
}

// ---------------------------------------------------------------- the page's state and the customer's taps

export interface SealedAnswer {
  status: number;
  body: { error: string | null; state: { document: string; signature: string } | null };
}

function find(app: App, guid: string): Issue | null {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(guid)) return null;
  return app.db.get<Issue>("SELECT * FROM issues WHERE token_hash = ?", hash(guid)) ?? null;
}

/** The signed document the page draws: this page, the step it is at, and what the customer has done. */
function document(app: App, issue: Issue, last: Step): { document: string; signature: string } {
  const state = JSON.parse(last.state_json) as PageState;
  const business = getBusiness(app.db);
  const doc = JSON.stringify({
    pageHash: issue.page_hash,
    seq: last.seq,
    stateHash: last.state_hash,
    acceptedAt: state.acceptedAt,
    acceptedText: state.acceptedAt ? showTime(state.acceptedAt, business.timeZone) : null,
    replaced: issue.replaced_utc !== null,
  });
  return { document: doc, signature: app.keys().sign(stateDocText(doc)) };
}

function answer(status: number, error: string | null, state: SealedAnswer["body"]["state"]): SealedAnswer {
  return { status, body: { error, state } };
}

/** The checks every answer starts with: the link is known, live, intact. Answers the issue and its last step, or the refusal. */
function open(app: App, guid: string): { issue: Issue; last: Step } | SealedAnswer {
  const issue = find(app, guid);
  if (!issue) return answer(404, NOT_FOUND, null);
  if (isExpired(app, issue)) return answer(410, LINK_EXPIRED, null);
  const keys = app.keys();
  const chain = steps(app, issue.id);
  if (!isIntact(keys, sealed(issue)) || !chainIsIntact(keys, issue, chain)) {
    console.error(`Issue ${issue.id} no longer matches its seal or its chain is broken.`);
    return answer(503, DAMAGED, null);
  }
  return { issue, last: chain[chain.length - 1]! };
}

export function pageState(app: App, guid: string): SealedAnswer {
  const opened = open(app, guid);
  if ("status" in opened) return opened;
  return answer(200, null, document(app, opened.issue, opened.last));
}

/** A customer's tap, as the runner passes it on: the page hash it holds, the step the page was at, and the action. */
export function pageAct(app: App, guid: string, body: unknown): SealedAnswer {
  const opened = open(app, guid);
  if ("status" in opened) return opened;
  const { issue, last } = opened;
  const tap = (typeof body === "object" && body !== null ? body : {}) as Record<string, unknown>;
  const current = () => document(app, issue, last);
  if (tap.pageHash !== issue.page_hash) return answer(404, NOT_FOUND, null);
  if (tap.action !== ACTIONS.accept) return answer(400, UNKNOWN_ACTION, current());
  const state = JSON.parse(last.state_json) as PageState;
  if (state.acceptedAt) return answer(409, ALREADY_ACCEPTED, current());
  if (issue.replaced_utc) return answer(409, REPLACED, current());
  if (tap.fromState !== last.state_hash) return answer(409, STALE, current());

  const quote = getQuote(app, issue.quote_id);
  if (quote.status === "accepted") return answer(409, ALREADY_ACCEPTED, current());
  const at = app.nowUtc();
  const next = makeStep(app.keys(), issue.id, last.seq + 1, last.state_hash, ACTIONS.accept, at, { acceptedAt: at });
  app.db.transaction(() => {
    insertStep(app, next);
    app.db.run("UPDATE quotes SET status = 'accepted', accepted_utc = ? WHERE id = ?", at, quote.id);
    app.audit(null, "quote accepted by the customer", `${quote.number} issue ${issue.id}`);
  });
  return answer(200, null, document(app, issue, next));
}
