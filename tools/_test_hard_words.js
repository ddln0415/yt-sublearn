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
assert(!slIsHardWord("asleep", EASY, "The baby is fast asleep."), "asleep easy (not hard)");
assert(!slIsHardWord("aunt", EASY, "My aunt came to visit."), "aunt easy (not hard)");
assert(!slIsHardWord("frying", EASY, "She is frying eggs."), "frying easy (not hard)");
assert(!slIsHardWord("fry", EASY, "How to fry fish."), "fry easy (not hard)");
assert(!slIsHardWord("uncle", EASY, "My uncle lives in London."), "uncle easy (not hard)");
assert(!slIsHardWord("awake", EASY, "He is still awake."), "awake easy (not hard)");

// Clean word
assert(slCleanWord("They're") === "they're", "clean they're");
// French test cases
const EASY_FR = sandbox.EASY_WORDS_FR;
assert(EASY_FR && EASY_FR.size > 0, "EASY_WORDS_FR initialized");
assert(!slIsHardWord("exacte", EASY_FR, "l'heure exacte", true), "exacte not hard in French");
assert(!slIsHardWord("vous", EASY_FR, "vous devrez appuyer", true), "vous not hard in French");
assert(!slIsHardWord("sont", EASY_FR, "les tarifs sont majorés", true), "sont not hard in French");
assert(!slIsHardWord("rafraîchir", EASY_FR, "afin de rafraîchir la page", true), "rafraîchir not hard in French");

// Stem fallbacks / lemmatization tests
const { slStemFallbacks } = sandbox;
const rappedStems = slStemFallbacks("rapped");
assert(rappedStems.includes("rap"), "rapped stems includes rap: " + JSON.stringify(rappedStems));
assert(rappedStems[0] === "rap", "rapped top stem is rap");

const runningStems = slStemFallbacks("running");
assert(runningStems.includes("run"), "running stems includes run: " + JSON.stringify(runningStems));

const studiedStems = slStemFallbacks("studied");
assert(studiedStems.includes("study"), "studied stems includes study: " + JSON.stringify(studiedStems));

const wentStems = slStemFallbacks("went");
assert(wentStems.includes("go"), "went stems includes go: " + JSON.stringify(wentStems));

const leavesStems = slStemFallbacks("leaves");
assert(leavesStems.includes("leaf") || leavesStems.includes("leave"), "leaves stems includes leaf/leave: " + JSON.stringify(leavesStems));

console.log(process.exitCode ? "\nSome checks failed." : "\nAll checks passed.");
