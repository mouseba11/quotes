// The mutation check: each mutant breaks one rule that matters (a signature check, an address guard, an expiry, a chain link, a
// state rule). For each, the code is changed, the tests are run, and the code is put back. A mutant the tests do not catch
// "survives": a rule no test holds in place. Run: node scripts/mutation-check.ts
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";

interface Mutant {
  name: string;
  file: string;
  from: string;
  to: string;
}

const MUTANTS: Mutant[] = [
  { name: "a push's page is not checked against its seal", file: "src/edge/page-store.ts", from: "if (!this.seal.pageIsOurs(Buffer.from(push.html, \"utf8\"), push.pageHash, push.pageSignature)) return", to: "if (false) return" },
  { name: "a push's signature is not checked", file: "src/edge/page-store.ts", from: "if (!this.seal.verify(text, push.pushSignature)) return", to: "if (false) return" },
  { name: "an expired push is kept", file: "src/edge/page-store.ts", from: "if (expires <= this.now()) return EXPIRED;", to: "" },
  { name: "a page is live at its expiry second", file: "src/edge/page-store.ts", from: "return expires !== null && expires > this.now();", to: "return expires !== null && expires >= this.now();" },
  { name: "a held page can be replaced", file: "src/edge/page-store.ts", from: "return { outcome: \"refused\", reason: DIFFERENT_PAGE };", to: "" },
  { name: "a damaged page on disk is served", file: "src/edge/page-store.ts", from: "if (!this.seal.pageIsOurs(page, meta.pageHash, meta.pageSignature)) throw new PageDamagedError(hash);", to: "" },
  { name: "a key from another app is accepted", file: "src/edge/page-store.ts", from: "if (push.keyId !== this.seal.keyId) return", to: "if (false) return" },
  { name: "the runner serves a page under any label", file: "src/edge/runner.ts", from: "if (!found || found.meta.label !== link.label) return notFound(ctx);", to: "if (!found) return notFound(ctx);" },
  { name: "the runner's push port answers anyone", file: "src/edge/runner.ts", from: "if (settings.pushAllowedAddresses.includes(ctx.remote)) return true;", to: "return true;" },
  { name: "the cache answers anyone", file: "src/edge/cache.ts", from: "if (settings.appAddresses.includes(ctx.remote)) return true;", to: "return true;" },
  { name: "the cache sends a runner what it already holds", file: "src/edge/cache.ts", from: "const missing = ours.filter((h) => !held.has(h));", to: "const missing = ours;" },
  { name: "the relay passes on an unsigned state", file: "src/edge/state-relay.ts", from: "if (!this.seal.verify(stateDocText(state.document), state.signature)) return null;", to: "" },
  { name: "the relay passes on another page's state", file: "src/edge/state-relay.ts", from: "doc.pageHash !== page.pageHash", to: "false" },
  { name: "the relay lets an older state replace a newer one", file: "src/edge/state-relay.ts", from: "if (kept && kept.seq > seq) return kept.state;", to: "" },
  { name: "the relay forwards any action", file: "src/edge/state-relay.ts", from: "!(ACTIONS as readonly string[]).includes(tap.action) || ", to: "" },
  { name: "the relay trusts the page's own page hash", file: "src/edge/state-relay.ts", from: "JSON.stringify({ pageHash: page.pageHash, fromState: tap.fromState, action: tap.action })", to: "body.toString(\"utf8\")" },
  { name: "the app's page endpoints answer anyone", file: "src/app/server.ts", from: "if (!app.settings.relayAllowedAddresses.includes(ctx.remote)) return text(ctx.res, 404, \"Not found.\");", to: "" },
  { name: "the app accepts a tap from an old step", file: "src/app/issues.ts", from: "if (tap.fromState !== last.state_hash) return answer(409, STALE, current());", to: "" },
  { name: "the app accepts on a replaced page", file: "src/app/issues.ts", from: "if (issue.replaced_utc) return answer(409, REPLACED, current());", to: "" },
  { name: "the app accepts twice", file: "src/app/issues.ts", from: "if (state.acceptedAt) return answer(409, ALREADY_ACCEPTED, current());", to: "" },
  { name: "the app answers an expired link", file: "src/app/issues.ts", from: "if (isExpired(app, issue)) return answer(410, LINK_EXPIRED, null);", to: "" },
  { name: "the app answers for a changed page or chain", file: "src/app/issues.ts", from: "if (!isIntact(keys, sealed(issue)) || !chainIsIntact(keys, issue, chain)) {", to: "if (false) {" },
  { name: "a chain step need not follow the one before", file: "src/app/issues.ts", from: "if (s.issue_id !== issue.id || s.seq !== i || s.prev_hash !== prev) return false;", to: "if (s.issue_id !== issue.id) return false;" },
  { name: "a changed page is published", file: "src/app/issues.ts", from: "if (!isIntact(app.keys(), sealed(issue))) return record(", to: "if (false) return record(" },
  { name: "a tap with another page's hash is accepted", file: "src/app/issues.ts", from: "if (tap.pageHash !== issue.page_hash) return answer(404, NOT_FOUND, null);", to: "" },
  { name: "a post from another site is let through", file: "src/app/auth.ts", from: "return new URL(from).host === host;", to: "return true;" },
  { name: "a session never expires", file: "src/app/auth.ts", from: "|| row.expires_utc <= app.nowUtc()", to: "" },
  { name: "a switched-off account signs in", file: "src/app/auth.ts", from: "if (!row || !ok || !row.active)", to: "if (!row || !ok)" },
  { name: "a number already used is given again", file: "src/app/core.ts", from: "if (!app.db.get(`SELECT 1 FROM ${table} WHERE number = ?`, number)) {", to: "if (true) {" },
  { name: "an issued invoice is issued again", file: "src/app/documents.ts", from: "if (invoice.status !== \"draft\") throw new Refused(\"This invoice has already been issued.\", 409);", to: "" },
  { name: "an accepted quote can be changed", file: "src/app/records.ts", from: "if (quote.status === \"accepted\") throw new Refused(ACCEPTED_CANNOT_CHANGE, 409);", to: "" },
  { name: "a template token with no value is left empty", file: "src/app/core.ts", from: "if (value === undefined) throw new Refused(", to: "if (false) throw new Refused(" },
];

function runTests(): boolean {
  try {
    execFileSync(process.execPath, ["--test", "--test-reporter=dot", "test/"], { stdio: "pipe", timeout: 300_000 });
    return true;
  } catch {
    return false;
  }
}

if (!runTests()) {
  console.error("The tests fail before any mutant: fix them first.");
  process.exit(2);
}
const survived: string[] = [];
for (const m of MUTANTS) {
  const original = readFileSync(m.file, "utf8");
  const count = original.split(m.from).length - 1;
  if (count !== 1) {
    console.error(`MUTANT NOT APPLIED (${count} matches): ${m.name} in ${m.file}`);
    survived.push(`${m.name} (not applied)`);
    continue;
  }
  writeFileSync(m.file, original.replace(m.from, m.to));
  try {
    const passed = runTests();
    console.log(`${passed ? "SURVIVED" : "caught  "}  ${m.name}`);
    if (passed) survived.push(m.name);
  } finally {
    writeFileSync(m.file, original);
  }
}
console.log(`\n${MUTANTS.length - survived.length} of ${MUTANTS.length} caught.`);
if (survived.length) process.exit(1);
