// One entry point for every role, so the app, the Edge Cache and the Edge Runners are built and shipped together:
//   node src/cli.ts app    <app.json>           the staff app (and the runners' private endpoints)
//   node src/cli.ts cache  <cache.json>         the Edge Cache
//   node src/cli.ts runner <runner.json>        one Edge Runner (start as many as wanted, each with its own file and ports)
//   node src/cli.ts keys   <folder>             makes the signing and link keys (never overwrites)
//   node src/cli.ts user   <app.json> <email> <name>   adds a staff account (password from QUOTES_PASSWORD, or asked for)
//   node src/cli.ts dev    <folder>             writes a local set of settings if there are none, then runs the app, the
//                                               cache and two runners together, each on its own ports; the app is in dev
//                                               mode, with no sign-in
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline/promises";
import { fileURLToPath } from "node:url";
import { addUser } from "./app/auth.ts";
import { App, appSettingsFromFile } from "./app/core.ts";
import { Db } from "./app/db.ts";
import { generateKeys } from "./app/keys.ts";
import { startApp } from "./app/server.ts";
import { cacheSettingsFromFile, startCache } from "./edge/cache.ts";
import { runnerSettingsFromFile, startRunner } from "./edge/runner.ts";

const self = fileURLToPath(import.meta.url);

function usage(): never {
  console.error("Usage: node src/cli.ts app|cache|runner <settings.json> · keys <folder> · user <app.json> <email> <name> · dev <folder>");
  process.exit(2);
}

function stopOnSignal(close: () => Promise<void>): void {
  const stop = () => {
    close().then(() => process.exit(0), () => process.exit(1));
  };
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
}

/** The local set: the app on 5200, the cache on 5201, runner 1 on 5210 (push 5211), runner 2 on 5220 (push 5221). */
export function writeDevSettings(folder: string): void {
  const dir = path.resolve(folder);
  const keys = path.join(dir, "keys");
  const data = path.resolve("data");
  const local = "127.0.0.1";
  const files: Record<string, unknown> = {
    "app.json": {
      host: local, port: 5200, databasePath: path.join(data, "quotes.db"),
      signingKeyPath: path.join(keys, "signing.pem"), linkKeyPath: path.join(keys, "link.key"),
      publicBaseUrl: "http://127.0.0.1:5210", edgeCacheUrl: "http://127.0.0.1:5201",
      relayAllowedAddresses: [local], cacheSyncMinutes: 10, sessionHours: 12, secureCookies: false, devMode: true,
    },
    "cache.json": {
      host: local, port: 5201, storePath: path.join(data, "cache"), publicKeyPath: path.join(keys, "public.pem"), appAddresses: [local],
      runners: [{ name: "runner1", url: "http://127.0.0.1:5211" }, { name: "runner2", url: "http://127.0.0.1:5221" }], syncSeconds: 60,
    },
    "runner1.json": {
      name: "runner1", host: local, publicPort: 5210, pushPort: 5211, storePath: path.join(data, "runner1"), publicKeyPath: path.join(keys, "public.pem"),
      pushAllowedAddresses: [local], appUrl: "http://127.0.0.1:5200", requestsPerMinute: 60, actionsPerMinute: 20,
    },
    "runner2.json": {
      name: "runner2", host: local, publicPort: 5220, pushPort: 5221, storePath: path.join(data, "runner2"), publicKeyPath: path.join(keys, "public.pem"),
      pushAllowedAddresses: [local], appUrl: "http://127.0.0.1:5200", requestsPerMinute: 60, actionsPerMinute: 20,
    },
  };
  mkdirSync(dir, { recursive: true });
  for (const [name, value] of Object.entries(files)) {
    const file = path.join(dir, name);
    if (!existsSync(file)) {
      writeFileSync(file, JSON.stringify(value, null, 2) + "\n");
      console.log(`wrote ${file}`);
    }
  }
  // a local app.json written before dev mode existed: turn it on, so the local set needs no sign-in either
  const appFile = path.join(dir, "app.json");
  const app = JSON.parse(readFileSync(appFile, "utf8")) as Record<string, unknown>;
  if (!("devMode" in app)) {
    writeFileSync(appFile, JSON.stringify({ ...app, devMode: true }, null, 2) + "\n");
    console.log(`turned on devMode in ${appFile}`);
  }
  if (!existsSync(path.join(keys, "signing.pem"))) {
    generateKeys(keys);
    console.log(`made keys in ${keys}`);
  }
}

async function main(): Promise<void> {
  const [role, file, ...rest] = process.argv.slice(2);
  if (!role || !file) usage();
  switch (role) {
    case "app": {
      const settings = appSettingsFromFile(file);
      const app = new App(new Db(settings.databasePath), settings);
      const running = await startApp(app);
      console.log(`app: staff pages on http://${settings.host}:${running.port}`);
      if (settings.devMode) console.log("app: dev mode: no sign-in, for this computer only");
      else if (!app.db.get("SELECT 1 FROM users")) console.warn(`app: there is no staff account yet; add one with: node src/cli.ts user ${file} <email> <name>`);
      stopOnSignal(async () => {
        await running.close();
        app.db.close();
      });
      return;
    }
    case "cache": {
      const running = await startCache(cacheSettingsFromFile(file));
      console.log(`cache: on http://${running.settings.host}:${running.port}, ${running.settings.runners.length} runner(s)`);
      stopOnSignal(running.close);
      return;
    }
    case "runner": {
      const running = await startRunner(runnerSettingsFromFile(file));
      console.log(`${running.settings.name}: customers on http://${running.settings.host}:${running.publicPort}, pushes on ${running.pushPort}`);
      stopOnSignal(running.close);
      return;
    }
    case "keys": {
      const files = generateKeys(file);
      console.log(`Signing key (keep secret, app only): ${files.signing}\nLink key (keep secret, app only): ${files.link}\nPublic key (for the Edge Cache and runners): ${files.publicKey}`);
      return;
    }
    case "user": {
      const [email, ...nameParts] = rest;
      if (!email || nameParts.length === 0) usage();
      let password = process.env.QUOTES_PASSWORD ?? "";
      if (!password) {
        const rl = createInterface({ input: process.stdin, output: process.stdout });
        password = await rl.question("Password (at least 12 characters): ");
        rl.close();
      }
      const settings = appSettingsFromFile(file);
      const app = new App(new Db(settings.databasePath), settings);
      addUser(app, email, nameParts.join(" "), password);
      app.db.close();
      console.log(`Added ${email}.`);
      return;
    }
    case "dev": {
      writeDevSettings(file);
      const children: ChildProcess[] = [];
      const run = (name: string, args: string[]) => {
        const child = spawn(process.execPath, [self, ...args], { stdio: ["ignore", "pipe", "pipe"] });
        const prefix = (chunk: Buffer) => chunk.toString().split("\n").filter(Boolean).map((l) => `[${name}] ${l}`).join("\n") + "\n";
        child.stdout!.on("data", (c: Buffer) => process.stdout.write(prefix(c)));
        child.stderr!.on("data", (c: Buffer) => process.stderr.write(prefix(c)));
        child.on("exit", (code) => {
          console.log(`[${name}] stopped (${code})`);
        });
        children.push(child);
      };
      const dir = path.resolve(file);
      run("runner1", ["runner", path.join(dir, "runner1.json")]);
      run("runner2", ["runner", path.join(dir, "runner2.json")]);
      // the cache compares the runners as soon as it starts: give them a moment to listen first
      setTimeout(() => {
        run("cache", ["cache", path.join(dir, "cache.json")]);
        run("app", ["app", path.join(dir, "app.json")]);
      }, 1000);
      const stop = () => {
        for (const child of children) child.kill("SIGTERM");
        setTimeout(() => process.exit(0), 500);
      };
      process.once("SIGINT", stop);
      process.once("SIGTERM", stop);
      return;
    }
    default:
      usage();
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === self) {
  main().catch((error) => {
    console.error((error as Error).message);
    process.exit(1);
  });
}
