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

var SL_IRREGULAR_LEMMAS = {
  went: "go", gone: "go",
  was: "be", were: "be", been: "be", am: "be", is: "be", are: "be",
  saw: "see", seen: "see",
  came: "come",
  did: "do", done: "do",
  had: "have", has: "have",
  said: "say",
  made: "make",
  took: "take", taken: "take",
  gave: "give", given: "give",
  found: "find",
  thought: "think",
  told: "tell",
  became: "become",
  left: "leave",
  felt: "feel",
  brought: "bring",
  bought: "buy",
  began: "begin", begun: "begin",
  kept: "keep",
  held: "hold",
  wrote: "write", written: "write",
  stood: "stand",
  heard: "hear",
  met: "meet",
  ran: "run",
  paid: "pay",
  sat: "sit",
  spoke: "speak", spoken: "speak",
  lay: "lie", lain: "lie",
  led: "lead",
  grew: "grow", grown: "grow",
  lost: "lose",
  fell: "fall", fallen: "fall",
  sent: "send",
  built: "build",
  understood: "understand",
  drew: "draw", drawn: "draw",
  broke: "break", broken: "break",
  spent: "spend",
  rose: "rise", risen: "rise",
  drove: "drive", driven: "drive",
  wore: "wear", worn: "wear",
  chose: "choose", chosen: "choose",
  caught: "catch",
  taught: "teach",
  ate: "eat", eaten: "eat",
  drank: "drink", drunk: "drink",
  sang: "sing", sung: "sing",
  sank: "sink", sunk: "sink",
  swam: "swim", swum: "swim",
  flew: "fly", flown: "fly",
  slept: "sleep",
  swept: "sweep",
  wept: "weep",
  crept: "creep",
  shook: "shake", shaken: "shake",
  froze: "freeze", frozen: "freeze",
  hid: "hide", hidden: "hide",
  bit: "bite", bitten: "bite",
  forgot: "forget", forgotten: "forget",
  got: "get", gotten: "get",
  struck: "strike", stricken: "strike",
  swore: "swear", sworn: "swear",
  tore: "tear", torn: "tear",
  bore: "bear", born: "bear", borne: "bear",
  sold: "sell",
  fed: "feed",
  bled: "bleed",
  fled: "flee",
  sped: "speed",
  wound: "wind",
  bound: "bind",
  ground: "grind",
  hung: "hang",
  swung: "swing",
  strung: "string",
  stung: "sting",
  clung: "cling",
  flung: "fling",
  slung: "sling",
  wrung: "wring",
  dug: "dig",
  stuck: "stick",
  children: "child",
  men: "man",
  women: "woman",
  feet: "foot",
  teeth: "tooth",
  geese: "goose",
  mice: "mouse",
  oxen: "ox",
  people: "person"
};

function slStemFallbacks(cleanWord) {
  if (!cleanWord || cleanWord.length < 3) return [];
  var w = cleanWord.toLowerCase();
  var out = [];
  var seen = {};
  function add(s) {
    if (s && s.length >= 2 && s !== w && !seen[s]) {
      seen[s] = true;
      out.push(s);
    }
  }

  // 1. Irregular mapping
  if (SL_IRREGULAR_LEMMAS[w]) {
    add(SL_IRREGULAR_LEMMAS[w]);
  }

  // 2. Doubled consonant endings (e.g. rapped -> rap, running -> run, stopped -> stop)
  var dblMatch = w.match(/^([a-z]+?)([bdfgklmnprstvz])\2(ed|ing|er|est)$/);
  if (dblMatch) {
    add(dblMatch[1] + dblMatch[2]);
  }

  // 3. -ied / -ies / -ier / -iest -> -y
  if (w.endsWith("ied") && w.length > 4) {
    add(w.slice(0, -3) + "y");
  }
  if (w.endsWith("ies") && w.length > 4) {
    add(w.slice(0, -3) + "y");
  }
  if (w.endsWith("iest") && w.length > 5) {
    add(w.slice(0, -4) + "y");
  }
  if (w.endsWith("ier") && w.length > 4) {
    add(w.slice(0, -3) + "y");
  }

  // 4. -ying -> -ie (e.g. lying -> lie, tying -> tie, dying -> die)
  if (w.endsWith("ying") && w.length > 4) {
    add(w.slice(0, -4) + "ie");
  }

  // 5. -ves -> -f, -fe (e.g. wolves -> wolf, knives -> knife, leaves -> leaf / leave)
  if (w.endsWith("ves") && w.length > 4) {
    add(w.slice(0, -3) + "f");
    add(w.slice(0, -3) + "fe");
    add(w.slice(0, -1));
  }

  // 6. -ed
  if (w.endsWith("ed") && w.length > 3) {
    add(w.slice(0, -2));
    add(w.slice(0, -1));
  }

  // 7. -ing
  if (w.endsWith("ing") && w.length > 4) {
    add(w.slice(0, -3));
    add(w.slice(0, -3) + "e");
  }

  // 8. -es
  if (w.endsWith("es") && w.length > 3) {
    add(w.slice(0, -2));
    add(w.slice(0, -1));
  }

  // 9. -s (not -ss)
  if (w.endsWith("s") && !w.endsWith("ss") && w.length > 2) {
    add(w.slice(0, -1));
  }

  // 10. -est / -er
  if (w.endsWith("est") && w.length > 4) {
    add(w.slice(0, -3));
    add(w.slice(0, -2));
  }
  if (w.endsWith("er") && w.length > 3) {
    add(w.slice(0, -2));
    add(w.slice(0, -1));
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
    .replace(/[^a-z\u00C0-\u024F\u1E00-\u1EFF'-]/g, "")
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
 * Is this token "easy" relative to EASY_WORDS (or EASY_WORDS_FR)?
 * Handles stems, plural forms, and valid contractions.
 */
function slIsEasyWord(cleanWord, easySet, isFrench) {
  if (!easySet || !cleanWord) return false;
  var w = (/[^a-z\u00C0-\u024F\u1E00-\u1EFF'-]/.test(cleanWord) || /[A-Z]/.test(cleanWord)) ? slCleanWord(cleanWord) : cleanWord;
  if (!w) return true;
  if (easySet.has(w)) return true;

  if (isFrench) {
    if (w.endsWith("s") && easySet.has(w.slice(0, -1))) return true;
    if (w.endsWith("es") && easySet.has(w.slice(0, -2))) return true;
    if (w.endsWith("e") && easySet.has(w.slice(0, -1))) return true;
    if (w.endsWith("x") && easySet.has(w.slice(0, -1))) return true;
    // Unaccented normalized form
    if (typeof w.normalize === "function") {
      var unaccented = w.normalize("NFD").replace(/[\u0300-\u036f]/g, "");
      if (easySet.has(unaccented)) return true;
      if (unaccented.endsWith("s") && easySet.has(unaccented.slice(0, -1))) return true;
      if (unaccented.endsWith("e") && easySet.has(unaccented.slice(0, -1))) return true;
    }
    return false;
  }

  // English Stems: running → run
  var stems = slStemFallbacks(w);
  for (var i = 0; i < stems.length; i++) {
    if (easySet.has(stems[i])) return true;
  }

  // Valid contraction: treat as easy if the lexical base is easy
  if (w.indexOf("'") !== -1) {
    if (!slIsValidContraction(w)) return false; // garbled → not "easy", handled separately
    if (SL_IRREGULAR_CONTRACTIONS[w]) return true;
    if (/^[a-z]+n't$/.test(w)) {
      var baseNeg = w.slice(0, -3);
      if (easySet.has(baseNeg) || easySet.has(baseNeg + "e") || easySet.has(baseNeg + "es")) {
        return true;
      }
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
function slIsHardWord(rawWord, easySet, sentenceText, isFrench) {
  var isFr = typeof isFrench === "boolean" ? isFrench : (typeof slDetectIsFrench === "function" && slDetectIsFrench(rawWord, sentenceText));
  var actualEasySet = easySet;
  if (isFr && typeof EASY_WORDS_FR !== "undefined" && EASY_WORDS_FR) {
    actualEasySet = EASY_WORDS_FR;
  }
  if (typeof actualEasySet === "undefined" || !actualEasySet) return false;
  var raw = String(rawWord || "");
  var clean = slCleanWord(raw);
  if (!clean || clean.length < 2) return false;

  // Skip proper names / acronyms
  if (slLooksLikeProperName(raw, sentenceText)) return false;

  // Garbled apostrophe tokens (ASR: i'ii, they'r) — not real vocab
  if (clean.indexOf("'") !== -1 && !slIsValidContraction(clean)) return false;

  // Valid contractions / easy forms — not hard
  if (slIsEasyWord(clean, actualEasySet, isFr)) return false;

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

/**
 * Check if the given text/context/document is French.
 */
function slDetectIsFrench(text, context, settingLang) {
  var langStr = String(settingLang || "").toLowerCase();
  if (langStr === "fr" || langStr.startsWith("fr")) return true;
  if (langStr === "en" || langStr.startsWith("en")) {
    var wStr = String(text || "");
    return /[àâæçéèêëîïôœùûüÿÀÂÆÇÉÈÊËÎÏÔŒÙÛÜŸ]/.test(wStr);
  }

  var combined = String(text || "") + " " + String(context || "");
  if (/[àâæçéèêëîïôœùûüÿÀÂÆÇÉÈÊËÎÏÔŒÙÛÜŸ]/.test(combined)) return true;

  // Never inspect DOM if running in extension popup / background / chrome extension URLs
  if (typeof location !== "undefined" && location && location.protocol === "chrome-extension:") {
    return false;
  }

  if (typeof document !== "undefined" && document) {
    var docLang = (document.documentElement?.lang || document.body?.lang || "").toLowerCase();
    if (docLang.startsWith("fr")) return true;

    var metaLang = document.querySelector('meta[http-equiv="content-language"], meta[name="language"], meta[name="dc.language"], meta[property="og:locale"]');
    if (metaLang && (metaLang.content || "").toLowerCase().includes("fr")) return true;

    if (typeof location !== "undefined" && location && location.href) {
      var href = location.href.toLowerCase();
      if (/\.(fr|qc\.ca)(\/|$)|[\/_](fr|fra|fre|french)[\/_\.\?#\-]/i.test(href)) return true;
    }

    if (document.title && (/[àâæçéèêëîïôœùûüÿÀÂÆÇÉÈÊËÎÏÔŒÙÛÜŸ]/i.test(document.title) || /\b(ville|service|inscription)\b/i.test(document.title))) {
      return true;
    }
  }
  return false;
}

function slFallbackAudio(clean, isFrench) {
  if (isFrench) {
    var gtxUrl = "https://translate.googleapis.com/translate_tts?client=gtx&ie=UTF-8&tl=fr&q=" + encodeURIComponent(clean);
    var audio = new Audio(gtxUrl);
    audio.play().catch(function () {
      var fallbackUrl = "https://translate.google.com/translate_tts?ie=UTF-8&tl=fr&client=tw-ob&q=" + encodeURIComponent(clean);
      var fbAudio = new Audio(fallbackUrl);
      fbAudio.play().catch(function () {
        if (typeof window !== "undefined" && "speechSynthesis" in window) {
          window.speechSynthesis.cancel();
          var utter = new SpeechSynthesisUtterance(clean);
          utter.lang = "fr-FR";
          try {
            var voices = window.speechSynthesis.getVoices();
            var frVoice = voices.find(function (v) { return v.lang && v.lang.toLowerCase().startsWith("fr"); });
            if (frVoice) utter.voice = frVoice;
          } catch (_) {}
          window.speechSynthesis.speak(utter);
        }
      });
    });
  } else {
    var youdaoUrl = "https://dict.youdao.com/dictvoice?type=2&audio=" + encodeURIComponent(clean);
    var audio = new Audio(youdaoUrl);
    audio.play().catch(function () {
      var gUrl = "https://translate.googleapis.com/translate_tts?client=gtx&ie=UTF-8&tl=en&q=" + encodeURIComponent(clean);
      var gAudio = new Audio(gUrl);
      gAudio.play().catch(function () {
        if (typeof window !== "undefined" && "speechSynthesis" in window) {
          window.speechSynthesis.cancel();
          var utter = new SpeechSynthesisUtterance(clean);
          utter.lang = "en-US";
          window.speechSynthesis.speak(utter);
        }
      });
    });
  }
}

/**
 * Play audio for a word or text chunk.
 * Priority: background fetch (bypasses CSP) → direct Audio URL → SpeechSynthesis.
 */
function slPlayWordAudio(word, options) {
  if (!word) return;
  options = options || {};
  var clean = String(word).trim();
  if (!clean) return;

  var isFrench = typeof options.isFrench === "boolean"
    ? options.isFrench
    : slDetectIsFrench(clean, options.context, options.targetLang);

  // Route through background service worker first (fetches Google TTS as blob, no CSP issues)
  if (typeof chrome !== "undefined" && chrome.runtime && typeof chrome.runtime.sendMessage === "function") {
    try {
      chrome.runtime.sendMessage({
        type: "PLAY_AUDIO",
        text: clean,
        lang: isFrench ? "fr" : "en",
      }, function (res) {
        if (chrome.runtime.lastError) {
          slFallbackAudio(clean, isFrench);
          return;
        }
        if (res && res.ok && res.audioDataUrl) {
          // Play the data URL returned by background
          var audio = new Audio(res.audioDataUrl);
          audio.play().catch(function () {
            slFallbackAudio(clean, isFrench);
          });
        } else if (res && res.ok && res.usedTts) {
          // Background already played via chrome.tts — nothing to do
        } else {
          slFallbackAudio(clean, isFrench);
        }
      });
      return;
    } catch (_) {}
  }

  slFallbackAudio(clean, isFrench);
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
  self.slDetectIsFrench = slDetectIsFrench;
  self.slPlayWordAudio = slPlayWordAudio;
}

