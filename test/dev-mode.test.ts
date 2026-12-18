// Dev mode: on this computer only, the staff pages need no sign-in and are used as one built-in local account. Without it, every
// staff page still asks for a sign-in, and dev mode cannot be turned on for an app that listens beyond this computer.
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { after, describe, test } from "node:test";
import { LOCAL_EMAIL, passwordMatches } from "../src/app/auth.ts";
import { readAppSettings } from "../src/app/core.ts";
import { startApp } from "../src/app/server.ts";
import { writeDevSettings } from "../src/cli.ts";
import { makeApp, post, tempDir } from "./helpers.ts";

describe("dev mode", () => {
  const temp = tempDir();
  after(() => temp.remove());

  test("is off unless the settings turn it on, and only for a loopback host", () => {
    assert.equal(readAppSettings({ port: 0, databasePath: ":memory:" }).devMode, false);
    for (const host of ["127.0.0.1", "::1", "localhost"]) {
      assert.equal(readAppSettings({ port: 0, databasePath: ":memory:", host, devMode: true }).devMode, true, host);
    }
    for (const host of ["0.0.0.0", "192.168.1.20", "quotes.example.com"]) {
      assert.throws(() => readAppSettings({ port: 0, databasePath: ":memory:", host, devMode: true }), /for this computer only/, host);
    }
    assert.equal(readAppSettings({ port: 0, databasePath: ":memory:", devMode: "yes" }).devMode, false, "only true turns it on");
  });

  test("without it, staff pages still send you to sign in", async () => {
    const app = makeApp();
    const running = await startApp(app, { refill: false });
    try {
      const response = await fetch(`http://127.0.0.1:${running.port}/quotes`, { redirect: "manual" });
      assert.equal(response.status, 303);
      assert.match(response.headers.get("location") ?? "", /^\/login/);
    } finally {
      await running.close();
      app.db.close();
    }
  });

  test("with it, staff pages open without signing in, as the local account, with no sign-out or password", async () => {
    const app = makeApp({ settings: { devMode: true } });
    const running = await startApp(app, { refill: false });
    const base = `http://127.0.0.1:${running.port}`;
    try {
      const quotes = await fetch(`${base}/quotes`, { redirect: "manual" });
      assert.equal(quotes.status, 200);
      const body = await quotes.text();
      assert.match(body, /Local \(dev mode\)/);
      assert.doesNotMatch(body, /Sign out/);
      const login = await fetch(`${base}/login?next=%2Finvoices`, { redirect: "manual" });
      assert.equal(login.status, 303);
      assert.equal(login.headers.get("location"), "/invoices");

      const settings = await (await fetch(`${base}/settings`)).text();
      assert.doesNotMatch(settings, /Change password/);
      const change = await post(base, "", "/settings/password", { current: "", password: "a new long password" });
      assert.equal(change.status, 303);
      assert.match(decodeURIComponent(change.headers.get("location") ?? ""), /no password/);

      // a change is recorded against the local account
      assert.equal((await post(base, "", "/settings", { name: "Local Business" })).status, 303);
      const audit = app.db.get<{ email: string }>("SELECT u.email FROM audit a JOIN users u ON u.id = a.user_id WHERE a.what = 'settings changed'");
      assert.equal(audit?.email, LOCAL_EMAIL);

      // and nobody can sign in as it once dev mode is off
      const row = app.db.get<{ password_hash: string }>("SELECT password_hash FROM users WHERE email = ?", LOCAL_EMAIL)!;
      assert.equal(passwordMatches("", row.password_hash), false);
      assert.equal(app.db.all("SELECT 1 FROM users WHERE email = ?", LOCAL_EMAIL).length, 1, "made once");
    } finally {
      await running.close();
      app.db.close();
    }
  });

  test("a post from another site is still refused", async () => {
    const app = makeApp({ settings: { devMode: true } });
    const running = await startApp(app, { refill: false });
    try {
      const response = await fetch(`http://127.0.0.1:${running.port}/settings`, {
        method: "POST", redirect: "manual",
        headers: { "Content-Type": "application/x-www-form-urlencoded", Origin: "https://evil.example" },
        body: "name=Evil",
      });
      assert.equal(response.status, 403);
    } finally {
      await running.close();
      app.db.close();
    }
  });

  test("the local settings turn it on, including an app.json written before it existed", () => {
    const fresh = path.join(temp.dir, "fresh");
    writeDevSettings(fresh);
    assert.equal(JSON.parse(readFileSync(path.join(fresh, "app.json"), "utf8")).devMode, true);

    const older = path.join(temp.dir, "older");
    mkdirSync(older, { recursive: true });
    writeFileSync(path.join(older, "app.json"), JSON.stringify({ host: "127.0.0.1", port: 5200, databasePath: "x.db" }));
    writeDevSettings(older);
    assert.equal(JSON.parse(readFileSync(path.join(older, "app.json"), "utf8")).devMode, true);
  });
});
