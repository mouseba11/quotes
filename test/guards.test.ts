// Who may talk to whom: the runner's push port only to the Edge Cache, the Edge Cache only to the app, the app's page endpoints
// only to the runners. Anyone else gets the same "not found" as an address that does not exist.
import assert from "node:assert/strict";
import path from "node:path";
import { after, describe, test } from "node:test";
import { startApp } from "../src/app/server.ts";
import { readCacheSettings, startCache } from "../src/edge/cache.ts";
import { readRunnerSettings, startRunner } from "../src/edge/runner.ts";
import { makeApp, makeKeys, tempDir } from "./helpers.ts";

describe("address guards", () => {
  const temp = tempDir();
  after(() => temp.remove());
  const { keys, files } = makeKeys(temp.dir);
  const elsewhere = "10.255.255.1";

  test("a runner's push port answers only the addresses allowed to push, and its public port has no push routes", async () => {
    const runner = await startRunner(readRunnerSettings({
      publicPort: 0, pushPort: 0, storePath: path.join(temp.dir, "r"), publicKeyPath: files.publicKey, pushAllowedAddresses: [elsewhere],
    }));
    try {
      assert.equal((await fetch(`http://127.0.0.1:${runner.pushPort}/inventory`)).status, 404);
      assert.equal((await fetch(`http://127.0.0.1:${runner.pushPort}/push`, { method: "POST", body: "{}" })).status, 404);
      assert.equal((await fetch(`http://127.0.0.1:${runner.publicPort}/push`, { method: "POST", body: "{}" })).status, 404);
    } finally {
      await runner.close();
    }
    const allowed = await startRunner(readRunnerSettings({
      publicPort: 0, pushPort: 0, storePath: path.join(temp.dir, "r2"), publicKeyPath: files.publicKey, pushAllowedAddresses: ["127.0.0.1"],
    }));
    try {
      assert.deepEqual(await (await fetch(`http://127.0.0.1:${allowed.pushPort}/inventory`)).json(), { pages: [] });
      assert.equal((await fetch(`http://127.0.0.1:${allowed.pushPort}/push`, { method: "POST", body: "not json" })).status, 400);
    } finally {
      await allowed.close();
    }
  });

  test("the Edge Cache answers only the app's addresses", async () => {
    const cache = await startCache(readCacheSettings({ port: 0, storePath: path.join(temp.dir, "c"), publicKeyPath: files.publicKey, appAddresses: [elsewhere] }));
    try {
      for (const [method, route] of [["GET", "/inventory"], ["GET", "/status"], ["POST", "/sync"], ["POST", "/push"]]) {
        assert.equal((await fetch(`http://127.0.0.1:${cache.port}${route}`, { method })).status, 404, route);
      }
    } finally {
      await cache.close();
    }
  });

  test("the app's page endpoints answer only the runners' addresses", async () => {
    const app = makeApp({ keys, settings: { relayAllowedAddresses: [elsewhere] } });
    const running = await startApp(app, { refill: false });
    try {
      const guid = "00000000-0000-0000-0000-000000000000";
      const state = await fetch(`http://127.0.0.1:${running.port}/api/sealed/${guid}`);
      assert.equal(state.status, 404);
      assert.equal(await state.text(), "Not found.", "not the app's own JSON answer");
      assert.equal((await fetch(`http://127.0.0.1:${running.port}/api/sealed/${guid}/act`, { method: "POST", body: "{}" })).status, 404);
      app.settings.relayAllowedAddresses = ["127.0.0.1"];
      const allowed = await fetch(`http://127.0.0.1:${running.port}/api/sealed/${guid}`);
      assert.equal(allowed.status, 404);
      assert.deepEqual(await allowed.json(), { error: "This link is not known. Please check it, or ask us to send it again.", state: null });
    } finally {
      await running.close();
    }
  });
});
