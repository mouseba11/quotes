// The customer's page for a sent quote: one self-contained HTML file, made once when the quote is sent and never changed. It holds
// everything the customer sees; its small script asks for the page's state and sends the customer's acceptance, both to the runner
// it came from (beside its own address). Its security policy allows only that script and that style, by their hashes.
import { createHash } from "node:crypto";
import { esc } from "./html.ts";

/** What was sent, as stored (the manifest). Its hash is the content hash the seal covers. */
export interface Manifest {
  version: 1;
  issueId: string;
  quoteNumber: string;
  sentUtc: string;
  expiresUtc: string;
  business: { name: string; address: string; email: string; phone: string; registrationLabel: string; registrationNumber: string; terms: string };
  customer: { name: string };
  body: string;
  priceText: string;
  /** The dates as shown, in the business's time zone. */
  sentText: string;
  expiresText: string;
}

const STYLE = `
:root { color-scheme: light; --ink: #1f2328; --muted: #59636e; --line: #d1d9e0; --accent: #0b5cad; --ok: #1a7f37; --bad: #b42318; }
* { box-sizing: border-box; }
body { margin: 0; font: 16px/1.5 system-ui, -apple-system, "Segoe UI", Roboto, sans-serif; color: var(--ink); background: #f6f8fa; }
main { max-width: 760px; margin: 0 auto; padding: 24px 16px 48px; }
.sheet { background: #fff; border: 1px solid var(--line); border-radius: 8px; padding: 28px; }
header { display: flex; justify-content: space-between; gap: 16px; flex-wrap: wrap; border-bottom: 1px solid var(--line); padding-bottom: 16px; }
h1 { font-size: 1.4rem; margin: 0 0 4px; }
.from { color: var(--muted); font-size: .9rem; white-space: pre-line; }
.meta { text-align: right; font-size: .9rem; color: var(--muted); }
.meta strong { display: block; color: var(--ink); font-size: 1.1rem; }
.for { margin: 20px 0 8px; color: var(--muted); }
.body { white-space: pre-wrap; overflow-wrap: anywhere; margin: 0 0 20px; }
.total { display: flex; justify-content: space-between; align-items: baseline; border-top: 2px solid var(--ink); padding-top: 12px; font-size: 1.2rem; }
.total strong { font-size: 1.5rem; }
.terms { white-space: pre-line; color: var(--muted); font-size: .85rem; margin-top: 20px; }
.act { margin-top: 24px; padding: 20px; border: 1px solid var(--line); border-radius: 8px; background: #fff; }
.act p { margin: 0 0 12px; }
button { font: inherit; padding: 10px 22px; border-radius: 6px; border: 1px solid var(--accent); background: var(--accent); color: #fff; cursor: pointer; }
button.quiet { background: #fff; color: var(--accent); }
button[disabled] { opacity: .5; cursor: default; }
.ok { color: var(--ok); font-weight: 600; }
.bad { color: var(--bad); }
.stamp { margin-top: 16px; font-size: .75rem; color: var(--muted); text-align: center; font-family: ui-monospace, monospace; }
[hidden] { display: none !important; }
@media print { body { background: #fff; } .act { display: none; } .sheet { border: 0; padding: 0; } }
`;

// The page's script. It reads the state from "{page}.state" and sends taps to "{page}.act"; the state it is given names the
// step (stateHash) each tap is made from, so a tap from an old view is refused rather than applied to something else.
const SCRIPT = `
(function () {
  var base = location.pathname.replace(/\\.html$/, "");
  var box = document.getElementById("act");
  var status = document.getElementById("status");
  var ask = document.getElementById("ask");
  var confirmBox = document.getElementById("confirm");
  var accept = document.getElementById("accept");
  var yes = document.getElementById("yes");
  var no = document.getElementById("no");
  var current = null;
  function show(answer) {
    if (answer && answer.state) current = answer.state;
    var error = answer && answer.error;
    var s = current;
    box.hidden = false; ask.hidden = true; confirmBox.hidden = true;
    status.className = ""; status.textContent = "";
    if (s && s.acceptedAt) {
      status.className = "ok";
      status.textContent = "Accepted on " + s.acceptedText + ". Thank you, we will be in touch.";
      return;
    }
    if (s && s.replaced) {
      status.className = "bad";
      status.textContent = "This quote has been replaced by a newer one. Please use the latest link we sent you.";
      return;
    }
    if (s) ask.hidden = false;
    if (error || !s) {
      status.className = "bad";
      status.textContent = error || "This page cannot reach us just now. Please try again later.";
    }
  }
  function request(method, suffix, body) {
    accept.disabled = true; yes.disabled = true;
    return fetch(base + suffix, { method: method, headers: body ? { "Content-Type": "application/json" } : {}, body: body ? JSON.stringify(body) : undefined, cache: "no-store" })
      .then(function (r) { return r.json().catch(function () { return { error: "This page cannot reach us just now. Please try again later.", state: null }; }); })
      .catch(function () { return { error: "This page cannot reach us just now. Please try again later.", state: null }; })
      .then(function (a) { accept.disabled = false; yes.disabled = false; show(a); });
  }
  accept.addEventListener("click", function () { ask.hidden = true; confirmBox.hidden = false; });
  no.addEventListener("click", function () { confirmBox.hidden = true; ask.hidden = false; });
  yes.addEventListener("click", function () {
    if (!current) return;
    request("POST", ".act", { fromState: current.stateHash, action: "accept" });
  });
  request("GET", ".state", null);
})();
`;

function sha256Base64(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("base64");
}

/** The page's security policy: nothing but its own script and style, and requests back to where it came from. */
export const POLICY = [
  "default-src 'none'",
  `script-src 'sha256-${sha256Base64(SCRIPT)}'`,
  `style-src 'sha256-${sha256Base64(STYLE)}'`,
  "connect-src 'self'",
  "img-src 'none'",
  "base-uri 'none'",
  "form-action 'none'",
].join("; ");

export function customerPage(m: Manifest, stampText: string): string {
  const b = m.business;
  const contact = [b.address, [b.phone, b.email].filter(Boolean).join(" · "), b.registrationNumber ? `${b.registrationLabel || "Registration"} ${b.registrationNumber}` : ""]
    .filter(Boolean)
    .join("\n");
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow">
<title>Quote ${esc(m.quoteNumber)} from ${esc(b.name)}</title>
<style>${STYLE}</style>
</head>
<body>
<main>
<div class="sheet">
<header>
<div><h1>${esc(b.name)}</h1><div class="from">${esc(contact)}</div></div>
<div class="meta">Quote<strong>${esc(m.quoteNumber)}</strong>${esc(m.sentText)}</div>
</header>
<p class="for">Prepared for <strong>${esc(m.customer.name)}</strong></p>
<div class="body">${esc(m.body)}</div>
<div class="total"><span>Total</span><strong>${esc(m.priceText)}</strong></div>
${b.terms ? `<div class="terms">${esc(b.terms)}</div>` : ""}
</div>
<section class="act" id="act" hidden>
<p id="status" role="status"></p>
<div id="ask" hidden><p>Happy with this quote?</p><button id="accept" type="button">Accept quote</button></div>
<div id="confirm" hidden><p>Accept quote ${esc(m.quoteNumber)} for ${esc(m.priceText)}?</p><button id="yes" type="button">Yes, accept</button> <button id="no" class="quiet" type="button">Not yet</button></div>
</section>
<p class="stamp">${esc(stampText)} · This link works until ${esc(m.expiresText)}</p>
</main>
<script>${SCRIPT}</script>
</body>
</html>
`;
}
