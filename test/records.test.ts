// Quotes, customers, invoices, purchase orders, money, numbering, settings, message templates and sign-in.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { addUser, passwordMatches, sameOrigin, signIn, userFor, SIGN_IN_FAILED, cookieValue } from "../src/app/auth.ts";
import { Refused, addDays, compose, formatMoney, getBusiness, localDate, nextNumber, parseMoney, saveBusiness, readAppSettings } from "../src/app/core.ts";
import {
  createInvoice, createPurchaseOrder, deleteDraftInvoice, getInvoice, getPurchaseOrder, invoiceFromQuote, isOverdue, issueInvoice, issuePurchaseOrder,
  markInvoicePaid, updateInvoice, updatePurchaseOrder, ISSUED_CANNOT_CHANGE,
} from "../src/app/documents.ts";
import { renderPdf } from "../src/app/pdf.ts";
import { safeNext } from "../src/app/server.ts";
import { copyQuote, createQuote, getQuote, listQuotes, saveParty, updateQuote, ACCEPTED_CANNOT_CHANGE } from "../src/app/records.ts";
import { clock, makeApp } from "./helpers.ts";

describe("money and dates", () => {
  test("amounts are read into cents and refused when they are not amounts", () => {
    assert.equal(parseMoney("1250"), 125000);
    assert.equal(parseMoney("1,250.5"), 125050);
    assert.equal(parseMoney(" $1 250.05 "), 125005);
    assert.equal(parseMoney("€0.99"), 99);
    assert.equal(parseMoney("0"), 0);
    for (const bad of ["", "-5", "1.234", "abc", "1.2.3", "12e3"]) assert.throws(() => parseMoney(bad), Refused, bad);
    assert.equal(formatMoney(123456789, "$"), "$1,234,567.89");
    assert.equal(formatMoney(5, "£"), "£0.05");
  });

  test("dates are where the business is", () => {
    const late = new Date("2026-12-17T23:30:00Z");
    assert.equal(localDate(late, "UTC"), "2026-12-17");
    assert.equal(localDate(late, "Pacific/Auckland"), "2026-12-18");
    assert.equal(localDate(late, "America/New_York"), "2026-12-17");
    assert.equal(addDays("2026-12-25", 14), "2027-01-08");
  });
});

describe("business settings and numbering", () => {
  test("settings are checked before anything is saved", () => {
    const app = makeApp();
    assert.deepEqual(saveBusiness(app.db, { name: "" }), ["The business name is required: it is printed on every document."]);
    assert.match(saveBusiness(app.db, { timeZone: "Mars/Olympus" }).join(), /is not a time zone/);
    assert.match(saveBusiness(app.db, { invoicePrefix: "Q" }).join(), /different number prefixes/);
    assert.match(saveBusiness(app.db, { quotePrefix: "9Q" }).join(), /beginning with a letter/);
    assert.match(saveBusiness(app.db, { paymentTermsDays: "-1" }).join(), /whole number of days/);
    assert.equal(getBusiness(app.db).name, "Acme Services");
    assert.deepEqual(saveBusiness(app.db, { name: "Acme Two", paymentTermsDays: "30" }), []);
    assert.equal(getBusiness(app.db).paymentTermsDays, 30);
  });

  test("numbers count up per kind and never repeat, even after a prefix changes back", () => {
    const app = makeApp();
    assert.equal(nextNumber(app, "quote"), "Q000001");
    assert.equal(nextNumber(app, "quote"), "Q000002");
    assert.equal(nextNumber(app, "invoice"), "INV000001");
    createQuote(app, { customerId: "1", body: "x", price: "1" }, 1); // Q000003
    saveBusiness(app.db, { quotePrefix: "E" });
    assert.equal(nextNumber(app, "quote"), "E000004");
    saveBusiness(app.db, { quotePrefix: "Q" });
    app.db.run("UPDATE counters SET next = 3 WHERE name = 'quote'");
    assert.equal(nextNumber(app, "quote"), "Q000004", "Q000003 is taken, so it is skipped");
  });

  test("app settings refuse what is missing or wrong", () => {
    assert.throws(() => readAppSettings({ port: 1 }), /databasePath is required/);
    assert.throws(() => readAppSettings({ port: 1, databasePath: "x", signingKeyPath: "a" }), /go together/);
    assert.throws(() => readAppSettings({ port: 1, databasePath: "x", publicBaseUrl: "quote.example.test" }), /not an http or https address/);
    assert.equal(readAppSettings({ port: 1, databasePath: "x", publicBaseUrl: "https://q.example.test/" }).publicBaseUrl, "https://q.example.test");
  });
});

describe("customers and quotes", () => {
  test("a customer needs a name, and an email must look like one", () => {
    const app = makeApp();
    assert.throws(() => saveParty(app, "customer", null, { name: " " }, 1), /A name is required/);
    assert.throws(() => saveParty(app, "customer", null, { name: "Lee", email: "lee" }, 1), /is not an email address/);
    assert.equal(saveParty(app, "customer", null, { name: "Lee", email: "lee@example.test" }, 1), 2);
  });

  test("a quote needs a customer, text and a price; an accepted one cannot change; a copy is a new draft", () => {
    const app = makeApp();
    assert.throws(() => createQuote(app, { customerId: "", body: "x", price: "1" }, 1), /Choose the customer/);
    assert.throws(() => createQuote(app, { customerId: "99", body: "x", price: "1" }, 1), /no such customer/);
    assert.throws(() => createQuote(app, { customerId: "1", body: "  ", price: "1" }, 1), /needs its text/);
    assert.throws(() => createQuote(app, { customerId: "1", body: "x", price: "" }, 1), /must be an amount/);
    const id = createQuote(app, { customerId: "1", body: "Line one\r\nLine two", price: "10" }, 1);
    assert.equal(getQuote(app, id).body, "Line one\nLine two");
    app.db.run("UPDATE quotes SET status = 'accepted'");
    assert.throws(() => updateQuote(app, id, { customerId: "1", body: "y", price: "1" }, 1), new RegExp(ACCEPTED_CANNOT_CHANGE.slice(0, 20)));
    const copy = copyQuote(app, id, 1);
    assert.equal(getQuote(app, copy).status, "draft");
    assert.equal(getQuote(app, copy).price_cents, 1000);
    assert.notEqual(getQuote(app, copy).number, getQuote(app, id).number);
    assert.deepEqual(listQuotes(app, { status: "draft" }).map((q) => q.id), [copy]);
    assert.deepEqual(listQuotes(app, { search: "line two" }).map((q) => q.id).sort(), [id, copy].sort());
  });
});

describe("invoices", () => {
  test("a draft from a quote is numbered and dated only when issued, then fixed, then paid", () => {
    const time = clock("2026-12-17T23:30:00Z");
    const app = makeApp({ now: time.now });
    saveBusiness(app.db, { timeZone: "Pacific/Auckland", paymentTermsDays: "14" });
    const quote = createQuote(app, { customerId: "1", body: "Service", price: "99.95" }, 1);
    const id = invoiceFromQuote(app, quote, 1);
    const draft = getInvoice(app, id);
    assert.equal(draft.number, null);
    assert.equal(draft.amount_cents, 9995);
    assert.equal(draft.quote_number, "Q000001");
    updateInvoice(app, id, { body: "Service, as quoted", amount: "100" }, 1);
    assert.throws(() => markInvoicePaid(app, id, 1), /Issue the invoice before/);
    assert.equal(issueInvoice(app, id, 1), "INV000001");
    const issued = getInvoice(app, id);
    assert.equal(issued.issued_date, "2026-12-18", "the business's date, not UTC's");
    assert.equal(issued.due_date, "2027-01-01");
    assert.throws(() => updateInvoice(app, id, { body: "x", amount: "1" }, 1), new RegExp(ISSUED_CANNOT_CHANGE));
    assert.throws(() => issueInvoice(app, id, 1), /already been issued/);
    assert.throws(() => deleteDraftInvoice(app, id, 1), /Only a draft can be deleted/);
    assert.equal(isOverdue(app, issued), false);
    time.advanceDays(15);
    assert.equal(isOverdue(app, issued), true);
    markInvoicePaid(app, id, 1);
    assert.equal(isOverdue(app, getInvoice(app, id)), false);
  });

  test("an invoice is not issued until the business says how to be paid", () => {
    const app = makeApp();
    saveBusiness(app.db, { paymentDetails: "" });
    const id = createInvoice(app, { customerId: "1", body: "Call-out", amount: "60" }, 1);
    assert.throws(() => issueInvoice(app, id, 1), /payment details/);
    assert.equal(getInvoice(app, id).number, null);
  });

  test("a deleted draft leaves no gap in the numbers", () => {
    const app = makeApp();
    const first = createInvoice(app, { customerId: "1", body: "a", amount: "1" }, 1);
    deleteDraftInvoice(app, first, 1);
    const second = createInvoice(app, { customerId: "1", body: "b", amount: "1" }, 1);
    assert.equal(issueInvoice(app, second, 1), "INV000001");
  });
});

describe("purchase orders", () => {
  test("a purchase order is to a supplier, optionally for a quote, and fixed once issued", () => {
    const app = makeApp();
    const quote = createQuote(app, { customerId: "1", body: "Job", price: "500" }, 1);
    assert.throws(() => createPurchaseOrder(app, { supplierId: "", body: "x", amount: "1" }, 1), /Choose the supplier/);
    assert.throws(() => createPurchaseOrder(app, { supplierId: "1", body: "x", amount: "1", quoteId: "77" }, 1), /no such quote/);
    const id = createPurchaseOrder(app, { supplierId: "1", body: "20 widgets", amount: "120", quoteId: String(quote) }, 1);
    updatePurchaseOrder(app, id, { supplierId: "1", body: "25 widgets", amount: "150", quoteId: "" }, 1);
    assert.equal(getPurchaseOrder(app, id).quote_id, null);
    assert.equal(issuePurchaseOrder(app, id, 1), "PO000001");
    assert.throws(() => updatePurchaseOrder(app, id, { supplierId: "1", body: "x", amount: "1" }, 1), new RegExp(ISSUED_CANNOT_CHANGE));
  });
});

describe("PDFs", () => {
  test("each kind renders, a draft included", async () => {
    const app = makeApp();
    for (const title of ["Quote", "Invoice", "Purchase order"] as const) {
      const pdf = await renderPdf(getBusiness(app.db), {
        title, number: title === "Quote" ? "Q000001" : null, facts: [["Date", "17 Dec 2026"]], toLabel: "To",
        to: { name: "Pat", address: "2 Low Road", email: "", phone: "" }, body: "Line\n".repeat(120), amountCents: 12345, amountLabel: "Total",
        footer: "Pay by transfer", draft: title !== "Quote", stamp: "Q000001 · ABCD EF01",
      });
      assert.equal(pdf.subarray(0, 5).toString(), "%PDF-");
      assert.ok(pdf.length > 1000);
    }
  });
});

describe("message templates", () => {
  test("tokens are filled; a missing token, an empty or switched-off template makes no message", () => {
    const app = makeApp();
    const values = { SupplierName: "Parts Ltd", PurchaseOrderNumber: "PO000001", BusinessName: "Acme" };
    assert.equal(compose(app.db, "PurchaseOrderIssued", values).subject, "Purchase order PO000001 from Acme");
    assert.throws(() => compose(app.db, "PurchaseOrderIssued", { SupplierName: "x", BusinessName: "y" }), /uses \{\{PurchaseOrderNumber\}\}/);
    app.db.run("UPDATE templates SET active = 0 WHERE name = 'PurchaseOrderIssued'");
    assert.throws(() => compose(app.db, "PurchaseOrderIssued", values), /missing or switched off/);
    assert.throws(() => compose(app.db, "Nope", values), /missing or switched off/);
  });
});

describe("sign-in", () => {
  test("a session for the right password only, the same refusal otherwise, and switched-off accounts are refused", () => {
    const time = clock();
    const app = makeApp({ now: time.now });
    assert.throws(() => signIn(app, "staff@acme.test", "wrong password!!"), new RegExp(SIGN_IN_FAILED));
    assert.throws(() => signIn(app, "nobody@acme.test", "correct horse battery"), new RegExp(SIGN_IN_FAILED));
    const token = signIn(app, "STAFF@acme.test", "correct horse battery");
    assert.equal(userFor(app, token)?.email, "staff@acme.test");
    assert.ok(!JSON.stringify(app.db.all("SELECT * FROM sessions")).includes(token), "only the token's hash is kept");
    time.advanceDays(1);
    assert.equal(userFor(app, token), null, "sessions expire");
    const again = signIn(app, "staff@acme.test", "correct horse battery");
    app.db.run("UPDATE users SET active = 0");
    assert.equal(userFor(app, again), null);
    assert.throws(() => signIn(app, "staff@acme.test", "correct horse battery"), new RegExp(SIGN_IN_FAILED));
  });

  test("accounts: a real email, a long password, no duplicates; hashes check", () => {
    const app = makeApp();
    assert.throws(() => addUser(app, "x", "X", "long enough password"), /not an email address/);
    assert.throws(() => addUser(app, "a@b.test", "A", "short"), /at least 12/);
    assert.throws(() => addUser(app, "staff@acme.test", "Dup", "long enough password"), /already an account/);
    const row = app.db.get<{ password_hash: string }>("SELECT password_hash FROM users")!;
    assert.ok(passwordMatches("correct horse battery", row.password_hash));
    assert.ok(!passwordMatches("correct horse batterY", row.password_hash));
  });

  test("after sign-in only a path on this site is followed", () => {
    assert.equal(safeNext("/quotes/1?x=2"), "/quotes/1?x=2");
    for (const bad of ["//evil.test", "/\\evil.test", "https://evil.test", "", undefined, "/ x", "quotes"]) assert.equal(safeNext(bad), "/", String(bad));
  });

  test("a post must come from the app's own pages", () => {
    assert.ok(sameOrigin({ host: "app.test:5200", origin: "http://app.test:5200" }));
    assert.ok(sameOrigin({ host: "app.test", referer: "https://app.test/quotes/1" }));
    assert.ok(!sameOrigin({ host: "app.test", origin: "https://evil.test" }));
    assert.ok(!sameOrigin({ host: "app.test" }));
    assert.ok(!sameOrigin({ host: "app.test", origin: "null" }));
    assert.equal(cookieValue("a=1; quotes_session=abc=; b=2"), "abc=");
  });
});
