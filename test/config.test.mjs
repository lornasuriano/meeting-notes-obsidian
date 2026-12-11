/**
 * Loading config.json. Run with: npm test
 * Each case loads the config in a child process, since it's read at import.
 */

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

const CONFIG = path.join(import.meta.dirname, "..", "lib", "config.mjs");
const load = (file) => JSON.parse(execFileSync(process.execPath, [
  "--input-type=module", "-e",
  `const m = await import(${JSON.stringify(CONFIG)}); console.log(JSON.stringify({ config: m.config, problems: m.configProblems() }));`,
], { env: { ...process.env, MEETING_NOTES_CONFIG: file }, encoding: "utf8" }));

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "config-"));
const write = (name, data) => {
  const file = path.join(tmp, name);
  fs.writeFileSync(file, typeof data === "string" ? data : JSON.stringify(data));
  return file;
};

test("missing file: says how to create it, never throws", () => {
  const { problems } = load(path.join(tmp, "nope.json"));
  assert.match(problems[0], /Copy config.example.json/);
});

test("invalid JSON is reported", () => {
  assert.match(load(write("bad.json", "{ nope")).problems[0], /not valid JSON/);
});

test("merges over the defaults and checks the essentials", () => {
  const { config, problems } = load(write("partial.json", {
    vaultPath: path.join(tmp, "missing-vault"),
    personQuestions: { money: true },
    sources: { wispr: { enabled: false } },
  }));
  assert.equal(config.folders.people, "People");
  assert.equal(config.language, "English");
  assert.equal(config.personQuestions.money, true);
  assert.equal(config.personQuestions.role, true, "deep merge keeps the other defaults");
  assert.equal(config.sources.wispr.enabled, false);
  assert.equal(config.sources.wispr.mcpUrl, "https://api.wisprflow.ai/connect/mcp");
  assert.equal(problems.length, 3);
  assert.ok(problems.some((p) => /vault folder does not exist/.test(p)));
  assert.ok(problems.some((p) => /ownerName/.test(p)));
  assert.ok(problems.some((p) => /aliases/.test(p)));
});

test("a complete config has no problems", () => {
  const { config, problems } = load(write("ok.json", { vaultPath: tmp, ownerName: "Alex", aliases: ["Alex Smith"] }));
  assert.deepEqual(problems, []);
  assert.equal(config.vaultPath, tmp);
});
