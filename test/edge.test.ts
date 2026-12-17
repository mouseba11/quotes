// The Edge Cache's and runners' own rules: what a push must carry, pages never replaced, expiry, damage, and that the edge's
// signature texts agree with the app's.
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { after, beforeEach, describe, test } from "node:test";
import { pushFor, sendQuote, issuesOf } from "../src/app/issues.ts";
import { createQuote } from "../src/app/records.ts";
import * as appSeal from "../src/app/seal.ts";
import { readCacheSettings, RunnerSync } from "../src/edge/cache.ts";
import { isLabel, linkName, parseLink, tokenHash } from "../src/edge/link.ts";
import { asPush, DIFFERENT_PAGE, EXPIRED, PageDamagedError, PageStore, type PushedPage } from "../src/edge/page-store.ts";
import { clientAddress, readRunnerSettings } from "../src/edge/runner.ts";
import * as edgeSeal from "../src/edge/seal-check.ts";
import { SealCheck } from "../src/edge/seal-check.ts";
import { clock, makeApp, makeKeys, tempDir } from "./helpers.ts";

describe("the edge", () => {
  const temp = tempDir();
  after(() => temp.remove());
  const { keys, files } = makeKeys(temp.dir);
  const seal = SealCheck.fromPemFile(files.publicKey);
  const time = clock();
  let storeCount = 0;
  let store: PageStore;
  let push: PushedPage;

  async function freshPush(): Promise<PushedPage> {
    const app = makeApp({ keys, now: time.now, settings: { edgeCacheUrl: null } });
    createQuote(app, { customerId: "1", body: "Window cleaning, monthly", price: "80" }, 1);
    await sendQuote(app, 1, 1);
    return asPush(pushFor(app, issuesOf(app, 1)[0]!))!;
  }

  beforeEach(async () => {
    time.set("2026-12-17T01:00:00Z");
    store = new PageStore(path.join(temp.dir, `store${storeCount++}`), seal, time.now);
    push = await freshPush();
  });

  test("the app's and the edge's signature texts and key ids agree", () => {
    assert.equal(seal.keyId, keys.keyId);
    assert.equal(edgeSeal.pageText("ab"), appSeal.pageText("ab"));
    assert.equal(edgeSeal.pushText("a", "b", "c", "d", "e", "f"), appSeal.pushText("a", "b", "c", "d", "e", "f"));
    assert.equal(edgeSeal.stateDocText("{}"), appSeal.stateDocText("{}"));
    const at = new Date("2027-03-17T01:00:00.123Z");
    assert.equal(edgeSeal.expiryText(at), appSeal.expiryText(at));
    assert.ok(seal.verify(appSeal.pageText(push.pageHash), keys.sign(appSeal.pageText(push.pageHash))));
  });

  test("a push from the app is kept, served back exactly, and a second identical push is answered as already held", () => {
    assert.deepEqual(store.put(push), { outcome: "stored" });
    assert.deepEqual(store.put(push), { outcome: "already" });
    const found = store.get(push.tokenHash)!;
    assert.equal(found.html.toString("utf8"), push.html);
    assert.deepEqual(store.tokenHashes(), [push.tokenHash]);
    assert.deepEqual(store.pushFor(push.tokenHash), push);
  });

  for (const [what, change, reason] of [
    ["a changed page", (p: PushedPage) => ({ ...p, html: p.html.replace("Window", "Door") }), "The page does not match its seal."],
    ["a changed label", (p: PushedPage) => ({ ...p, label: "Q999999" }), "The push was not signed by the app."],
    ["a changed policy", (p: PushedPage) => ({ ...p, policy: p.policy + "; script-src *" }), "The push was not signed by the app."],
    ["a later expiry", (p: PushedPage) => ({ ...p, expiresUtc: "2099-01-01T00:00:00Z" }), "The push was not signed by the app."],
    ["another key", (p: PushedPage) => ({ ...p, keyId: "0000000000000000" }), "The page was signed with a key this server does not hold."],
    ["no expiry", (p: PushedPage) => ({ ...p, expiresUtc: "" }), "The push came without the date its link stops working."],
    ["an expiry not to the second", (p: PushedPage) => ({ ...p, expiresUtc: p.expiresUtc.replace("Z", ".000Z") }), "The push came without the date its link stops working."],
    ["a bad label", (p: PushedPage) => ({ ...p, label: "../etc" }), "The label is not a document number."],
    ["a bad hash", (p: PushedPage) => ({ ...p, tokenHash: "../../x" }), "The link hash is not a SHA-256 hash."],
    ["no policy", (p: PushedPage) => ({ ...p, policy: " " }), "The page came without its security policy."],
  ] as const) {
    test(`a push with ${what} is refused and nothing is written`, () => {
      assert.deepEqual(store.put(change(push)), { outcome: "refused", reason });
      assert.deepEqual(store.tokenHashes(), []);
    });
  }

  test("a different page for a link already held is refused: pages are never replaced", async () => {
    store.put(push);
    const other = { ...push, html: push.html.replace("Window", "Gutter") };
    other.pageHash = edgeSeal.sha256(other.html);
    other.pageSignature = keys.sign(appSeal.pageText(other.pageHash));
    other.pushSignature = keys.sign(appSeal.pushText(other.tokenHash, other.label, other.pageHash, edgeSeal.sha256(other.policy), other.keyId, other.expiresUtc));
    assert.deepEqual(store.put(other), { outcome: "refused", reason: DIFFERENT_PAGE });
    assert.equal(store.get(push.tokenHash)!.html.toString("utf8"), push.html);
  });

  test("a page changed on disk is never served or passed on, and the same push puts it back", () => {
    store.put(push);
    const file = path.join(store.root, push.tokenHash.slice(0, 2), `${push.tokenHash}.html`);
    writeFileSync(file, readFileSync(file, "utf8").replace("Window", "Fence"));
    assert.throws(() => store.get(push.tokenHash), PageDamagedError);
    assert.equal(store.pushFor(push.tokenHash), null);
    assert.deepEqual(store.put(push), { outcome: "stored" });
    assert.equal(store.get(push.tokenHash)!.html.toString("utf8"), push.html);
  });

  test("after its expiry a page is not served, listed or kept, and a sweep deletes it with its state", () => {
    store.put(push);
    store.putState(push.tokenHash, { document: "{}", signature: "x" });
    time.advanceDays(90);
    assert.equal(store.get(push.tokenHash), null);
    assert.deepEqual(store.put(push), { outcome: "refused", reason: EXPIRED });
    assert.equal(store.sweep(), 1);
    assert.deepEqual(store.tokenHashes(), []);
    assert.deepEqual(readdirSync(path.join(store.root, push.tokenHash.slice(0, 2))), []);
  });

  test("one second before its expiry a page still works", () => {
    store.put(push);
    time.set(new Date(new Date(push.expiresUtc).getTime() - 1000));
    assert.ok(store.get(push.tokenHash));
    assert.equal(store.sweep(), 0);
  });

  test("links: one spelling, the label and the guid", () => {
    const guid = "6f1c2a3b-4d5e-4f60-8a7b-9c0d1e2f3a4b";
    assert.deepEqual(parseLink(linkName("Q000001", guid)), { label: "Q000001", guid });
    assert.equal(parseLink(linkName("Q000001", guid.toUpperCase())), null);
    assert.equal(parseLink(`Q000001-${guid}.htm`), null);
    assert.equal(parseLink(`-${guid}.html`), null);
    assert.equal(parseLink(`Q000001${guid}.html`), null);
    assert.deepEqual(parseLink(`INV-2-${guid}.state`, ".state"), { label: "INV-2", guid });
    assert.equal(tokenHash(guid).length, 64);
    assert.ok(isLabel("A"));
    assert.ok(!isLabel("A-"));
    assert.ok(!isLabel("a".repeat(33)));
  });

  test("a runner refuses to start with settings missing or wrong", () => {
    const good = { publicPort: 1, pushPort: 2, storePath: "x", publicKeyPath: "k", pushAllowedAddresses: ["10.0.0.1"] };
    assert.equal(readRunnerSettings(good).appUrl, null);
    assert.throws(() => readRunnerSettings({ ...good, pushAllowedAddresses: [] }), /pushAllowedAddresses must name at least one address/);
    assert.throws(() => readRunnerSettings({ ...good, storePath: "" }), /storePath is required/);
    assert.throws(() => readRunnerSettings({ ...good, pushPort: 1 }), /must differ/);
    assert.throws(() => readRunnerSettings({ ...good, appUrl: "ftp://x" }), /not an http or https address/);
    assert.throws(() => readRunnerSettings({ ...good, clientAddressHeader: "CF-Connecting-IP" }), /go together/);
    assert.throws(() => readCacheSettings({ port: 1, storePath: "s", publicKeyPath: "k", appAddresses: ["1.2.3.4"], runners: [{ name: "a", url: "http://x" }, { name: "A", url: "http://y" }] }), /given twice/);
  });

  test("behind a tunnel the customer's address comes from the header, only from the tunnel's own address", () => {
    const s = readRunnerSettings({ publicPort: 1, pushPort: 2, storePath: "x", publicKeyPath: "k", pushAllowedAddresses: ["10.0.0.1"], clientAddressHeader: "CF-Connecting-IP", clientAddressFrom: ["127.0.0.1"] });
    assert.equal(clientAddress(s, "127.0.0.1", "203.0.113.9"), "203.0.113.9");
    assert.equal(clientAddress(s, "127.0.0.1", undefined), null);
    assert.equal(clientAddress(s, "127.0.0.1", "1"), null);
    assert.equal(clientAddress(s, "127.0.0.1", ["1.1.1.1", "2.2.2.2"]), null);
    assert.equal(clientAddress(s, "198.51.100.4", "203.0.113.9"), "198.51.100.4");
  });

  test("the runner sync sends only what a runner lacks, and notes a runner it cannot reach", async () => {
    store.put(push);
    const pushed: string[] = [];
    const fake = (async (url: string | URL | Request, init?: RequestInit) => {
      const u = String(url);
      if (u.startsWith("http://down")) throw new TypeError("fetch failed");
      if (u.endsWith("/inventory")) return Response.json({ pages: [] });
      pushed.push(JSON.parse(String(init!.body)).tokenHash);
      return Response.json({ stored: true }, { status: 201 });
    }) as typeof fetch;
    const sync = new RunnerSync(store, [{ name: "up", url: "http://up" }, { name: "down", url: "http://down" }], fake, time.now);
    const status = await sync.runOnce();
    assert.deepEqual(pushed, [push.tokenHash]);
    assert.equal(status[0]!.missing, 0);
    assert.equal(status[0]!.held, 1);
    assert.match(status[1]!.lastError!, /could not be reached/);
  });

  test("a runner that already holds every page is sent nothing", async () => {
    store.put(push);
    const posts: string[] = [];
    const fake = (async (url: string | URL | Request, init?: RequestInit) => {
      if (String(url).endsWith("/inventory")) return Response.json({ pages: [push.tokenHash] });
      posts.push(String(init?.body));
      return Response.json({ stored: false });
    }) as typeof fetch;
    const status = await new RunnerSync(store, [{ name: "r", url: "http://r" }], fake, time.now).runOnce();
    assert.deepEqual(posts, []);
    assert.equal(status[0]!.sent, 0);
    assert.equal(status[0]!.missing, 0);
  });

  test("a runner that answers 404 is told what to check", async () => {
    store.put(push);
    const fake = (async () => new Response("no", { status: 404 })) as typeof fetch;
    const status = await new RunnerSync(store, [{ name: "r", url: "http://r" }], fake, time.now).runOnce();
    assert.match(status[0]!.lastError!, /pushAllowedAddresses must name the Edge Cache/);
  });

  test("a store folder that is not a store is read as empty, not as pages", () => {
    const dir = path.join(temp.dir, "odd");
    mkdirSync(path.join(dir, "ab"), { recursive: true });
    writeFileSync(path.join(dir, "ab", "not-a-hash.json"), "{}");
    assert.deepEqual(new PageStore(dir, seal, time.now).tokenHashes(), []);
  });
});
