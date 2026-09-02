/**
 * SubLearn — Background Translation Engine Module
 * Handles Google Translate, SiliconFlow LLM, and Chrome Built-in AI (Gemini Nano / Translator).
 */

const translateCache = new Map();
const TRANSLATE_CACHE_MAX = 800;
const translateInflight = new Map();

function cacheKey(text, from, to, engine = "google", model = "") {
  const eng = engine || "google";
  const mod = (eng === "siliconflow" || eng === "gemini" || eng === "glm") ? model || "" : "";
  return `${eng}|${mod}|${from}|${to}|${text}`;
}

const GOOGLE_TRANSLATE_CONFIG = {
  engine: "google",
  apiKey: "",
  model: "",
};

/** 避免每批翻译都读 storage，显著减少批间额外延迟 */
let _translationConfigCache = null;
let _translationConfigAt = 0;
const TRANSLATION_CONFIG_TTL_MS = 15000;

function invalidateTranslationConfigCache() {
  _translationConfigCache = null;
  _translationConfigAt = 0;
}

try {
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== "sync") return;
    if (
      changes.translationEngine ||
      changes.glmApiKey ||
      changes.glmModel ||
      changes.geminiApiKey ||
      changes.geminiModel ||
      changes.siliconflowApiKey ||
      changes.siliconflowModel
    ) {
      invalidateTranslationConfigCache();
    }
  });
} catch (_) {}

async function getTranslationConfig() {
  const now = Date.now();
  if (
    _translationConfigCache &&
    now - _translationConfigAt < TRANSLATION_CONFIG_TTL_MS
  ) {
    return _translationConfigCache;
  }
  const stored = await chrome.storage.sync.get({
    translationEngine: SL_DEFAULT_SETTINGS.translationEngine,
    glmApiKey: SL_DEFAULT_SETTINGS.glmApiKey,
    glmModel: SL_DEFAULT_SETTINGS.glmModel,
    geminiApiKey: SL_DEFAULT_SETTINGS.geminiApiKey,
    geminiModel: SL_DEFAULT_SETTINGS.geminiModel,
    siliconflowApiKey: SL_DEFAULT_SETTINGS.siliconflowApiKey,
    siliconflowModel: SL_DEFAULT_SETTINGS.siliconflowModel,
  });
  let engine = stored.translationEngine || "glm";
  let apiKey = "";
  let model = "";
  if (engine === "glm") {
    apiKey = (stored.glmApiKey || "").trim();
    model = stored.glmModel || "glm-4-flash-250414";
  } else if (engine === "gemini") {
    apiKey = (stored.geminiApiKey || "").trim();
    model = stored.geminiModel || "gemini-2.5-flash";
  } else if (engine === "siliconflow") {
    apiKey = (stored.siliconflowApiKey || "").trim();
    model = stored.siliconflowModel || "deepseek-ai/DeepSeek-V3";
  }

  // Automatic fallback to google if an LLM engine is selected without API key
  if ((engine === "glm" || engine === "gemini" || engine === "siliconflow") && !apiKey) {
    engine = "google";
  }

  _translationConfigCache = {
    engine,
    apiKey,
    model,
  };
  _translationConfigAt = now;
  return _translationConfigCache;
}

function toBcp47(lang) {
  const l = String(lang || "").toLowerCase();
  if (l.startsWith("zh")) return "zh";
  if (l.startsWith("en")) return "en";
  return l.split("-")[0] || "en";
}

function cacheGet(key) {
  if (!translateCache.has(key)) return undefined;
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

async function fetchWithTimeout(url, options = {}, timeoutMs = 6000) {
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

async function translateBatchGoogle(texts, from = "en", to = "zh-CN") {
  try {
    const text = texts.join("\n");
    const bodyParams = new URLSearchParams();
    bodyParams.append("client", "gtx");
    bodyParams.append("sl", from);
    bodyParams.append("tl", to);
    bodyParams.append("dt", "t");
    bodyParams.append("q", text);

    const res = await fetchWithTimeout(
      "https://translate.googleapis.com/translate_a/single",
      {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded;charset=utf-8",
        },
        body: bodyParams.toString(),
      },
      8000
    );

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
      return results.map((r) => r.trim().replace(/\n+$/, ""));
    }
  } catch (e) {
    console.warn("[SubLearn] translateBatchGoogle gtx fail", e);
  }
  throw new Error("Batch translation failed");
}

async function glmChatCompletions(apiKey, model, messages, maxTokens, retryCount = 0) {
  const res = await fetchWithTimeout("https://open.bigmodel.cn/api/paas/v4/chat/completions", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      model: model || "glm-4-flash-250414",
      messages,
      temperature: 0.1,
      stream: false,
      max_tokens: maxTokens,
    }),
  }, 8000);

  if (!res.ok) {
    if (res.status === 429 && retryCount < 4) {
      const delaySec = Math.min(12, 2 * (retryCount + 1));
      console.warn(
        `[SubLearn] GLM API HTTP 429，${delaySec}s 后重试 (${retryCount + 1})`
      );
      await new Promise((r) => setTimeout(r, delaySec * 1000));
      return glmChatCompletions(apiKey, model, messages, maxTokens, retryCount + 1);
    }
    const errText = await res.text().catch(() => "");
    throw new Error(`GLM HTTP ${res.status}: ${errText.slice(0, 200)}`);
  }

  const data = await res.json();
  return (
    data?.choices?.[0]?.message?.content ||
    data?.choices?.[0]?.delta?.content ||
    ""
  );
}

async function translateBatchGlm(texts, from, to, apiKey, model, retryCount = 0) {
  if (!apiKey) {
    throw new Error("GLM API Key 未配置");
  }
  // 单句走纯文本路径，更快更稳
  if (texts.length === 1) {
    const one = await translateOneGlm(texts[0], from, to, apiKey, model);
    return [one];
  }
  const srcLabel = String(from || "").toLowerCase().startsWith("fr") ? "French" : (from || "English");
  const targetLabel =
    String(to || "").toLowerCase().startsWith("zh") ? "简体中文" : to;
  const system = [
    "You are a strict 1-to-1 subtitle and text translator.",
    `Translate each numbered ${srcLabel} line into ${targetLabel}.`,
    "Return ONLY a JSON object with matching keys '1', '2', '3'... corresponding to each input line number.",
    "Do NOT combine, merge, or skip lines. Every input line key MUST have a separate translated string value in the output object.",
  ].join(" ");

  const inputObj = {};
  for (let i = 0; i < texts.length; i++) {
    inputObj[String(i + 1)] = String(texts[i] || "");
  }

  try {
    const fullContent = await glmChatCompletions(
      apiKey,
      model,
      [
        { role: "system", content: system },
        { role: "user", content: JSON.stringify(inputObj) },
      ],
      Math.min(4096, Math.max(128, texts.length * 64))
    );

    const parsed = parseLlmJsonArray(fullContent, texts.length);
    if (!parsed) {
      throw new Error("GLM API 返回无法解析为 JSON 对象");
    }
    return parsed;
  } catch (err) {
    if (err.name === "TypeError" && retryCount < 3) {
      const delaySec = 1.5 * (retryCount + 1);
      console.warn(`[SubLearn] GLM 网络异常，${delaySec}s 后重试`, err);
      await new Promise((r) => setTimeout(r, delaySec * 1000));
      return translateBatchGlm(texts, from, to, apiKey, model, retryCount + 1);
    }
    throw err;
  }
}

/** 单句：纯中文输出，避免 JSON 数组开销，首译延迟最低 */
async function translateOneGlm(text, from, to, apiKey, model, retryCount = 0) {
  if (!apiKey) throw new Error("GLM API Key 未配置");
  const srcLabel = String(from || "").toLowerCase().startsWith("fr") ? "French" : (from || "English");
  const targetLabel =
    String(to || "").toLowerCase().startsWith("zh") ? "简体中文" : to;
  try {
    const content = await glmChatCompletions(
      apiKey,
      model,
      [
        {
          role: "system",
          content: `Translate ${srcLabel} text/subtitle to ${targetLabel}. Reply with ONLY the translation text, no quotes/notes.`,
        },
        { role: "user", content: String(text || "") },
      ],
      Math.min(256, Math.max(48, Math.ceil(String(text || "").length * 1.2)))
    );
    let out = String(content || "").trim();
    // 去掉模型偶尔包的引号/代码块
    if (out.startsWith("```")) {
      out = out.replace(/^```(?:\w+)?\s*/i, "").replace(/\s*```$/, "").trim();
    }
    if (
      (out.startsWith('"') && out.endsWith('"')) ||
      (out.startsWith("'") && out.endsWith("'"))
    ) {
      out = out.slice(1, -1).trim();
    }
    return out;
  } catch (err) {
    if (err.name === "TypeError" && retryCount < 3) {
      await new Promise((r) => setTimeout(r, 800 * (retryCount + 1)));
      return translateOneGlm(text, from, to, apiKey, model, retryCount + 1);
    }
    throw err;
  }
}

async function translateBatchGemini(texts, from, to, apiKey, model, retryCount = 0) {
  if (!apiKey) {
    throw new Error("Gemini API Key 未配置");
  }
  const targetLabel =
    String(to || "").toLowerCase().startsWith("zh") ? "Simplified Chinese" : to;
  const m = model || "gemini-2.5-flash";
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(m)}:generateContent?key=${encodeURIComponent(apiKey)}`;

  const systemText = [
    "You are a professional subtitle translator for language learners.",
    `Translate each line from ${from || "en"} to ${targetLabel}.`,
    "Return ONLY a valid JSON array of strings.",
    "The array length MUST equal the number of input lines.",
    "Preserve order. No markdown fences, no extra keys, no commentary.",
  ].join(" ");

  const userText = JSON.stringify(texts.map((t) => String(t || "")));

  try {
    const res = await fetchWithTimeout(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        systemInstruction: {
          parts: [{ text: systemText }],
        },
        contents: [
          {
            role: "user",
            parts: [{ text: userText }],
          },
        ],
        generationConfig: {
          temperature: 0.2,
          maxOutputTokens: 8192,
        },
      }),
    }, 8000);

    if (!res.ok) {
      if (res.status === 429 && retryCount < 5) {
        const delaySec = 12 * (retryCount + 1);
        console.warn(
          `[SubLearn] Gemini API HTTP 429 触及限频，正在指数退避等待 ${delaySec} 秒后进行第 ${retryCount + 1} 次重试...`
        );
        await new Promise((r) => setTimeout(r, delaySec * 1000));
        return translateBatchGemini(texts, from, to, apiKey, model, retryCount + 1);
      }
      const errText = await res.text().catch(() => "");
      throw new Error(`Gemini API HTTP ${res.status}: ${errText.slice(0, 200)}`);
    }

    const data = await res.json();
    const content = data?.candidates?.[0]?.content?.parts?.[0]?.text || "";
    const parsed = parseLlmJsonArray(content, texts.length);
    if (!parsed) {
      throw new Error("Gemini API 返回无法解析为 JSON 数组");
    }
    return parsed;
  } catch (err) {
    if (err.name === "TypeError" && retryCount < 5) {
      const delaySec = 5 * (retryCount + 1);
      console.warn(`[SubLearn] Gemini API 网络抖动，等待 ${delaySec} 秒后重试...`, err);
      await new Promise((r) => setTimeout(r, delaySec * 1000));
      return translateBatchGemini(texts, from, to, apiKey, model, retryCount + 1);
    }
    throw err;
  }
}

async function translateOneGemini(text, from, to, apiKey, model) {
  const batch = await translateBatchGemini([text], from, to, apiKey, model);
  return batch[0] || "";
}

async function translateBatchSiliconFlow(texts, from, to, apiKey, model, retryCount = 0) {
  if (!apiKey) {
    throw new Error("SiliconFlow API Key 未配置");
  }
  const targetLabel =
    String(to || "").toLowerCase().startsWith("zh") ? "简体中文" : to;
  const system = [
    "You are a professional subtitle translator for language learners.",
    `Translate each line from ${from || "en"} to ${targetLabel}.`,
    "Return ONLY a valid JSON array of strings.",
    "The array length MUST equal the number of input lines.",
    "Preserve order. No markdown fences, no extra keys, no commentary.",
  ].join(" ");

  const user = JSON.stringify(texts.map((t) => String(t || "")));

  try {
    const res = await fetchWithTimeout("https://api.siliconflow.cn/v1/chat/completions", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: model || "deepseek-ai/DeepSeek-V3",
        messages: [
          { role: "system", content: system },
          { role: "user", content: user },
        ],
        temperature: 0.2,
        max_tokens: Math.min(8192, Math.max(512, texts.length * 120)),
      }),
    }, 8000);

    if (!res.ok) {
      if (res.status === 429 && retryCount < 5) {
        const delaySec = 12 * (retryCount + 1);
        console.warn(
          `[SubLearn] SiliconFlow HTTP 429 触及限频，正在退避等待 ${delaySec} 秒后进行第 ${retryCount + 1} 次重试...`
        );
        await new Promise((r) => setTimeout(r, delaySec * 1000));
        return translateBatchSiliconFlow(texts, from, to, apiKey, model, retryCount + 1);
      }
      const errText = await res.text().catch(() => "");
      throw new Error(
        `SiliconFlow HTTP ${res.status}: ${errText.slice(0, 200)}`
      );
    }

    const data = await res.json();
    const content = data?.choices?.[0]?.message?.content || "";
    const parsed = parseLlmJsonArray(content, texts.length);
    if (!parsed) {
      throw new Error("SiliconFlow 返回无法解析为 JSON 数组");
    }
    return parsed;
  } catch (err) {
    if (err.name === "TypeError" && retryCount < 5) {
      const delaySec = 5 * (retryCount + 1);
      console.warn(`[SubLearn] SiliconFlow 网络请求异常，等待 ${delaySec} 秒后重试...`, err);
      await new Promise((r) => setTimeout(r, delaySec * 1000));
      return translateBatchSiliconFlow(texts, from, to, apiKey, model, retryCount + 1);
    }
    throw err;
  }
}

function parseLlmJsonArray(content, expectedLen) {
  if (!content) return null;
  let raw = String(content).trim();
  const fence = raw.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fence) raw = fence[1].trim();

  const tryParse = (s) => {
    try {
      const v = JSON.parse(s);
      // Case 1: Standard Array [...]
      if (Array.isArray(v)) {
        return v.map((x) => (x == null ? "" : String(x)));
      }
      // Case 2: Numbered Object {"1": "...", "2": "..."}
      if (v && typeof v === "object") {
        const keys = Object.keys(v);
        if (keys.length > 0) {
          const result = [];
          const count = expectedLen != null ? expectedLen : keys.length;
          for (let i = 1; i <= count; i++) {
            const val = v[String(i)] ?? v[i] ?? v[`line_${i}`] ?? v[`line${i}`] ?? "";
            result.push(val == null ? "" : String(val));
          }
          return result;
        }
      }
    } catch (_) {}
    return null;
  };

  let arr = tryParse(raw);
  if (!arr) {
    const startObj = raw.indexOf("{");
    const endObj = raw.lastIndexOf("}");
    if (startObj !== -1 && endObj > startObj) {
      arr = tryParse(raw.slice(startObj, endObj + 1));
    }
  }
  if (!arr) {
    const startArr = raw.indexOf("[");
    const endArr = raw.lastIndexOf("]");
    if (startArr !== -1 && endArr > startArr) {
      arr = tryParse(raw.slice(startArr, endArr + 1));
    }
  }

  // Fallback: Regex extraction for numbered dict string values if JSON parse failed
  if (!arr) {
    const matches = [...raw.matchAll(/"(\d+)":\s*"((?:[^"\\]|\\.)*)"/g)];
    if (matches.length > 0) {
      const map = {};
      for (const m of matches) map[m[1]] = m[2];
      const count = expectedLen != null ? expectedLen : Object.keys(map).length;
      arr = [];
      for (let i = 1; i <= count; i++) {
        arr.push(map[String(i)] || "");
      }
    }
  }

  // Fallback: Standard string array regex
  if (!arr) {
    const start = raw.indexOf("[");
    const snippet = start !== -1 ? raw.slice(start) : raw;
    const matches = [...snippet.matchAll(/"((?:[^"\\]|\\.)*)"/g)];
    if (matches.length > 0) {
      arr = matches.map((m) => {
        try {
          return JSON.parse(`"${m[1]}"`);
        } catch (_) {
          return m[1];
        }
      });
    }
  }

  if (!arr || !arr.length) return null;
  if (expectedLen != null) {
    while (arr.length < expectedLen) arr.push("");
    if (arr.length > expectedLen) arr = arr.slice(0, expectedLen);
  }
  return arr;
}

async function translateOneSiliconFlow(text, from, to, apiKey, model) {
  const batch = await translateBatchSiliconFlow([text], from, to, apiKey, model);
  return batch[0] || "";
}

function getLanguageModelAPI() {
  if (typeof LanguageModel !== "undefined") return LanguageModel;
  if (typeof ai !== "undefined" && ai?.languageModel) return ai.languageModel;
  if (typeof self !== "undefined" && self?.ai?.languageModel) return self.ai.languageModel;
  if (typeof window !== "undefined" && window?.ai?.languageModel) return window.ai.languageModel;
  if (typeof globalThis !== "undefined" && globalThis?.ai?.languageModel) return globalThis.ai.languageModel;
  return null;
}

function getTranslatorAPI() {
  if (typeof Translator !== "undefined") return Translator;
  if (typeof ai !== "undefined" && ai?.translator) return ai.translator;
  if (typeof self !== "undefined" && self?.ai?.translator) return self.ai.translator;
  if (typeof window !== "undefined" && window?.ai?.translator) return window.ai.translator;
  if (typeof translation !== "undefined") return translation;
  if (typeof self !== "undefined" && self?.translation) return self.translation;
  return null;
}

async function createLanguageModelSession(LM, options = {}, onProgress = null) {
  const createOpts = {
    temperature: options.temperature ?? 0.2,
    topK: options.topK ?? 3,
    monitor(m) {
      if (m && typeof m.addEventListener === "function") {
        m.addEventListener("downloadprogress", (e) => {
          const progress = e.total > 0 ? Number(((e.loaded / e.total) * 100).toFixed(1)) : 0;
          console.log(`[SubLearn] Gemini Nano 下载进度: ${progress}%`);
          if (typeof onProgress === "function") {
            onProgress({ progress, loaded: e.loaded, total: e.total });
          }
        });
      }
    }
  };

  const systemContent =
    options.systemPrompt ||
    "You are a professional translator. Translate English subtitle lines to Simplified Chinese. Reply with ONLY the translation, no quotes or notes.";

  try {
    return await LM.create({
      ...createOpts,
      initialPrompts: [{ role: "system", content: systemContent }],
    });
  } catch (_) {
    return await LM.create({
      ...createOpts,
      systemPrompt: systemContent,
    });
  }
}

async function createTranslatorSession(TranslatorAPI, sourceLanguage, targetLanguage, onProgress = null) {
  const opts = {
    sourceLanguage,
    targetLanguage,
    monitor(m) {
      if (m && typeof m.addEventListener === "function") {
        m.addEventListener("downloadprogress", (e) => {
          const progress = e.total > 0 ? Number(((e.loaded / e.total) * 100).toFixed(1)) : 0;
          console.log(`[SubLearn] Translator 下载进度: ${progress}%`);
          if (typeof onProgress === "function") {
            onProgress({ progress, loaded: e.loaded, total: e.total });
          }
        });
      }
    }
  };

  if (typeof TranslatorAPI.create === "function") {
    return await TranslatorAPI.create(opts);
  } else if (typeof TranslatorAPI.createTranslator === "function") {
    return await TranslatorAPI.createTranslator(opts);
  }
  throw new Error("Translator create method not found");
}

async function checkBuiltinAIAvailability(from = "en", to = "zh-CN") {
  const sourceLanguage = toBcp47(from);
  const targetLanguage = toBcp47(to);

  const TranslatorAPI = getTranslatorAPI();
  if (TranslatorAPI) {
    try {
      let avail = null;
      if (typeof TranslatorAPI.availability === "function") {
        avail = await TranslatorAPI.availability({ sourceLanguage, targetLanguage });
      } else if (typeof TranslatorAPI.capabilities === "function") {
        const caps = await TranslatorAPI.capabilities({ sourceLanguage, targetLanguage });
        avail = caps?.available || caps;
      }
      if (avail && avail !== "no" && avail !== "unavailable") {
        return {
          api: "translator",
          available: avail,
          message: avail === "readily" || avail === "readily-available" ? "Translator API 已就绪" : "Translator API 需要下载模型"
        };
      }
    } catch (e) {
      console.warn("[SubLearn] Translator check failure:", e);
    }
  }

  const LM = getLanguageModelAPI();
  if (LM) {
    try {
      let avail = null;
      if (typeof LM.capabilities === "function") {
        const caps = await LM.capabilities();
        avail = caps?.available;
      } else if (typeof LM.availability === "function") {
        avail = await LM.availability();
      }
      if (avail && avail !== "no" && avail !== "unavailable") {
        return {
          api: "languageModel",
          available: avail,
          message: avail === "readily" || avail === "readily-available" ? "Gemini Nano 已就绪" : "Gemini Nano 需要下载模型"
        };
      }
    } catch (e) {
      console.warn("[SubLearn] LanguageModel check failure:", e);
    }
  }

  return {
    api: null,
    available: "no",
    message: "当前 Chrome 版本或设备配置不支持内置 AI API"
  };
}

async function initBuiltinAISession(from = "en", to = "zh-CN", onProgress = null) {
  const sourceLanguage = toBcp47(from);
  const targetLanguage = toBcp47(to);

  const notifyProgress = (data) => {
    if (typeof onProgress === "function") onProgress(data);
    try {
      chrome.runtime.sendMessage({
        type: "BUILTIN_AI_PROGRESS",
        ...data
      }).catch(() => {});
    } catch (_) {}
  };

  const TranslatorAPI = getTranslatorAPI();
  if (TranslatorAPI) {
    try {
      let avail = "readily";
      if (typeof TranslatorAPI.availability === "function") {
        avail = await TranslatorAPI.availability({ sourceLanguage, targetLanguage });
      } else if (typeof TranslatorAPI.capabilities === "function") {
        const caps = await TranslatorAPI.capabilities({ sourceLanguage, targetLanguage });
        avail = caps?.available || caps;
      }
      if (avail !== "no" && avail !== "unavailable") {
        const session = await createTranslatorSession(TranslatorAPI, sourceLanguage, targetLanguage, notifyProgress);
        if (session && typeof session.destroy === "function") {
          try { session.destroy(); } catch (_) {}
        }
        return { ok: true, api: "translator", available: "readily", message: "Translator API 初始化/下载成功" };
      }
    } catch (e) {
      console.warn("[SubLearn] init Translator fail, try Prompt API", e);
    }
  }

  const LM = getLanguageModelAPI();
  if (LM) {
    try {
      let avail = "readily";
      if (typeof LM.capabilities === "function") {
        const caps = await LM.capabilities();
        avail = caps?.available || "no";
      } else if (typeof LM.availability === "function") {
        avail = await LM.availability();
      }

      if (avail === "no" || avail === "unavailable") {
        throw new Error("Gemini Nano 模型在当前设备不可用");
      }

      const session = await createLanguageModelSession(LM, {}, notifyProgress);
      if (session && typeof session.destroy === "function") {
        try { session.destroy(); } catch (_) {}
      }
      return { ok: true, api: "languageModel", available: "readily", message: "Gemini Nano 模型初始化/下载成功" };
    } catch (e) {
      console.warn("[SubLearn] init LanguageModel fail", e);
      throw e;
    }
  }

  throw new Error("当前 Chrome 版本或设备配置不支持内置 AI API");
}

async function translateBatchBuiltin(texts, from = "en", to = "zh-CN") {
  const sourceLanguage = toBcp47(from);
  const targetLanguage = toBcp47(to);

  const TranslatorAPI = getTranslatorAPI();
  if (TranslatorAPI) {
    try {
      let avail = "readily";
      if (typeof TranslatorAPI.availability === "function") {
        avail = await TranslatorAPI.availability({ sourceLanguage, targetLanguage });
      } else if (typeof TranslatorAPI.capabilities === "function") {
        const caps = await TranslatorAPI.capabilities({ sourceLanguage, targetLanguage });
        avail = caps?.available || caps;
      }
      if (avail !== "no" && avail !== "unavailable") {
        const translator = await createTranslatorSession(TranslatorAPI, sourceLanguage, targetLanguage);
        const out = [];
        for (const t of texts) {
          if (!t?.trim()) {
            out.push("");
            continue;
          }
          out.push(String(await translator.translate(t)));
        }
        if (typeof translator.destroy === "function") {
          try { translator.destroy(); } catch (_) {}
        }
        return out;
      }
    } catch (e) {
      console.warn("[SubLearn] Translator API batch translate fail, try LanguageModel", e);
    }
  }

  const LM = getLanguageModelAPI();
  if (LM) {
    try {
      let avail = "readily";
      if (typeof LM.capabilities === "function") {
        const caps = await LM.capabilities();
        avail = caps?.available || "no";
      } else if (typeof LM.availability === "function") {
        avail = await LM.availability();
      }

      if (avail === "no" || avail === "unavailable") {
        throw new Error("LanguageModel unavailable");
      }

      const session = await createLanguageModelSession(LM);
      const out = [];
      for (const t of texts) {
        if (!t?.trim()) {
          out.push("");
          continue;
        }
        const reply = await session.prompt(`Translate to Simplified Chinese:\n${t}`);
        out.push(String(reply || "").trim());
      }
      if (typeof session.destroy === "function") {
        try { session.destroy(); } catch (_) {}
      }
      return out;
    } catch (e) {
      console.warn("[SubLearn] LanguageModel / Gemini Nano fail", e);
      throw e;
    }
  }

  throw new Error(
    "内置 AI 不可用：请使用支持 Gemini Nano / Translator API 的 Chrome，并确保在设置中下载模型"
  );
}

async function translateBatchNetwork(texts, from, to, config) {
  const engine = config?.engine || "google";
  if (engine === "glm") {
    const CHUNK = 10;
    const all = [];
    for (let i = 0; i < texts.length; i += CHUNK) {
      const slice = texts.slice(i, i + CHUNK);
      const part = await translateBatchGlm(
        slice,
        from,
        to,
        config.apiKey,
        config.model
      );
      all.push(...part);
      if (i + CHUNK < texts.length) {
        await new Promise((r) => setTimeout(r, 150));
      }
    }
    return all;
  }
  if (engine === "gemini") {
    const CHUNK = 12;
    const all = [];
    for (let i = 0; i < texts.length; i += CHUNK) {
      const slice = texts.slice(i, i + CHUNK);
      const part = await translateBatchGemini(
        slice,
        from,
        to,
        config.apiKey,
        config.model
      );
      all.push(...part);
      if (i + CHUNK < texts.length) {
        await new Promise((r) => setTimeout(r, 400));
      }
    }
    return all;
  }
  if (engine === "siliconflow") {
    const CHUNK = 16;
    const all = [];
    for (let i = 0; i < texts.length; i += CHUNK) {
      const slice = texts.slice(i, i + CHUNK);
      const part = await translateBatchSiliconFlow(
        slice,
        from,
        to,
        config.apiKey,
        config.model
      );
      all.push(...part);
    }
    return all;
  }
  if (engine === "builtin") {
    return translateBatchBuiltin(texts, from, to);
  }
  return translateBatchGoogle(texts, from, to);
}

async function translateTexts(texts, from = "en", to = "zh-CN", configOverride) {
  if (!texts?.length) return [];
  const config = configOverride || (await getTranslationConfig());
  const engine = config.engine || "google";
  const model = config.model || "";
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
    const key = cacheKey(text, from, to, engine, model);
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
        const translations = await translateBatchNetwork(
          uncachedTexts,
          from,
          to,
          config
        );
        for (let j = 0; j < uncachedTexts.length; j++) {
          const text = uncachedTexts[j];
          const translation = translations[j] || "";
          // 不缓存空结果，避免瞬时失败把后续请求永久毒死
          if (translation) {
            const key = cacheKey(text, from, to, engine, model);
            cacheSet(key, translation);
          }
        }
        return translations;
      } catch (err) {
        console.warn(
          "[SubLearn] Batch translation failed, falling back to individual",
          err
        );
        const fallbackResults = [];
        for (const text of uncachedTexts) {
          fallbackResults.push(await translateOne(text, from, to, config));
        }
        return fallbackResults;
      }
    })();

    for (let j = 0; j < uncachedTexts.length; j++) {
      const text = uncachedTexts[j];
      const key = cacheKey(text, from, to, engine, model);
      const singlePromise = batchPromise
        .then((translations) => {
          translateInflight.delete(key);
          return translations[j] || "";
        })
        .catch((err) => {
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

async function translateOne(text, from, to, configOverride) {
  if (!text?.trim()) return "";
  const config = configOverride || (await getTranslationConfig());
  const engine = config.engine || "google";
  const model = config.model || "";
  const key = cacheKey(text, from, to, engine, model);
  const hit = cacheGet(key);
  if (hit !== undefined) return hit;

  if (translateInflight.has(key)) {
    return translateInflight.get(key);
  }

  const promise = translateOneNetwork(text, from, to, config)
    .then((out) => {
      // 不缓存空结果，避免瞬时失败把后续请求永久毒死
      if (out) cacheSet(key, out);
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

async function translateOneNetwork(text, from, to, config) {
  const engine = config?.engine || "google";

  if (engine === "glm") {
    try {
      return await translateOneGlm(
        text,
        from,
        to,
        config.apiKey,
        config.model
      );
    } catch (e) {
      console.warn("[SubLearn] GLM single fail, fallback google", e);
    }
  }

  if (engine === "gemini") {
    try {
      return await translateOneGemini(
        text,
        from,
        to,
        config.apiKey,
        config.model
      );
    } catch (e) {
      console.warn("[SubLearn] Gemini single fail, fallback google", e);
    }
  }

  if (engine === "siliconflow") {
    try {
      return await translateOneSiliconFlow(
        text,
        from,
        to,
        config.apiKey,
        config.model
      );
    } catch (e) {
      console.warn("[SubLearn] SiliconFlow single fail, fallback google", e);
    }
  }

  if (engine === "builtin") {
    try {
      const arr = await translateBatchBuiltin([text], from, to);
      if (arr?.[0]) return arr[0];
    } catch (e) {
      console.warn("[SubLearn] Builtin AI single fail, fallback google", e);
    }
  }

  try {
    const batch = await translateBatchGoogle([text], from, to);
    return batch[0] || "";
  } catch (e) {
    console.warn("[SubLearn] All translation engines failed for translateOne", e);
    return "";
  }
}
