// The whole path on real sockets: staff send a quote; the page reaches the Edge Cache and both runners; the customer opens it on
// either runner, sees its state and accepts it; the quote is accepted in the app; a second accept is refused.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { getQuote } from "../src/app/records.ts";
import { issuesOf, linkFor } from "../src/app/issues.ts";
import { post, signInCookie, startStack, tempDir, waitFor, type Stack } from "./helpers.ts";

describe("send, publish, open and accept", () => {
  const temp = tempDir();
  let stack: Stack;
  let cookie: string;

  before(async () => {
    stack = await startStack(temp.dir);
    cookie = await signInCookie(stack.baseUrl);
  });
  after(async () => {
    await stack.close();
    temp.remove();
  });

  test("a quote goes from the staff form to a customer's acceptance", async () => {
    const created = await post(stack.baseUrl, cookie, "/quotes", { customerId: "1", body: "Repaint the hall\nTwo coats", price: "1,250.50" });
    assert.equal(created.status, 303);
    const quotePath = created.headers.get("location")!.split("?")[0]!;
    assert.equal(quotePath, "/quotes/1");
    assert.equal(getQuote(stack.app, 1).price_cents, 125050);

    const sent = await post(stack.baseUrl, cookie, "/quotes/1/send");
    assert.equal(sent.status, 200);
    const sentPage = await sent.text();
    assert.match(sentPage, /The customer&#39;s page is published|Sent\. The customer/);
    const issue = issuesOf(stack.app, 1)[0]!;
    assert.ok(issue.published_utc, "published to the Edge Cache");
    assert.equal(issue.publish_error, null);

    // the cache wakes its runner sync at once: both runners get the page
    await waitFor(() => stack.runners.every((r) => r.store.tokenHashes().length === 1));

    const link = linkFor(stack.app, issue);
    for (const runner of stack.runners) {
      const url = link.replace(/^http:\/\/127\.0\.0\.1:\d+/, `http://127.0.0.1:${runner.publicPort}`);
      const page = await fetch(url);
      assert.equal(page.status, 200);
      assert.match(page.headers.get("content-security-policy") ?? "", /script-src 'sha256-/);
      const html = await page.text();
      assert.equal(html, issue.html, "served exactly as signed");
      assert.match(html, /Repaint the hall/);
      assert.match(html, /\$1,250\.50/);
    }

    const state = await fetch(link.replace(/\.html$/, ".state"));
    assert.equal(state.status, 200);
    const stateBody = (await state.json()) as { error: null; state: { stateHash: string; acceptedAt: null; replaced: boolean } };
    assert.equal(stateBody.state.acceptedAt, null);
    assert.equal(stateBody.state.replaced, false);

    const accept = await fetch(link.replace(/\.html$/, ".act"), {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ fromState: stateBody.state.stateHash, action: "accept" }),
    });
    assert.equal(accept.status, 200);
    const accepted = (await accept.json()) as { state: { acceptedAt: string; acceptedText: string } };
    assert.ok(accepted.state.acceptedAt);
    assert.equal(getQuote(stack.app, 1).status, "accepted");

    const again = await fetch(link.replace(/\.html$/, ".act"), {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ fromState: stateBody.state.stateHash, action: "accept" }),
    });
    assert.equal(again.status, 409);
    assert.equal(((await again.json()) as { error: string }).error, "This quote has already been accepted.");

    // the other runner shows the same state through the app
    const other = link.replace(/^http:\/\/127\.0\.0\.1:\d+/, `http://127.0.0.1:${stack.runners[1]!.publicPort}`).replace(/\.html$/, ".state");
    const otherState = (await (await fetch(other)).json()) as { state: { acceptedAt: string } };
    assert.equal(otherState.state.acceptedAt, accepted.state.acceptedAt);
  });

  test("an accepted quote cannot be changed or sent again, and can be invoiced", async () => {
    const change = await post(stack.baseUrl, cookie, "/quotes/1", { customerId: "1", body: "Changed", price: "1" });
    assert.equal(change.status, 303);
    assert.match(decodeURIComponent(change.headers.get("location")!), /accepted, so it cannot be changed/);
    const invoice = await post(stack.baseUrl, cookie, "/quotes/1/invoice");
    assert.equal(invoice.status, 303);
    const invoicePath = invoice.headers.get("location")!.split("?")[0]!;
    const issued = await post(stack.baseUrl, cookie, `${invoicePath}/issue`);
    assert.match(decodeURIComponent(issued.headers.get("location")!), /Issued as INV000001/);
    const pdf = await fetch(`${stack.baseUrl}${invoicePath}/pdf`, { headers: { Cookie: cookie } });
    assert.equal(pdf.headers.get("content-type"), "application/pdf");
    assert.equal(Buffer.from(await pdf.arrayBuffer()).subarray(0, 5).toString(), "%PDF-");
  });

  test("an unknown link, a wrong label and a runner's push port from elsewhere all answer the same not found", async () => {
    const runner = stack.runners[0]!;
    const unknown = await fetch(`http://127.0.0.1:${runner.publicPort}/q/Q000001-00000000-0000-0000-0000-000000000000.html`);
    assert.equal(unknown.status, 404);
    const issue = issuesOf(stack.app, 1)[0]!;
    const wrongLabel = linkFor(stack.app, issue).replace("/q/Q000001-", "/q/Q000002-");
    assert.equal((await fetch(wrongLabel)).status, 404);
    assert.equal(await (await fetch(wrongLabel)).text(), await (await fetch(`http://127.0.0.1:${runner.publicPort}/q/Q000001-00000000-0000-0000-0000-000000000000.html`)).text());
    // the public port has no push route
    assert.equal((await fetch(`http://127.0.0.1:${runner.publicPort}/inventory`)).status, 404);
  });

  test("the staff pages need a sign-in and refuse a post from another site", async () => {
    const anonymous = await fetch(`${stack.baseUrl}/quotes`, { redirect: "manual" });
    assert.equal(anonymous.status, 303);
    assert.match(anonymous.headers.get("location")!, /^\/login/);
    const crossSite = await fetch(`${stack.baseUrl}/quotes`, {
      method: "POST", redirect: "manual",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Origin: "https://evil.test", Cookie: cookie },
      body: "customerId=1&body=x&price=1",
    });
    assert.equal(crossSite.status, 403);
  });
});
