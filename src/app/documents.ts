// Invoices and purchase orders. Both start as drafts that can be changed; issuing one gives it its number and date and fixes it.
// An invoice is for a customer (usually made from a quote); a purchase order is to a supplier (optionally for a quote).
import { App, Refused, addDays, getBusiness, localDate, nextNumber, parseMoney, requireBusiness } from "./core.ts";
import { getParty, getQuote, MAX_BODY } from "./records.ts";

export interface Invoice {
  id: number;
  number: string | null;
  customer_id: number;
  quote_id: number | null;
  body: string;
  amount_cents: number;
  status: "draft" | "issued" | "paid";
  issued_date: string | null;
  due_date: string | null;
  paid_utc: string | null;
  created_by: number | null;
  created_utc: string;
  updated_utc: string;
}

export interface InvoiceRow extends Invoice {
  customer_name: string;
  quote_number: string | null;
}

export interface PurchaseOrder {
  id: number;
  number: string | null;
  supplier_id: number;
  quote_id: number | null;
  body: string;
  amount_cents: number;
  status: "draft" | "issued";
  issued_date: string | null;
  created_by: number | null;
  created_utc: string;
  updated_utc: string;
}

export interface PurchaseOrderRow extends PurchaseOrder {
  supplier_name: string;
  quote_number: string | null;
}

export const ISSUED_CANNOT_CHANGE = "This has been issued, so it cannot be changed.";

function body(form: Record<string, string>, what: string): string {
  const text = (form.body ?? "").replace(/\r\n/g, "\n").trim();
  if (!text) throw new Refused(`The ${what} needs its text.`);
  if (text.length > MAX_BODY) throw new Refused(`The ${what} text can be at most ${MAX_BODY.toLocaleString("en")} characters.`);
  return text;
}

function optionalQuote(app: App, value: string | undefined): number | null {
  if (!value || value.trim() === "") return null;
  const id = Number(value);
  if (!Number.isInteger(id) || id <= 0) throw new Refused("That quote is not known.");
  getQuote(app, id);
  return id;
}

// ---------------------------------------------------------------- invoices

const INVOICE_SELECT = `SELECT i.*, c.name AS customer_name, q.number AS quote_number FROM invoices i
  JOIN customers c ON c.id = i.customer_id LEFT JOIN quotes q ON q.id = i.quote_id`;

export function listInvoices(app: App, filter: { status?: string; search?: string } = {}): InvoiceRow[] {
  const where: string[] = [];
  const params: string[] = [];
  if (filter.status && ["draft", "issued", "paid"].includes(filter.status)) {
    where.push("i.status = ?");
    params.push(filter.status);
  }
  if (filter.search?.trim()) {
    const like = `%${filter.search.trim()}%`;
    where.push("(i.number LIKE ? OR c.name LIKE ? OR q.number LIKE ?)");
    params.push(like, like, like);
  }
  return app.db.all<InvoiceRow>(`${INVOICE_SELECT} ${where.length ? "WHERE " + where.join(" AND ") : ""} ORDER BY i.id DESC LIMIT 500`, ...params);
}

export function getInvoice(app: App, id: number): InvoiceRow {
  const invoice = app.db.get<InvoiceRow>(`${INVOICE_SELECT} WHERE i.id = ?`, id);
  if (!invoice) throw new Refused("There is no such invoice.", 404);
  return invoice;
}

export function invoicesOfQuote(app: App, quoteId: number): InvoiceRow[] {
  return app.db.all<InvoiceRow>(`${INVOICE_SELECT} WHERE i.quote_id = ? ORDER BY i.id`, quoteId);
}

/** A draft invoice for a quote: its customer, text and price, to change before issuing. */
export function invoiceFromQuote(app: App, quoteId: number, userId: number): number {
  const quote = getQuote(app, quoteId);
  const now = app.nowUtc();
  const { lastId } = app.db.run(
    "INSERT INTO invoices (customer_id, quote_id, body, amount_cents, status, created_by, created_utc, updated_utc) VALUES (?, ?, ?, ?, 'draft', ?, ?, ?)",
    quote.customer_id, quote.id, `${quote.number}\n\n${quote.body}`, quote.price_cents, userId, now, now,
  );
  app.audit(userId, "invoice drafted", `draft ${lastId} from ${quote.number}`);
  return lastId;
}

export function createInvoice(app: App, form: Record<string, string>, userId: number): number {
  const customerId = Number(form.customerId);
  if (!Number.isInteger(customerId) || customerId <= 0) throw new Refused("Choose the customer.");
  getParty(app, "customer", customerId);
  const text = body(form, "invoice");
  const amount = parseMoney(form.amount ?? "", "The amount");
  const quoteId = optionalQuote(app, form.quoteId);
  const now = app.nowUtc();
  const { lastId } = app.db.run(
    "INSERT INTO invoices (customer_id, quote_id, body, amount_cents, status, created_by, created_utc, updated_utc) VALUES (?, ?, ?, ?, 'draft', ?, ?, ?)",
    customerId, quoteId, text, amount, userId, now, now,
  );
  app.audit(userId, "invoice drafted", `draft ${lastId}`);
  return lastId;
}

export function updateInvoice(app: App, id: number, form: Record<string, string>, userId: number): void {
  const invoice = getInvoice(app, id);
  if (invoice.status !== "draft") throw new Refused(ISSUED_CANNOT_CHANGE, 409);
  const text = body(form, "invoice");
  const amount = parseMoney(form.amount ?? "", "The amount");
  app.db.run("UPDATE invoices SET body = ?, amount_cents = ?, updated_utc = ? WHERE id = ?", text, amount, app.nowUtc(), id);
  app.audit(userId, "invoice changed", `draft ${id}`);
}

/** Issues a draft: its number, today's date where the business is, and the due date from the payment terms. */
export function issueInvoice(app: App, id: number, userId: number): string {
  const business = requireBusiness(app.db);
  if (!business.paymentDetails.trim()) throw new Refused("Set how to pay (payment details) in Settings first: it is printed on every invoice.");
  return app.db.transaction(() => {
    const invoice = getInvoice(app, id);
    if (invoice.status !== "draft") throw new Refused("This invoice has already been issued.", 409);
    const number = nextNumber(app, "invoice");
    const issued = localDate(app.now(), business.timeZone);
    const due = addDays(issued, business.paymentTermsDays);
    app.db.run("UPDATE invoices SET number = ?, status = 'issued', issued_date = ?, due_date = ?, updated_utc = ? WHERE id = ?", number, issued, due, app.nowUtc(), id);
    app.audit(userId, "invoice issued", number);
    return number;
  });
}

export function markInvoicePaid(app: App, id: number, userId: number): void {
  const invoice = getInvoice(app, id);
  if (invoice.status === "draft") throw new Refused("Issue the invoice before marking it paid.", 409);
  if (invoice.status === "paid") throw new Refused("This invoice is already marked paid.", 409);
  app.db.run("UPDATE invoices SET status = 'paid', paid_utc = ?, updated_utc = ? WHERE id = ?", app.nowUtc(), app.nowUtc(), id);
  app.audit(userId, "invoice paid", invoice.number ?? String(id));
}

export function deleteDraftInvoice(app: App, id: number, userId: number): void {
  const invoice = getInvoice(app, id);
  if (invoice.status !== "draft") throw new Refused("Only a draft can be deleted; an issued invoice is kept.", 409);
  app.db.run("DELETE FROM invoices WHERE id = ?", id);
  app.audit(userId, "invoice draft deleted", String(id));
}

/** True when the invoice is issued, unpaid and past its due date where the business is. */
export function isOverdue(app: App, invoice: Invoice): boolean {
  return invoice.status === "issued" && invoice.due_date !== null && invoice.due_date < localDate(app.now(), getBusiness(app.db).timeZone);
}

// ---------------------------------------------------------------- purchase orders

const PO_SELECT = `SELECT p.*, s.name AS supplier_name, q.number AS quote_number FROM purchase_orders p
  JOIN suppliers s ON s.id = p.supplier_id LEFT JOIN quotes q ON q.id = p.quote_id`;

export function listPurchaseOrders(app: App, filter: { status?: string; search?: string } = {}): PurchaseOrderRow[] {
  const where: string[] = [];
  const params: string[] = [];
  if (filter.status && ["draft", "issued"].includes(filter.status)) {
    where.push("p.status = ?");
    params.push(filter.status);
  }
  if (filter.search?.trim()) {
    const like = `%${filter.search.trim()}%`;
    where.push("(p.number LIKE ? OR s.name LIKE ? OR q.number LIKE ?)");
    params.push(like, like, like);
  }
  return app.db.all<PurchaseOrderRow>(`${PO_SELECT} ${where.length ? "WHERE " + where.join(" AND ") : ""} ORDER BY p.id DESC LIMIT 500`, ...params);
}

export function getPurchaseOrder(app: App, id: number): PurchaseOrderRow {
  const po = app.db.get<PurchaseOrderRow>(`${PO_SELECT} WHERE p.id = ?`, id);
  if (!po) throw new Refused("There is no such purchase order.", 404);
  return po;
}

export function purchaseOrdersOfQuote(app: App, quoteId: number): PurchaseOrderRow[] {
  return app.db.all<PurchaseOrderRow>(`${PO_SELECT} WHERE p.quote_id = ? ORDER BY p.id`, quoteId);
}

export function createPurchaseOrder(app: App, form: Record<string, string>, userId: number): number {
  const supplierId = Number(form.supplierId);
  if (!Number.isInteger(supplierId) || supplierId <= 0) throw new Refused("Choose the supplier.");
  getParty(app, "supplier", supplierId);
  const text = body(form, "purchase order");
  const amount = parseMoney(form.amount ?? "", "The amount");
  const quoteId = optionalQuote(app, form.quoteId);
  const now = app.nowUtc();
  const { lastId } = app.db.run(
    "INSERT INTO purchase_orders (supplier_id, quote_id, body, amount_cents, status, created_by, created_utc, updated_utc) VALUES (?, ?, ?, ?, 'draft', ?, ?, ?)",
    supplierId, quoteId, text, amount, userId, now, now,
  );
  app.audit(userId, "purchase order drafted", `draft ${lastId}`);
  return lastId;
}

export function updatePurchaseOrder(app: App, id: number, form: Record<string, string>, userId: number): void {
  const po = getPurchaseOrder(app, id);
  if (po.status !== "draft") throw new Refused(ISSUED_CANNOT_CHANGE, 409);
  const supplierId = Number(form.supplierId);
  if (!Number.isInteger(supplierId) || supplierId <= 0) throw new Refused("Choose the supplier.");
  getParty(app, "supplier", supplierId);
  const text = body(form, "purchase order");
  const amount = parseMoney(form.amount ?? "", "The amount");
  const quoteId = optionalQuote(app, form.quoteId);
  app.db.run("UPDATE purchase_orders SET supplier_id = ?, quote_id = ?, body = ?, amount_cents = ?, updated_utc = ? WHERE id = ?", supplierId, quoteId, text, amount, app.nowUtc(), id);
  app.audit(userId, "purchase order changed", `draft ${id}`);
}

export function issuePurchaseOrder(app: App, id: number, userId: number): string {
  const business = requireBusiness(app.db);
  return app.db.transaction(() => {
    const po = getPurchaseOrder(app, id);
    if (po.status !== "draft") throw new Refused("This purchase order has already been issued.", 409);
    const number = nextNumber(app, "purchaseOrder");
    app.db.run("UPDATE purchase_orders SET number = ?, status = 'issued', issued_date = ?, updated_utc = ? WHERE id = ?", number, localDate(app.now(), business.timeZone), app.nowUtc(), id);
    app.audit(userId, "purchase order issued", number);
    return number;
  });
}

export function deleteDraftPurchaseOrder(app: App, id: number, userId: number): void {
  const po = getPurchaseOrder(app, id);
  if (po.status !== "draft") throw new Refused("Only a draft can be deleted; an issued purchase order is kept.", 409);
  app.db.run("DELETE FROM purchase_orders WHERE id = ?", id);
  app.audit(userId, "purchase order draft deleted", String(id));
}
