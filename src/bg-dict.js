/**
 * SubLearn — Background Dictionary Module
 * Handles contextual disambiguation, FreeDictionary lookup, Longman HTML scraping, and Innertube caption fetching.
 */

const dictionaryCache = new Map();
const DICT_CACHE_MAX = 500;

const CONTEXTUAL_GLOSSES = [
  { word: "sake", pattern: /\bfor\s+the\s+sake\s+of\b/i, zh: "缘故；利益（为了…起见）" },
  { word: "sake", pattern: /\bfor\s+\S+(?:['\u2019]s|s['\u2019]?)\s+sake\b/i, zh: "缘故；看在…的份上" },
  { word: "sake", pattern: /\bfor\s+sake\s+of\b/i, zh: "缘故；利益（为了…）" },
  { word: "sake", pattern: /\bsake\s+of\b/i, zh: "缘故；利益（为了…）" },
  { word: "sake", pattern: /\bfor\s+(?:the\s+)?sake\b/i, zh: "缘故；利益（为了…）" },
  { word: "term", pattern: /\bin\s+terms\s+of\b/i, zh: "方面；就…而言" },
  { word: "terms", pattern: /\bin\s+terms\s+of\b/i, zh: "方面；就…而言" },
  { word: "matter", pattern: /\bas\s+a\s+matter\s+of\s+fact\b/i, zh: "事实（事实上）" },
  { word: "matter", pattern: /\bno\s+matter\s+(how|what|when|where|who|which)\b/i, zh: "关系；要紧（无论…）" },
  { word: "point", pattern: /\b(the|that|this)\s+point\s+is\b/i, zh: "要点；论点" },
  { word: "point", pattern: /\bmiss(?:ed|ing)?\s+the\s+point\b/i, zh: "要点；重点" },
  { word: "case", pattern: /\bin\s+case\b/i, zh: "情形；以防" },
  { word: "case", pattern: /\bin\s+any\s+case\b/i, zh: "情况；无论如何" },
  { word: "course", pattern: /\bof\s+course\b/i, zh: "当然" },
  { word: "order", pattern: /\bin\s+order\s+to\b/i, zh: "为了；以便" },
  { word: "account", pattern: /\bon\s+account\s+of\b/i, zh: "因为；由于" },
  { word: "means", pattern: /\bby\s+means\s+of\b/i, zh: "手段；方式（借助…）" },
  { word: "means", pattern: /\bby\s+no\s+means\b/i, zh: "绝不；一点也不" },
  { word: "regard", pattern: /\bwith\s+regard\s+to\b/i, zh: "关于；至于" },
  { word: "respect", pattern: /\bwith\s+respect\s+to\b/i, zh: "关于；就…而言" },
  { word: "light", pattern: /\bin\s+light\s+of\b/i, zh: "鉴于；根据" },
  { word: "charge", pattern: /\bin\s+charge\s+of\b/i, zh: "负责；主管" },
  { word: "place", pattern: /\btake\s+place\b/i, zh: "发生；举行" },
  { word: "part", pattern: /\btake\s+part\b/i, zh: "参与；参加" },
  { word: "care", pattern: /\btake\s+care\s+of\b/i, zh: "照料；处理" },
  { word: "mind", pattern: /\b(never|don't|do not)\s+mind\b/i, zh: "介意；在意" },
  { word: "figure", pattern: /\bfigure\s+out\b/i, zh: "弄清楚；算出" },
  { word: "put", pattern: /\bput\s+up\s+with\b/i, zh: "忍受；容忍" },
  { word: "look", pattern: /\blook\s+forward\s+to\b/i, zh: "期待；盼望" },
  { word: "come", pattern: /\bcome\s+up\s+with\b/i, zh: "提出；想出" },
  { word: "get", pattern: /\bget\s+rid\s+of\b/i, zh: "摆脱；去掉" },
  { word: "make", pattern: /\bmake\s+sure\b/i, zh: "确保；务必" },
  { word: "pay", pattern: /\bpay\s+attention\b/i, zh: "注意；关注" },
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

async function fetchWithTimeout(url, options = {}, timeoutMs = 4000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      ...options,
      signal: controller.signal,
    });
    return res;
  } finally {
    clearTimeout(timer);
  }
}

async function fetchGoogleWordSenses(word) {
  try {
    const url =
      "https://translate.googleapis.com/translate_a/single?client=gtx&sl=en&tl=zh-CN&dt=t&dt=bd&dt=md&q=" +
      encodeURIComponent(word);
    const res = await fetchWithTimeout(url, {}, 3500);
    if (!res.ok) return { bareZh: "", senses: [], bilingual: [], googleMeanings: [] };
    const data = await res.json();
    const bareZh = (data[0] || []).map((s) => s[0] || "").join("").trim();

    const senses = [];
    for (const block of data[12] || []) {
      const pos = block[0] || "";
      for (const d of block[1] || []) {
        if (d && d[0]) senses.push({ pos, def: String(d[0]).trim(), lang: "en" });
      }
    }

    const bilingual = [];
    const googleMeanings = [];
    for (const block of data[1] || []) {
      const pos = block[0] || "";
      const entries = block[2] || [];
      const defs = (block[1] || []).slice(0, 4).map((d) => ({ definition: String(d).trim() }));
      if (defs.length > 0) {
        googleMeanings.push({ partOfSpeech: pos, definitions: defs });
      }
      for (const e of entries) {
        const zh = e && e[0];
        if (zh) bilingual.push(String(zh).trim());
      }
    }
    return { bareZh, senses, bilingual, googleMeanings };
  } catch (e) {
    console.warn("[SubLearn] fetchGoogleWordSenses failed", e);
    return { bareZh: "", senses: [], bilingual: [], googleMeanings: [] };
  }
}

function scoreDefAgainstContext(defEn, context, word) {
  if (!defEn) return -1;
  const ctx = String(context || "").toLowerCase();
  const def = String(defEn).toLowerCase();
  let score = 0;

  const defWords = def.match(/[a-z]+/g) || [];
  const ctxWords = new Set(ctx.match(/[a-z]+/g) || []);
  let overlap = 0;
  for (const w of defWords) {
    if (w === word || STOP_WORDS_EN.has(w) || w.length < 3) continue;
    if (ctxWords.has(w)) overlap++;
  }
  score += overlap * 12;

  if (ctx.includes("for the sake") && /purpose|interest|consideration|order to/.test(def)) {
    score += 120;
  }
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

  const concrete = /\b(drink|alcohol|fermented|beverage|wine|beer|rice wine|japanese alcoholic)\b/;
  const foodCtx = /\b(drink|wine|beer|bar|alcohol|bottle|sip|pour|rice wine|restaurant)\b/;
  if (concrete.test(def) && !foodCtx.test(ctx)) score -= 90;

  score -= Math.min(def.length, 80) * 0.05;
  return score;
}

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

  const enDef = best.def;
  const shortEn = enDef.split(/[.;]/)[0].trim();
  if (!shortEn) return "";
  const zh = await translateOne(shortEn, "en", "zh-CN");
  return stripZhNoise(zh);
}

async function translateWordWithContext(word, context) {
  if (!word) return "";
  const ctx = String(context || "").trim();
  if (!ctx) return "";

  try {
    const fromSenses = await translateBestSenseInContext(word, ctx);
    if (fromSenses && /[\u4e00-\u9fff]/.test(fromSenses)) return fromSenses;
  } catch (e) {
    console.warn("[SubLearn] sense scoring translate failed", e);
  }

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

  try {
    const phrase = extractLocalPhrase(word, ctx, 3);
    if (phrase && phrase.toLowerCase() !== word.toLowerCase()) {
      const phraseZh = await translateOne(
        phrase,
        "en",
        "zh-CN"
      );
      if (phraseZh && /[\u4e00-\u9fff]/.test(phraseZh) && phraseZh.length <= 40) {
        return stripZhNoise(phraseZh);
      }
    }
  } catch (e) {
    console.warn("[SubLearn] phrase contextual translate failed", e);
  }

  return "";
}

const AMBIGUOUS_WORDS = {
  sake: {
    defaultZh: "缘故；利益（为了…）",
    literalZh: "清酒",
    badBareZh: /清酒|日本酒|米酒/,
  },
};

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

function isLiteralAmbiguousContext(word, context) {
  if (word === "sake") return isSakeDrinkContext(context);
  return false;
}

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
  if (example && context) {
    const ex = example.toLowerCase();
    const ctx = context.toLowerCase();
    if (ex.includes("for the sake") && ctx.includes("sake")) score += 50;
  }
  return score;
}

function reorderMeaningsByContext(meanings, context, word) {
  if (!meanings?.length || !context) return meanings || [];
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
  const cacheKeyStr = `${clean}|${ctx}`;

  if (dictionaryCache.has(cacheKeyStr)) {
    return dictionaryCache.get(cacheKeyStr);
  }

  let zh = ctx ? getContextualGloss(clean, ctx) : "";
  let zhSource = zh ? "gloss" : "";

  // 1. Direct fetch from Google Word Senses (fast, high-quality concise Chinese gloss without API key)
  let gSenses = null;
  if (!zh) {
    gSenses = await fetchGoogleWordSenses(clean);
    if (gSenses && gSenses.bareZh && /[\u4e00-\u9fff]/.test(gSenses.bareZh)) {
      zh = stripZhNoise(gSenses.bareZh);
      zhSource = "google-gtx";
    } else if (gSenses?.bilingual?.length) {
      // bareZh 偶发为空时，用词典式中文义项兜底
      const glosses = gSenses.bilingual
        .filter((s) => s && /[\u4e00-\u9fff]/.test(s))
        .slice(0, 4);
      if (glosses.length) {
        zh = stripZhNoise(glosses.join("；"));
        zhSource = "google-bd";
      }
    }
  }

  // 2. Fetch FreeDictionary API for English definitions, phonetics & part of speech
  let entry = null;
  let freeMeanings = [];
  try {
    const res = await fetchWithTimeout(
      `https://api.dictionaryapi.dev/api/v2/entries/en/${encodeURIComponent(clean)}`,
      {},
      3500
    );
    if (res.ok) {
      const data = await res.json();
      entry = data[0] || null;
      freeMeanings = entry?.meanings || [];
    }
  } catch (e) {
    console.warn("[SubLearn] dictionary error", e);
  }

  // If contextual gloss or google gloss is empty, try translating the best sense or context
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

  if (!zh && ctx) {
    try {
      zh = await translateWordWithContext(clean, ctx);
      if (zh && /[\u4e00-\u9fff]/.test(zh)) zhSource = "context";
    } catch (e) {
      console.warn("[SubLearn] translateWordWithContext fail", e);
    }
  }

  if (!zh) {
    try {
      zh = await translateOne(clean, "en", "zh-CN");
      if (zh && /[\u4e00-\u9fff]/.test(zh)) zhSource = "word";
    } catch (e) {
      console.warn("[SubLearn] translateOne fallback fail", e);
    }
  }

  const resolved = resolveAmbiguousZh(clean, zh, ctx);
  if (resolved.forced) {
    zh = resolved.zh;
    zhSource = "ambiguous-fix";
  } else {
    zh = resolved.zh;
  }

  // Ensure zh NEVER equals raw English word
  if (zh && !/[\u4e00-\u9fff]/.test(zh)) {
    zh = "";
  }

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

  const phoneticStr =
    entry?.phonetic ||
    (entry?.phonetics && entry.phonetics.find((p) => p.text)?.text) ||
    entry?.phonetics?.[0]?.text ||
    "";

  const finalMeanings =
    meanings && meanings.length
      ? meanings
      : gSenses?.googleMeanings && gSenses.googleMeanings.length
      ? gSenses.googleMeanings
      : [
          {
            partOfSpeech: "n./v.",
            definitions: [
              {
                definition: zh || clean,
                example: ctx ? ctx.slice(0, 100) : "",
              },
            ],
          },
        ];

  const result = {
    word: entry?.word || clean,
    phonetic: phoneticStr,
    meanings: finalMeanings,
    zh: zh || "",
    zhSource: zhSource || "word",
    source: entry ? "dictionary" : "translate",
  };

  if (result.zh) {
    if (dictionaryCache.size >= DICT_CACHE_MAX) {
      const oldestKey = dictionaryCache.keys().next().value;
      dictionaryCache.delete(oldestKey);
    }
    dictionaryCache.set(cacheKeyStr, result);
  }

  return result;
}

const INNERTUBE_KEY = "AIzaSyAO_FJ2SlqU8Q4STEHLGCilw_Y9_11qcW8";
const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36";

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

function scoreTrack(t, preferred = "en") {
  return slScoreCaptionTrack(t, preferred);
}

const appendFmt = slAppendFmt;

async function innertubePlayer(videoId, client) {
  const body = JSON.stringify({
    context: { client },
    videoId,
  });
  const res = await fetchWithTimeout(
    `https://www.youtube.com/youtubei/v1/player?key=${INNERTUBE_KEY}&prettyPrint=false`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "User-Agent": UA,
      },
      body,
    },
    8000
  );
  if (!res.ok) throw new Error(`player HTTP ${res.status}`);
  return res.json();
}

async function fetchUrlText(url) {
  const res = await fetchWithTimeout(url, {
    headers: { "User-Agent": UA },
    credentials: "omit",
  }, 8000);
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

        const candidates = [
          appendFmt(base, "json3"),
          base,
          appendFmt(base, "srv3"),
        ];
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
        const translatedDefs = await Promise.all(
          topSenses.map((s) => translateOne(s.def, "en", "zh-CN"))
        );
        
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
