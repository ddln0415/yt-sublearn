/* global SL_DEFAULT_SETTINGS, slEscapeHtml, slFormatTime */
const DEFAULTS = SL_DEFAULT_SETTINGS;

const $ = (id) => document.getElementById(id);

function send(msg) {
  return new Promise((resolve) => {
    try {
      chrome.runtime.sendMessage(msg, (res) => {
        if (chrome.runtime.lastError) {
          resolve({ ok: false, error: chrome.runtime.lastError.message });
          return;
        }
        resolve(res || { ok: false });
      });
    } catch (error) {
      resolve({ ok: false, error: String(error) });
    }
  });
}

/** Build YouTube URL with t= + #sl=start-end for precise jump + sentence loop. */
function vocabWatchUrl(v) {
  if (!v?.videoId) return "";
  let url = `https://www.youtube.com/watch?v=${v.videoId}`;
  if (typeof v.start === "number" && Number.isFinite(v.start) && v.start >= 0) {
    const tSec = Math.max(0, Math.floor(v.start));
    url += `&t=${tSec}s`;
    if (typeof v.end === "number" && Number.isFinite(v.end) && v.end > v.start) {
      url += `#sl=${v.start.toFixed(2)}-${v.end.toFixed(2)}`;
    }
  }
  return url;
}

function formatCueTime(v) {
  if (typeof v?.start !== "number" || !Number.isFinite(v.start)) return "";
  const fmt =
    typeof slFormatTime === "function"
      ? slFormatTime
      : (s) => {
          const m = Math.floor(s / 60);
          const sec = Math.floor(s % 60);
          return `${m}:${String(sec).padStart(2, "0")}`;
        };
  if (typeof v.end === "number" && Number.isFinite(v.end) && v.end > v.start) {
    return `${fmt(v.start)}–${fmt(v.end)}`;
  }
  return fmt(v.start);
}

const ENGINE_HINTS = {
  glm: "使用智谱 BigModel API (GLM-4-Flash) 免费且极速地翻译字幕。",
  gemini:
    "使用官方 Google Gemini API 进行高质量大模型字幕翻译。支持 Gemini 2.5 Flash 与 2.5 Pro 等模型。",
  google: "使用 Google 公开翻译接口，无需 API Key，依赖网络访问。",
  siliconflow:
    "通过 SiliconFlow 调用大模型翻译字幕。需填写 API Key，并选择 DeepSeek-V3 或 Qwen2.5-7B。",
  builtin:
    "使用 Chrome 内置 Gemini Nano / Translator API，离线翻译。需 Chrome 支持并已下载模型。",
};

async function checkBuiltinStatus() {
  const statusEl = $("builtinStatusText");
  if (!statusEl) return;
  statusEl.textContent = "正在检测...";
  statusEl.style.color = "#a78bfa";

  try {
    const res = await send({ type: "CHECK_BUILTIN_AI" });
    if (res && res.available) {
      updateBuiltinStatusUI(res);
    } else {
      statusEl.textContent = "检测失败";
      statusEl.style.color = "#f87171";
    }
  } catch (e) {
    statusEl.textContent = "未就绪或未支持";
    statusEl.style.color = "#f87171";
  }
}

function updateBuiltinStatusUI(res) {
  const statusEl = $("builtinStatusText");
  const btn = $("btnInitBuiltinAI");
  const progressBox = $("builtinProgressBox");
  if (!statusEl) return;

  if (res.available === "readily" || res.available === "readily-available") {
    statusEl.textContent = "✅ 已就绪 (" + (res.api === "translator" ? "Translator" : "Gemini Nano") + ")";
    statusEl.style.color = "#4ade80";
    if (btn) {
      btn.textContent = "重新初始化 AI 模型";
      btn.disabled = false;
    }
    if (progressBox) progressBox.hidden = true;
  } else if (res.available === "after-download") {
    statusEl.textContent = "⚠️ 需下载模型 (" + (res.api === "translator" ? "Translator" : "Gemini Nano") + ")";
    statusEl.style.color = "#fbbf24";
    if (btn) {
      btn.textContent = "点击触发下载内置 AI 模型";
      btn.disabled = false;
    }
  } else {
    statusEl.textContent = "❌ " + (res.message || "不支持");
    statusEl.style.color = "#f87171";
    if (btn) {
      btn.textContent = "尝试触发下载内置 AI 模型";
      btn.disabled = false;
    }
  }
}

async function triggerInitBuiltinAI() {
  const statusEl = $("builtinStatusText");
  const btn = $("btnInitBuiltinAI");
  const progressBox = $("builtinProgressBox");
  const progressBar = $("builtinProgressBar");
  const progressText = $("builtinProgressText");

  if (btn) btn.disabled = true;
  if (statusEl) {
    statusEl.textContent = "正在初始化/触发下载...";
    statusEl.style.color = "#6c8cff";
  }
  if (progressBox) progressBox.hidden = false;
  if (progressBar) progressBar.style.width = "0%";
  if (progressText) progressText.textContent = "0%";

  try {
    const res = await send({ type: "INIT_BUILTIN_AI" });
    if (res && res.ok) {
      if (statusEl) {
        statusEl.textContent = "✅ 模型已加载/就绪！";
        statusEl.style.color = "#4ade80";
      }
      if (progressBox) progressBox.hidden = true;
    } else {
      if (statusEl) {
        statusEl.textContent = "❌ " + (res?.message || "初始化失败");
        statusEl.style.color = "#f87171";
      }
    }
  } catch (err) {
    if (statusEl) {
      statusEl.textContent = "❌ 初始化异常: " + (err.message || err);
      statusEl.style.color = "#f87171";
    }
  } finally {
    if (btn) btn.disabled = false;
  }
}

function updateEngineUI() {
  const engine = $("translationEngine").value || "glm";
  const glm = $("glmOptions");
  if (glm) glm.hidden = engine !== "glm";
  const gemini = $("geminiOptions");
  if (gemini) gemini.hidden = engine !== "gemini";
  const sf = $("siliconflowOptions");
  if (sf) sf.hidden = engine !== "siliconflow";
  const builtin = $("builtinOptions");
  if (builtin) builtin.hidden = engine !== "builtin";
  const hint = $("engineHint");
  if (hint) hint.textContent = ENGINE_HINTS[engine] || ENGINE_HINTS.glm;

  if (engine === "builtin") {
    checkBuiltinStatus();
  }
}

async function loadSettings() {
  let s = { ...DEFAULTS };
  try {
    const stored = await chrome.storage.sync.get(DEFAULTS);
    s = { ...DEFAULTS, ...stored };
  } catch (_) {
    const res = await send({ type: "GET_SETTINGS" });
    s = { ...DEFAULTS, ...(res?.settings || {}) };
  }
  $("enabled").checked = !!s.enabled;
  $("showTarget").checked = s.showTarget !== false;
  $("showNative").checked = s.showNative !== false;
  $("autoPause").checked = !!s.autoPause;
  $("hoverReveal").checked = !!s.hoverReveal;
  $("blurNative").checked = !!s.blurNative;
  $("hotkeysEnabled").checked = s.hotkeysEnabled !== false;
  if ($("articleEnabled")) $("articleEnabled").checked = s.articleEnabled !== false;
  if ($("articleDblClickLookup")) $("articleDblClickLookup").checked = s.articleDblClickLookup !== false;
  if ($("articleHighlightHard")) $("articleHighlightHard").checked = !!s.articleHighlightHard;
  if ($("articleShowFloatBtn")) $("articleShowFloatBtn").checked = s.articleShowFloatBtn !== false;
  $("fontSize").value = s.fontSize ?? 20;
  $("fontSizeVal").textContent = s.fontSize ?? 20;
  $("opacity").value = s.opacity ?? 0.92;
  $("opacityVal").textContent = Number(s.opacity ?? 0.92).toFixed(2);
  $("position").value = s.position || "bottom";
  $("translationEngine").value = s.translationEngine || "glm";
  $("glmApiKey").value = s.glmApiKey || "";
  const glmMod = s.glmModel || "glm-4-flash-250414";
  const glmSelect = $("glmModel");
  if (glmSelect && [...glmSelect.options].some((o) => o.value === glmMod)) {
    glmSelect.value = glmMod;
  } else if (glmSelect) {
    glmSelect.value = "glm-4-flash-250414";
  }
  $("geminiApiKey").value = s.geminiApiKey || "";
  const gModel = s.geminiModel || "gemini-2.5-flash";
  const gModelSelect = $("geminiModel");
  if (gModelSelect && [...gModelSelect.options].some((o) => o.value === gModel)) {
    gModelSelect.value = gModel;
  } else if (gModelSelect) {
    gModelSelect.value = "gemini-2.5-flash";
  }
  $("siliconflowApiKey").value = s.siliconflowApiKey || "";
  const model = s.siliconflowModel || "deepseek-ai/DeepSeek-V3";
  const modelSelect = $("siliconflowModel");
  if ([...modelSelect.options].some((o) => o.value === model)) {
    modelSelect.value = model;
  } else {
    modelSelect.value = "deepseek-ai/DeepSeek-V3";
  }
  updateEngineUI();
}

function collectSettings() {
  return {
    enabled: $("enabled").checked,
    showTarget: $("showTarget").checked,
    showNative: $("showNative").checked,
    autoPause: $("autoPause").checked,
    hoverReveal: $("hoverReveal").checked,
    blurNative: $("blurNative").checked,
    hotkeysEnabled: $("hotkeysEnabled").checked,
    articleEnabled: $("articleEnabled") ? $("articleEnabled").checked : true,
    articleDblClickLookup: $("articleDblClickLookup") ? $("articleDblClickLookup").checked : true,
    articleHighlightHard: $("articleHighlightHard") ? $("articleHighlightHard").checked : false,
    articleShowFloatBtn: $("articleShowFloatBtn") ? $("articleShowFloatBtn").checked : true,
    fontSize: Number($("fontSize").value),
    opacity: Number($("opacity").value),
    position: $("position").value,
    translationEngine: $("translationEngine").value || "glm",
    glmApiKey: ($("glmApiKey").value || "").trim(),
    glmModel: $("glmModel").value || "glm-4-flash-250414",
    geminiApiKey: ($("geminiApiKey").value || "").trim(),
    geminiModel: $("geminiModel").value || "gemini-2.5-flash",
    siliconflowApiKey: ($("siliconflowApiKey").value || "").trim(),
    siliconflowModel:
      $("siliconflowModel").value || "deepseek-ai/DeepSeek-V3",
  };
}

let saveTimer = 0;
async function saveSettings(immediate = false) {
  const settings = collectSettings();
  $("fontSizeVal").textContent = settings.fontSize;
  $("opacityVal").textContent = settings.opacity.toFixed(2);

  // Directly save to chrome.storage.sync in popup for instant persistence
  try {
    await chrome.storage.sync.set(settings);
  } catch (e) {
    console.warn("[SubLearn] popup sync set fail:", e);
  }

  if (!immediate) {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => {
      send({ type: "SAVE_SETTINGS", settings: collectSettings() });
    }, 120);
    return;
  }
  clearTimeout(saveTimer);
  saveTimer = 0;
  await send({ type: "SAVE_SETTINGS", settings });
}

let cachedVocabList = [];
let isFlashcardMode = false;
let fcIndex = 0;

function getIntervalText(reviewCount) {
  const intervals = ["5分钟", "30分钟", "12小时", "1天", "3天", "7天", "14天", "30天"];
  const idx = Math.min(reviewCount, intervals.length - 1);
  return intervals[idx];
}

function formatNextReview(nextReviewTimestamp, reviewCount) {
  if (!nextReviewTimestamp) {
    return `完成后 +${getIntervalText(0)}`;
  }
  const diff = nextReviewTimestamp - Date.now();
  if (diff <= 0) {
    const nextIntervalText = getIntervalText(reviewCount);
    return `已到期 (完成后 +${nextIntervalText})`;
  }
  
  const min = Math.round(diff / 60000);
  if (min < 60) return `${min}分钟后`;
  const hr = Math.round(diff / 3600000);
  if (hr < 24) return `${hr}小时后`;
  const day = Math.round(diff / 86400000);
  return `${day}天后`;
}

function getSortedFlashcards() {
  const query = ($("vocabSearch")?.value || "").trim().toLowerCase();
  const list = query
    ? cachedVocabList.filter(
        (v) =>
          (v.word || "").toLowerCase().includes(query) ||
          (v.meaning || "").toLowerCase().includes(query) ||
          (v.context || "").toLowerCase().includes(query)
      )
    : [...cachedVocabList];

  const now = Date.now();
  return list.sort((a, b) => {
    const aTime = a.nextReview || 0;
    const bTime = b.nextReview || 0;
    const aDue = aTime <= now;
    const bDue = bTime <= now;
    if (aDue && !bDue) return -1;
    if (!aDue && bDue) return 1;
    return aTime - bTime;
  });
}

let currentCardReviewed = false;

function renderFlashcard() {
  const container = $("flashcardContainer");
  const list = $("vocabList");
  const empty = $("vocabEmpty");
  if (!container || !list) return;

  if (!isFlashcardMode) {
    container.hidden = true;
    list.style.display = "";
    return;
  }

  list.style.display = "none";
  if (empty) empty.style.display = "none";
  container.hidden = false;

  const filtered = getSortedFlashcards();

  if (!filtered.length) {
    $("fcWord").textContent = "生词本为空";
    $("fcPhonetic").textContent = "";
    $("fcContext").textContent = "";
    $("fcMeaning").textContent = "无待复习单词";
    if ($("fcReviewCount")) $("fcReviewCount").textContent = "第 0 次复习";
    if ($("fcNextTime")) $("fcNextTime").textContent = "无安排";
    $("fcProgress").textContent = "0 / 0";
    return;
  }

  if (fcIndex >= filtered.length) fcIndex = 0;
  if (fcIndex < 0) fcIndex = filtered.length - 1;

  currentCardReviewed = false;
  const item = filtered[fcIndex];
  $("flashcardCard")?.classList.remove("flipped");
  $("fcWord").textContent = item.word || "";
  $("fcPhonetic").textContent = item.phonetic ? `/${item.phonetic}/` : "";
  $("fcContext").textContent = item.context ? `“${item.context}”` : "（无例句）";
  $("fcMeaning").textContent = item.meaning || "无释义";
  if ($("fcReviewCount")) $("fcReviewCount").textContent = `第 ${item.reviewCount || 0} 次复习`;
  if ($("fcNextTime")) $("fcNextTime").textContent = `下次复习: ${formatNextReview(item.nextReview, item.reviewCount || 0)}`;
  $("fcProgress").textContent = `${fcIndex + 1} / ${filtered.length}`;
}

async function loadVocab() {
  const res = await send({ type: "GET_VOCAB" });
  cachedVocabList = res.vocab || [];
  const list = $("vocabList");
  const empty = $("vocabEmpty");
  const container = $("flashcardContainer");

  const query = ($("vocabSearch")?.value || "").trim().toLowerCase();
  const vocab = query
    ? cachedVocabList.filter(
        (v) =>
          (v.word || "").toLowerCase().includes(query) ||
          (v.meaning || "").toLowerCase().includes(query) ||
          (v.context || "").toLowerCase().includes(query)
      )
    : [...cachedVocabList].sort((a, b) => (a.nextReview || 0) - (b.nextReview || 0));

  $("vocabCount").textContent = `${cachedVocabList.length} 词${query ? ` (筛选出 ${vocab.length})` : ""}`;

  if (isFlashcardMode) {
    renderFlashcard();
    return;
  }

  if (container) container.hidden = true;
  if (list) list.style.display = "";

  if (!vocab.length) {
    list.innerHTML = "";
    empty.style.display = "block";
    return;
  }
  empty.style.display = "none";
  list.innerHTML = vocab
    .map(
      (v) => `
    <div class="vocab-item ${v.videoId ? 'vocab-item-yt' : 'vocab-item-book'}" data-id="${v.id}">
      <div class="vocab-del" title="删除" data-id="${v.id}">&times;</div>
      <div class="vocab-header">
        <div class="vocab-word-row">
          <span class="vocab-word">${escapeHtml(v.word)}</span>
          <span class="vocab-phonetic">${v.phonetic ? `/${escapeHtml(v.phonetic)}/` : ""}</span>
          <button class="vocab-audio-btn" data-word="${escapeHtml(v.word)}" title="发音">
            <svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"></polygon><path d="M15.54 8.46a5 5 0 0 1 0 7.07"></path></svg>
          </button>
        </div>
        <div class="vocab-meaning">${escapeHtml(v.meaning || "")}</div>
      </div>
      <div class="vocab-detail" style="display: none;">
        ${
          v.context
            ? `<div class="vocab-ctx"><strong>上下文：</strong>“${escapeHtml(v.context)}”</div>`
            : ""
        }
        <div class="vocab-longman">
          <strong>朗文释义：</strong>
          <span class="longman-text">${escapeHtml(v.longman || "展开以查询朗文词典…")}</span>
        </div>
        <div class="vocab-source">
          <strong>来源：</strong>
          ${
            v.videoId
              ? `<span class="source-tag source-yt">视频</span> <a href="${escapeHtml(vocabWatchUrl(v) || `https://www.youtube.com/watch?v=${v.videoId}`)}" target="_blank" class="vocab-link" title="跳回原句并循环">${escapeHtml(v.videoTitle || "视频链接")}</a>`
              : v.url
                ? `<span class="source-tag source-web">文章</span> <a href="${escapeHtml(v.url)}" target="_blank" class="vocab-link" title="打开原文章链接">${escapeHtml(v.pageTitle || v.url)}</a>`
                : `<span class="source-tag source-book">书籍</span> <span><strong>${escapeHtml(v.videoTitle || "未知书籍")}</strong>${v.chapterTitle ? ` · ${escapeHtml(v.chapterTitle)}` : ""}</span>`
          }
        </div>
        ${
          v.videoId && typeof v.start === "number"
            ? `<a class="vocab-jump-btn" href="${escapeHtml(vocabWatchUrl(v))}" target="_blank" title="跳回原句并开启句循环">▶ 回跳原句 ${escapeHtml(formatCueTime(v))}</a>`
            : v.videoId
              ? `<a class="vocab-jump-btn vocab-jump-muted" href="https://www.youtube.com/watch?v=${escapeHtml(v.videoId)}" target="_blank" title="旧词条无时间戳，仅打开视频">▶ 打开视频（无时间戳）</a>`
              : v.url
                ? `<a class="vocab-jump-btn" href="${escapeHtml(v.url)}" target="_blank" title="打开原文章">🔗 打开原文章</a>`
                : ""
        }
      </div>
    </div>`
    )
    .join("");

  list.querySelectorAll(".vocab-item").forEach((item) => {
    const itemId = item.dataset.id;
    const vocabObj = vocab.find((v) => v.id === itemId);

    item.addEventListener("click", async (e) => {
      if (
        e.target.closest(".vocab-del") ||
        e.target.closest(".vocab-audio-btn") ||
        e.target.closest("a") ||
        e.target.closest(".vocab-jump-btn")
      ) {
        return;
      }

      const detail = item.querySelector(".vocab-detail");
      const isExpanded = item.classList.toggle("expanded");
      detail.style.display = isExpanded ? "flex" : "none";

      if (isExpanded && vocabObj && !vocabObj.phonetic) {
        const phoneticSpan = item.querySelector(".vocab-phonetic");
        phoneticSpan.textContent = "/…/";
        const lookupRes = await send({ type: "LOOKUP_WORD", word: vocabObj.word });
        const cleanPhonetic = lookupRes?.entry?.phonetic || "";
        vocabObj.phonetic = cleanPhonetic;
        phoneticSpan.textContent = cleanPhonetic ? `/${cleanPhonetic}/` : "";
        await send({
          type: "UPDATE_VOCAB_PHONETIC",
          id: itemId,
          phonetic: cleanPhonetic,
        });
      }

      if (isExpanded && vocabObj && !vocabObj.longman) {
        const longmanSpan = item.querySelector(".longman-text");
        longmanSpan.textContent = "正在从朗文词典查询…";
        const longmanRes = await send({
          type: "GET_LONGMAN_DEF",
          word: vocabObj.word,
          context: vocabObj.context,
          meaning: vocabObj.meaning,
        });
        const cleanLongman = longmanRes?.definition || "未找到朗文释义";
        vocabObj.longman = cleanLongman;
        longmanSpan.textContent = cleanLongman;
        await send({
          type: "UPDATE_VOCAB_LONGMAN",
          id: itemId,
          longman: cleanLongman,
        });
      }
    });

    const audioBtn = item.querySelector(".vocab-audio-btn");
    audioBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      const word = audioBtn.dataset.word;
      if (word) {
        const audio = new Audio(
          `https://dict.youdao.com/dictvoice?type=2&audio=${encodeURIComponent(word)}`
        );
        audio.play().catch((err) => console.error("Audio play failed:", err));
      }
    });

    const delBtn = item.querySelector(".vocab-del");
    delBtn.addEventListener("click", async (e) => {
      e.stopPropagation();
      await send({ type: "REMOVE_VOCAB", id: itemId });
      loadVocab();
    });
  });
}

const escapeHtml = slEscapeHtml;

// Tabs
document.querySelectorAll(".tab").forEach((tab) => {
  tab.addEventListener("click", () => {
    document.querySelectorAll(".tab").forEach((t) => t.classList.remove("active"));
    document.querySelectorAll(".tab-panel").forEach((p) => p.classList.remove("active"));
    tab.classList.add("active");
    $(`tab-${tab.dataset.tab}`).classList.add("active");
    if (tab.dataset.tab === "vocab") loadVocab();
  });
});

// Vocab Search & Flashcard Listeners
$("vocabSearch")?.addEventListener("input", () => {
  if (isFlashcardMode) {
    fcIndex = 0;
    renderFlashcard();
  } else {
    loadVocab();
  }
});

$("toggleFlashcards")?.addEventListener("click", () => {
  isFlashcardMode = !isFlashcardMode;
  fcIndex = 0;
  const btn = $("toggleFlashcards");
  if (btn) btn.textContent = isFlashcardMode ? "列表模式" : "翻卡复习";
  loadVocab();
});

$("flashcardCard")?.addEventListener("click", async () => {
  const card = $("flashcardCard");
  if (!card) return;
  const isFlippingToBack = !card.classList.contains("flipped");
  card.classList.toggle("flipped");

  if (isFlippingToBack && !currentCardReviewed) {
    currentCardReviewed = true;
    const filtered = getSortedFlashcards();
    const item = filtered[fcIndex];
    if (item) {
      const res = await send({ type: "REVIEW_FLASHCARD", id: item.id });
      if (res?.ok && res.item) {
        item.reviewCount = res.item.reviewCount;
        item.lastReview = res.item.lastReview;
        item.nextReview = res.item.nextReview;
        const orig = cachedVocabList.find((v) => v.id === item.id);
        if (orig) {
          orig.reviewCount = res.item.reviewCount;
          orig.lastReview = res.item.lastReview;
          orig.nextReview = res.item.nextReview;
        }
        if ($("fcReviewCount")) $("fcReviewCount").textContent = `第 ${item.reviewCount} 次复习`;
        if ($("fcNextTime")) $("fcNextTime").textContent = `下次复习: ${formatNextReview(item.nextReview, item.reviewCount)}`;
      }
    }
  }
});

$("fcPrev")?.addEventListener("click", (e) => {
  e.stopPropagation();
  fcIndex--;
  renderFlashcard();
});

$("fcNext")?.addEventListener("click", (e) => {
  e.stopPropagation();
  fcIndex++;
  renderFlashcard();
});

// Settings listeners
[
  "enabled",
  "showTarget",
  "showNative",
  "autoPause",
  "hoverReveal",
  "blurNative",
  "hotkeysEnabled",
  "position",
  "translationEngine",
  "glmModel",
  "geminiModel",
  "siliconflowModel",
].forEach((id) => {
  $(id)?.addEventListener("change", () => {
    if (id === "translationEngine") updateEngineUI();
    saveSettings(true);
  });
});
$("glmApiKey")?.addEventListener("change", () => saveSettings(true));
$("glmApiKey")?.addEventListener("input", () => {
  saveSettings(false);
});
$("geminiApiKey")?.addEventListener("change", () => saveSettings(true));
$("geminiApiKey")?.addEventListener("input", () => {
  saveSettings(false);
});
$("siliconflowApiKey")?.addEventListener("change", () => saveSettings(true));
$("siliconflowApiKey")?.addEventListener("input", () => {
  // Debounce key typing so we don't spam storage on every char
  saveSettings(false);
});
$("fontSize").addEventListener("input", () => {
  $("fontSizeVal").textContent = $("fontSize").value;
  saveSettings(false);
});
$("opacity").addEventListener("input", () => {
  $("opacityVal").textContent = Number($("opacity").value).toFixed(2);
  saveSettings(false);
});

$("clearVocab").addEventListener("click", async () => {
  if (!confirm("确定清空全部生词？")) return;
  await send({ type: "CLEAR_VOCAB" });
  loadVocab();
});

$("exportVocab").addEventListener("click", async () => {
  const res = await send({ type: "GET_VOCAB" });
  const vocab = res.vocab || [];
  if (!vocab.length) {
    alert("生词本为空");
    return;
  }
  // Anki-friendly TSV: word · meaning · phonetic · context · start · end · jump URL
  const lines = [
    "word\tmeaning\tphonetic\tcontext\tstart\tend\tvideo",
    ...vocab.map((v) => {
      const cells = [
        v.word,
        v.meaning || "",
        v.phonetic || "",
        v.context || "",
        typeof v.start === "number" ? String(v.start) : "",
        typeof v.end === "number" ? String(v.end) : "",
        vocabWatchUrl(v) ||
          (v.videoId
            ? `https://www.youtube.com/watch?v=${v.videoId}`
            : v.videoTitle || ""),
      ].map((c) => String(c).replace(/\t/g, " ").replace(/\r?\n/g, " "));
      return cells.join("\t");
    }),
  ];
  const blob = new Blob(["\uFEFF" + lines.join("\n")], {
    type: "text/tab-separated-values;charset=utf-8",
  });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = `sublearn-vocab-${new Date().toISOString().slice(0, 10)}.tsv`;
  a.click();
  URL.revokeObjectURL(url);
});

$("syncVocab")?.addEventListener("click", async () => {
  const syncBtn = $("syncVocab");
  if (syncBtn) syncBtn.disabled = true;
  try {
    const res = await send({ type: "SYNC_VOCAB" });
    if (res && res.ok) {
      await loadVocab();
      alert("✅ 已成功完成 Chrome 云端生词本同步！");
    } else {
      alert("同步失败: " + (res?.error || "未知错误"));
    }
  } catch (e) {
    alert("同步失败: " + e.message);
  } finally {
    if (syncBtn) syncBtn.disabled = false;
  }
});

$("importVocab")?.addEventListener("click", () => {
  $("importFileInput")?.click();
});

$("importFileInput")?.addEventListener("change", async (e) => {
  const file = e.target.files?.[0];
  if (!file) return;

  const reader = new FileReader();
  reader.onload = async (evt) => {
    try {
      const text = evt.target.result || "";
      let items = [];

      if (file.name.endsWith(".json")) {
        items = JSON.parse(text);
        if (!Array.isArray(items)) throw new Error("JSON 文件内容必须是生词数组");
      } else {
        const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
        if (!lines.length) return;
        const hasHeader = lines[0].toLowerCase().startsWith("word");
        const startIdx = hasHeader ? 1 : 0;
        for (let i = startIdx; i < lines.length; i++) {
          const cols = lines[i].split("\t");
          if (cols[0]) {
            items.push({
              word: cols[0].trim(),
              meaning: cols[1]?.trim() || "",
              phonetic: cols[2]?.trim() || "",
              context: cols[3]?.trim() || "",
              createdAt: Date.now() - i,
            });
          }
        }
      }

      if (!items.length) {
        alert("未能读取到有效的单词数据");
        return;
      }

      const res = await send({ type: "IMPORT_VOCAB", items });
      if (res && res.ok) {
        await loadVocab();
        alert(`✅ 成功导入 ${res.importedCount || items.length} 个单词，已自动同步至云端！`);
      } else {
        alert("导入失败: " + (res?.error || "未知错误"));
      }
    } catch (err) {
      alert("解析文件失败: " + err.message);
    } finally {
      e.target.value = "";
    }
  };
  reader.readAsText(file);
});

const btnInit = $("btnInitBuiltinAI");
if (btnInit) {
  btnInit.addEventListener("click", triggerInitBuiltinAI);
}

chrome.runtime.onMessage.addListener((msg) => {
  if (msg.type === "BUILTIN_AI_PROGRESS") {
    const progressBox = $("builtinProgressBox");
    const progressBar = $("builtinProgressBar");
    const progressText = $("builtinProgressText");
    const statusEl = $("builtinStatusText");

    if (progressBox) progressBox.hidden = false;
    const p = msg.progress || 0;
    if (progressBar) progressBar.style.width = p + "%";
    if (progressText) progressText.textContent = p + "%";
    if (statusEl) {
      statusEl.textContent = `下载中: ${p}%`;
      statusEl.style.color = "#6c8cff";
    }
  }
});

loadSettings();
loadVocab();
