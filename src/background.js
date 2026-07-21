/**
 * SubLearn — background service worker
 * Handles translation, dictionary lookup, and storage bridging.
 */
importScripts("shared.js");

// ========== Constants & Configuration ==========
const DEFAULT_SETTINGS = SL_DEFAULT_SETTINGS;
const INNERTUBE_KEY = "AIzaSyAO_FJ2SlqU8Q4STEHLGCilw_Y9_11qcW8";
const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36";
const TRANSLATE_CACHE_MAX = 800;
const VOCAB_MAX_SIZE = 2000;
const SERVER_URL = "http://127.0.0.1:8123/api/vocab";

// Translation cache (service worker may restart; best-effort)
const translateCache = new Map();
// In-flight de-dupe: same text concurrent requests share one promise
const translateInflight = new Map();

// Innertube clients for caption fetching (ANDROID/IOS avoid WEB PoToken issues)
const INNERTUBE_CLIENTS = [
  {
    clientName: "ANDROID",
    clientVersion: "20.10.38",
    androidSdkVersion: 30,
    hl: "en",
    gl: "US",
  },
  {
    clientName: "IOS",
    clientVersion: "20.10.4",
    deviceMake: "Apple",
    deviceModel: "iPhone16,2",
    hl: "en",
    gl: "US",
  },
];

function cacheKey(text, from, to) {
  return `${from}|${to}|${text}`;
}

function cacheGet(key) {
  if (!translateCache.has(key)) return undefined;
  // LRU touch
  const val = translateCache.get(key);
  translateCache.delete(key);
  translateCache.set(key, val);
  return val;
}

function cacheSet(key, val) {
  if (translateCache.has(key)) translateCache.delete(key);
  translateCache.set(key, val);
  while (translateCache.size > TRANSLATE_CACHE_MAX) {
    const oldest = translateCache.keys().next().value;
    translateCache.delete(oldest);
  }
}

// --- Translation ---
async function translateBatchNetwork(texts, from = "en", to = "zh-CN") {
  try {
    const text = texts.join("\n");
    const url = `https://translate.googleapis.com/translate_a/single?client=gtx&sl=${from}&tl=${to}&dt=t&q=${encodeURIComponent(text)}`;
    const res = await fetch(url);
    if (res.ok) {
      const data = await res.json();
      const segments = data[0] || [];
      const results = new Array(texts.length).fill("");
      let textIndex = 0;

      for (const s of segments) {
        const src = (s[1] || "").trim().toLowerCase();
        const translation = s[0] || "";
        if (!src) continue;

        let found = false;
        for (let idx = textIndex; idx < texts.length; idx++) {
          const inputVal = (texts[idx] || "").trim().toLowerCase();
          if (inputVal.includes(src) || src.includes(inputVal)) {
            results[idx] += translation;
            textIndex = idx;
            found = true;
            break;
          }
        }

        if (!found) {
          for (let idx = 0; idx < textIndex; idx++) {
            const inputVal = (texts[idx] || "").trim().toLowerCase();
            if (inputVal.includes(src) || src.includes(inputVal)) {
              results[idx] += translation;
              found = true;
              break;
            }
          }
        }

        if (!found) {
          if (textIndex < texts.length) {
            results[textIndex] += translation;
          }
        }
      }
      return results.map(r => r.trim().replace(/\n+$/, ""));
    }
  } catch (e) {
    console.warn("[SubLearn] translateBatchNetwork gtx fail", e);
  }
  throw new Error("Batch translation failed");
}

async function translateTexts(texts, from = "en", to = "zh-CN") {
  if (!texts?.length) return [];
  const results = new Array(texts.length).fill("");
  const uncachedIndices = [];
  const uncachedTexts = [];
  const promises = [];

  for (let i = 0; i < texts.length; i++) {
    const text = texts[i];
    if (!text?.trim()) {
      results[i] = "";
      continue;
    }
    const key = cacheKey(text, from, to);
    const hit = cacheGet(key);
    if (hit !== undefined) {
      results[i] = hit;
    } else if (translateInflight.has(key)) {
      const p = translateInflight.get(key).then((val) => {
        results[i] = val;
      });
      promises.push(p);
    } else {
      uncachedIndices.push(i);
      uncachedTexts.push(text);
    }
  }

  if (uncachedTexts.length > 0) {
    const batchPromise = (async () => {
      try {
        const translations = await translateBatchNetwork(uncachedTexts, from, to);
        for (let j = 0; j < uncachedTexts.length; j++) {
          const text = uncachedTexts[j];
          const translation = translations[j] || "";
          const key = cacheKey(text, from, to);
          cacheSet(key, translation);
        }
        return translations;
      } catch (err) {
        console.warn("[SubLearn] Batch translation failed, falling back to individual", err);
        const fallbackResults = [];
        for (const text of uncachedTexts) {
          fallbackResults.push(await translateOne(text, from, to));
        }
        return fallbackResults;
      }
    })();

    for (let j = 0; j < uncachedTexts.length; j++) {
      const text = uncachedTexts[j];
      const key = cacheKey(text, from, to);
      const singlePromise = batchPromise.then((translations) => {
        translateInflight.delete(key);
        return translations[j] || "";
      }).catch((err) => {
        translateInflight.delete(key);
        throw err;
      });
      translateInflight.set(key, singlePromise);
    }

    const p = batchPromise.then((translations) => {
      for (let j = 0; j < uncachedIndices.length; j++) {
        const origIdx = uncachedIndices[j];
        results[origIdx] = translations[j] || "";
      }
    });
    promises.push(p);
  }

  if (promises.length > 0) {
    await Promise.all(promises);
  }
  return results;
}

async function translateOne(text, from, to) {
  if (!text?.trim()) return "";
  const key = cacheKey(text, from, to);
  const hit = cacheGet(key);
  if (hit !== undefined) return hit;

  if (translateInflight.has(key)) {
    return translateInflight.get(key);
  }

  const promise = translateOneNetwork(text, from, to)
    .then((out) => {
      cacheSet(key, out);
      translateInflight.delete(key);
      return out;
    })
    .catch((e) => {
      translateInflight.delete(key);
      throw e;
    });
  translateInflight.set(key, promise);
  return promise;
}

async function translateOneNetwork(text, from, to) {
  // 1) Google free endpoint
  try {
    const url =
      `https://translate.googleapis.com/translate_a/single?client=gtx&sl=${from}&tl=${to}&dt=t&q=${encodeURIComponent(
        text
      )}`;
    const res = await fetch(url);
    if (res.ok) {
      const data = await res.json();
      const out = (data[0] || []).map((s) => s[0]).join("");
      if (out) return out;
    }
  } catch (e) {
    console.warn("[SubLearn] gtx translate fail", e);
  }

  // 2) MyMemory fallback
  try {
    const langpair = `${from}|${to === "zh-CN" ? "zh-CN" : to}`;
    const url = `https://api.mymemory.translated.net/get?q=${encodeURIComponent(
      text.slice(0, 450)
    )}&langpair=${encodeURIComponent(langpair)}`;
    const res = await fetch(url);
    if (res.ok) {
      const data = await res.json();
      const out = data?.responseData?.translatedText;
      if (out && !/MYMEMORY WARNING/i.test(out)) return out;
    }
  } catch (e) {
    console.warn("[SubLearn] mymemory fail", e);
  }

  return "";
}

// --- Dictionary ---
// Fixed multi-sense / idiom glosses (beat bare MT when the phrase is clear).
const CONTEXTUAL_GLOSSES = [
  {
    word: "sake",
    pattern: /\bfor\s+the\s+sake\s+of\b/i,
    zh: "缘故；利益（为了…起见）",
  },
  {
    word: "sake",
    // privacy's sake / goodness' sake / heaven's sake (straight or curly apostrophe)
    pattern: /\bfor\s+\S+(?:['\u2019]s|s['\u2019]?)\s+sake\b/i,
    zh: "缘故；看在…的份上",
  },
  {
    word: "sake",
    pattern: /\bfor\s+sake\s+of\b/i,
    zh: "缘故；利益（为了…）",
  },
  {
    word: "sake",
    // Split captions may only keep "sake of privacy"
    pattern: /\bsake\s+of\b/i,
    zh: "缘故；利益（为了…）",
  },
  {
    word: "sake",
    pattern: /\bfor\s+(?:the\s+)?sake\b/i,
    zh: "缘故；利益（为了…）",
  },
  {
    word: "term",
    pattern: /\bin\s+terms\s+of\b/i,
    zh: "方面；就…而言",
  },
  {
    word: "terms",
    pattern: /\bin\s+terms\s+of\b/i,
    zh: "方面；就…而言",
  },
  {
    word: "matter",
    pattern: /\bas\s+a\s+matter\s+of\s+fact\b/i,
    zh: "事实（事实上）",
  },
  {
    word: "matter",
    pattern: /\bno\s+matter\s+(how|what|when|where|who|which)\b/i,
    zh: "关系；要紧（无论…）",
  },
  {
    word: "point",
    pattern: /\b(the|that|this)\s+point\s+is\b/i,
    zh: "要点；论点",
  },
  {
    word: "point",
    pattern: /\bmiss(?:ed|ing)?\s+the\s+point\b/i,
    zh: "要点；重点",
  },
  {
    word: "case",
    pattern: /\bin\s+case\b/i,
    zh: "情形；以防",
  },
  {
    word: "case",
    pattern: /\bin\s+any\s+case\b/i,
    zh: "情况；无论如何",
  },
  {
    word: "course",
    pattern: /\bof\s+course\b/i,
    zh: "当然",
  },
  {
    word: "order",
    pattern: /\bin\s+order\s+to\b/i,
    zh: "为了；以便",
  },
  {
    word: "account",
    pattern: /\bon\s+account\s+of\b/i,
    zh: "因为；由于",
  },
  {
    word: "means",
    pattern: /\bby\s+means\s+of\b/i,
    zh: "手段；方式（借助…）",
  },
  {
    word: "means",
    pattern: /\bby\s+no\s+means\b/i,
    zh: "绝不；一点也不",
  },
  {
    word: "regard",
    pattern: /\bwith\s+regard\s+to\b/i,
    zh: "关于；至于",
  },
  {
    word: "respect",
    pattern: /\bwith\s+respect\s+to\b/i,
    zh: "关于；就…而言",
  },
  {
    word: "light",
    pattern: /\bin\s+light\s+of\b/i,
    zh: "鉴于；根据",
  },
  {
    word: "charge",
    pattern: /\bin\s+charge\s+of\b/i,
    zh: "负责；主管",
  },
  {
    word: "place",
    pattern: /\btake\s+place\b/i,
    zh: "发生；举行",
  },
  {
    word: "part",
    pattern: /\btake\s+part\b/i,
    zh: "参与；参加",
  },
  {
    word: "care",
    pattern: /\btake\s+care\s+of\b/i,
    zh: "照料；处理",
  },
  {
    word: "mind",
    pattern: /\b(never|don't|do not)\s+mind\b/i,
    zh: "介意；在意",
  },
  {
    word: "figure",
    pattern: /\bfigure\s+out\b/i,
    zh: "弄清楚；算出",
  },
  {
    word: "put",
    pattern: /\bput\s+up\s+with\b/i,
    zh: "忍受；容忍",
  },
  {
    word: "look",
    pattern: /\blook\s+forward\s+to\b/i,
    zh: "期待；盼望",
  },
  {
    word: "come",
    pattern: /\bcome\s+up\s+with\b/i,
    zh: "提出；想出",
  },
  {
    word: "get",
    pattern: /\bget\s+rid\s+of\b/i,
    zh: "摆脱；去掉",
  },
  {
    word: "make",
    pattern: /\bmake\s+sure\b/i,
    zh: "确保；务必",
  },
  {
    word: "pay",
    pattern: /\bpay\s+attention\b/i,
    zh: "注意；关注",
  },
];

function getContextualGloss(word, context) {
  if (!word || !context) return "";
  const match = CONTEXTUAL_GLOSSES.find(
    (rule) => rule.word === word && rule.pattern.test(context)
  );
  return match?.zh || "";
}

function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Pull a short window of words around the target for phrasal disambiguation. */
function extractLocalPhrase(word, context, radius = 4) {
  if (!word || !context) return "";
  const norm = String(context);
  const re = new RegExp(`\\b${escapeRegExp(word)}\\b`, "i");
  const m = re.exec(norm);
  if (!m) return "";
  const start = m.index;
  const end = start + m[0].length;
  const left = norm.slice(0, start).trim().split(/\s+/).filter(Boolean);
  const right = norm.slice(end).trim().split(/\s+/).filter(Boolean);
  const leftPart = left.slice(-radius).join(" ");
  const rightPart = right.slice(0, radius).join(" ");
  return [leftPart, m[0], rightPart].filter(Boolean).join(" ").trim();
}

function stripZhNoise(text) {
  return String(text || "")
    .replace(/^["'「『【\[]+|["'」』】\]]+$/g, "")
    .replace(/^(意思是|意为|指的是|指|译为)[:：\s]*/i, "")
    .replace(/\s+/g, " ")
    .trim();
}

const STOP_WORDS_EN = new Set(
  "a an the and or but if in on at to for of as by with from into about than then so such be is are was were been being it its this that these those i you he she we they them my your his her our their me him us do does did done have has had having not no nor only own same so too very can will just also than".split(
    " "
  )
);

/**
 * Fetch multi-sense English definitions + optional bilingual entries from
 * Google Translate's free dictionary payload (dt=md / dt=bd).
 */
async function fetchGoogleWordSenses(word) {
  try {
    const url =
      "https://translate.googleapis.com/translate_a/single?client=gtx&sl=en&tl=zh-CN&dt=t&dt=bd&dt=md&q=" +
      encodeURIComponent(word);
    const res = await fetch(url);
    if (!res.ok) return { bareZh: "", senses: [], bilingual: [] };
    const data = await res.json();
    const bareZh = (data[0] || []).map((s) => s[0] || "").join("").trim();

    const senses = [];
    for (const block of data[12] || []) {
      const pos = block[0] || "";
      for (const d of block[1] || []) {
        if (d && d[0]) senses.push({ pos, def: String(d[0]).trim(), lang: "en" });
      }
    }

    // data[1]: bilingual reverse-dict style [[src, null, [[zh,...],...], ...]]
    const bilingual = [];
    for (const block of data[1] || []) {
      const entries = block[2] || [];
      for (const e of entries) {
        const zh = e && e[0];
        if (zh) bilingual.push(String(zh).trim());
      }
    }
    return { bareZh, senses, bilingual };
  } catch (e) {
    console.warn("[SubLearn] fetchGoogleWordSenses failed", e);
    return { bareZh: "", senses: [], bilingual: [] };
  }
}

/** Score an English definition against the subtitle sentence. */
function scoreDefAgainstContext(defEn, context, word) {
  if (!defEn) return -1;
  const ctx = String(context || "").toLowerCase();
  const def = String(defEn).toLowerCase();
  let score = 0;

  // Token overlap (content words only)
  const defWords = def.match(/[a-z]+/g) || [];
  const ctxWords = new Set(ctx.match(/[a-z]+/g) || []);
  let overlap = 0;
  for (const w of defWords) {
    if (w === word || STOP_WORDS_EN.has(w) || w.length < 3) continue;
    if (ctxWords.has(w)) overlap++;
  }
  score += overlap * 12;

  // Shared bigrams / idiom fragments
  if (ctx.includes("for the sake") && /purpose|interest|consideration|order to/.test(def)) {
    score += 120;
  }
  // "for the sake of X" ≈ purpose; "for someone's sake" ≈ consideration
  if (/\bfor the sake of\b/.test(ctx) && /purpose|interest|achieve|preserve/.test(def)) {
    score += 40;
  }
  if (
    /\bfor\s+[a-z]+(?:'s|s')\s+sake\b/.test(ctx) &&
    /consideration|help someone/.test(def)
  ) {
    score += 40;
  }
  if (/\bin terms of\b/.test(ctx) && /regard|respect|aspect|relat/.test(def)) score += 80;
  if (/\bof course\b/.test(ctx) && /certain|obvious|natural/.test(def)) score += 80;
  if (/\bin order to\b/.test(ctx) && /purpose|intention|so as/.test(def)) score += 80;
  if (/\btake place\b/.test(ctx) && /happen|occur|event/.test(def)) score += 80;
  if (/\btake care\b/.test(ctx) && /look after|deal|protect|attention/.test(def)) score += 80;

  // Penalize concrete/cultural senses when the sentence is abstract / non-food
  const concrete = /\b(drink|alcohol|fermented|beverage|wine|beer|rice wine|japanese alcoholic)\b/;
  const foodCtx = /\b(drink|wine|beer|bar|alcohol|bottle|sip|pour|rice wine|restaurant)\b/;
  if (concrete.test(def) && !foodCtx.test(ctx)) score -= 90;

  // Prefer shorter, general glosses slightly when scores tie later
  score -= Math.min(def.length, 80) * 0.05;
  return score;
}

/**
 * Pick the best English sense for this sentence and translate it to Chinese.
 * Fixes multi-sense errors like sake→清酒 in "for the sake of privacy".
 */
async function translateBestSenseInContext(word, context) {
  const { senses } = await fetchGoogleWordSenses(word);
  if (!senses.length) return "";

  let best = senses[0];
  let bestScore = -Infinity;
  for (const s of senses) {
    const sc = scoreDefAgainstContext(s.def, context, word);
    if (sc > bestScore) {
      bestScore = sc;
      best = s;
    }
  }

  // If nothing beat the baseline usefully and first sense is likely wrong concrete
  // sense, still take the highest score (may be 0).
  const enDef = best.def;
  // Translate only the first clause for a short vocab-friendly gloss
  const shortEn = enDef.split(/[.;]/)[0].trim();
  if (!shortEn) return "";
  const zh = await translateOne(shortEn, "en", "zh-CN");
  return stripZhNoise(zh);
}

/**
 * Translate the clicked word using the surrounding sentence so multi-sense
 * words (sake=清酒 vs 缘故) resolve to the in-context sense.
 */
async function translateWordWithContext(word, context) {
  if (!word) return "";
  const ctx = String(context || "").trim();
  if (!ctx) return "";

  // 1) Multi-sense dictionary scoring (most reliable free-MT disambiguation)
  try {
    const fromSenses = await translateBestSenseInContext(word, ctx);
    if (fromSenses && /[\u4e00-\u9fff]/.test(fromSenses)) return fromSenses;
  } catch (e) {
    console.warn("[SubLearn] sense scoring translate failed", e);
  }

  // 2) Bracket-marker around the target token (sometimes survives MT)
  try {
    const re = new RegExp(`\\b${escapeRegExp(word)}\\b`, "i");
    if (re.test(ctx)) {
      const marked = ctx.replace(re, `【${word}】`);
      const out = await translateOne(marked, "en", "zh-CN");
      const m = out && out.match(/【([^】]+)】/);
      if (m && m[1]) {
        const zh = stripZhNoise(m[1]);
        if (
          zh &&
          zh.length <= 18 &&
          /[\u4e00-\u9fff]/.test(zh) &&
          !/[.!?。！？]/.test(zh)
        ) {
          return zh;
        }
      }
    }
  } catch (e) {
    console.warn("[SubLearn] bracket contextual translate failed", e);
  }

  // 3) Local phrase translation (idioms often need the whole chunk)
  try {
    const phrase = extractLocalPhrase(word, ctx, 3);
    if (phrase && phrase.toLowerCase() !== word.toLowerCase()) {
      const phraseZh = await translateOne(phrase, "en", "zh-CN");
      if (phraseZh && /[\u4e00-\u9fff]/.test(phraseZh) && phraseZh.length <= 40) {
        return stripZhNoise(phraseZh);
      }
    }
  } catch (e) {
    console.warn("[SubLearn] phrase contextual translate failed", e);
  }

  return "";
}

/**
 * Homographs where bare MT prefers the wrong sense (e.g. sake→清酒).
 * Offline defaults win unless the sentence clearly needs the literal sense.
 */
const AMBIGUOUS_WORDS = {
  sake: {
    defaultZh: "缘故；利益（为了…）",
    // Only allow 清酒 when the caption is actually about the drink
    literalZh: "清酒",
    // If MT returns these without drink context, replace
    badBareZh: /清酒|日本酒|米酒/,
  },
};

/** Is this caption about Japanese sake (the drink), not "for the sake of…"? */
function isSakeDrinkContext(context) {
  const ctx = String(context || "");
  // Purpose idioms always win over the drink sense
  if (/\bfor\s+the\s+sake\s+of\b/i.test(ctx)) return false;
  if (/\bfor\s+sake\s+of\b/i.test(ctx)) return false;
  // for my sake / for heaven's sake / for privacy's sake
  if (/\bfor\s+[\w]+(?:['\u2019]s)?\s+sake\b/i.test(ctx)) return false;
  // "sake of X" (split captions) — purpose, not drink
  if (/\bsake\s+of\b/i.test(ctx)) return false;
  return /\b(drink|drinks|wine|beer|alcohol|alcoholic|sip|pour|bottle|bar|pub|restaurant|japanese\s+rice|rice\s+wine|fermented)\b/i.test(
    ctx
  );
}

function isLiteralAmbiguousContext(word, context) {
  if (word === "sake") return isSakeDrinkContext(context);
  return false;
}

/**
 * Force correct Chinese for known multi-sense words.
 * Hard guarantee: "for the sake of privacy" never yields 清酒.
 */
function resolveAmbiguousZh(word, zh, context) {
  const rule = AMBIGUOUS_WORDS[word];
  if (!rule) return { zh: zh || "", forced: false };

  const literal = isLiteralAmbiguousContext(word, context);
  if (literal) {
    if (zh && rule.badBareZh && rule.badBareZh.test(zh)) {
      return { zh, forced: false };
    }
    if (!zh) return { zh: rule.literalZh, forced: true };
    return { zh, forced: false };
  }

  // Non-drink / unknown context: never keep the alcoholic bare sense
  if (!zh || (rule.badBareZh && rule.badBareZh.test(zh))) {
    return { zh: rule.defaultZh, forced: true };
  }
  return { zh, forced: false };
}

function scoreFreeDictDef(defObj, context, word) {
  const def = defObj?.definition || "";
  const example = defObj?.example || "";
  let score = scoreDefAgainstContext(def, context, word);
  if (example) {
    score += scoreDefAgainstContext(example, context, word) * 0.5;
  }
  // Prefer definitions whose examples share the idiom
  if (example && context) {
    const ex = example.toLowerCase();
    const ctx = context.toLowerCase();
    if (ex.includes("for the sake") && ctx.includes("sake")) score += 50;
  }
  return score;
}

function reorderMeaningsByContext(meanings, context, word) {
  if (!meanings?.length || !context) return meanings || [];
  // Flatten, score, re-pack keeping POS groups but sorting defs within
  return meanings
    .map((m) => {
      const defs = (m.definitions || [])
        .map((d) => ({ d, score: scoreFreeDictDef(d, context, word) }))
        .sort((a, b) => b.score - a.score)
        .map((x) => x.d);
      const top = defs[0] ? scoreFreeDictDef(defs[0], context, word) : -1;
      return { ...m, definitions: defs, _score: top };
    })
    .sort((a, b) => (b._score || 0) - (a._score || 0))
    .map(({ _score, ...rest }) => rest);
}

async function lookupWord(word, context = "") {
  const clean =
    typeof slCleanWord === "function"
      ? slCleanWord(word)
      : (word || "").toLowerCase().replace(/[^a-z'-]/gi, "");
  if (!clean) return null;

  const ctx = String(context || "").trim();

  // 1) Fixed idiom gloss (offline, highest priority)
  let zh = ctx ? getContextualGloss(clean, ctx) : "";
  let zhSource = zh ? "gloss" : "";

  // 2) Fetch Free Dictionary early — its first sense for "sake" is purpose, not drink
  let entry = null;
  let freeMeanings = [];
  try {
    const res = await fetch(
      `https://api.dictionaryapi.dev/api/v2/entries/en/${encodeURIComponent(clean)}`
    );
    if (res.ok) {
      const data = await res.json();
      entry = data[0] || null;
      freeMeanings = entry?.meanings || [];
    }
  } catch (e) {
    console.warn("[SubLearn] dictionary error", e);
  }

  // 3) If we have Free Dict defs, pick best sense for this sentence and use a fixed
  //    or translated gloss — do this before bare MT (which returns 清酒 for sake).
  if (!zh && freeMeanings.length) {
    const flat = [];
    for (const m of freeMeanings) {
      for (const d of m.definitions || []) {
        flat.push(d);
      }
    }
    if (flat.length) {
      let best = flat[0];
      let bestScore = -Infinity;
      for (const d of flat) {
        const sc = ctx ? scoreFreeDictDef(d, ctx, clean) : 0;
        if (sc > bestScore) {
          bestScore = sc;
          best = d;
        }
      }
      // Prefer short EN gloss → Chinese. For purpose-sake defs this avoids 清酒.
      const enShort = String(best.definition || "")
        .split(/[.;]/)[0]
        .trim()
        .slice(0, 120);
      if (enShort) {
        try {
          const fromDef = await translateOne(enShort, "en", "zh-CN");
          if (fromDef && /[\u4e00-\u9fff]/.test(fromDef)) {
            zh = stripZhNoise(fromDef);
            zhSource = "dict-def";
          }
        } catch (_) {}
      }
    }
  }

  // 4) Context-aware multi-sense MT (Google md scoring, phrase window)
  if (!zh && ctx) {
    zh = await translateWordWithContext(clean, ctx);
    if (zh) zhSource = "context";
  }

  // 5) Bare word MT last
  if (!zh) {
    zh = await translateOne(clean, "en", "zh-CN");
    zhSource = "word";
  }

  // 6) Hard guarantee for homographs (sake→清酒 without drink context → forced fix)
  const resolved = resolveAmbiguousZh(clean, zh, ctx);
  if (resolved.forced) {
    zh = resolved.zh;
    zhSource = "ambiguous-fix";
  } else {
    zh = resolved.zh;
  }

  // Reorder English definitions to match context (purpose first, not drink)
  const meanings = reorderMeaningsByContext(
    (freeMeanings || []).slice(0, 3).map((m) => ({
      partOfSpeech: m.partOfSpeech || "",
      definitions: (m.definitions || []).slice(0, 3).map((d) => ({
        definition: d.definition,
        example: d.example || "",
      })),
    })),
    ctx,
    clean
  ).map((m) => ({
    ...m,
    definitions: (m.definitions || []).slice(0, 2),
  }));

  if (entry || meanings.length) {
    return {
      word: entry?.word || clean,
      phonetic: entry?.phonetic || entry?.phonetics?.[0]?.text || "",
      meanings: meanings.length
        ? meanings
        : [{ partOfSpeech: "", definitions: [{ definition: zh || clean }] }],
      zh,
      zhSource,
      source: entry ? "dictionary" : "translate",
    };
  }

  return {
    word: clean,
    phonetic: "",
    meanings: [{ partOfSpeech: "", definitions: [{ definition: zh || clean }] }],
    zh,
    zhSource,
    source: "translate",
  };
}

// --- YouTube captions via Innertube (ANDROID/IOS avoid WEB PoToken / exp=xpe) ---
function scoreTrack(t, preferred = "en") {
  return slScoreCaptionTrack(t, preferred);
}

const appendFmt = slAppendFmt;

async function innertubePlayer(videoId, client) {
  const body = JSON.stringify({
    context: { client },
    videoId,
  });
  const res = await fetch(
    `https://www.youtube.com/youtubei/v1/player?key=${INNERTUBE_KEY}&prettyPrint=false`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "User-Agent": UA,
      },
      body,
    }
  );
  if (!res.ok) throw new Error(`player HTTP ${res.status}`);
  return res.json();
}

async function fetchUrlText(url) {
  const res = await fetch(url, {
    headers: { "User-Agent": UA },
    credentials: "omit",
  });
  if (!res.ok) return { ok: false, error: `HTTP ${res.status}`, text: "" };
  const text = await res.text();
  return { ok: !!text && text.length > 20, text, error: text ? "" : "empty body" };
}

async function fetchVideoCaptions(videoId, preferredLang = "en") {
  const errors = [];
  for (const client of INNERTUBE_CLIENTS) {
    try {
      const data = await innertubePlayer(videoId, client);
      const tracks =
        data?.captions?.playerCaptionsTracklistRenderer?.captionTracks || [];
      if (!tracks.length) {
        errors.push(`${client.clientName}: no tracks`);
        continue;
      }
      const ordered = [...tracks].sort(
        (a, b) => scoreTrack(b, preferredLang) - scoreTrack(a, preferredLang)
      );

      for (const track of ordered) {
        const base = (track.baseUrl || "")
          .replace(/\\u0026/g, "&")
          .replace(/&amp;/g, "&");
        if (!base) continue;

        // Prefer json3, then raw xml/srv3
        const candidates = [
          appendFmt(base, "json3"),
          base,
          appendFmt(base, "srv3"),
        ];
        // de-dupe
        const seen = new Set();
        for (const url of candidates) {
          if (seen.has(url)) continue;
          seen.add(url);
          const result = await fetchUrlText(url);
          if (result.ok) {
            return {
              ok: true,
              text: result.text,
              track: {
                languageCode: track.languageCode || "",
                name:
                  track.name?.simpleText ||
                  track.name?.runs?.[0]?.text ||
                  track.languageCode ||
                  "",
                kind: track.kind || "",
              },
              client: client.clientName,
              urlPreview: url.slice(0, 120),
            };
          }
          errors.push(
            `${client.clientName}/${track.languageCode}: ${result.error || "fail"}`
          );
        }
      }
    } catch (e) {
      errors.push(`${client.clientName}: ${e.message || e}`);
    }
  }
  return { ok: false, error: errors.join(" | ") || "all clients failed" };
}

async function fetchCaptionUrl(url) {
  const clean = (url || "").replace(/\\u0026/g, "&").replace(/&amp;/g, "&");
  if (!clean) return { ok: false, error: "empty url" };
  // If WEB url has exp=xpe it usually returns empty without pot — still try once
  const candidates = [appendFmt(clean, "json3"), clean];
  const seen = new Set();
  for (const u of candidates) {
    if (seen.has(u)) continue;
    seen.add(u);
    const r = await fetchUrlText(u);
    if (r.ok) return { ok: true, text: r.text };
  }
  return { ok: false, error: "empty or blocked (possibly PoToken required)" };
}

// --- Longman Dictionary Lookup ---
async function getLongmanDefinition(word, context = "", wordZh = "") {
  const clean = (word || "").toLowerCase().replace(/[^a-z'-]/gi, "");
  if (!clean) return "";

  async function fetchSenses(w) {
    try {
      let url;
      if (w.startsWith("/")) {
        url = `https://www.ldoceonline.com${w}`;
      } else {
        url = `https://www.ldoceonline.com/dictionary/${encodeURIComponent(w)}`;
      }
      const res = await fetch(url, {
        headers: {
          "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36"
        }
      });
      if (!res.ok) return { results: [], crossRefs: [] };
      const html = await res.text();
      if (html.includes("class=\"didyoumean\"") || html.includes("Suggestions for ")) {
        return { results: [], crossRefs: [] };
      }
      
      const sensesRaw = html.split('<span class="Sense"');
      const results = [];
      const crossRefs = [];
      
      for (let i = 1; i < sensesRaw.length; i++) {
        let senseHtml = sensesRaw[i].replace(/<span[^>]*class="[^"]*speaker[^"]*"[^>]*>([\s\S]*?)<\/span>/gi, "");
        
        // 1) First check if it has a real definition
        const defMatch = senseHtml.match(/<span class="DEF"[^>]*>([\s\S]*?)<\/span>/);
        if (defMatch) {
          const def = defMatch[1].replace(/<[^>]+>/g, "").replace(/\s+/g, " ").trim();
          const exampleRegex = /<span class="EXAMPLE"[^>]*>([\s\S]*?)<\/span>/g;
          const examples = [];
          let exMatch;
          while ((exMatch = exampleRegex.exec(senseHtml)) !== null) {
            let ex = exMatch[1].replace(/<[^>]+>/g, "").replace(/\s+/g, " ").trim();
            if (ex) examples.push(ex);
          }
          results.push({ def, examples });
          continue;
        }

        // 2) If no definition, check if it's a cross-reference
        const linkMatch = senseHtml.match(/<a\s+[^>]*class="crossRef"[^>]*>/i);
        if (linkMatch) {
          const tag = linkMatch[0];
          const hrefMatch = tag.match(/href="([^"]+)"/i);
          const titleMatch = tag.match(/title="([^"]+)"/i);
          if (hrefMatch && titleMatch) {
            crossRefs.push({
              href: hrefMatch[1],
              title: titleMatch[1]
            });
            continue;
          }
        }
      }
      
      if (results.length === 0 && crossRefs.length === 0) {
        const defRegex = /<span class="DEF"[^>]*>([\s\S]*?)<\/span>/g;
        let match;
        while ((match = defRegex.exec(html)) !== null) {
          let d = match[1].replace(/<[^>]+>/g, "").replace(/\s+/g, " ").trim();
          if (d) results.push({ def: d, examples: [] });
        }
      }
      return { results, crossRefs };
    } catch (e) {
      console.warn(`[SubLearn] fetchSenses error for ${w}:`, e);
      return { results: [], crossRefs: [] };
    }
  }

  const matchesContext = (title, ctx) => {
    if (!ctx || !title) return false;
    const cleanCtx = ctx.toLowerCase().replace(/[^a-z0-9'\s]/gi, " ");
    
    let pattern = title.toLowerCase()
      .split(/\s+/)
      .map(word => {
        if (word.includes("/")) {
          return "(?:" + word.split("/").join("|") + ")";
        }
        return word;
      })
      .join(" ");

    pattern = pattern
      .replace(/somebody's|someone's|one's/g, "\\w+'s")
      .replace(/somebody|something|someone|sb|sth/g, "\\w+")
      .replace(/['’]/g, "['’]?")
      .replace(/\s+/g, "\\s+");

    try {
      const rx = new RegExp("\\b" + pattern + "\\b", "i");
      return rx.test(cleanCtx);
    } catch (e) {
      return false;
    }
  };

  async function getBestMatch(sensesList) {
    if (!sensesList || sensesList.length === 0) return "";
    
    if (context || wordZh) {
      try {
        const topSenses = sensesList.slice(0, 20);
        const translatedDefs = await translateTexts(topSenses.map(s => s.def), "en", "zh-CN");
        
        let bestScore = -1;
        let bestIndex = 0;
        
        for (let i = 0; i < topSenses.length; i++) {
          const s = topSenses[i];
          const defZh = translatedDefs[i] || "";
          let score = 0;
          
          if (context) {
            const cleanCtx = context.toLowerCase();
            for (const ex of s.examples) {
              const cleanEx = ex.toLowerCase();
              if (cleanCtx.includes(cleanEx) || cleanEx.includes(cleanCtx)) {
                score += 150;
              }
              const exWords = new Set(cleanEx.match(/[a-z]+/gi) || []);
              const ctxWords = new Set(cleanCtx.match(/[a-z]+/gi) || []);
              const stopWords = new Set(['and', 'the', 'should', 'be', 'at', 'a', 'in', 'of', 'to', 'is', 'are', 'was', 'were', 'it', 'there', 'for', 'on', 'with', 'by', 'as', 'an', clean]);
              let commonCount = 0;
              for (const w of exWords) {
                if (ctxWords.has(w) && !stopWords.has(w)) {
                  commonCount++;
                }
              }
              score += commonCount * 10;
            }
          }
          
          if (wordZh) {
            const cleanWordZh = wordZh.trim();
            const parts = cleanWordZh.split(/[,，;；/／\s]+/).map(p => p.trim()).filter(Boolean);
            for (const part of parts) {
              if (defZh.includes(part)) {
                score += 80;
              }
              if (/[a-z]/i.test(part) && s.def.toLowerCase().includes(part.toLowerCase())) {
                score += 80;
              }
              if (/[\u4e00-\u9fff]/.test(part)) {
                let commonChars = 0;
                const partSet = new Set(part);
                for (const char of new Set(defZh)) {
                  if (partSet.has(char)) {
                    commonChars++;
                  }
                }
                score += commonChars * 20;
              }
            }
          }
          
          if (score > bestScore) {
            bestScore = score;
            bestIndex = i;
          }
        }
        
        if (bestScore > 0) {
          return topSenses[bestIndex].def;
        }
      } catch (err) {
        console.warn("[SubLearn] scoring definitions failed, falling back", err);
      }
    }
    
    return sensesList.slice(0, 2).map(s => s.def).join("; ");
  }

  let { results: senses, crossRefs } = await fetchSenses(clean);
  
  if (crossRefs.length > 0) {
    if (context) {
      const matchedRef = crossRefs.find(ref => matchesContext(ref.title, context));
      if (matchedRef) {
        const refData = await fetchSenses(matchedRef.href);
        if (refData.results.length > 0) {
          senses = refData.results;
        }
      }
    } else {
      const firstRef = crossRefs[0];
      const refData = await fetchSenses(firstRef.href);
      if (refData.results.length > 0) {
        senses = senses.concat(refData.results);
      }
    }
  }

  if (senses.length > 0) {
    const matched = await getBestMatch(senses);
    if (matched) return matched;
  }

  let fallbacks = [];
  if (clean.endsWith("ies")) {
    fallbacks.push(clean.slice(0, -3) + "y");
  }
  if (clean.endsWith("es") && clean.length > 3) {
    fallbacks.push(clean.slice(0, -2));
  }
  if (clean.endsWith("s") && !clean.endsWith("ss") && clean.length > 2) {
    fallbacks.push(clean.slice(0, -1));
  }
  if (clean.endsWith("ed") && clean.length > 3) {
    fallbacks.push(clean.slice(0, -2));
    fallbacks.push(clean.slice(0, -1));
  }
  if (clean.endsWith("ing") && clean.length > 4) {
    fallbacks.push(clean.slice(0, -3));
    fallbacks.push(clean.slice(0, -3) + "e");
  }

  for (const fallback of fallbacks) {
    let { results: fbSenses, crossRefs: fbCrossRefs } = await fetchSenses(fallback);
    if (fbCrossRefs.length > 0) {
      if (context) {
        const matchedRef = fbCrossRefs.find(ref => matchesContext(ref.title, context));
        if (matchedRef) {
          const refData = await fetchSenses(matchedRef.href);
          if (refData.results.length > 0) {
            fbSenses = refData.results;
          }
        }
      } else {
        const firstRef = fbCrossRefs[0];
        const refData = await fetchSenses(firstRef.href);
        if (refData.results.length > 0) {
          fbSenses = fbSenses.concat(refData.results);
        }
      }
    }
    if (fbSenses.length > 0) {
      const matched = await getBestMatch(fbSenses);
      if (matched) return matched;
    }
  }

  return "";
}

async function broadcastVocabUpdate() {
  const { vocab = [] } = await chrome.storage.local.get("vocab");
  const tabs = await chrome.tabs.query({
    url: ["*://www.youtube.com/*", "*://youtube.com/*", "*://m.youtube.com/*"],
  });
  for (const tab of tabs) {
    try {
      chrome.tabs.sendMessage(tab.id, {
        type: "VOCAB_UPDATED",
        vocab,
      });
    } catch (_) {}
  }
}

async function syncVocabFromServer() {
  try {
    const res = await fetch(SERVER_URL);
    if (!res.ok) return;
    const serverVocab = await res.json();
    const { vocab = [] } = await chrome.storage.local.get("vocab");

    const localMap = new Map(vocab.map(v => [v.word.toLowerCase(), v]));
    const serverMap = new Map(serverVocab.map(v => [v.word.toLowerCase(), v]));

    let changed = false;

    // 1) Push local items missing from server to the server
    for (const [wordLower, item] of localMap.entries()) {
      if (!serverMap.has(wordLower)) {
        try {
          await fetch(SERVER_URL, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(item)
          });
        } catch (_) {}
      }
    }

    // 2) Pull server items missing from local to local storage
    for (const [wordLower, item] of serverMap.entries()) {
      if (!localMap.has(wordLower)) {
        vocab.unshift(item);
        changed = true;
      }
    }

    // 3) For items present in both, merge missing fields (e.g. chapterTitle, longman, phonetic, context)
    for (const [wordLower, serverItem] of serverMap.entries()) {
      const localItem = localMap.get(wordLower);
      if (localItem) {
        let localChanged = false;
        let serverChanged = false;

        for (const key of ["chapterTitle", "longman", "phonetic", "context", "meaning", "videoTitle", "videoId"]) {
          if (serverItem[key] && !localItem[key]) {
            localItem[key] = serverItem[key];
            localChanged = true;
          }
          if (localItem[key] && !serverItem[key]) {
            serverItem[key] = localItem[key];
            serverChanged = true;
          }
        }

        if (localChanged) {
          changed = true;
        }

        if (serverChanged) {
          try {
            await fetch(SERVER_URL, {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify(localItem)
            });
          } catch (_) {}
        }
      }
    }

    if (changed) {
      const sortedVocab = vocab.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
      await chrome.storage.local.set({ vocab: sortedVocab.slice(0, VOCAB_MAX_SIZE) });
      await broadcastVocabUpdate();
    }
  } catch (e) {
    // Offline or server not running, ignore
  }
}

// --- Message hub ---
chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  (async () => {
    try {
      switch (msg.type) {
        case "FETCH_VIDEO_CAPTIONS": {
          const result = await fetchVideoCaptions(
            msg.videoId,
            msg.preferredLang || "en"
          );
          sendResponse(result);
          break;
        }
        case "FETCH_CAPTION_URL": {
          const result = await fetchCaptionUrl(msg.url);
          sendResponse(result);
          break;
        }
        case "TRANSLATE_BATCH": {
          const translations = await translateTexts(
            msg.texts,
            msg.from || "en",
            msg.to || "zh-CN"
          );
          sendResponse({ ok: true, translations });
          break;
        }
        case "TRANSLATE_ONE": {
          const text = await translateOne(
            msg.text,
            msg.from || "en",
            msg.to || "zh-CN"
          );
          sendResponse({ ok: true, text });
          break;
        }
        case "LOOKUP_WORD": {
          const entry = await lookupWord(msg.word, msg.context || "");
          sendResponse({ ok: true, entry });
          break;
        }
        case "GET_SETTINGS": {
          const stored = await chrome.storage.sync.get(DEFAULT_SETTINGS);
          sendResponse({ ok: true, settings: { ...DEFAULT_SETTINGS, ...stored } });
          break;
        }
        case "SAVE_SETTINGS": {
          await chrome.storage.sync.set(msg.settings || {});
          const tabs = await chrome.tabs.query({
            url: ["*://www.youtube.com/*", "*://youtube.com/*", "*://m.youtube.com/*"],
          });
          for (const tab of tabs) {
            try {
              chrome.tabs.sendMessage(tab.id, {
                type: "SETTINGS_UPDATED",
                settings: msg.settings,
              });
            } catch (_) {}
          }
          sendResponse({ ok: true });
          break;
        }
        case "GET_VOCAB": {
          await syncVocabFromServer();
          const { vocab = [] } = await chrome.storage.local.get("vocab");
          sendResponse({ ok: true, vocab });
          break;
        }
        case "ADD_VOCAB": {
          const { vocab = [] } = await chrome.storage.local.get("vocab");
          const start =
            typeof msg.start === "number" && Number.isFinite(msg.start)
              ? msg.start
              : null;
          const end =
            typeof msg.end === "number" && Number.isFinite(msg.end)
              ? msg.end
              : null;
          const item = {
            id: Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
            word: msg.word,
            meaning: msg.meaning || "",
            phonetic: msg.phonetic || "",
            context: msg.context || "",
            videoId: msg.videoId || "",
            videoTitle: msg.videoTitle || "",
            start,
            end,
            createdAt: Date.now(),
          };
          const exists = vocab.find(
            (v) => v.word.toLowerCase() === item.word.toLowerCase()
          );
          if (!exists) {
            vocab.unshift(item);
            await chrome.storage.local.set({ vocab: vocab.slice(0, VOCAB_MAX_SIZE) });
            await broadcastVocabUpdate();
            // Sync to server
            try {
              fetch(SERVER_URL, {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify(item)
              }).catch(e => console.log("Sync add vocab failed:", e));
            } catch (_) {}
          }
          sendResponse({ ok: true, item, duplicated: !!exists });
          break;
        }
        case "UPDATE_VOCAB_PHONETIC": {
          const { vocab = [] } = await chrome.storage.local.get("vocab");
          let updated = false;
          let targetItem = null;
          const newVocab = vocab.map((v) => {
            if (v.id === msg.id) {
              v.phonetic = msg.phonetic || "";
              updated = true;
              targetItem = v;
            }
            return v;
          });
          if (updated) {
            await chrome.storage.local.set({ vocab: newVocab });
            await broadcastVocabUpdate();
            if (targetItem) {
              try {
                fetch(SERVER_URL, {
                  method: "POST",
                  headers: { "Content-Type": "application/json" },
                  body: JSON.stringify(targetItem)
                }).catch(() => {});
              } catch (_) {}
            }
          }
          sendResponse({ ok: true });
          break;
        }
        case "GET_LONGMAN_DEF": {
          const def = await getLongmanDefinition(msg.word, msg.context, msg.meaning);
          sendResponse({ ok: true, definition: def });
          break;
        }
        case "UPDATE_VOCAB_LONGMAN": {
          const { vocab = [] } = await chrome.storage.local.get("vocab");
          let updated = false;
          let targetItem = null;
          const newVocab = vocab.map((v) => {
            if (v.id === msg.id) {
              v.longman = msg.longman || "";
              updated = true;
              targetItem = v;
            }
            return v;
          });
          if (updated) {
            await chrome.storage.local.set({ vocab: newVocab });
            await broadcastVocabUpdate();
            if (targetItem) {
              try {
                fetch(SERVER_URL, {
                  method: "POST",
                  headers: { "Content-Type": "application/json" },
                  body: JSON.stringify(targetItem)
                }).catch(() => {});
              } catch (_) {}
            }
          }
          sendResponse({ ok: true });
          break;
        }
        case "REMOVE_VOCAB": {
          const { vocab = [] } = await chrome.storage.local.get("vocab");
          const targetItem = vocab.find((v) => v.id === msg.id);
          await chrome.storage.local.set({
            vocab: vocab.filter((v) => v.id !== msg.id),
          });
          await broadcastVocabUpdate();
          sendResponse({ ok: true });
          // Sync delete to server
          if (targetItem) {
            try {
              fetch(`${SERVER_URL}/${targetItem.id}`, {
                method: "DELETE"
              }).catch(e => console.log("Sync remove vocab failed:", e));
            } catch (_) {}
          }
          break;
        }
        case "CLEAR_VOCAB": {
          await chrome.storage.local.set({ vocab: [] });
          await broadcastVocabUpdate();
          sendResponse({ ok: true });
          // Sync clear to server
          try {
            fetch(`${SERVER_URL}/clear`, {
              method: "POST"
            }).catch(e => console.log("Sync clear vocab failed:", e));
          } catch (_) {}
          break;
        }
        default:
          sendResponse({ ok: false, error: "unknown type" });
      }
    } catch (err) {
      sendResponse({ ok: false, error: String(err) });
    }
  })();
  return true;
});

chrome.runtime.onInstalled.addListener(async () => {
  const stored = await chrome.storage.sync.get(null);
  if (!Object.keys(stored).length) {
    await chrome.storage.sync.set(DEFAULT_SETTINGS);
  }
});
