/**
 * SubLearn — shared constants & pure helpers
 * Loaded by content scripts (classic) and service worker (importScripts).
 * Uses `var` so sequential classic scripts can share the global.
 */
/* global self */
/** SiliconFlow model id → display label */
var SL_SILICONFLOW_MODELS = {
  "deepseek-ai/DeepSeek-V3": "DeepSeek-V3",
  "Qwen/Qwen2.5-7B-Instruct": "Qwen2.5-7B",
};

/** Gemini model id → display label */
var SL_GEMINI_MODELS = {
  "gemini-2.5-flash": "Gemini 2.5 Flash",
  "gemini-2.5-pro": "Gemini 2.5 Pro",
  "gemini-2.0-flash": "Gemini 2.0 Flash",
  "gemini-1.5-flash": "Gemini 1.5 Flash",
  "gemini-1.5-pro": "Gemini 1.5 Pro",
};

/** GLM (Zhipu) model id → display label */
var SL_GLM_MODELS = {
  "glm-4-flash-250414": "GLM-4-Flash-250414",
  "glm-4-flash": "GLM-4-Flash",
  "glm-4-plus": "GLM-4-Plus",
  "glm-4-air": "GLM-4-Air",
};

var SL_DEFAULT_SETTINGS = {
  enabled: true,
  showNative: true,
  showTarget: true,
  targetLang: "en",
  nativeLang: "zh-CN",
  autoPause: false,
  hoverReveal: false,
  fontSize: 20,
  opacity: 0.92,
  position: "bottom",
  blurNative: false,
  // Translation engine: "glm" | "gemini" | "google" | "siliconflow" | "builtin"
  translationEngine: "glm",
  glmApiKey: "",
  glmModel: "glm-4-flash-250414",
  geminiApiKey: "",
  geminiModel: "gemini-2.5-flash",
  siliconflowApiKey: "",
  siliconflowModel: "deepseek-ai/DeepSeek-V3",
  hotkeysEnabled: true,
  articleEnabled: true,
  articleDblClickLookup: true,
  articleHighlightHard: false,
  articleShowFloatBtn: true,
};

function slStemFallbacks(cleanWord) {
  if (!cleanWord || cleanWord.length < 3) return [];
  var out = [];
  if (cleanWord.endsWith("ies") && cleanWord.length > 4) {
    out.push(cleanWord.slice(0, -3) + "y");
  }
  if (cleanWord.endsWith("es") && cleanWord.length > 3) {
    out.push(cleanWord.slice(0, -2));
  }
  if (
    cleanWord.endsWith("s") &&
    !cleanWord.endsWith("ss") &&
    cleanWord.length > 2
  ) {
    out.push(cleanWord.slice(0, -1));
  }
  if (cleanWord.endsWith("ed") && cleanWord.length > 3) {
    out.push(cleanWord.slice(0, -2));
    out.push(cleanWord.slice(0, -1));
  }
  if (cleanWord.endsWith("ing") && cleanWord.length > 4) {
    out.push(cleanWord.slice(0, -3));
    out.push(cleanWord.slice(0, -3) + "e");
  }
  return out;
}

/** Normalize curly/smart apostrophes to ASCII ' */
function slNormalizeApostrophe(s) {
  return String(s || "").replace(/[\u2018\u2019\u02BC\u0060\u00B4]/g, "'");
}

/**
 * Clean token for dictionary / easy-word lookup.
 * Keeps a-z and internal apostrophes only.
 */
function slCleanWord(word) {
  return slNormalizeApostrophe(word || "")
    .toLowerCase()
    .replace(/[^a-z'-]/g, "")
    .replace(/^'+|'+$/g, "");
}

// Valid contraction right-hand sides: I'm, you're, they've, we'll, she'd, don't, can't…
var SL_CONTRACTION_TAILS = {
  s: 1,
  re: 1,
  ve: 1,
  ll: 1,
  d: 1,
  m: 1,
  t: 1,
};

/**
 * Known full contractions whose left side is not a plain word (won't, ain't…).
 * Map form uses ASCII apostrophe.
 */
var SL_IRREGULAR_CONTRACTIONS = {
  "won't": 1,
  "shan't": 1,
  "ain't": 1,
  "can't": 1,
  "don't": 1,
  "doesn't": 1,
  "didn't": 1,
  "isn't": 1,
  "aren't": 1,
  "wasn't": 1,
  "weren't": 1,
  "hasn't": 1,
  "haven't": 1,
  "hadn't": 1,
  "couldn't": 1,
  "shouldn't": 1,
  "wouldn't": 1,
  "mustn't": 1,
  "needn't": 1,
  "mightn't": 1,
  "oughtn't": 1,
  "let's": 1,
  "y'all": 1,
  "o'clock": 1,
};

/**
 * Is this a well-formed English contraction (they're / I'll / don't…)?
 * Garbled ASR tokens like "i'ii" return false.
 */
function slIsValidContraction(cleanWord) {
  var w = slCleanWord(cleanWord);
  if (!w || w.indexOf("'") === -1) return false;
  if (SL_IRREGULAR_CONTRACTIONS[w]) return true;
  // n't form: doesn't, isn't — already covered; also generic *n't
  if (/^[a-z]+n't$/.test(w)) return true;
  var m = w.match(/^([a-z]+)'([a-z]+)$/);
  if (!m) return false;
  return !!SL_CONTRACTION_TAILS[m[2]];
}

/**
 * Whether a display token looks like a proper name / acronym to skip as "hard word".
 * raw: original casing from caption; sentenceText optional for mid-sentence check.
 */
function slLooksLikeProperName(raw, sentenceText) {
  if (!raw) return false;
  var text = String(raw);
  // Always-capital pronoun
  if (text === "I" || text === "I'm" || text === "I've" || text === "I'd" || text === "I'll") {
    return false;
  }
  // ALL-CAPS acronyms (NASA, FBI, CEO) — not vocabulary targets
  if (/^[A-Z]{2,}(?:'[A-Z]+)?$/.test(text)) return true;
  // Title Case: John, Mary, Zelensky — treat as name
  if (!/^[A-Z][a-z]+(?:[''][A-Za-z]+)?$/.test(text)) return false;

  // If we have the full sentence, only skip when not the first alphabetic token
  // after a sentence boundary (so "However, …" at start can still be hard if rare).
  // Proper names almost always stay capitalized mid-sentence.
  if (sentenceText) {
    var normSentence = slNormalizeApostrophe(sentenceText);
    var normRaw = slNormalizeApostrophe(text);
    var idx = normSentence.indexOf(normRaw);
    if (idx > 0) {
      var before = normSentence.slice(0, idx).replace(/^\s+/, "");
      // After . ! ? or start → might be sentence-initial content word
      if (before.length === 0) return false;
      if (/[.!?]["')\]]*\s*$/.test(before)) return false;
      // Mid-sentence Title Case → very likely a name
      return true;
    }
  }
  // No sentence context: Title Case unknown words are usually names in subtitles
  return true;
}

/**
 * Is this token "easy" relative to EASY_WORDS (7000 list)?
 * Handles stems and valid contractions (they're → they + are pattern).
 */
function slIsEasyWord(cleanWord, easySet) {
  if (!easySet || !cleanWord) return false;
  // 如果已经是经过 slCleanWord 清洗过的，就没有必要重复清洗了。
  // 我们做一个简单的判断，如果 w 包含大写或非 a-z'- 字符才清洗，否则直接使用
  var w = (/[^a-z'-]/.test(cleanWord) || /[A-Z]/.test(cleanWord)) ? slCleanWord(cleanWord) : cleanWord;
  if (!w) return true;
  if (easySet.has(w)) return true;

  // Stems: running → run
  var stems = slStemFallbacks(w);
  for (var i = 0; i < stems.length; i++) {
    if (easySet.has(stems[i])) return true;
  }

  // Valid contraction: treat as easy if the lexical base is easy
  if (w.indexOf("'") !== -1) {
    if (!slIsValidContraction(w)) return false; // garbled → not "easy", handled separately
    if (SL_IRREGULAR_CONTRACTIONS[w]) return true;
    if (/^[a-z]+n't$/.test(w)) {
      var baseNeg = w.slice(0, -3); // doesn't → doe? wait doesn't → does, doesn't ends with n't
      // "doesn't".slice(0,-3) = "does" — good; "don't".slice(0,-3) = "do"
      if (easySet.has(baseNeg) || easySet.has(baseNeg + "e") || easySet.has(baseNeg + "es")) {
        return true;
      }
      // also check without trailing e issues: can't → can
      if (w === "can't" && easySet.has("can")) return true;
      return easySet.has(baseNeg);
    }
    var parts = w.match(/^([a-z]+)'([a-z]+)$/);
    if (parts && easySet.has(parts[1])) return true;
  }
  return false;
}

/**
 * Should this token get the hard-word underline?
 * rawWord: original caption casing; cleanWord optional pre-cleaned form.
 */
function slIsHardWord(rawWord, easySet, sentenceText) {
  if (typeof easySet === "undefined" || !easySet) return false;
  var raw = String(rawWord || "");
  var clean = slCleanWord(raw);
  if (!clean || clean.length < 2) return false;

  // Skip proper names / acronyms
  if (slLooksLikeProperName(raw, sentenceText)) return false;

  // Garbled apostrophe tokens (ASR: i'ii, they'r) — not real vocab
  if (clean.indexOf("'") !== -1 && !slIsValidContraction(clean)) return false;

  // Valid contractions of easy bases — not hard
  if (slIsEasyWord(clean, easySet)) return false;

  return true;
}

function slEscapeHtml(s) {
  return String(s)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function slEscapeAttr(s) {
  return slEscapeHtml(s).replace(/'/g, "&#39;");
}

function slDecodeHtml(str) {
  if (!str) return "";
  if (!str.includes("&")) return str;
  return String(str)
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, function (_, n) {
      return String.fromCharCode(Number(n));
    })
    .replace(/&#x([0-9a-fA-F]+);/g, function (_, h) {
      return String.fromCharCode(parseInt(h, 16));
    });
}

function slFormatTime(sec) {
  var m = Math.floor(sec / 60);
  var s = Math.floor(sec % 60);
  return m + ":" + String(s).padStart(2, "0");
}

function slScoreCaptionTrack(t, preferred) {
  preferred = (preferred || "en").toLowerCase();
  var lang = (t.languageCode || "").toLowerCase();
  var score = 0;
  if (lang === preferred || lang.indexOf(preferred + "-") === 0) score += 100;
  if (lang.indexOf("en") === 0) score += 80;
  if (lang === "en-us" || lang === "en-gb") score += 10;
  if (t.kind !== "asr") score += 25;
  if ((t.baseUrl || "").indexOf("exp=xpe") !== -1) score -= 40;
  return score;
}

function slAppendFmt(baseUrl, fmt) {
  if (!baseUrl) return baseUrl;
  if (baseUrl.indexOf("fmt=") !== -1) return baseUrl;
  return baseUrl + (baseUrl.indexOf("?") !== -1 ? "&" : "?") + "fmt=" + fmt;
}

// Service worker: expose on self for clarity
if (typeof self !== "undefined" && self.ServiceWorkerGlobalScope) {
  self.SL_DEFAULT_SETTINGS = SL_DEFAULT_SETTINGS;
  self.SL_SILICONFLOW_MODELS = SL_SILICONFLOW_MODELS;
  self.slStemFallbacks = slStemFallbacks;
  self.slNormalizeApostrophe = slNormalizeApostrophe;
  self.slCleanWord = slCleanWord;
  self.slIsValidContraction = slIsValidContraction;
  self.slLooksLikeProperName = slLooksLikeProperName;
  self.slIsEasyWord = slIsEasyWord;
  self.slIsHardWord = slIsHardWord;
  self.slEscapeHtml = slEscapeHtml;
  self.slScoreCaptionTrack = slScoreCaptionTrack;
  self.slAppendFmt = slAppendFmt;
}
