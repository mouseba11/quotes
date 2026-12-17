// The app's database: one SQLite file (node:sqlite, built into Node). Schema changes are numbered steps below, applied in order at
// start inside a transaction each, and recorded in schema_version; a step is never edited once released, only followed by a new one.
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { mkdirSync } from "node:fs";
import path from "node:path";

const STEPS: string[] = [
  // 1: everything the first version needs
  `
  CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
  CREATE TABLE counters (name TEXT PRIMARY KEY, next INTEGER NOT NULL);
  CREATE TABLE users (
    id INTEGER PRIMARY KEY,
    email TEXT NOT NULL UNIQUE COLLATE NOCASE,
    name TEXT NOT NULL,
    password_hash TEXT NOT NULL,
    active INTEGER NOT NULL DEFAULT 1,
    created_utc TEXT NOT NULL
  );
  CREATE TABLE sessions (
    token_hash TEXT PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id),
    created_utc TEXT NOT NULL,
    expires_utc TEXT NOT NULL
  );
  CREATE TABLE customers (
    id INTEGER PRIMARY KEY,
    name TEXT NOT NULL,
    email TEXT NOT NULL DEFAULT '',
    phone TEXT NOT NULL DEFAULT '',
    address TEXT NOT NULL DEFAULT '',
    notes TEXT NOT NULL DEFAULT '',
    created_utc TEXT NOT NULL,
    updated_utc TEXT NOT NULL
  );
  CREATE TABLE suppliers (
    id INTEGER PRIMARY KEY,
    name TEXT NOT NULL,
    email TEXT NOT NULL DEFAULT '',
    phone TEXT NOT NULL DEFAULT '',
    address TEXT NOT NULL DEFAULT '',
    notes TEXT NOT NULL DEFAULT '',
    created_utc TEXT NOT NULL,
    updated_utc TEXT NOT NULL
  );
  CREATE TABLE quotes (
    id INTEGER PRIMARY KEY,
    number TEXT NOT NULL UNIQUE,
    customer_id INTEGER NOT NULL REFERENCES customers(id),
    body TEXT NOT NULL,
    price_cents INTEGER NOT NULL CHECK (price_cents >= 0),
    status TEXT NOT NULL CHECK (status IN ('draft', 'sent', 'accepted')),
    accepted_utc TEXT,
    created_by INTEGER REFERENCES users(id),
    created_utc TEXT NOT NULL,
    updated_utc TEXT NOT NULL
  );
  CREATE TABLE issues (
    id TEXT PRIMARY KEY,
    quote_id INTEGER NOT NULL REFERENCES quotes(id),
    label TEXT NOT NULL,
    minted_utc TEXT NOT NULL,
    manifest TEXT NOT NULL,
    content_hash TEXT NOT NULL,
    html TEXT NOT NULL,
    page_hash TEXT NOT NULL,
    policy TEXT NOT NULL,
    seal_signature TEXT NOT NULL,
    page_signature TEXT NOT NULL,
    key_id TEXT NOT NULL,
    token_hash TEXT NOT NULL UNIQUE,
    sent_by INTEGER REFERENCES users(id),
    replaced_utc TEXT,
    published_utc TEXT,
    publish_error TEXT
  );
  CREATE INDEX issues_quote ON issues(quote_id);
  CREATE TABLE issue_steps (
    issue_id TEXT NOT NULL REFERENCES issues(id),
    seq INTEGER NOT NULL,
    action TEXT NOT NULL,
    at_utc TEXT NOT NULL,
    state_json TEXT NOT NULL,
    prev_hash TEXT NOT NULL,
    state_hash TEXT NOT NULL,
    signature TEXT NOT NULL,
    PRIMARY KEY (issue_id, seq)
  );
  CREATE TABLE invoices (
    id INTEGER PRIMARY KEY,
    number TEXT UNIQUE, -- given when the invoice is issued, so drafts leave no gaps
    customer_id INTEGER NOT NULL REFERENCES customers(id),
    quote_id INTEGER REFERENCES quotes(id),
    body TEXT NOT NULL,
    amount_cents INTEGER NOT NULL CHECK (amount_cents >= 0),
    status TEXT NOT NULL CHECK (status IN ('draft', 'issued', 'paid')),
    issued_date TEXT,
    due_date TEXT,
    paid_utc TEXT,
    created_by INTEGER REFERENCES users(id),
    created_utc TEXT NOT NULL,
    updated_utc TEXT NOT NULL
  );
  CREATE TABLE purchase_orders (
    id INTEGER PRIMARY KEY,
    number TEXT UNIQUE, -- given when the purchase order is issued
    supplier_id INTEGER NOT NULL REFERENCES suppliers(id),
    quote_id INTEGER REFERENCES quotes(id),
    body TEXT NOT NULL,
    amount_cents INTEGER NOT NULL CHECK (amount_cents >= 0),
    status TEXT NOT NULL CHECK (status IN ('draft', 'issued')),
    issued_date TEXT,
    created_by INTEGER REFERENCES users(id),
    created_utc TEXT NOT NULL,
    updated_utc TEXT NOT NULL
  );
  CREATE TABLE templates (
    name TEXT PRIMARY KEY,
    subject TEXT NOT NULL,
    body TEXT NOT NULL,
    active INTEGER NOT NULL DEFAULT 1
  );
  CREATE TABLE audit (
    id INTEGER PRIMARY KEY,
    at_utc TEXT NOT NULL,
    user_id INTEGER REFERENCES users(id),
    what TEXT NOT NULL,
    detail TEXT NOT NULL DEFAULT ''
  );
  INSERT INTO templates (name, subject, body) VALUES
    ('QuoteSent', 'Your quote {{QuoteNumber}} from {{BusinessName}}',
     'Hello {{CustomerName}},\n\nYour quote {{QuoteNumber}} is ready: {{QuoteLink}}\n\nThe link works until {{LinkExpires}}.\n\n{{BusinessName}}'),
    ('InvoiceIssued', 'Invoice {{InvoiceNumber}} from {{BusinessName}}',
     'Hello {{CustomerName}},\n\nPlease find invoice {{InvoiceNumber}} for {{Amount}} attached, due {{DueDate}}.\n\n{{PaymentDetails}}\n\n{{BusinessName}}'),
    ('PurchaseOrderIssued', 'Purchase order {{PurchaseOrderNumber}} from {{BusinessName}}',
     'Hello {{SupplierName}},\n\nPlease find purchase order {{PurchaseOrderNumber}} attached.\n\n{{BusinessName}}');
  `,
];

export type Row = Record<string, SQLInputValue>;

export class Db {
  readonly sql: DatabaseSync;

  constructor(file: string) {
    if (file !== ":memory:") mkdirSync(path.dirname(path.resolve(file)), { recursive: true });
    this.sql = new DatabaseSync(file);
    this.sql.exec("PRAGMA foreign_keys = ON; PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;");
    this.migrate();
  }

  private migrate(): void {
    this.sql.exec("CREATE TABLE IF NOT EXISTS schema_version (step INTEGER PRIMARY KEY, applied_utc TEXT NOT NULL)");
    const done = new Set((this.sql.prepare("SELECT step FROM schema_version").all() as { step: number }[]).map((r) => r.step));
    STEPS.forEach((step, i) => {
      const number = i + 1;
      if (done.has(number)) return;
      this.transaction(() => {
        this.sql.exec(step);
        this.sql.prepare("INSERT INTO schema_version (step, applied_utc) VALUES (?, ?)").run(number, new Date().toISOString());
      });
    });
  }

  all<T>(query: string, ...params: SQLInputValue[]): T[] {
    return this.sql.prepare(query).all(...params) as T[];
  }

  get<T>(query: string, ...params: SQLInputValue[]): T | undefined {
    return this.sql.prepare(query).get(...params) as T | undefined;
  }

  run(query: string, ...params: SQLInputValue[]): { changes: number; lastId: number } {
    const result = this.sql.prepare(query).run(...params);
    return { changes: Number(result.changes), lastId: Number(result.lastInsertRowid) };
  }

  /** Runs the work in one transaction; anything thrown rolls it all back. Nested calls join the outer one. */
  transaction<T>(work: () => T): T {
    if (this.sql.isTransaction) return work();
    this.sql.exec("BEGIN IMMEDIATE");
    try {
      const result = work();
      this.sql.exec("COMMIT");
      return result;
    } catch (error) {
      this.sql.exec("ROLLBACK");
      throw error;
    }
  }

  close(): void {
    this.sql.close();
  }
}

export function nowUtc(): string {
  return new Date().toISOString();
}
