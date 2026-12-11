/**
 * The non-interactive parts of the guided setup. Run with: npm test
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import {
  buildConfig, copyVaultTemplate, defaultAliases, listObsidianVaults, readEnvWebhook, splitList, writeEnvWebhook,
} from "../lib/setup.mjs";

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "setup-"));

test("lists Obsidian's vaults, open and recent first, skipping missing folders", () => {
  const dir = tmp();
  const a = path.join(dir, "A");
  const b = path.join(dir, "B");
  const c = path.join(dir, "C");
  fs.mkdirSync(a);
  fs.mkdirSync(b);
  fs.mkdirSync(c);
  const registry = path.join(dir, "obsidian.json");
  fs.writeFileSync(registry, JSON.stringify({
    vaults: {
      x: { path: a, ts: 100 },
      y: { path: b, ts: 50, open: true },
      z: { path: c, ts: 300 },
      gone: { path: path.join(dir, "gone"), ts: 999 },
    },
  }));
  assert.deepEqual(listObsidianVaults(registry), [b, c, a]);
  assert.deepEqual(listObsidianVaults(path.join(dir, "nope.json")), []);
});

test("default aliases and list parsing", () => {
  assert.deepEqual(defaultAliases("Dana Reyes"), ["Dana Reyes", "Dana"]);
  assert.deepEqual(defaultAliases("Dana"), ["Dana"]);
  assert.deepEqual(defaultAliases(""), []);
  assert.deepEqual(splitList(" a, b ,, a,c "), ["a", "b", "c"]);
});

test("buildConfig sets the answers and keeps everything else", () => {
  const base = {
    vaultPath: "/old",
    model: "custom-model",
    personQuestions: { money: true },
    sources: { fathom: { enabled: true, aliases: ["Old Co"], mcpUrl: "https://x" }, wispr: { enabled: true } },
  };
  const cfg = buildConfig(base, {
    vaultPath: "/new",
    ownerName: "Dana",
    aliases: ["Dana", "Dana Reyes"],
    timezone: "Europe/Madrid",
    language: "Spanish",
    sources: { fathom: { enabled: true, aliases: ["Northwind"] }, wispr: { enabled: false } },
  });
  assert.equal(cfg.vaultPath, "/new");
  assert.equal(cfg.model, "custom-model");
  assert.deepEqual(cfg.personQuestions, { money: true });
  assert.deepEqual(cfg.sources.fathom, { enabled: true, aliases: ["Northwind"], mcpUrl: "https://x" });
  assert.deepEqual(cfg.sources.wispr, { enabled: false });
  assert.equal(base.vaultPath, "/old", "the base is not modified");
});

test("the starter vault never overwrites and follows custom folders", () => {
  const vault = tmp();
  fs.mkdirSync(path.join(vault, "System"));
  fs.writeFileSync(path.join(vault, "System", "How this vault is maintained.md"), "mine");

  const folders = { people: "CRM/People", meetings: "CRM/Meetings", properNames: "Meta/Names.md" };
  const dry = copyVaultTemplate(vault, { folders, dryRun: true });
  assert.ok(dry.added.includes("Meta/Names.md"));
  assert.deepEqual(dry.skipped, ["System/How this vault is maintained.md"]);
  assert.ok(!fs.existsSync(path.join(vault, "People.base")), "dry run writes nothing");

  const done = copyVaultTemplate(vault, { folders });
  assert.deepEqual(done.added, dry.added);
  assert.equal(fs.readFileSync(path.join(vault, "System", "How this vault is maintained.md"), "utf8"), "mine");
  assert.match(fs.readFileSync(path.join(vault, "People.base"), "utf8"), /file\.inFolder\("CRM\/People"\)/);
  assert.match(fs.readFileSync(path.join(vault, "Meetings.base"), "utf8"), /file\.inFolder\("CRM\/Meetings"\)/);
  assert.ok(fs.existsSync(path.join(vault, "Meta", "Names.md")));

  assert.deepEqual(copyVaultTemplate(vault, { folders }).added, [], "second run adds nothing");
});

test("the webhook goes to .env, private, keeping other lines", () => {
  const file = path.join(tmp(), ".env");
  assert.deepEqual(readEnvWebhook(file), { url: "", auth: "" });

  writeEnvWebhook({ url: "https://hook.example/a", auth: "Bearer $1 x" }, file);
  assert.deepEqual(readEnvWebhook(file), { url: "https://hook.example/a", auth: "Bearer $1 x" });
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);

  fs.appendFileSync(file, "OTHER=1\n");
  writeEnvWebhook({ url: "https://hook.example/b", auth: "Bearer y" }, file);
  const text = fs.readFileSync(file, "utf8");
  assert.match(text, /^OTHER=1$/m);
  assert.equal(text.match(/^GROKBOT_WEBHOOK_URL=/gm).length, 1);
  assert.deepEqual(readEnvWebhook(file), { url: "https://hook.example/b", auth: "Bearer y" });
});
