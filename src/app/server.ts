// The app: staff pages behind sign-in, the PDFs, and the two endpoints the runners use for a customer's page (its state and taps).
import { HttpError, RateLimit, Router, html, json, listen, readForm, readJson, redirect, text, type Context } from "../http.ts";
import { COOKIE, clearCookie, cookieValue, sameOrigin, sessionCookie, setPassword, signIn, signOut, userFor, localUser, passwordMatches, type User } from "./auth.ts";
import {
  App, BUSINESS_DEFAULTS, Refused, compose, formatMoney, getBusiness, localDate, saveBusiness, showDate, showTime, type Template,
} from "./core.ts";
import {
  createInvoice, createPurchaseOrder, deleteDraftInvoice, deleteDraftPurchaseOrder, getInvoice, getPurchaseOrder, invoiceFromQuote, invoicesOfQuote,
  isOverdue, issueInvoice, issuePurchaseOrder, listInvoices, listPurchaseOrders, markInvoicePaid, purchaseOrdersOfQuote, updateInvoice,
  updatePurchaseOrder, type InvoiceRow, type PurchaseOrderRow,
} from "./documents.ts";
import { esc } from "./html.ts";
import { getIssue, isExpired, issuesOf, linkFor, pageAct, pageState, publish, refillCache, sendQuote, steps, type Issue } from "./issues.ts";
import { dateFact, renderPdf } from "./pdf.ts";
import {
  changedSinceSent, copyQuote, createQuote, getParty, getQuote, listParties, listQuotes, saveParty, updateQuote, type PartyKind, type QuoteRow,
} from "./records.ts";
import { expiresAt, LINK_DAYS, stamp } from "./seal.ts";
import { CSS, STAFF_POLICY, badge, button, field, layout, noticeFrom, select, table, withNotice, type PageOptions } from "./views.ts";

type Staff = Context & { user: User };

const STAFF_HEADERS = { "Content-Security-Policy": STAFF_POLICY, "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff", "Referrer-Policy": "same-origin" };

function page(ctx: Context, options: PageOptions, body: string, status = 200): void {
  html(ctx.res, status, layout({ notice: noticeFrom(ctx.url), ...options }, body), STAFF_HEADERS);
}

function id(ctx: Context, name = "id"): number {
  const value = Number(ctx.params[name]);
  if (!Number.isInteger(value) || value <= 0) throw new Refused("Not found.", 404);
  return value;
}

function money(app: App, cents: number): string {
  return formatMoney(cents, getBusiness(app.db).currencySymbol);
}

function amountInput(cents: number | undefined): string {
  return cents === undefined ? "" : (cents / 100).toFixed(2);
}

/** Where to go after signing in: a path on this site only ("/\\evil" and "//evil" are other sites to a browser). */
export function safeNext(next: string | undefined): string {
  return next && /^\/(?![\/\\])[^\s]*$/.test(next) ? next : "/";
}

export function buildRouter(app: App): Router {
  const signInLimit = new RateLimit(10);
  const router = new Router();

  // Every staff route needs a signed-in person, and every staff post must come from the app's own pages.
  // In dev mode (this computer only, see AppSettings.devMode) there is no sign-in: every page is used as the local account.
  const currentUser = (ctx: Context): User | null => (app.settings.devMode ? localUser(app) : userFor(app, cookieValue(ctx.req.headers.cookie)));

  const staff = (handler: (ctx: Staff) => Promise<void> | void) => async (ctx: Context) => {
    const user = currentUser(ctx);
    if (!user) return redirect(ctx.res, `/login?next=${encodeURIComponent(ctx.url.pathname + ctx.url.search)}`);
    if (ctx.req.method === "POST" && !sameOrigin(ctx.req.headers)) return text(ctx.res, 403, "This form was not sent from this site's own page, so nothing was changed.");
    const staffCtx = Object.assign(ctx, { user });
    try {
      await handler(staffCtx);
    } catch (error) {
      if (!(error instanceof Refused)) throw error;
      // a refusal on a form post goes back to the page it came from, with the reason; anything else is shown as a page
      const back = ctx.req.headers.referer ? new URL(ctx.req.headers.referer) : null;
      if (ctx.req.method === "POST" && back && back.host === ctx.req.headers.host && error.status !== 404) {
        back.searchParams.delete("ok");
        back.searchParams.delete("bad");
        return redirect(ctx.res, withNotice(back.pathname + back.search, "bad", error.message));
      }
      page(ctx, { title: "Not done", user, notice: { kind: "bad", text: error.message } }, `<p><a href="/">Back to the start</a></p>`, error.status);
    }
  };

  router.get("/static/app.css", (ctx) => text(ctx.res, 200, CSS, { "Content-Type": "text/css; charset=utf-8", "Cache-Control": "max-age=300" }));

  // ---------------------------------------------------------------- the runners' endpoints (customers' pages)

  const relayOnly = (handler: (ctx: Context) => Promise<void> | void) => async (ctx: Context) => {
    if (!app.settings.relayAllowedAddresses.includes(ctx.remote)) return text(ctx.res, 404, "Not found.");
    await handler(ctx);
  };
  router.get("/api/sealed/:guid", relayOnly((ctx) => {
    const a = pageState(app, ctx.params.guid ?? "");
    json(ctx.res, a.status, a.body, { "Cache-Control": "no-store" });
  }));
  router.post("/api/sealed/:guid/act", relayOnly(async (ctx) => {
    const a = pageAct(app, ctx.params.guid ?? "", await readJson(ctx.req, 4096));
    json(ctx.res, a.status, a.body, { "Cache-Control": "no-store" });
  }));

  // ---------------------------------------------------------------- sign-in

  router.get("/login", (ctx) => (app.settings.devMode ? redirect(ctx.res, safeNext(ctx.url.searchParams.get("next") ?? undefined)) : loginPage(ctx, null)));
  router.post("/login", async (ctx) => {
    if (app.settings.devMode) return redirect(ctx.res, "/");
    if (!sameOrigin(ctx.req.headers)) return text(ctx.res, 403, "This form was not sent from this site's own page.");
    if (!signInLimit.take(ctx.remote)) return loginPage(ctx, "Too many sign-in attempts. Please wait a minute.", 429);
    const form = await readForm(ctx.req);
    try {
      const token = signIn(app, form.email ?? "", form.password ?? "");
      const next = safeNext(form.next);
      redirect(ctx.res, next, { "Set-Cookie": sessionCookie(app, token) });
    } catch (error) {
      if (error instanceof Refused) return loginPage(ctx, error.message, 401);
      throw error;
    }
  });
  router.post("/logout", (ctx) => {
    if (!sameOrigin(ctx.req.headers)) return text(ctx.res, 403, "This form was not sent from this site's own page.");
    signOut(app, cookieValue(ctx.req.headers.cookie));
    redirect(ctx.res, "/login", { "Set-Cookie": clearCookie(app) });
  });

  function loginPage(ctx: Context, problem: string | null, status = 200): void {
    const next = ctx.url.searchParams.get("next") ?? "/";
    html(ctx.res, status, layout({ title: "Sign in", user: null, notice: problem ? { kind: "bad", text: problem } : noticeFrom(ctx.url) }, `
      <div class="card signin"><h1>Sign in</h1>
      <form method="post" action="/login">
        <input type="hidden" name="next" value="${esc(next)}">
        ${field("Email", "email", "", { type: "email", required: true })}
        ${field("Password", "password", "", { type: "password", required: true })}
        <div class="actions"><button type="submit">Sign in</button></div>
      </form></div>`), STAFF_HEADERS);
  }

  router.get("/", staff((ctx) => redirect(ctx.res, "/quotes")));

  // ---------------------------------------------------------------- quotes

  router.get("/quotes", staff((ctx) => {
    const status = ctx.url.searchParams.get("status") ?? "";
    const search = ctx.url.searchParams.get("q") ?? "";
    const quotes = listQuotes(app, { status, search });
    page(ctx, { title: "Quotes", user: ctx.user, section: "quotes" }, `
      <h1>Quotes <a class="button" href="/quotes/new">New quote</a></h1>
      <form class="filters" method="get">
        <input type="text" name="q" value="${esc(search)}" placeholder="Number, customer or text">
        <select name="status"><option value="">Any status</option>${["draft", "sent", "accepted"].map((s) => `<option${s === status ? " selected" : ""}>${s}</option>`).join("")}</select>
        <button class="quiet" type="submit">Find</button>
      </form>
      ${quoteTable(quotes)}`);
  }));

  function quoteTable(quotes: QuoteRow[]): string {
    return table(["Number", "Customer", "Status", "Changed", "Price"], quotes.map((q) => [
      `<a href="/quotes/${q.id}">${esc(q.number)}</a>`, esc(q.customer_name), badge(q.status), esc(showTime(q.updated_utc, getBusiness(app.db).timeZone)), esc(money(app, q.price_cents)),
    ]), "No quotes yet.", [4]);
  }

  function customerChoices(): { value: string; text: string }[] {
    return listParties(app, "customer").map((c) => ({ value: String(c.id), text: c.email ? `${c.name} (${c.email})` : c.name }));
  }

  function quoteForm(action: string, values: { customerId: string; body: string; price: string }, submit: string): string {
    const customers = customerChoices();
    if (customers.length === 0) return `<div class="card">Add a customer first. <a class="button" href="/customers/new?then=quote">New customer</a></div>`;
    return `<form method="post" action="${esc(action)}" class="card">
      ${select("Customer", "customerId", customers, values.customerId, { blank: "Choose…" })}
      <p class="muted"><a href="/customers/new?then=quote">Add a new customer</a></p>
      ${field("Quote", "body", values.body, { textarea: "long", required: true, hint: "What the customer is being offered, exactly as they will read it." })}
      ${field("Price", "price", values.price, { required: true, placeholder: "0.00", hint: `The total, in ${getBusiness(app.db).currencySymbol}.` })}
      <div class="actions"><button type="submit">${esc(submit)}</button></div>
    </form>`;
  }

  router.get("/quotes/new", staff((ctx) => {
    page(ctx, { title: "New quote", user: ctx.user, section: "quotes" }, `<h1>New quote</h1>
      ${quoteForm("/quotes", { customerId: ctx.url.searchParams.get("customerId") ?? "", body: "", price: "" }, "Save quote")}`);
  }));
  router.post("/quotes", staff(async (ctx) => {
    const newId = createQuote(app, await readForm(ctx.req), ctx.user.id);
    redirect(ctx.res, withNotice(`/quotes/${newId}`, "ok", "Quote saved. Send it when it is ready."));
  }));

  router.get("/quotes/:id", staff((ctx) => {
    const quote = getQuote(app, id(ctx));
    const business = getBusiness(app.db);
    const issues = issuesOf(app, quote.id);
    const changed = changedSinceSent(app, quote);
    const warn = changed ? `<div class="notice warn">This quote changed after it was last sent. The customer's page still shows the earlier version: send it again so they see the change.</div>` : "";
    const editable = quote.status !== "accepted";
    const sentTable = table(["Sent", "Link", "Customer's page", "Published"], issues.map((i) => [
      `<a href="/issues/${esc(i.id)}">${esc(showTime(i.minted_utc, business.timeZone))}</a>`,
      linkCell(i),
      issueState(i),
      i.publish_error ? `<span class="badge overdue">not published</span> <span class="muted">${esc(i.publish_error)}</span>` : i.published_utc ? esc(showTime(i.published_utc, business.timeZone)) : "<span class=muted>not yet</span>",
    ]), "Not sent yet.");
    const invoices = invoicesOfQuote(app, quote.id);
    const pos = purchaseOrdersOfQuote(app, quote.id);
    page(ctx, { title: `Quote ${quote.number}`, user: ctx.user, section: "quotes" }, `
      <h1>Quote ${esc(quote.number)} ${badge(quote.status)}</h1>
      ${warn}
      <div class="card"><dl class="facts">
        <dt>Customer</dt><dd><a href="/customers/${quote.customer_id}">${esc(quote.customer_name)}</a></dd>
        <dt>Price</dt><dd>${esc(money(app, quote.price_cents))}</dd>
        ${quote.accepted_utc ? `<dt>Accepted</dt><dd>${esc(showTime(quote.accepted_utc, business.timeZone))}</dd>` : ""}
        <dt>Last changed</dt><dd>${esc(showTime(quote.updated_utc, business.timeZone))}</dd>
      </dl>
      <div class="actions">
        ${editable ? button(`/quotes/${quote.id}/send`, quote.status === "draft" ? "Send to customer" : "Send again") : ""}
        <a class="button quiet" href="/quotes/${quote.id}/pdf">PDF</a>
        ${button(`/quotes/${quote.id}/copy`, "Copy to a new quote", "quiet")}
        ${button(`/quotes/${quote.id}/invoice`, "Make an invoice", "quiet")}
        <a class="button quiet" href="/purchase-orders/new?quoteId=${quote.id}">Make a purchase order</a>
      </div></div>
      ${editable ? `<h2>Change</h2>${quoteForm(`/quotes/${quote.id}`, { customerId: String(quote.customer_id), body: quote.body, price: amountInput(quote.price_cents) }, "Save changes")}`
        : `<h2>Quote</h2><div class="card pre">${esc(quote.body)}</div>`}
      <h2>Sent to the customer</h2>${sentTable}
      <h2>Invoices</h2>${invoiceTable(invoices)}
      <h2>Purchase orders</h2>${poTable(pos)}`);
  }));

  function linkCell(issue: Issue): string {
    try {
      if (isExpired(app, issue)) return `<span class="muted">expired</span>`;
      const link = linkFor(app, issue);
      return `<a class="mono" href="${esc(link)}" rel="noreferrer" target="_blank">${esc(link)}</a>`;
    } catch (error) {
      return `<span class="muted">${esc((error as Error).message)}</span>`;
    }
  }

  function issueState(issue: Issue): string {
    const chain = steps(app, issue.id);
    const last = chain[chain.length - 1];
    const accepted = last && (JSON.parse(last.state_json) as { acceptedAt: string | null }).acceptedAt;
    if (accepted) return badge("accepted");
    if (isExpired(app, issue)) return badge("expired", "replaced");
    if (issue.replaced_utc) return badge("replaced");
    return badge("waiting", "sent");
  }

  router.post("/quotes/:id", staff(async (ctx) => {
    const quoteId = id(ctx);
    updateQuote(app, quoteId, await readForm(ctx.req), ctx.user.id);
    redirect(ctx.res, withNotice(`/quotes/${quoteId}`, "ok", "Changes saved."));
  }));

  router.post("/quotes/:id/send", staff(async (ctx) => {
    const quoteId = id(ctx);
    const result = await sendQuote(app, quoteId, ctx.user.id);
    const business = getBusiness(app.db);
    const notice: PageOptions["notice"] = result.published
      ? { kind: "ok", text: "Sent. The customer's page is published; give them the link or the message below." }
      : { kind: "warn", text: `The page is made and kept, but it is not published yet: ${result.publishError}` };
    page(ctx, { title: "Sent", user: ctx.user, section: "quotes", notice }, `
      <h1>Quote ${esc(result.issue.label)} sent</h1>
      <div class="card"><dl class="facts">
        <dt>Customer's link</dt><dd><a class="mono" href="${esc(result.link)}" target="_blank" rel="noreferrer">${esc(result.link)}</a></dd>
        <dt>Works until</dt><dd>${esc(showDate(localDate(expiresAt(result.issue.minted_utc), business.timeZone)))} (${LINK_DAYS} days)</dd>
      </dl></div>
      <h2>Message for the customer</h2>
      ${result.message
        ? `<div class="card"><p><strong>${esc(result.message.subject)}</strong></p><div class="pre">${esc(result.message.body)}</div>
           <p class="muted">Nothing is emailed or texted by this app yet: copy this into your own email or message.</p></div>`
        : `<div class="notice bad">${esc(result.messageError ?? "")}</div>`}
      <p><a href="/quotes/${quoteId}">Back to the quote</a></p>`);
  }));

  router.post("/quotes/:id/copy", staff((ctx) => {
    const newId = copyQuote(app, id(ctx), ctx.user.id);
    redirect(ctx.res, withNotice(`/quotes/${newId}`, "ok", "Copied to a new draft quote."));
  }));

  router.post("/quotes/:id/invoice", staff((ctx) => {
    const invoiceId = invoiceFromQuote(app, id(ctx), ctx.user.id);
    redirect(ctx.res, withNotice(`/invoices/${invoiceId}`, "ok", "Draft invoice made from the quote. Check it, then issue it."));
  }));

  router.get("/quotes/:id/pdf", staff(async (ctx) => {
    const quote = getQuote(app, id(ctx));
    const business = getBusiness(app.db);
    const customer = getParty(app, "customer", quote.customer_id);
    const latest = issuesOf(app, quote.id)[0];
    const pdf = await renderPdf(business, {
      title: "Quote", number: quote.number,
      facts: dateFact("Date", localDate(new Date(latest?.minted_utc ?? quote.updated_utc), business.timeZone)),
      toLabel: "Prepared for", to: customer, body: quote.body, amountCents: quote.price_cents, amountLabel: "Total",
      footer: business.quoteTerms, draft: quote.status === "draft",
      stamp: latest && !changedSinceSent(app, quote) ? stamp(quote.number, latest.content_hash) : null,
    });
    sendPdf(ctx, `${quote.number}.pdf`, pdf);
  }));

  function sendPdf(ctx: Context, name: string, pdf: Buffer): void {
    ctx.res.writeHead(200, { "Content-Type": "application/pdf", "Content-Disposition": `inline; filename="${name.replace(/[^A-Za-z0-9.-]/g, "_")}"`, "Cache-Control": "no-store" });
    ctx.res.end(pdf);
  }

  // ---------------------------------------------------------------- sent pages

  router.get("/issues/:id", staff((ctx) => {
    const issue = getIssue(app, ctx.params.id ?? "");
    const business = getBusiness(app.db);
    const chain = steps(app, issue.id);
    page(ctx, { title: "Sent page", user: ctx.user, section: "quotes" }, `
      <h1>Sent page for <a href="/quotes/${issue.quote_id}">${esc(issue.label)}</a> ${issueState(issue)}</h1>
      <div class="card"><dl class="facts">
        <dt>Sent</dt><dd>${esc(showTime(issue.minted_utc, business.timeZone))}</dd>
        <dt>Link</dt><dd>${linkCell(issue)}</dd>
        <dt>Works until</dt><dd>${esc(showTime(expiresAt(issue.minted_utc).toISOString(), business.timeZone))}</dd>
        <dt>Seal</dt><dd class="mono">${esc(stamp(issue.label, issue.content_hash))}</dd>
        <dt>Published</dt><dd>${issue.publish_error ? esc(issue.publish_error) : issue.published_utc ? esc(showTime(issue.published_utc, business.timeZone)) : "not yet"}</dd>
      </dl>
      <div class="actions">
        <a class="button quiet" href="/issues/${esc(issue.id)}/page" target="_blank">See the page as sent</a>
        ${isExpired(app, issue) ? "" : button(`/issues/${issue.id}/publish`, "Publish again", "quiet")}
      </div></div>
      <h2>What happened</h2>
      ${table(["Step", "What", "When"], chain.map((s) => [String(s.seq), esc(s.action === "minted" ? "sent" : s.action === "accept" ? "accepted by the customer" : s.action), esc(showTime(s.at_utc, business.timeZone))]), "Nothing yet.")}`);
  }));

  router.get("/issues/:id/page", staff((ctx) => {
    const issue = getIssue(app, ctx.params.id ?? "");
    // the page as sent, with its own style allowed and its script not run (it only works from a runner)
    const policy = issue.policy.split("; ").filter((p) => !p.startsWith("script-src")).join("; ");
    html(ctx.res, 200, issue.html, { "Content-Security-Policy": `${policy}; frame-ancestors 'none'`, "Cache-Control": "no-store" });
  }));

  router.post("/issues/:id/publish", staff(async (ctx) => {
    const issue = getIssue(app, ctx.params.id ?? "");
    const outcome = await publish(app, issue.id);
    redirect(ctx.res, withNotice(`/issues/${issue.id}`, outcome.ok ? "ok" : "bad", outcome.ok ? "Published." : outcome.error ?? ""));
  }));

  // ---------------------------------------------------------------- customers and suppliers

  for (const kind of ["customer", "supplier"] as PartyKind[]) {
    const plural = `${kind}s`;
    const title = kind === "customer" ? "Customers" : "Suppliers";
    router.get(`/${plural}`, staff((ctx) => {
      const search = ctx.url.searchParams.get("q") ?? "";
      const parties = listParties(app, kind, search);
      page(ctx, { title, user: ctx.user, section: plural }, `
        <h1>${title} <a class="button" href="/${plural}/new">New ${kind}</a></h1>
        <form class="filters" method="get"><input type="text" name="q" value="${esc(search)}" placeholder="Name, email or phone"><button class="quiet" type="submit">Find</button></form>
        ${table(["Name", "Email", "Phone"], parties.map((p) => [`<a href="/${plural}/${p.id}">${esc(p.name)}</a>`, esc(p.email), esc(p.phone)]), `No ${plural} yet.`)}`);
    }));
    const form = (action: string, values: Record<string, string>, submit: string, then = "") => `<form method="post" action="${esc(action)}" class="card">
      ${then ? `<input type="hidden" name="then" value="${esc(then)}">` : ""}
      ${field("Name", "name", values.name ?? "", { required: true })}
      <div class="row"><div>${field("Email", "email", values.email ?? "", { type: "email" })}</div><div>${field("Phone", "phone", values.phone ?? "")}</div></div>
      ${field("Address", "address", values.address ?? "", { textarea: "short" })}
      ${field("Notes", "notes", values.notes ?? "", { textarea: "short", hint: "For staff only; never printed." })}
      <div class="actions"><button type="submit">${esc(submit)}</button></div></form>`;
    router.get(`/${plural}/new`, staff((ctx) => {
      page(ctx, { title: `New ${kind}`, user: ctx.user, section: plural }, `<h1>New ${kind}</h1>${form(`/${plural}`, {}, `Save ${kind}`, ctx.url.searchParams.get("then") ?? "")}`);
    }));
    router.post(`/${plural}`, staff(async (ctx) => {
      const values = await readForm(ctx.req);
      const newId = saveParty(app, kind, null, values, ctx.user.id);
      if (kind === "customer" && values.then === "quote") return redirect(ctx.res, `/quotes/new?customerId=${newId}`);
      redirect(ctx.res, withNotice(`/${plural}/${newId}`, "ok", `${kind === "customer" ? "Customer" : "Supplier"} saved.`));
    }));
    router.get(`/${plural}/:id`, staff((ctx) => {
      const party = getParty(app, kind, id(ctx));
      const related = kind === "customer"
        ? `<h2>Quotes <a class="button quiet" href="/quotes/new?customerId=${party.id}">New quote</a></h2>${quoteTable(listQuotes(app, { customerId: party.id }))}
           <h2>Invoices <a class="button quiet" href="/invoices/new?customerId=${party.id}">New invoice</a></h2>${invoiceTable(listInvoices(app).filter((i) => i.customer_id === party.id))}`
        : `<h2>Purchase orders <a class="button quiet" href="/purchase-orders/new?supplierId=${party.id}">New purchase order</a></h2>${poTable(listPurchaseOrders(app).filter((p) => p.supplier_id === party.id))}`;
      page(ctx, { title: party.name, user: ctx.user, section: plural }, `<h1>${esc(party.name)}</h1>
        ${form(`/${plural}/${party.id}`, party as unknown as Record<string, string>, "Save changes")}${related}`);
    }));
    router.post(`/${plural}/:id`, staff(async (ctx) => {
      const partyId = id(ctx);
      saveParty(app, kind, partyId, await readForm(ctx.req), ctx.user.id);
      redirect(ctx.res, withNotice(`/${plural}/${partyId}`, "ok", "Changes saved."));
    }));
  }

  // ---------------------------------------------------------------- invoices

  function invoiceTable(invoices: InvoiceRow[]): string {
    return table(["Number", "Customer", "Quote", "Status", "Due", "Amount"], invoices.map((i) => [
      `<a href="/invoices/${i.id}">${esc(i.number ?? "Draft")}</a>`, esc(i.customer_name), i.quote_number ? `<a href="/quotes/${i.quote_id}">${esc(i.quote_number)}</a>` : "",
      isOverdue(app, i) ? badge("overdue") : badge(i.status), i.due_date ? esc(showDate(i.due_date)) : "", esc(money(app, i.amount_cents)),
    ]), "No invoices.", [5]);
  }

  router.get("/invoices", staff((ctx) => {
    const status = ctx.url.searchParams.get("status") ?? "";
    const search = ctx.url.searchParams.get("q") ?? "";
    page(ctx, { title: "Invoices", user: ctx.user, section: "invoices" }, `
      <h1>Invoices <a class="button" href="/invoices/new">New invoice</a></h1>
      <form class="filters" method="get"><input type="text" name="q" value="${esc(search)}" placeholder="Number, customer or quote">
      <select name="status"><option value="">Any status</option>${["draft", "issued", "paid"].map((s) => `<option${s === status ? " selected" : ""}>${s}</option>`).join("")}</select>
      <button class="quiet" type="submit">Find</button></form>
      ${invoiceTable(listInvoices(app, { status, search }))}`);
  }));

  router.get("/invoices/new", staff((ctx) => {
    const customers = customerChoices();
    if (customers.length === 0) return page(ctx, { title: "New invoice", user: ctx.user, section: "invoices" }, `<h1>New invoice</h1><div class="card">Add a customer first. <a class="button" href="/customers/new">New customer</a></div>`);
    page(ctx, { title: "New invoice", user: ctx.user, section: "invoices" }, `<h1>New invoice</h1>
      <form method="post" action="/invoices" class="card">
        ${select("Customer", "customerId", customers, ctx.url.searchParams.get("customerId") ?? "", { blank: "Choose…" })}
        ${field("Invoice", "body", "", { textarea: "long", required: true, hint: "What is being invoiced, as the customer will read it." })}
        ${field("Amount", "amount", "", { required: true, placeholder: "0.00" })}
        <div class="actions"><button type="submit">Save draft</button></div>
      </form>`);
  }));
  router.post("/invoices", staff(async (ctx) => {
    const newId = createInvoice(app, await readForm(ctx.req), ctx.user.id);
    redirect(ctx.res, withNotice(`/invoices/${newId}`, "ok", "Draft saved. Issue it when it is ready."));
  }));

  router.get("/invoices/:id", staff((ctx) => {
    const invoice = getInvoice(app, id(ctx));
    const business = getBusiness(app.db);
    const draft = invoice.status === "draft";
    let message = "";
    if (!draft) {
      try {
        const m = compose(app.db, "InvoiceIssued", {
          CustomerName: invoice.customer_name, InvoiceNumber: invoice.number ?? "", Amount: money(app, invoice.amount_cents),
          DueDate: invoice.due_date ? showDate(invoice.due_date) : "", PaymentDetails: business.paymentDetails, BusinessName: business.name,
        });
        message = `<h2>Message for the customer</h2><div class="card"><p><strong>${esc(m.subject)}</strong></p><div class="pre">${esc(m.body)}</div>
          <p class="muted">Nothing is emailed by this app yet: attach the PDF to your own email.</p></div>`;
      } catch (error) {
        if (!(error instanceof Refused)) throw error;
        message = `<div class="notice bad">${esc(error.message)}</div>`;
      }
    }
    page(ctx, { title: `Invoice ${invoice.number ?? "draft"}`, user: ctx.user, section: "invoices" }, `
      <h1>Invoice ${esc(invoice.number ?? "(draft)")} ${isOverdue(app, invoice) ? badge("overdue") : badge(invoice.status)}</h1>
      <div class="card"><dl class="facts">
        <dt>Customer</dt><dd><a href="/customers/${invoice.customer_id}">${esc(invoice.customer_name)}</a></dd>
        ${invoice.quote_number ? `<dt>Quote</dt><dd><a href="/quotes/${invoice.quote_id}">${esc(invoice.quote_number)}</a></dd>` : ""}
        <dt>Amount</dt><dd>${esc(money(app, invoice.amount_cents))}</dd>
        ${invoice.issued_date ? `<dt>Issued</dt><dd>${esc(showDate(invoice.issued_date))}</dd><dt>Due</dt><dd>${esc(showDate(invoice.due_date ?? ""))}</dd>` : ""}
        ${invoice.paid_utc ? `<dt>Paid</dt><dd>${esc(showTime(invoice.paid_utc, business.timeZone))}</dd>` : ""}
      </dl>
      <div class="actions">
        ${draft ? button(`/invoices/${invoice.id}/issue`, "Issue invoice") : ""}
        ${invoice.status === "issued" ? button(`/invoices/${invoice.id}/paid`, "Mark paid") : ""}
        <a class="button quiet" href="/invoices/${invoice.id}/pdf">PDF</a>
        ${draft ? button(`/invoices/${invoice.id}/delete`, "Delete draft", "danger") : ""}
      </div></div>
      ${draft ? `<h2>Change</h2><form method="post" action="/invoices/${invoice.id}" class="card">
        ${field("Invoice", "body", invoice.body, { textarea: "long", required: true })}
        ${field("Amount", "amount", amountInput(invoice.amount_cents), { required: true })}
        <div class="actions"><button type="submit">Save changes</button></div></form>`
        : `<h2>Invoice</h2><div class="card pre">${esc(invoice.body)}</div>`}
      ${message}`);
  }));
  router.post("/invoices/:id", staff(async (ctx) => {
    const invoiceId = id(ctx);
    updateInvoice(app, invoiceId, await readForm(ctx.req), ctx.user.id);
    redirect(ctx.res, withNotice(`/invoices/${invoiceId}`, "ok", "Changes saved."));
  }));
  router.post("/invoices/:id/issue", staff((ctx) => {
    const invoiceId = id(ctx);
    const number = issueInvoice(app, invoiceId, ctx.user.id);
    redirect(ctx.res, withNotice(`/invoices/${invoiceId}`, "ok", `Issued as ${number}.`));
  }));
  router.post("/invoices/:id/paid", staff((ctx) => {
    const invoiceId = id(ctx);
    markInvoicePaid(app, invoiceId, ctx.user.id);
    redirect(ctx.res, withNotice(`/invoices/${invoiceId}`, "ok", "Marked paid."));
  }));
  router.post("/invoices/:id/delete", staff((ctx) => {
    deleteDraftInvoice(app, id(ctx), ctx.user.id);
    redirect(ctx.res, withNotice("/invoices", "ok", "Draft deleted."));
  }));
  router.get("/invoices/:id/pdf", staff(async (ctx) => {
    const invoice = getInvoice(app, id(ctx));
    const business = getBusiness(app.db);
    const customer = getParty(app, "customer", invoice.customer_id);
    const pdf = await renderPdf(business, {
      title: "Invoice", number: invoice.number,
      facts: [...dateFact("Date", invoice.issued_date), ...dateFact("Due", invoice.due_date), ...(invoice.quote_number ? [["Quote", invoice.quote_number] as [string, string]] : [])],
      toLabel: "Bill to", to: customer, body: invoice.body, amountCents: invoice.amount_cents, amountLabel: "Amount due",
      footer: business.paymentDetails ? `How to pay\n${business.paymentDetails}` : "", draft: invoice.status === "draft", stamp: null,
    });
    sendPdf(ctx, `${invoice.number ?? `invoice-draft-${invoice.id}`}.pdf`, pdf);
  }));

  // ---------------------------------------------------------------- purchase orders

  function poTable(pos: PurchaseOrderRow[]): string {
    return table(["Number", "Supplier", "Quote", "Status", "Issued", "Amount"], pos.map((p) => [
      `<a href="/purchase-orders/${p.id}">${esc(p.number ?? "Draft")}</a>`, esc(p.supplier_name), p.quote_number ? `<a href="/quotes/${p.quote_id}">${esc(p.quote_number)}</a>` : "",
      badge(p.status), p.issued_date ? esc(showDate(p.issued_date)) : "", esc(money(app, p.amount_cents)),
    ]), "No purchase orders.", [5]);
  }

  function supplierChoices(): { value: string; text: string }[] {
    return listParties(app, "supplier").map((s) => ({ value: String(s.id), text: s.name }));
  }

  function quoteChoices(): { value: string; text: string }[] {
    return listQuotes(app).map((q) => ({ value: String(q.id), text: `${q.number} · ${q.customer_name}` }));
  }

  function poForm(action: string, values: { supplierId: string; quoteId: string; body: string; amount: string }, submit: string): string {
    const suppliers = supplierChoices();
    if (suppliers.length === 0) return `<div class="card">Add a supplier first. <a class="button" href="/suppliers/new">New supplier</a></div>`;
    return `<form method="post" action="${esc(action)}" class="card">
      <div class="row"><div>${select("Supplier", "supplierId", suppliers, values.supplierId, { blank: "Choose…" })}</div>
      <div>${select("For quote", "quoteId", quoteChoices(), values.quoteId, { blank: "None" })}</div></div>
      ${field("Purchase order", "body", values.body, { textarea: "long", required: true, hint: "What is being ordered, as the supplier will read it." })}
      ${field("Amount", "amount", values.amount, { required: true, placeholder: "0.00" })}
      <div class="actions"><button type="submit">${esc(submit)}</button></div></form>`;
  }

  router.get("/purchase-orders", staff((ctx) => {
    const status = ctx.url.searchParams.get("status") ?? "";
    const search = ctx.url.searchParams.get("q") ?? "";
    page(ctx, { title: "Purchase orders", user: ctx.user, section: "purchase-orders" }, `
      <h1>Purchase orders <a class="button" href="/purchase-orders/new">New purchase order</a></h1>
      <form class="filters" method="get"><input type="text" name="q" value="${esc(search)}" placeholder="Number, supplier or quote">
      <select name="status"><option value="">Any status</option>${["draft", "issued"].map((s) => `<option${s === status ? " selected" : ""}>${s}</option>`).join("")}</select>
      <button class="quiet" type="submit">Find</button></form>
      ${poTable(listPurchaseOrders(app, { status, search }))}`);
  }));
  router.get("/purchase-orders/new", staff((ctx) => {
    page(ctx, { title: "New purchase order", user: ctx.user, section: "purchase-orders" }, `<h1>New purchase order</h1>
      ${poForm("/purchase-orders", { supplierId: ctx.url.searchParams.get("supplierId") ?? "", quoteId: ctx.url.searchParams.get("quoteId") ?? "", body: "", amount: "" }, "Save draft")}`);
  }));
  router.post("/purchase-orders", staff(async (ctx) => {
    const newId = createPurchaseOrder(app, await readForm(ctx.req), ctx.user.id);
    redirect(ctx.res, withNotice(`/purchase-orders/${newId}`, "ok", "Draft saved. Issue it when it is ready."));
  }));
  router.get("/purchase-orders/:id", staff((ctx) => {
    const po = getPurchaseOrder(app, id(ctx));
    const business = getBusiness(app.db);
    const draft = po.status === "draft";
    let message = "";
    if (!draft) {
      try {
        const m = compose(app.db, "PurchaseOrderIssued", { SupplierName: po.supplier_name, PurchaseOrderNumber: po.number ?? "", BusinessName: business.name });
        message = `<h2>Message for the supplier</h2><div class="card"><p><strong>${esc(m.subject)}</strong></p><div class="pre">${esc(m.body)}</div>
          <p class="muted">Nothing is emailed by this app yet: attach the PDF to your own email.</p></div>`;
      } catch (error) {
        if (!(error instanceof Refused)) throw error;
        message = `<div class="notice bad">${esc(error.message)}</div>`;
      }
    }
    page(ctx, { title: `Purchase order ${po.number ?? "draft"}`, user: ctx.user, section: "purchase-orders" }, `
      <h1>Purchase order ${esc(po.number ?? "(draft)")} ${badge(po.status)}</h1>
      <div class="card"><dl class="facts">
        <dt>Supplier</dt><dd><a href="/suppliers/${po.supplier_id}">${esc(po.supplier_name)}</a></dd>
        ${po.quote_number ? `<dt>For quote</dt><dd><a href="/quotes/${po.quote_id}">${esc(po.quote_number)}</a></dd>` : ""}
        <dt>Amount</dt><dd>${esc(money(app, po.amount_cents))}</dd>
        ${po.issued_date ? `<dt>Issued</dt><dd>${esc(showDate(po.issued_date))}</dd>` : ""}
      </dl>
      <div class="actions">
        ${draft ? button(`/purchase-orders/${po.id}/issue`, "Issue purchase order") : ""}
        <a class="button quiet" href="/purchase-orders/${po.id}/pdf">PDF</a>
        ${draft ? button(`/purchase-orders/${po.id}/delete`, "Delete draft", "danger") : ""}
      </div></div>
      ${draft ? `<h2>Change</h2>${poForm(`/purchase-orders/${po.id}`, { supplierId: String(po.supplier_id), quoteId: po.quote_id ? String(po.quote_id) : "", body: po.body, amount: amountInput(po.amount_cents) }, "Save changes")}`
        : `<h2>Purchase order</h2><div class="card pre">${esc(po.body)}</div>`}
      ${message}`);
  }));
  router.post("/purchase-orders/:id", staff(async (ctx) => {
    const poId = id(ctx);
    updatePurchaseOrder(app, poId, await readForm(ctx.req), ctx.user.id);
    redirect(ctx.res, withNotice(`/purchase-orders/${poId}`, "ok", "Changes saved."));
  }));
  router.post("/purchase-orders/:id/issue", staff((ctx) => {
    const poId = id(ctx);
    const number = issuePurchaseOrder(app, poId, ctx.user.id);
    redirect(ctx.res, withNotice(`/purchase-orders/${poId}`, "ok", `Issued as ${number}.`));
  }));
  router.post("/purchase-orders/:id/delete", staff((ctx) => {
    deleteDraftPurchaseOrder(app, id(ctx), ctx.user.id);
    redirect(ctx.res, withNotice("/purchase-orders", "ok", "Draft deleted."));
  }));
  router.get("/purchase-orders/:id/pdf", staff(async (ctx) => {
    const po = getPurchaseOrder(app, id(ctx));
    const business = getBusiness(app.db);
    const supplier = getParty(app, "supplier", po.supplier_id);
    const pdf = await renderPdf(business, {
      title: "Purchase order", number: po.number, facts: [...dateFact("Date", po.issued_date), ...(po.quote_number ? [["Our reference", po.quote_number] as [string, string]] : [])],
      toLabel: "To", to: supplier, body: po.body, amountCents: po.amount_cents, amountLabel: "Total", footer: "", draft: po.status === "draft", stamp: null,
    });
    sendPdf(ctx, `${po.number ?? `purchase-order-draft-${po.id}`}.pdf`, pdf);
  }));

  // ---------------------------------------------------------------- customer pages: the Edge Cache and runners

  router.get("/edge", staff(async (ctx) => {
    let cache = `<div class="notice warn">No Edge Cache is set up (edgeCacheUrl): sent pages are kept here but customers cannot open them.</div>`;
    if (app.settings.edgeCacheUrl) {
      try {
        const response = await app.fetcher(`${app.settings.edgeCacheUrl}/status`, { signal: AbortSignal.timeout(5000) });
        const status = (await response.json()) as { pages: number; runners: { name: string; url: string; comparedUtc: string | null; held: number | null; missing: number | null; lastError: string | null }[] };
        const zone = getBusiness(app.db).timeZone;
        cache = `<div class="card"><dl class="facts"><dt>Edge Cache</dt><dd class="mono">${esc(app.settings.edgeCacheUrl)}</dd><dt>Pages held</dt><dd>${status.pages}</dd></dl></div>
          ${table(["Runner", "Push address", "Last compared", "Holds", "Missing", "Last problem"], status.runners.map((r) => [
            esc(r.name), `<span class="mono">${esc(r.url)}</span>`, r.comparedUtc ? esc(showTime(r.comparedUtc, zone)) : "not yet", String(r.held ?? ""), String(r.missing ?? ""),
            r.lastError ? `<span class="badge overdue">problem</span> ${esc(r.lastError)}` : "",
          ]), "No runners are set for the Edge Cache.", [3, 4])}`;
      } catch (error) {
        cache = `<div class="notice bad">The Edge Cache at ${esc(app.settings.edgeCacheUrl)} could not be reached (${esc((error as Error).name)}).</div>`;
      }
    }
    const live = app.db.all<Issue>("SELECT * FROM issues").filter((i) => !isExpired(app, i));
    const unpublished = live.filter((i) => i.publish_error || !i.published_utc).length;
    page(ctx, { title: "Customer pages", user: ctx.user, section: "edge" }, `
      <h1>Customer pages</h1>
      <p class="muted">Sent quotes are served to customers by the Edge Runners. The app pushes each page to the Edge Cache, which keeps every runner filled. Links stop working ${LINK_DAYS} days after sending.</p>
      ${cache}
      <div class="card"><dl class="facts"><dt>Live pages</dt><dd>${live.length}</dd><dt>Not published</dt><dd>${unpublished}</dd><dt>Customers open links at</dt><dd class="mono">${esc(app.settings.publicBaseUrl ?? "not set (publicBaseUrl)")}</dd></dl>
      <div class="actions">${button("/edge/refill", "Send the Edge Cache what it lacks", "quiet")}${app.settings.edgeCacheUrl ? button("/edge/sync", "Fill the runners now", "quiet") : ""}</div></div>`);
  }));
  router.post("/edge/refill", staff(async (ctx) => {
    const result = await refillCache(app);
    redirect(ctx.res, withNotice("/edge", result.error ? "bad" : "ok", result.error ?? `Checked ${result.checked} live pages; sent ${result.sent}.`));
  }));
  router.post("/edge/sync", staff(async (ctx) => {
    try {
      const response = await app.fetcher(`${app.settings.edgeCacheUrl}/sync`, { method: "POST", signal: AbortSignal.timeout(60_000) });
      await response.arrayBuffer();
      redirect(ctx.res, withNotice("/edge", response.ok ? "ok" : "bad", response.ok ? "The runners were compared and filled." : `The Edge Cache answered ${response.status}.`));
    } catch (error) {
      redirect(ctx.res, withNotice("/edge", "bad", `The Edge Cache could not be reached (${(error as Error).name}).`));
    }
  }));

  // ---------------------------------------------------------------- settings

  router.get("/settings", staff((ctx) => {
    const b = getBusiness(app.db);
    const templates = app.db.all<Template>("SELECT * FROM templates ORDER BY name");
    page(ctx, { title: "Settings", user: ctx.user, section: "settings" }, `
      <h1>Settings</h1>
      <h2>Your business</h2>
      <form method="post" action="/settings" class="card">
        ${field("Business name", "name", b.name, { required: true, hint: "Printed on every document." })}
        ${field("Address", "address", b.address, { textarea: "short" })}
        <div class="row"><div>${field("Email", "email", b.email, { type: "email" })}</div><div>${field("Phone", "phone", b.phone)}</div></div>
        <div class="row"><div>${field("Registration name", "registrationLabel", b.registrationLabel, { hint: "For example Company number or Tax number." })}</div><div>${field("Registration number", "registrationNumber", b.registrationNumber)}</div></div>
        <div class="row"><div>${field("Currency symbol", "currencySymbol", b.currencySymbol)}</div><div>${field("Time zone", "timeZone", b.timeZone, { hint: "For example Europe/London." })}</div><div>${field("Payment terms (days)", "paymentTermsDays", String(b.paymentTermsDays), { type: "number" })}</div></div>
        <div class="row"><div>${field("Quote numbers start", "quotePrefix", b.quotePrefix)}</div><div>${field("Invoice numbers start", "invoicePrefix", b.invoicePrefix)}</div><div>${field("Purchase order numbers start", "purchaseOrderPrefix", b.purchaseOrderPrefix)}</div></div>
        ${field("How to pay", "paymentDetails", b.paymentDetails, { textarea: "short", hint: "Printed on every invoice: bank details, payment link or address." })}
        ${field("Quote terms", "quoteTerms", b.quoteTerms, { textarea: "short", hint: "Printed under every quote." })}
        <div class="actions"><button type="submit">Save settings</button></div>
      </form>
      <h2>Message templates</h2>
      <p class="muted">{{Token}}s are filled in when a message is made. A message is never made with a token left empty.</p>
      ${templates.map((t) => `<form method="post" action="/settings/templates/${esc(t.name)}" class="card"><h3>${esc(t.name)}</h3>
        ${field("Subject", "subject", t.subject)}${field("Message", "body", t.body, { textarea: "short" })}
        <div class="actions"><button class="quiet" type="submit">Save template</button></div></form>`).join("")}
      ${ctx.user.local ? `<p class="muted">Dev mode: this app is running on this computer only, so there is no sign-in or password.</p>` : `
      <h2>Your password</h2>
      <form method="post" action="/settings/password" class="card">
        ${field("Current password", "current", "", { type: "password", required: true })}
        ${field("New password", "password", "", { type: "password", required: true, hint: "At least 12 characters." })}
        <div class="actions"><button class="quiet" type="submit">Change password</button></div>
      </form>`}`);
  }));
  router.post("/settings", staff(async (ctx) => {
    const form = await readForm(ctx.req);
    const values: Record<string, string> = {};
    for (const key of Object.keys(BUSINESS_DEFAULTS)) if (form[key] !== undefined) values[key] = form[key]!;
    const problems = saveBusiness(app.db, values);
    if (problems.length) throw new Refused(problems.join(" "));
    app.audit(ctx.user.id, "settings changed");
    redirect(ctx.res, withNotice("/settings", "ok", "Settings saved."));
  }));
  router.post("/settings/templates/:name", staff(async (ctx) => {
    const name = ctx.params.name ?? "";
    if (!app.db.get("SELECT 1 FROM templates WHERE name = ?", name)) throw new Refused("There is no such template.", 404);
    const form = await readForm(ctx.req);
    if (!(form.subject ?? "").trim() || !(form.body ?? "").trim()) throw new Refused("A template needs a subject and a message.");
    app.db.run("UPDATE templates SET subject = ?, body = ? WHERE name = ?", form.subject!.trim(), form.body!.replace(/\r\n/g, "\n").trim(), name);
    app.audit(ctx.user.id, "template changed", name);
    redirect(ctx.res, withNotice("/settings", "ok", `Template ${name} saved.`));
  }));
  router.post("/settings/password", staff(async (ctx) => {
    const form = await readForm(ctx.req);
    if (ctx.user.local) throw new Refused("Dev mode has no password to change.");
    const row = app.db.get<{ password_hash: string }>("SELECT password_hash FROM users WHERE id = ?", ctx.user.id)!;
    if (!passwordMatches(form.current ?? "", row.password_hash)) throw new Refused("The current password is not right.");
    setPassword(app, ctx.user.id, form.password ?? "");
    redirect(ctx.res, "/login?ok=" + encodeURIComponent("Password changed. Please sign in again."), { "Set-Cookie": clearCookie(app) });
  }));

  router.otherwise((ctx) => {
    const user = currentUser(ctx);
    page(ctx, { title: "Not found", user }, `<h1>Not found</h1><p><a href="/">Back to the start</a></p>`, 404);
  });
  return router;
}

export interface RunningApp {
  app: App;
  port: number;
  close(): Promise<void>;
}

/** Starts the app and its refill of the Edge Cache (a minute after start, then every cacheSyncMinutes). */
export async function startApp(app: App, options: { refill?: boolean } = {}): Promise<RunningApp> {
  const server = await listen(buildRouter(app), app.settings.port, app.settings.host);
  const timers: NodeJS.Timeout[] = [];
  if (options.refill !== false && app.settings.edgeCacheUrl && app.settings.signingKeyPath) {
    const refill = () => refillCache(app).then((r) => r.error && console.warn(`Refill: ${r.error}`), (e) => console.error("Refill failed", e));
    const first = setTimeout(refill, 60_000);
    const every = setInterval(refill, app.settings.cacheSyncMinutes * 60_000);
    first.unref();
    every.unref();
    timers.push(first, every);
  }
  return {
    app,
    port: server.port,
    close: async () => {
      for (const t of timers) clearTimeout(t);
      await server.close();
    },
  };
}

export { COOKIE, HttpError };
