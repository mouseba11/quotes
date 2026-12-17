// Every staff page opens after sign-in, escapes what people typed, and carries the staff security headers.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { post, signInCookie, startStack, tempDir, type Stack } from "./helpers.ts";

describe("staff pages", () => {
  const temp = tempDir();
  let stack: Stack;
  let cookie: string;

  before(async () => {
    stack = await startStack(temp.dir);
    cookie = await signInCookie(stack.baseUrl);
    await post(stack.baseUrl, cookie, "/customers", { name: "<script>alert(1)</script>", email: "x@example.test" });
    await post(stack.baseUrl, cookie, "/quotes", { customerId: "2", body: "<b>bold</b> & more", price: "10" });
    await post(stack.baseUrl, cookie, "/quotes/1/send");
    await post(stack.baseUrl, cookie, "/quotes/1/invoice");
    await post(stack.baseUrl, cookie, "/purchase-orders", { supplierId: "1", quoteId: "1", body: "Parts", amount: "5" });
  });
  after(async () => {
    await stack.close();
    temp.remove();
  });

  const pages = [
    "/quotes", "/quotes?status=sent&q=bold", "/quotes/new", "/quotes/1", "/quotes/1/pdf",
    "/customers", "/customers/new", "/customers/2", "/suppliers", "/suppliers/new", "/suppliers/1",
    "/invoices", "/invoices/new", "/invoices/1", "/invoices/1/pdf",
    "/purchase-orders", "/purchase-orders/new", "/purchase-orders/1", "/purchase-orders/1/pdf",
    "/edge", "/settings",
  ];
  for (const page of pages) {
    test(`${page} opens`, async () => {
      const response = await fetch(`${stack.baseUrl}${page}`, { headers: { Cookie: cookie } });
      assert.equal(response.status, 200, page);
      if (response.headers.get("content-type")?.startsWith("text/html")) {
        assert.match(response.headers.get("content-security-policy") ?? "", /default-src 'self'/);
        const body = await response.text();
        assert.ok(!body.includes("<script>alert(1)</script>"), "typed text is escaped");
        assert.ok(!body.includes("<b>bold</b>"), "typed text is escaped");
      }
    });
  }

  test("the sent page and its record open", async () => {
    const id = stack.app.db.get<{ id: string }>("SELECT id FROM issues")!.id;
    const record = await fetch(`${stack.baseUrl}/issues/${id}`, { headers: { Cookie: cookie } });
    assert.equal(record.status, 200);
    const sent = await fetch(`${stack.baseUrl}/issues/${id}/page`, { headers: { Cookie: cookie } });
    assert.equal(sent.status, 200);
    assert.ok(!(sent.headers.get("content-security-policy") ?? "").includes("script-src"), "the page's script does not run here");
  });

  test("a page that does not exist, and a record that does not exist, say so", async () => {
    assert.equal((await fetch(`${stack.baseUrl}/nowhere`, { headers: { Cookie: cookie } })).status, 404);
    assert.equal((await fetch(`${stack.baseUrl}/quotes/999`, { headers: { Cookie: cookie } })).status, 404);
    assert.equal((await fetch(`${stack.baseUrl}/quotes/abc`, { headers: { Cookie: cookie } })).status, 404);
  });

  test("settings and templates save, and a bad setting is refused with the reason", async () => {
    const ok = await post(stack.baseUrl, cookie, "/settings", { name: "Acme Services", timeZone: "UTC", quotePrefix: "Q", invoicePrefix: "INV", purchaseOrderPrefix: "PO", paymentTermsDays: "7", currencySymbol: "€" });
    assert.match(decodeURIComponent(ok.headers.get("location")!), /Settings saved/);
    const bad = await post(stack.baseUrl, cookie, "/settings", { name: "Acme", timeZone: "Nowhere/Here" });
    assert.match(decodeURIComponent(bad.headers.get("location")!), /is not a time zone/);
    const template = await post(stack.baseUrl, cookie, "/settings/templates/QuoteSent", { subject: "Quote {{QuoteNumber}}", body: "{{QuoteLink}}" });
    assert.match(decodeURIComponent(template.headers.get("location")!), /Template QuoteSent saved/);
  });
});
