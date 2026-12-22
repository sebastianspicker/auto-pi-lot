import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { test } from "node:test";
import { criteriaMissing, extractJsonBlock } from "../src/run/report.js";

test("criteriaMissing matches verdicts to criteria by exact text after trimming", () => {
  const review = { verdicts: [{ criterion: " rejects empty email " }, { criterion: "Logs the error" }] };
  assert.deepEqual(criteriaMissing(["rejects empty email", "logs the error", "  keeps the form  "], review), [
    "logs the error",
    "keeps the form",
  ]);
  assert.deepEqual(criteriaMissing(["rejects empty email"], review), []);
});

test("extracts the last complete JSON fence with whitespace and invalid-final semantics", () => {
  assert.deepEqual(extractJsonBlock('intro ```json \r\n {"ok":true}\n \t``` tail'), { ok: true });
  assert.deepEqual(extractJsonBlock('```json\n{}\n```\n```json\n{"last":1}\n```'), { last: 1 });
  assert.equal(extractJsonBlock("```json\n\n```"), null);
  assert.equal(extractJsonBlock('```json\n{"ok":true}\n```\n```json\ninvalid\n```'), null);
  assert.equal(extractJsonBlock("```json no newline\n{}"), null);
});

test("unterminated whitespace reports and repeated inline markers finish without backtracking", () => {
  const moduleUrl = new URL("../src/run/report.ts", import.meta.url).href;
  const script = [
    `import assert from "node:assert/strict";`,
    `import { extractJsonBlock } from ${JSON.stringify(moduleUrl)};`,
    `const marker = ${JSON.stringify("```json\n")};`,
    `assert.equal(extractJsonBlock(marker + "\\n ".repeat(500_000) + "x"), null);`,
    `assert.equal(extractJsonBlock(marker + "x\`\`\`json\\n".repeat(100_000) + "x"), null);`,
    `assert.equal(extractJsonBlock(marker + "x\`\`\`".repeat(100_000) + "x"), null);`,
  ].join("\n");
  execFileSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script], { timeout: 10_000 });
});

test("criteriaMissing treats composed and decomposed characters as the same text", () => {
  const review = { verdicts: [{ criterion: "Pr\u00fcft Eingaben" }] };
  assert.deepEqual(criteriaMissing(["Pru\u0308ft Eingaben"], review), []);
});

test("a last block that was cut off is not replaced by an earlier draft", () => {
  const block = (verdict: string) => `\`\`\`json\n{"verdict":"${verdict}"}\n`;
  assert.equal(extractJsonBlock(`${block("pass")}\`\`\`\nI was wrong.\n${block("fail")}`), null);
  assert.deepEqual(extractJsonBlock(`${block("pass")}\`\`\`\n${block("fail")}\`\`\``), { verdict: "fail" });
});

test("a later block that is cut off or unusual never brings an earlier draft back", () => {
  const draft = '```json\n{"verdict":"pass"}\n```\n';
  const cases = {
    "cut off right after the marker": `${draft}Corrected:\n\`\`\`json`,
    "cut off, content on the marker line": `${draft}\`\`\`json {"verdict":"fail"`,
    "complete, content on the marker line": `${draft}\`\`\`json {"verdict":"fail"}\n\`\`\``,
    "a draft that was never closed": '```json\n{"verdict":"pass"}\n```json\n{"verdict":"fail"}\n```',
  };
  for (const [name, text] of Object.entries(cases)) assert.equal(extractJsonBlock(text), null, name);
  assert.deepEqual(extractJsonBlock(`My answer as a \`\`\`json block:\n${draft}`), { verdict: "pass" });
  const final = '```json\n{"verdict":"fail"}\n```';
  for (const between of ["```jsonc\n// a note\n{}\n```\n", "Now the required ```json block:\n"]) {
    assert.deepEqual(extractJsonBlock(`${draft}${between}${final}`), { verdict: "fail" }, "the last block is complete");
  }
});
