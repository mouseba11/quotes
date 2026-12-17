// The app's side of a sent page (send, the chain, the state and taps) and the runner's relay between the page and the app.
import assert from "node:assert/strict";
import path from "node:path";
import { after, describe, test } from "node:test";
import { App } from "../src/app/core.ts";
import {
  ALREADY_ACCEPTED, DAMAGED, NO_CACHE, NOT_FOUND, REPLACED, STALE, UNKNOWN_ACTION, chainIsIntact, issuesOf, linkFor, makeStep, pageAct, pageState, publish,
  pushFor, refillCache, sendQuote, steps, type Issue,
} from "../src/app/issues.ts";
import { createQuote, getQuote, updateQuote, changedSinceSent } from "../src/app/records.ts";
import { LINK_EXPIRED, isIntact } from "../src/app/seal.ts";
import { asPush, PageStore } from "../src/edge/page-store.ts";
import { SealCheck } from "../src/edge/seal-check.ts";
import { StateRelay, UNAVAILABLE, UNREADABLE, readTap } from "../src/edge/state-relay.ts";
import { tokenHash } from "../src/edge/link.ts";
import { clock, makeApp, makeKeys, tempDir } from "./helpers.ts";

const temp = tempDir();
after(() => temp.remove());
const { keys, files } = makeKeys(temp.dir);

function guidOf(app: App, issue: Issue): string {
  return linkFor(app, issue).match(/-([0-9a-f-]{36})\.html$/)![1]!;
}

async function sentApp(time = clock()) {
  const app = makeApp({ keys, now: time.now, settings: { edgeCacheUrl: null } });
  createQuote(app, { customerId: "1", body: "Garden tidy", price: "300" }, 1);
  const result = await sendQuote(app, 1, 1);
  return { app, time, issue: result.issue, guid: guidOf(app, result.issue), result };
}

function doc(answer: { body: { state: { document: string } | null } }): Record<string, unknown> {
  return JSON.parse(answer.body.state!.document) as Record<string, unknown>;
}

describe("sending", () => {
  test("a send keeps a sealed, intact page with step 0, and says when it could not be published", async () => {
    const { app, issue, result } = await sentApp();
    assert.ok(isIntact(keys, { id: issue.id, quoteId: issue.quote_id, manifest: issue.manifest, contentHash: issue.content_hash, html: issue.html, pageHash: issue.page_hash, sealSignature: issue.seal_signature, pageSignature: issue.page_signature, keyId: issue.key_id }));
    assert.ok(chainIsIntact(keys, issue, steps(app, issue.id)));
    assert.equal(result.published, false);
    assert.equal(result.publishError, NO_CACHE);
    assert.equal(getQuote(app, 1).status, "sent");
    assert.match(result.message!.body, /Hello Pat Customer/);
    assert.ok(result.message!.body.includes(result.link));
    assert.ok(!issue.html.includes("pat@example.test"), "the customer's email is not on the public page");
  });

  test("the link's secret is not stored: only its hash is", async () => {
    const { app, issue, guid } = await sentApp();
    const stored = JSON.stringify(app.db.all("SELECT * FROM issues"));
    assert.ok(!stored.includes(guid));
    assert.equal(issue.token_hash, tokenHash(guid));
  });

  test("sending is refused without keys, without a public address, or for an accepted quote", async () => {
    const noKeys = makeApp({ settings: { signingKeyPath: null, linkKeyPath: null } });
    createQuote(noKeys, { customerId: "1", body: "x", price: "1" }, 1);
    await assert.rejects(sendQuote(noKeys, 1, 1), /Sending is not set up on this server: signingKeyPath/);
    const noAddress = makeApp({ keys, settings: { publicBaseUrl: null } });
    createQuote(noAddress, { customerId: "1", body: "x", price: "1" }, 1);
    await assert.rejects(sendQuote(noAddress, 1, 1), /publicBaseUrl/);
    const { app, guid } = await sentApp();
    pageAct(app, guid, { pageHash: issuesOf(app, 1)[0]!.page_hash, fromState: doc(pageState(app, guid)).stateHash, action: "accept" });
    await assert.rejects(sendQuote(app, 1, 1), /accepted, so it is not sent again/);
  });

  test("sending again replaces the earlier page: its state says so and it cannot be accepted", async () => {
    const { app, issue: first, guid: firstGuid, time } = await sentApp();
    time.advanceDays(1);
    updateQuote(app, 1, { customerId: "1", body: "Garden tidy and hedge", price: "350" }, 1);
    assert.ok(changedSinceSent(app, getQuote(app, 1)));
    const second = await sendQuote(app, 1, 1);
    assert.ok(!changedSinceSent(app, getQuote(app, 1)));
    assert.notEqual(second.issue.id, first.id);
    const old = pageState(app, firstGuid);
    assert.equal(doc(old).replaced, true);
    const refused = pageAct(app, firstGuid, { pageHash: first.page_hash, fromState: doc(old).stateHash, action: "accept" });
    assert.equal(refused.status, 409);
    assert.equal(refused.body.error, REPLACED);
    assert.equal(getQuote(app, 1).status, "sent");
  });
});

describe("the page's state and taps in the app", () => {
  test("accept: from the current step only, once, and the chain stays intact", async () => {
    const { app, issue, guid } = await sentApp();
    const start = doc(pageState(app, guid));
    assert.equal(start.seq, 0);
    assert.equal(pageAct(app, guid, { pageHash: issue.page_hash, fromState: "0".repeat(64), action: "accept" }).body.error, STALE);
    assert.equal(pageAct(app, guid, { pageHash: issue.page_hash, fromState: start.stateHash, action: "remove" }).body.error, UNKNOWN_ACTION);
    const wrongPage = pageAct(app, guid, { pageHash: "1".repeat(64), fromState: start.stateHash, action: "accept" });
    assert.equal(wrongPage.status, 404);
    const accepted = pageAct(app, guid, { pageHash: issue.page_hash, fromState: start.stateHash, action: "accept" });
    assert.equal(accepted.status, 200);
    assert.equal(doc(accepted).seq, 1);
    assert.ok(doc(accepted).acceptedAt);
    assert.equal(pageAct(app, guid, { pageHash: issue.page_hash, fromState: doc(accepted).stateHash, action: "accept" }).body.error, ALREADY_ACCEPTED);
    assert.ok(chainIsIntact(keys, issue, steps(app, issue.id)));
    assert.equal(steps(app, issue.id).length, 2);
  });

  test("a chain is intact only when every step follows the one before, in order", async () => {
    const { app, issue, guid } = await sentApp();
    pageAct(app, guid, { pageHash: issue.page_hash, fromState: doc(pageState(app, guid)).stateHash, action: "accept" });
    const chain = steps(app, issue.id);
    assert.ok(chainIsIntact(keys, issue, chain));
    // a step signed by the app but chained to something else: still refused
    const detached = makeStep(keys, issue.id, 1, "f".repeat(64), "accept", chain[1]!.at_utc, { acceptedAt: chain[1]!.at_utc });
    assert.ok(!chainIsIntact(keys, issue, [chain[0]!, detached]));
    assert.ok(!chainIsIntact(keys, issue, [chain[1]!, chain[0]!]));
    const renumbered = makeStep(keys, issue.id, 5, chain[0]!.state_hash, "accept", chain[1]!.at_utc, { acceptedAt: chain[1]!.at_utc });
    assert.ok(!chainIsIntact(keys, issue, [chain[0]!, renumbered]));
    assert.ok(!chainIsIntact(keys, issue, []));
  });

  test("every answer is signed over the document", async () => {
    const { app, guid } = await sentApp();
    const answer = pageState(app, guid);
    const check = SealCheck.fromPemFile(files.publicKey);
    assert.ok(check.verify(`quotes-statedoc-v1|${(await import("../src/edge/seal-check.ts")).sha256(answer.body.state!.document)}`, answer.body.state!.signature));
  });

  test("an unknown or malformed link is not found; an expired one says so", async () => {
    const { app, guid, time } = await sentApp();
    assert.equal(pageState(app, "00000000-0000-0000-0000-000000000000").body.error, NOT_FOUND);
    assert.equal(pageState(app, "nonsense").status, 404);
    time.advanceDays(90);
    const expired = pageState(app, guid);
    assert.equal(expired.status, 410);
    assert.equal(expired.body.error, LINK_EXPIRED);
  });

  test("a page or a step changed in the database is not answered", async () => {
    const { app, guid } = await sentApp();
    app.db.run("UPDATE issues SET html = replace(html, 'Garden', 'Pool')");
    assert.equal(pageState(app, guid).body.error, DAMAGED);
    const other = await sentApp();
    other.app.db.run(`UPDATE issue_steps SET state_json = '{"acceptedAt":"2026-12-17T00:00:00.000Z"}'`);
    assert.equal(pageState(other.app, other.guid).body.error, DAMAGED);
  });
});

describe("publishing and refilling", () => {
  test("a refused or unreachable Edge Cache is recorded on the page, and a refill sends only what the cache lacks", async () => {
    const pushed: string[] = [];
    let held: string[] = [];
    let mode: "ok" | "refuse" | "down" = "down";
    const fake = (async (url: string | URL | Request, init?: RequestInit) => {
      if (mode === "down") throw new TypeError("fetch failed");
      if (String(url).endsWith("/inventory")) return Response.json({ pages: held });
      if (mode === "refuse") return Response.json({ error: "The push was not signed by the app." }, { status: 400 });
      pushed.push(JSON.parse(String(init!.body)).tokenHash);
      return Response.json({ stored: true }, { status: 201 });
    }) as typeof fetch;
    const app = makeApp({ keys, fetcher: fake, settings: { edgeCacheUrl: "http://cache.test" } });
    createQuote(app, { customerId: "1", body: "One", price: "1" }, 1);
    createQuote(app, { customerId: "1", body: "Two", price: "2" }, 1);
    const one = await sendQuote(app, 1, 1);
    assert.equal(one.published, false);
    assert.match(one.publishError!, /could not be reached/);
    mode = "refuse";
    const two = await sendQuote(app, 2, 1);
    assert.match(two.publishError!, /refused the page \(400: The push was not signed by the app\.\)/);
    mode = "ok";
    held = [asPush(pushFor(app, two.issue))!.tokenHash];
    const refill = await refillCache(app);
    assert.deepEqual(refill, { checked: 2, sent: 1, error: null });
    assert.deepEqual(pushed, [asPush(pushFor(app, one.issue))!.tokenHash]);
    assert.ok(issuesOf(app, 1)[0]!.published_utc);
  });

  test("a page changed in the database is never published", async () => {
    const fake = (async () => Response.json({ stored: true }, { status: 201 })) as typeof fetch;
    const app = makeApp({ keys, fetcher: fake, settings: { edgeCacheUrl: "http://cache.test" } });
    createQuote(app, { customerId: "1", body: "One", price: "1" }, 1);
    const sent = await sendQuote(app, 1, 1);
    app.db.run("UPDATE issues SET html = html || ' '");
    assert.deepEqual(await publish(app, sent.issue.id), { ok: false, error: "The kept page no longer matches its seal, so it was not published." });
  });
});

describe("the runner's relay", () => {
  const time = clock();
  const seal = SealCheck.fromPemFile(files.publicKey);

  async function relayWith(answer: (url: string, init?: RequestInit) => Promise<Response> | Response) {
    const { app, issue, guid } = await sentApp(time);
    const store = new PageStore(path.join(temp.dir, `relay-${Math.random()}`), seal, time.now);
    store.put(asPush(pushFor(app, issue))!);
    const relay = new StateRelay(seal, store, "http://app.test", (async (u: string | URL | Request, i?: RequestInit) => answer(String(u), i)) as typeof fetch);
    return { app, issue, guid, store, relay, hash: tokenHash(guid) };
  }

  test("a state the app signed for this page is passed on and kept", async () => {
    let app!: App;
    const r = await relayWith((url) => {
      const guid = url.match(/sealed\/([^/]+)/)![1]!;
      const a = pageState(app, guid);
      return Response.json(a.body, { status: a.status });
    });
    app = r.app;
    const answer = await r.relay.state(r.issue.label, r.guid, r.hash);
    assert.equal(answer.status, 200);
    assert.equal(JSON.parse(answer.document!).seq, 0);
    assert.ok(r.store.getState(r.hash));
  });

  test("the tap goes on with the page hash the runner holds, and a malformed tap never leaves the runner", async () => {
    let forwarded: Record<string, unknown> | null = null;
    let app!: App;
    const r = await relayWith((url, init) => {
      forwarded = JSON.parse(String(init!.body)) as Record<string, unknown>;
      const a = pageAct(app, url.match(/sealed\/([^/]+)/)![1]!, forwarded);
      return Response.json(a.body, { status: a.status });
    });
    app = r.app;
    const from = doc(pageState(app, r.guid)).stateHash as string;
    const answer = await r.relay.act(r.issue.label, r.guid, r.hash, Buffer.from(JSON.stringify({ fromState: from, action: "accept", pageHash: "forged" })));
    assert.equal(answer.status, 200);
    assert.deepEqual(forwarded, { pageHash: r.issue.page_hash, fromState: from, action: "accept" });
    forwarded = null;
    assert.equal((await r.relay.act(r.issue.label, r.guid, r.hash, Buffer.from("{}"))).error, UNREADABLE);
    assert.equal((await r.relay.act(r.issue.label, r.guid, r.hash, Buffer.from("x".repeat(2000)))).error, UNREADABLE);
    assert.equal(forwarded, null);
    assert.equal(readTap(Buffer.from(JSON.stringify({ fromState: from, action: "delete" }))), null);
  });

  test("an answer the app did not sign, or for another page, is not passed on: the last kept state is shown with 503", async () => {
    let app!: App;
    let forge = false;
    const r = await relayWith((url) => {
      const a = pageState(app, url.match(/sealed\/([^/]+)/)![1]!);
      if (forge) {
        const d = JSON.parse(a.body.state!.document);
        d.acceptedAt = "2026-12-17T00:00:00.000Z";
        a.body.state!.document = JSON.stringify(d);
      }
      return Response.json(a.body, { status: a.status });
    });
    app = r.app;
    const good = await r.relay.state(r.issue.label, r.guid, r.hash);
    forge = true;
    const forged = await r.relay.state(r.issue.label, r.guid, r.hash);
    assert.equal(forged.status, 503);
    assert.equal(forged.error, UNAVAILABLE);
    assert.equal(forged.document, good.document);
  });

  test("a state the app signed for another page is not passed on", async () => {
    let app!: App;
    let otherGuid = "";
    const r = await relayWith(() => {
      const a = pageState(app, otherGuid);
      return Response.json(a.body, { status: a.status });
    });
    app = r.app;
    createQuote(app, { customerId: "1", body: "Another job", price: "5" }, 1);
    const other = await sendQuote(app, 2, 1);
    otherGuid = guidOf(app, other.issue);
    const answer = await r.relay.state(r.issue.label, r.guid, r.hash);
    assert.deepEqual(answer, { status: 503, error: UNAVAILABLE, document: null });
    assert.equal(r.store.getState(r.hash), null);
  });

  test("when the app cannot be reached the page gets 503 and nothing new; a wrong label is not found", async () => {
    const r = await relayWith(() => {
      throw new TypeError("fetch failed");
    });
    const answer = await r.relay.state(r.issue.label, r.guid, r.hash);
    assert.deepEqual(answer, { status: 503, error: UNAVAILABLE, document: null });
    assert.equal((await r.relay.state("Q999999", r.guid, r.hash)).status, 404);
  });

  test("an older state from the app does not replace a newer one kept", async () => {
    let app!: App;
    let first: Response | null = null;
    const r = await relayWith(async (url, init) => {
      const guid = url.match(/sealed\/([^/]+)/)![1]!;
      const a = init?.method === "POST" ? pageAct(app, guid, JSON.parse(String(init.body))) : pageState(app, guid);
      const response = Response.json(a.body, { status: a.status });
      if (!first) first = response.clone();
      return response;
    });
    app = r.app;
    const start = await r.relay.state(r.issue.label, r.guid, r.hash);
    const from = JSON.parse(start.document!).stateHash;
    await r.relay.act(r.issue.label, r.guid, r.hash, Buffer.from(JSON.stringify({ fromState: from, action: "accept" })));
    const kept = r.store.getState(r.hash)!;
    assert.equal(JSON.parse(kept.document).seq, 1);
    // the app answers with the old step-0 document again (a stale answer): the step-1 state stays kept and is shown
    const stale = new StateRelay(seal, r.store, "http://app.test", (async () => first!.clone()) as typeof fetch);
    const shown = await stale.state(r.issue.label, r.guid, r.hash);
    assert.equal(JSON.parse(shown.document!).seq, 1);
  });
});
