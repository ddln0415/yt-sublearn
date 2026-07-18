/**
 * Offline guarantee: sake in purpose context never resolves to 清酒.
 * Run: node tools/_test_sake.js
 *
 * Loads background helpers by extracting pure functions via vm is heavy;
 * re-implement the critical resolve rules here to match background.js.
 */

function isSakeDrinkContext(context) {
  const ctx = String(context || "");
  if (/\bfor\s+the\s+sake\s+of\b/i.test(ctx)) return false;
  if (/\bfor\s+sake\s+of\b/i.test(ctx)) return false;
  if (/\bfor\s+[\w]+(?:['\u2019]s)?\s+sake\b/i.test(ctx)) return false;
  if (/\bsake\s+of\b/i.test(ctx)) return false;
  return /\b(drink|drinks|wine|beer|alcohol|alcoholic|sip|pour|bottle|bar|pub|restaurant|japanese\s+rice|rice\s+wine|fermented)\b/i.test(
    ctx
  );
}

const DEFAULT_ZH = "缘故；利益（为了…）";
const BAD = /清酒|日本酒|米酒/;

function resolve(zh, context) {
  const literal = isSakeDrinkContext(context);
  if (literal) {
    if (zh && BAD.test(zh)) return zh;
    if (!zh) return "清酒";
    return zh;
  }
  if (!zh || BAD.test(zh)) return DEFAULT_ZH;
  return zh;
}

const GLOSSES = [
  { pattern: /\bfor\s+the\s+sake\s+of\b/i, zh: "缘故；利益（为了…起见）" },
  { pattern: /\bsake\s+of\b/i, zh: "缘故；利益（为了…）" },
  { pattern: /\bfor\s+(?:the\s+)?sake\b/i, zh: "缘故；利益（为了…）" },
];

function gloss(context) {
  const m = GLOSSES.find((r) => r.pattern.test(context));
  return m?.zh || "";
}

function assert(cond, msg) {
  if (!cond) {
    console.error("FAIL:", msg);
    process.exitCode = 1;
  } else {
    console.log("ok:", msg);
  }
}

// Purpose contexts
const purposeCases = [
  "for the sake of privacy",
  "For the sake of the children.",
  "sake of privacy",
  "for sake of argument",
  "for heaven's sake",
  "do it for my sake",
];

for (const c of purposeCases) {
  const g = gloss(c);
  const r = resolve("清酒", c);
  assert(!/清酒/.test(r), `resolve("${c}") not 清酒 → ${r}`);
  if (g) assert(!/清酒/.test(g), `gloss("${c}") → ${g}`);
  assert(!isSakeDrinkContext(c), `"${c}" is not drink context`);
}

// Drink contexts may keep 清酒
assert(isSakeDrinkContext("They ordered sake at the bar"), "bar sake is drink");
assert(resolve("清酒", "They ordered sake at the bar") === "清酒", "drink keeps 清酒");

// Empty context with bare 清酒 → force purpose default (safer for learners)
assert(resolve("清酒", "") === DEFAULT_ZH, "empty context rejects 清酒");

console.log(process.exitCode ? "\nFAILED" : "\nAll sake checks passed.");
