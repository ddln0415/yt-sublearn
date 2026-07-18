/**
 * Quick offline checks for hard-word / contraction / name filters.
 * Run: node tools/_test_hard_words.js
 */
const fs = require("fs");
const path = require("path");
const sharedPath = path.join(__dirname, "..", "src", "shared.js");
const easyPath = path.join(__dirname, "..", "src", "easy_words.js");

// Evaluate shared helpers in isolation
const sharedCode = fs.readFileSync(sharedPath, "utf8");
const easyCode = fs.readFileSync(easyPath, "utf8");
const sandbox = { self: {}, console };
const vm = require("vm");
vm.createContext(sandbox);
vm.runInContext(sharedCode + "\n" + easyCode, sandbox);

const {
  slIsHardWord,
  slIsValidContraction,
  slLooksLikeProperName,
  slIsEasyWord,
  slCleanWord,
} = sandbox;
const EASY = sandbox.EASY_WORDS;

function assert(cond, msg) {
  if (!cond) {
    console.error("FAIL:", msg);
    process.exitCode = 1;
  } else {
    console.log("ok:", msg);
  }
}

// Contractions should NOT be hard
assert(!slIsHardWord("they're", EASY, "They're going home."), "they're not hard");
assert(!slIsHardWord("I'll", EASY, "I'll be there."), "I'll not hard");
assert(!slIsHardWord("don't", EASY, "I don't know."), "don't not hard");
assert(!slIsHardWord("can't", EASY, "I can't go."), "can't not hard");
assert(!slIsHardWord("won't", EASY, "I won't go."), "won't not hard");
assert(!slIsHardWord("It's", EASY, "It's fine."), "It's not hard");

// Garbled ASR should NOT be hard
assert(!slIsHardWord("i'ii", EASY, "i'ii be there"), "i'ii not hard");
assert(!slIsValidContraction("i'ii"), "i'ii invalid contraction");
assert(slIsValidContraction("they're"), "they're valid");
assert(slIsValidContraction("I'll"), "I'll valid");

// Proper names should NOT be hard
assert(
  !slIsHardWord("Zelensky", EASY, "President Zelensky spoke today."),
  "Zelensky mid-sentence not hard"
);
assert(
  !slIsHardWord("NASA", EASY, "NASA launched a rocket."),
  "NASA acronym not hard"
);
assert(slLooksLikeProperName("John", "I met John yesterday."), "John is name");

// Real hard-ish words stay hard if outside top 7000
assert(slIsHardWord("sake", EASY, "for the sake of privacy"), "sake is hard (not in 7k)");
assert(!slIsEasyWord("sake", EASY), "sake not easy");

// Easy words not hard
assert(!slIsHardWord("privacy", EASY, "for the sake of privacy"), "privacy easy");
assert(!slIsHardWord("because", EASY, "because of this"), "because easy");

// Clean word
assert(slCleanWord("They're") === "they're", "clean they're");
assert(slCleanWord("I\u2019ll") === "i'll", "curly apostrophe clean");

console.log(process.exitCode ? "\nSome checks failed." : "\nAll checks passed.");
