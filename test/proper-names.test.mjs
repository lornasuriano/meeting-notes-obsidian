/**
 * The proper-names dictionary. Run with: npm test
 * Works on a copy of test/fixtures/proper-names.md in a temporary folder.
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import {
  addToDictionary, fixNames, loadDictionary, parseCorrections, validateCorrections,
} from "../lib/proper-names.mjs";

const FIXTURE = path.join(import.meta.dirname, "fixtures", "proper-names.md");
const copy = () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "names-")), "Proper names.md");
  fs.copyFileSync(FIXTURE, file);
  return file;
};

test("reads the tables", () => {
  const d = loadDictionary({ file: FIXTURE });
  const zentrix = d.find((e) => e.correct === "Zentrix");
  assert.deepEqual(zentrix.variants, ["Centrics", "ZENTRICS"]);
  assert.equal(zentrix.section, "Companies & products");
  assert.equal(d.find((e) => e.correct === "Sam Ortiz").section, "People");
  assert.ok(!d.some((e) => /spelling/i.test(e.correct)));
});

test("fixes wrong spellings without touching right ones", () => {
  const d = loadDictionary({ file: FIXTURE });
  const { text, changes } = fixNames(
    "Centrics and ZENTRICS met North Wind Labs; Zentrix stays. Samantha too. Ask Sam Ortis.",
    d,
  );
  assert.equal(text, "Zentrix and Zentrix met Northwind Labs; Zentrix stays. Samantha too. Ask Sam Ortiz.");
  assert.equal(changes.length, 4);
});

test("doesn't duplicate the tail of a multi-word name", () => {
  const d = [{ correct: "Wispr Flow", variants: ["Wisper"] }];
  assert.equal(fixNames("Recorded with Wisper Flow and Wisper.", d).text, "Recorded with Wispr Flow and Wispr Flow.");
});

test("parses the model's corrections block", () => {
  const c = parseCorrections("- Jay | Jane, Jayne | person | Sam's developer\n- junk without bars\n");
  assert.deepEqual(c, [{ correct: "Jay", variants: ["Jane", "Jayne"], kind: "person", what: "Sam's developer" }]);
});

test("only accepts what the owner said and what the source text has", () => {
  const { accepted, rejected } = validateCorrections(
    [
      { correct: "Jay", variants: ["Jane"], kind: "person", what: "" },
      { correct: "Invented", variants: ["Invent"], kind: "company", what: "" },
      { correct: "Kleva", variants: ["Klevah"], kind: "company", what: "" },
    ],
    { answers: "- **Who is Jane?**\n  It's Jay, not Jane. And it's Kleva.", source: "Jane said that Cleva..." },
  );
  assert.deepEqual(accepted.map((a) => a.correct), ["Jay"]);
  assert.equal(rejected.length, 2);
});

test("adds new rows and extends existing ones", () => {
  const file = copy();
  const r = addToDictionary(
    [
      { correct: "Jay", variants: ["Jane"], kind: "person", what: "Sam's developer" },
      { correct: "Zentrix", variants: ["Sentrix"], kind: "company", what: "" },
      { correct: "Acme", variants: ["Centrics"], kind: "company", what: "" },
    ],
    { file, today: "2026-03-10" },
  );
  assert.equal(r.added.length, 1);
  assert.equal(r.extended.length, 1);
  assert.equal(r.conflicts.length, 1);

  const d = loadDictionary({ file });
  assert.deepEqual(d.find((e) => e.correct === "Zentrix").variants, ["Centrics", "ZENTRICS", "Sentrix"]);
  const jay = d.find((e) => e.correct === "Jay");
  assert.equal(jay.section, "People");
  assert.deepEqual(jay.variants, ["Jane"]);
  const text = fs.readFileSync(file, "utf8");
  assert.match(text, /^updated: 2026-03-10$/m);
  assert.match(text, /Closing notes that are not a table\.\n?$/);

  // The same thing twice duplicates nothing.
  addToDictionary([{ correct: "Jay", variants: ["Jane"], kind: "person", what: "" }], { file });
  assert.equal(loadDictionary({ file }).filter((e) => e.correct === "Jay").length, 1);
});

test("creates the dictionary note if it doesn't exist", () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "names-")), "System", "Proper names.md");
  addToDictionary([{ correct: "Northwind", variants: ["North Wind"], kind: "company", what: "Client" }], { file, today: "2026-03-10" });
  const d = loadDictionary({ file });
  assert.deepEqual(d.map((e) => [e.section, e.correct]), [["Companies & products", "Northwind"]]);
  assert.equal(fs.readFileSync(file, "utf8").match(/^## Companies & products$/gm).length, 1);
});
