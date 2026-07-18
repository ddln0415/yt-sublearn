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

async function loadSettings() {
  const res = await send({ type: "GET_SETTINGS" });
  const s = { ...DEFAULTS, ...(res.settings || {}) };
  $("enabled").checked = !!s.enabled;
  $("showTarget").checked = s.showTarget !== false;
  $("showNative").checked = s.showNative !== false;
  $("autoPause").checked = !!s.autoPause;
  $("hoverReveal").checked = !!s.hoverReveal;
  $("blurNative").checked = !!s.blurNative;
  $("fontSize").value = s.fontSize ?? 20;
  $("fontSizeVal").textContent = s.fontSize ?? 20;
  $("opacity").value = s.opacity ?? 0.92;
  $("opacityVal").textContent = Number(s.opacity ?? 0.92).toFixed(2);
  $("position").value = s.position || "bottom";
}

function collectSettings() {
  return {
    enabled: $("enabled").checked,
    showTarget: $("showTarget").checked,
    showNative: $("showNative").checked,
    autoPause: $("autoPause").checked,
    hoverReveal: $("hoverReveal").checked,
    blurNative: $("blurNative").checked,
    fontSize: Number($("fontSize").value),
    opacity: Number($("opacity").value),
    position: $("position").value,
  };
}

let saveTimer = 0;
async function saveSettings(immediate = false) {
  const settings = collectSettings();
  $("fontSizeVal").textContent = settings.fontSize;
  $("opacityVal").textContent = settings.opacity.toFixed(2);
  // Debounce rapid range-slider updates
  if (!immediate) {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => {
      send({ type: "SAVE_SETTINGS", settings: collectSettings() });
    }, 120);
    return;
  }
  // An earlier slider update may still be queued. Let the latest explicit
  // setting change win instead of writing a stale snapshot afterwards.
  clearTimeout(saveTimer);
  saveTimer = 0;
  await send({ type: "SAVE_SETTINGS", settings });
}

async function loadVocab() {
  const res = await send({ type: "GET_VOCAB" });
  const vocab = res.vocab || [];
  $("vocabCount").textContent = `${vocab.length} 词`;
  const list = $("vocabList");
  const empty = $("vocabEmpty");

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
              : `<span class="source-tag source-book">书籍</span> <span><strong>${escapeHtml(v.videoTitle || "未知书籍")}</strong>${v.chapterTitle ? ` · ${escapeHtml(v.chapterTitle)}` : ""}</span>`
          }
        </div>
        ${
          v.videoId && typeof v.start === "number"
            ? `<a class="vocab-jump-btn" href="${escapeHtml(vocabWatchUrl(v))}" target="_blank" title="跳回原句并开启句循环">▶ 回跳原句 ${escapeHtml(formatCueTime(v))}</a>`
            : v.videoId
              ? `<a class="vocab-jump-btn vocab-jump-muted" href="https://www.youtube.com/watch?v=${escapeHtml(v.videoId)}" target="_blank" title="旧词条无时间戳，仅打开视频">▶ 打开视频（无时间戳）</a>`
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
      // Don't toggle if clicking delete button, audio button, or link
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

      // Dynamically fetch phonetic symbol for historical items if missing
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

      // Dynamically fetch Longman definition if missing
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

// Settings listeners
[
  "enabled",
  "showTarget",
  "showNative",
  "autoPause",
  "hoverReveal",
  "blurNative",
  "position",
].forEach((id) => {
  $(id).addEventListener("change", () => saveSettings(true));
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

loadSettings();
loadVocab();
