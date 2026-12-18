// The staff pages' shared parts: the layout, the stylesheet, and small helpers for forms, tables and notices. Plain HTML, no script.
import { esc } from "./html.ts";
import type { User } from "./auth.ts";

export const STAFF_POLICY = "default-src 'self'; style-src 'self'; img-src 'self' data:; form-action 'self'; frame-ancestors 'none'; base-uri 'none'";

export const CSS = `
:root { --ink: #1f2328; --muted: #59636e; --line: #d1d9e0; --soft: #f6f8fa; --accent: #0b5cad; --ok: #1a7f37; --bad: #b42318; --warn: #9a6700; }
* { box-sizing: border-box; }
body { margin: 0; font: 15px/1.5 system-ui, -apple-system, "Segoe UI", Roboto, sans-serif; color: var(--ink); background: var(--soft); }
a { color: var(--accent); }
header.top { background: #fff; border-bottom: 1px solid var(--line); }
header.top .in { max-width: 1100px; margin: 0 auto; padding: 10px 16px; display: flex; gap: 18px; align-items: center; flex-wrap: wrap; }
header.top .brand { font-weight: 700; color: var(--ink); text-decoration: none; margin-right: 8px; }
header.top nav { display: flex; gap: 14px; flex-wrap: wrap; flex: 1; }
header.top nav a { text-decoration: none; color: var(--muted); padding: 4px 0; border-bottom: 2px solid transparent; }
header.top nav a.on { color: var(--ink); border-bottom-color: var(--accent); }
header.top form { margin: 0; }
main { max-width: 1100px; margin: 0 auto; padding: 20px 16px 60px; }
h1 { font-size: 1.5rem; margin: 0 0 16px; display: flex; gap: 12px; align-items: center; flex-wrap: wrap; }
h2 { font-size: 1.1rem; margin: 28px 0 10px; }
.card { background: #fff; border: 1px solid var(--line); border-radius: 8px; padding: 18px; margin-bottom: 16px; }
table { width: 100%; border-collapse: collapse; background: #fff; border: 1px solid var(--line); border-radius: 8px; overflow: hidden; }
th, td { text-align: left; padding: 8px 10px; border-bottom: 1px solid var(--line); vertical-align: top; }
th { background: var(--soft); font-weight: 600; font-size: .85rem; color: var(--muted); }
td.num, th.num { text-align: right; white-space: nowrap; }
tr:last-child td { border-bottom: 0; }
label { display: block; font-weight: 600; margin: 12px 0 4px; }
label .hint { font-weight: 400; color: var(--muted); }
input[type=text], input[type=email], input[type=password], input[type=number], select, textarea { width: 100%; font: inherit; padding: 8px 10px; border: 1px solid var(--line); border-radius: 6px; background: #fff; }
textarea { min-height: 220px; resize: vertical; }
textarea.short { min-height: 80px; }
.row { display: grid; grid-template-columns: repeat(auto-fit, minmax(220px, 1fr)); gap: 0 16px; }
button, .button { display: inline-block; font: inherit; padding: 8px 16px; border-radius: 6px; border: 1px solid var(--accent); background: var(--accent); color: #fff; cursor: pointer; text-decoration: none; }
button.quiet, .button.quiet { background: #fff; color: var(--accent); }
button.danger { background: #fff; color: var(--bad); border-color: var(--bad); }
.actions { display: flex; gap: 8px; flex-wrap: wrap; margin-top: 16px; align-items: center; }
.actions form { margin: 0; }
.notice { padding: 10px 14px; border-radius: 6px; margin-bottom: 16px; border: 1px solid; }
.notice.ok { background: #dafbe1; border-color: #aceebb; color: #0f5323; }
.notice.bad { background: #ffebe9; border-color: #ffcecb; color: #82071e; }
.notice.warn { background: #fff8c5; border-color: #f2e08a; color: #4d2d00; }
.badge { display: inline-block; font-size: .75rem; font-weight: 600; padding: 2px 8px; border-radius: 10px; background: var(--soft); border: 1px solid var(--line); color: var(--muted); text-transform: capitalize; }
.badge.sent, .badge.issued { background: #ddf4ff; border-color: #b6e3ff; color: #0b5cad; }
.badge.accepted, .badge.paid { background: #dafbe1; border-color: #aceebb; color: var(--ok); }
.badge.overdue, .badge.replaced { background: #ffebe9; border-color: #ffcecb; color: var(--bad); }
.muted { color: var(--muted); }
.pre { white-space: pre-wrap; overflow-wrap: anywhere; }
.mono { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: .85rem; overflow-wrap: anywhere; }
.filters { display: flex; gap: 8px; flex-wrap: wrap; margin-bottom: 12px; align-items: center; }
.filters input[type=text] { width: auto; min-width: 240px; }
.filters select { width: auto; }
.signin { max-width: 380px; margin: 80px auto; }
dl.facts { display: grid; grid-template-columns: max-content 1fr; gap: 4px 16px; margin: 0; }
dl.facts dt { color: var(--muted); }
dl.facts dd { margin: 0; }
`;

export interface PageOptions {
  title: string;
  user: User | null;
  section?: string;
  notice?: { kind: "ok" | "bad" | "warn"; text: string } | null;
}

const SECTIONS: [string, string][] = [
  ["quotes", "Quotes"],
  ["customers", "Customers"],
  ["invoices", "Invoices"],
  ["purchase-orders", "Purchase orders"],
  ["suppliers", "Suppliers"],
  ["edge", "Customer pages"],
  ["settings", "Settings"],
];

export function layout(options: PageOptions, body: string): string {
  const nav = options.user
    ? `<nav>${SECTIONS.map(([key, label]) => `<a href="/${key}"${options.section === key ? ' class="on"' : ""}>${label}</a>`).join("")}</nav>
       <span class="muted">${esc(options.user.name)}</span>
       ${options.user.local ? "" : `<form method="post" action="/logout"><button class="quiet" type="submit">Sign out</button></form>`}`
    : "";
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(options.title)} · Quotes</title>
<link rel="stylesheet" href="/static/app.css">
</head>
<body>
<header class="top"><div class="in"><a class="brand" href="/">Quotes</a>${nav}</div></header>
<main>
${options.notice ? `<div class="notice ${options.notice.kind}" role="status">${esc(options.notice.text)}</div>` : ""}
${body}
</main>
</body>
</html>`;
}

export function badge(text: string, kind = text): string {
  return `<span class="badge ${esc(kind)}">${esc(text)}</span>`;
}

export function field(label: string, name: string, value: string, options: { type?: string; hint?: string; required?: boolean; textarea?: "long" | "short"; placeholder?: string } = {}): string {
  const hint = options.hint ? ` <span class="hint">${esc(options.hint)}</span>` : "";
  const required = options.required ? " required" : "";
  const placeholder = options.placeholder ? ` placeholder="${esc(options.placeholder)}"` : "";
  const control = options.textarea
    ? `<textarea id="${esc(name)}" name="${esc(name)}"${options.textarea === "short" ? ' class="short"' : ""}${required}${placeholder}>${esc(value)}</textarea>`
    : `<input id="${esc(name)}" type="${options.type ?? "text"}" name="${esc(name)}" value="${esc(value)}"${required}${placeholder}>`;
  return `<label for="${esc(name)}">${esc(label)}${hint}</label>${control}`;
}

export function select(label: string, name: string, choices: { value: string; text: string }[], chosen: string, options: { blank?: string } = {}): string {
  const blank = options.blank !== undefined ? `<option value="">${esc(options.blank)}</option>` : "";
  return `<label for="${esc(name)}">${esc(label)}</label><select id="${esc(name)}" name="${esc(name)}">${blank}${choices
    .map((c) => `<option value="${esc(c.value)}"${c.value === chosen ? " selected" : ""}>${esc(c.text)}</option>`)
    .join("")}</select>`;
}

/** A one-button form (posts need a form; links cannot change anything). */
export function button(action: string, text: string, kind: "" | "quiet" | "danger" = ""): string {
  return `<form method="post" action="${esc(action)}"><button type="submit"${kind ? ` class="${kind}"` : ""}>${esc(text)}</button></form>`;
}

export function table(headings: string[], rows: string[][], empty: string, numeric: number[] = []): string {
  if (rows.length === 0) return `<div class="card muted">${esc(empty)}</div>`;
  const th = headings.map((h, i) => `<th${numeric.includes(i) ? ' class="num"' : ""}>${esc(h)}</th>`).join("");
  const body = rows.map((r) => `<tr>${r.map((c, i) => `<td${numeric.includes(i) ? ' class="num"' : ""}>${c}</td>`).join("")}</tr>`).join("");
  return `<table><thead><tr>${th}</tr></thead><tbody>${body}</tbody></table>`;
}

/** A notice carried across a redirect in the address (?ok=... or ?bad=...). */
export function noticeFrom(url: URL): PageOptions["notice"] {
  const ok = url.searchParams.get("ok");
  if (ok) return { kind: "ok", text: ok.slice(0, 500) };
  const bad = url.searchParams.get("bad");
  if (bad) return { kind: "bad", text: bad.slice(0, 500) };
  return null;
}

export function withNotice(path: string, kind: "ok" | "bad", text: string): string {
  return `${path}${path.includes("?") ? "&" : "?"}${kind}=${encodeURIComponent(text)}`;
}
