// Customers, suppliers and quotes.
import { App, Refused, getBusiness, nextNumber, parseMoney } from "./core.ts";

// ---------------------------------------------------------------- customers and suppliers

export type PartyKind = "customer" | "supplier";

export interface Party {
  id: number;
  name: string;
  email: string;
  phone: string;
  address: string;
  notes: string;
  created_utc: string;
  updated_utc: string;
}

const TABLE: Record<PartyKind, string> = { customer: "customers", supplier: "suppliers" };
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function partyValues(form: Record<string, string>): Pick<Party, "name" | "email" | "phone" | "address" | "notes"> {
  const values = {
    name: (form.name ?? "").trim(),
    email: (form.email ?? "").trim(),
    phone: (form.phone ?? "").trim(),
    address: (form.address ?? "").trim(),
    notes: (form.notes ?? "").trim(),
  };
  if (!values.name) throw new Refused("A name is required.");
  if (values.name.length > 200) throw new Refused("The name can be at most 200 characters.");
  if (values.email && !EMAIL.test(values.email)) throw new Refused(`"${values.email}" is not an email address.`);
  return values;
}

export function listParties(app: App, kind: PartyKind, search = ""): Party[] {
  const like = `%${search.trim()}%`;
  return app.db.all<Party>(`SELECT * FROM ${TABLE[kind]} WHERE name LIKE ? OR email LIKE ? OR phone LIKE ? ORDER BY name COLLATE NOCASE LIMIT 500`, like, like, like);
}

export function getParty(app: App, kind: PartyKind, id: number): Party {
  const party = app.db.get<Party>(`SELECT * FROM ${TABLE[kind]} WHERE id = ?`, id);
  if (!party) throw new Refused(`There is no such ${kind}.`, 404);
  return party;
}

export function saveParty(app: App, kind: PartyKind, id: number | null, form: Record<string, string>, userId: number): number {
  const v = partyValues(form);
  const now = app.nowUtc();
  if (id === null) {
    const { lastId } = app.db.run(
      `INSERT INTO ${TABLE[kind]} (name, email, phone, address, notes, created_utc, updated_utc) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      v.name, v.email, v.phone, v.address, v.notes, now, now,
    );
    app.audit(userId, `${kind} added`, `${lastId} ${v.name}`);
    return lastId;
  }
  getParty(app, kind, id);
  app.db.run(`UPDATE ${TABLE[kind]} SET name = ?, email = ?, phone = ?, address = ?, notes = ?, updated_utc = ? WHERE id = ?`, v.name, v.email, v.phone, v.address, v.notes, now, id);
  app.audit(userId, `${kind} changed`, `${id} ${v.name}`);
  return id;
}

// ---------------------------------------------------------------- quotes

export type QuoteStatus = "draft" | "sent" | "accepted";

export interface Quote {
  id: number;
  number: string;
  customer_id: number;
  body: string;
  price_cents: number;
  status: QuoteStatus;
  accepted_utc: string | null;
  created_by: number | null;
  created_utc: string;
  updated_utc: string;
}

export interface QuoteRow extends Quote {
  customer_name: string;
}

export const MAX_BODY = 20_000;
export const ACCEPTED_CANNOT_CHANGE = "This quote has been accepted, so it cannot be changed. Copy it to make a new quote.";

function quoteValues(app: App, form: Record<string, string>): { customerId: number; body: string; priceCents: number } {
  const customerId = Number(form.customerId);
  if (!Number.isInteger(customerId) || customerId <= 0) throw new Refused("Choose the customer.");
  getParty(app, "customer", customerId);
  const body = (form.body ?? "").replace(/\r\n/g, "\n").trim();
  if (!body) throw new Refused("The quote needs its text.");
  if (body.length > MAX_BODY) throw new Refused(`The quote text can be at most ${MAX_BODY.toLocaleString("en")} characters.`);
  return { customerId, body, priceCents: parseMoney(form.price ?? "") };
}

export function listQuotes(app: App, filter: { status?: string; search?: string; customerId?: number } = {}): QuoteRow[] {
  const where: string[] = [];
  const params: (string | number)[] = [];
  if (filter.status && ["draft", "sent", "accepted"].includes(filter.status)) {
    where.push("q.status = ?");
    params.push(filter.status);
  }
  if (filter.customerId) {
    where.push("q.customer_id = ?");
    params.push(filter.customerId);
  }
  if (filter.search?.trim()) {
    const like = `%${filter.search.trim()}%`;
    where.push("(q.number LIKE ? OR c.name LIKE ? OR q.body LIKE ?)");
    params.push(like, like, like);
  }
  return app.db.all<QuoteRow>(
    `SELECT q.*, c.name AS customer_name FROM quotes q JOIN customers c ON c.id = q.customer_id
     ${where.length ? "WHERE " + where.join(" AND ") : ""} ORDER BY q.id DESC LIMIT 500`,
    ...params,
  );
}

export function getQuote(app: App, id: number): QuoteRow {
  const quote = app.db.get<QuoteRow>("SELECT q.*, c.name AS customer_name FROM quotes q JOIN customers c ON c.id = q.customer_id WHERE q.id = ?", id);
  if (!quote) throw new Refused("There is no such quote.", 404);
  return quote;
}

export function createQuote(app: App, form: Record<string, string>, userId: number): number {
  const v = quoteValues(app, form);
  return app.db.transaction(() => {
    const number = nextNumber(app, "quote");
    const now = app.nowUtc();
    const { lastId } = app.db.run(
      "INSERT INTO quotes (number, customer_id, body, price_cents, status, created_by, created_utc, updated_utc) VALUES (?, ?, ?, ?, 'draft', ?, ?, ?)",
      number, v.customerId, v.body, v.priceCents, userId, now, now,
    );
    app.audit(userId, "quote added", number);
    return lastId;
  });
}

/** Changes a quote. A sent one can be changed (send it again so the customer sees the change); an accepted one cannot. */
export function updateQuote(app: App, id: number, form: Record<string, string>, userId: number): void {
  const quote = getQuote(app, id);
  if (quote.status === "accepted") throw new Refused(ACCEPTED_CANNOT_CHANGE, 409);
  const v = quoteValues(app, form);
  app.db.run("UPDATE quotes SET customer_id = ?, body = ?, price_cents = ?, updated_utc = ? WHERE id = ?", v.customerId, v.body, v.priceCents, app.nowUtc(), id);
  app.audit(userId, "quote changed", quote.number);
}

export function copyQuote(app: App, id: number, userId: number): number {
  const quote = getQuote(app, id);
  return createQuote(app, { customerId: String(quote.customer_id), body: quote.body, price: (quote.price_cents / 100).toFixed(2) }, userId);
}

/** True when the quote was changed after its latest send, so the customer's page no longer shows it. */
export function changedSinceSent(app: App, quote: Quote): boolean {
  const latest = app.db.get<{ minted_utc: string }>("SELECT minted_utc FROM issues WHERE quote_id = ? ORDER BY minted_utc DESC LIMIT 1", quote.id);
  return latest !== undefined && quote.updated_utc > latest.minted_utc;
}

export function priceText(app: App, cents: number): string {
  const symbol = getBusiness(app.db).currencySymbol;
  return `${symbol}${(cents / 100).toLocaleString("en", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}
