const DEFAULTS = {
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
};

const $ = (id) => document.getElementById(id);

function send(msg) {
  return new Promise((resolve) => {
    chrome.runtime.sendMessage(msg, (res) => resolve(res || { ok: false }));
  });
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

async function saveSettings() {
  const settings = collectSettings();
  $("fontSizeVal").textContent = settings.fontSize;
  $("opacityVal").textContent = settings.opacity.toFixed(2);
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
    <div class="vocab-item" data-id="${v.id}">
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
          <strong>来源视频：</strong>
          ${
            v.videoId
              ? `<a href="https://www.youtube.com/watch?v=${v.videoId}" target="_blank" class="vocab-link" title="在 YouTube 中打开">${escapeHtml(v.videoTitle || "视频链接")}</a>`
              : `<span>${escapeHtml(v.videoTitle || "未知来源")}</span>`
          }
        </div>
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
        e.target.closest("a")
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

function escapeHtml(s) {
  return String(s)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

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
  $(id).addEventListener("change", saveSettings);
});
$("fontSize").addEventListener("input", saveSettings);
$("opacity").addEventListener("input", saveSettings);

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
  // Anki-friendly TSV: word \t meaning \t context
  const lines = vocab.map(
    (v) =>
      `${v.word}\t${(v.meaning || "").replace(/\t/g, " ")}\t${(v.context || "").replace(/\t/g, " ")}`
  );
  const blob = new Blob([lines.join("\n")], {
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
