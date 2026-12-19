import Anthropic from "./vendor/anthropic-sdk-1.23.0.js"; // SDK chính thức, lưu sẵn trong repo (không tải từ CDN)

/* =========================================================
   Dữ liệu
   data = { version: 1, lessons: [ { id, title, createdAt, updatedAt,
            items: [ { id, vi, en, result, gradedAt } ] } ] }
   ========================================================= */
const LS = {
  apiKey: "ielts.apiKey",
  model: "ielts.model",
  band: "ielts.targetBand",
  data: "ielts.data",
  current: "ielts.currentLesson",
  ghRepo: "ielts.ghRepo",
  ghPath: "ielts.ghPath",
  ghToken: "ielts.ghToken",
};
const get = (k, d = "") => localStorage.getItem(k) ?? d;
const set = (k, v) => localStorage.setItem(k, v);

let data = JSON.parse(get(LS.data, '{"version":1,"lessons":[]}'));
const saveLocal = () => set(LS.data, JSON.stringify(data));
const now = () => new Date().toISOString();
const uid = () => crypto.randomUUID();

const $ = (id) => document.getElementById(id);
const esc = (s = "") =>
  String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

/* ================= Điều hướng ================= */
document.querySelectorAll(".tab").forEach((b) => b.addEventListener("click", () => showView(b.dataset.view)));
function showView(name) {
  document.querySelectorAll(".tab").forEach((b) => b.classList.toggle("active", b.dataset.view === name));
  document.querySelectorAll(".view").forEach((v) => v.classList.toggle("active", v.id === `view-${name}`));
  if (name === "history") renderHistory();
  if (name === "practice") {
    $("no-key-warning").classList.toggle("hidden", !!get(LS.apiKey));
    renderLesson();
  }
}

/* ================= Cài đặt ================= */
$("api-key").value = get(LS.apiKey);
$("model").value = get(LS.model, "claude-opus-5-5");
$("target-band").value = get(LS.band, "7.0");
$("gh-repo").value = get(LS.ghRepo);
$("gh-path").value = get(LS.ghPath, "data/ielts.json");
$("gh-token").value = get(LS.ghToken);

$("save-settings").addEventListener("click", () => {
  set(LS.apiKey, $("api-key").value.trim());
  set(LS.model, $("model").value);
  set(LS.band, $("target-band").value);
  set(LS.ghRepo, $("gh-repo").value.trim());
  set(LS.ghPath, $("gh-path").value.trim() || "data/ielts.json");
  set(LS.ghToken, $("gh-token").value.trim());
  flash("Đã lưu ✓");
});
$("sync-now").addEventListener("click", () => syncGitHub(true));
function flash(msg) {
  $("settings-saved").textContent = msg;
  setTimeout(() => ($("settings-saved").textContent = ""), 3000);
}

/* ================= Claude ================= */
const SYSTEM_PROMPT = `You are an IELTS Writing examiner and tutor for a Vietnamese learner.
The learner gives you a Vietnamese sentence and their own English translation of it, plus (optionally) the name of the lesson, which often names a grammar structure they are practising (e.g. "S + V-ing as subject").
Words in parentheses in the Vietnamese sentence are vocabulary hints the learner was asked to use.
Grade the English translation as a sentence in an IELTS Writing essay.

Rules:
- Be concise. No long lectures.
- List only real problems: grammar, word choice, collocation, register (too informal for IELTS), spelling, punctuation, missing/added meaning compared with the Vietnamese, or a hinted word that was not used.
- For each problem: the exact wrong fragment, its fix, and a one-sentence explanation IN VIETNAMESE.
- "corrected": the learner's own sentence with the minimum edits needed to be correct and faithful.
- "ielts_version": one natural, academic sentence at the learner's target band (or slightly above), faithful to the Vietnamese and using the lesson's structure if one is named.
- "band": estimated band for Lexical Resource + Grammatical Range & Accuracy shown by this sentence, e.g. "6.0", "6.5".
- "verdict": "good" if no errors, "minor" if only small errors, "major" if errors are basic or change the meaning.
- "structure_vi": if the lesson names a structure, one short Vietnamese sentence on whether the learner used it correctly; otherwise "".
- "tip_vi": one short, useful tip in Vietnamese (vocabulary, collocation or pattern to remember), or "".
If the translation is already perfect, return an empty "errors" array.`;

const RESULT_SCHEMA = {
  type: "object",
  properties: {
    verdict: { type: "string", enum: ["good", "minor", "major"] },
    band: { type: "string" },
    errors: {
      type: "array",
      items: {
        type: "object",
        properties: { wrong: { type: "string" }, fix: { type: "string" }, explain_vi: { type: "string" } },
        required: ["wrong", "fix", "explain_vi"],
        additionalProperties: false,
      },
    },
    corrected: { type: "string" },
    ielts_version: { type: "string" },
    structure_vi: { type: "string" },
    tip_vi: { type: "string" },
  },
  required: ["verdict", "band", "errors", "corrected", "ielts_version", "structure_vi", "tip_vi"],
  additionalProperties: false,
};

// Server-side refusal fallback: có cho Opus 5.5 và Sonnet 5.5, không có cho Haiku 5.5.
const SUPPORTS_FALLBACK = new Set(["claude-opus-5-5", "claude-sonnet-5-5"]);

async function grade({ title, vi, en }) {
  const apiKey = get(LS.apiKey);
  if (!apiKey) throw new Error("Chưa có API key. Vào tab Cài đặt để nhập.");
  const model = get(LS.model, "claude-opus-5-5");
  const client = new Anthropic({ apiKey, dangerouslyAllowBrowser: true });
  const params = {
    model,
    max_tokens: 16000,
    system: SYSTEM_PROMPT,
    output_config: { effort: "medium", format: { type: "json_schema", schema: RESULT_SCHEMA } },
    messages: [
      {
        role: "user",
        content: `Target band: ${get(LS.band, "7.0")}\nLesson: ${title || "(none)"}\nVietnamese: ${vi}\nMy English: ${en}`,
      },
    ],
  };
  const res = SUPPORTS_FALLBACK.has(model)
    ? await client.beta.messages.create({ ...params, betas: ["server-side-fallback-2026-07-01"], fallbacks: "default" })
    : await client.messages.create(params);

  if (res.stop_reason === "refusal") throw new Error("Claude từ chối xử lý câu này. Thử diễn đạt lại nhé.");
  if (res.stop_reason === "max_tokens") throw new Error("Phản hồi bị cắt giữa chừng. Thử lại nhé.");
  return JSON.parse(res.content.filter((b) => b.type === "text").map((b) => b.text).join(""));
}

function describeError(err) {
  if (err instanceof Anthropic.AuthenticationError) return "API key không hợp lệ. Kiểm tra lại trong Cài đặt.";
  if (err instanceof Anthropic.PermissionDeniedError) return "Key không có quyền dùng model này.";
  if (err instanceof Anthropic.RateLimitError) return "Gọi quá nhanh hoặc hết hạn mức. Đợi chút rồi thử lại.";
  if (err instanceof Anthropic.APIConnectionError) return "Không kết nối được tới Anthropic. Kiểm tra mạng.";
  if (err instanceof Anthropic.APIError) return `Lỗi API (${err.status ?? "?"}): ${err.message}`;
  return err.message || String(err);
}

/* ================= Hiển thị kết quả ================= */
const VERDICT = { good: "Chuẩn rồi", minor: "Lỗi nhỏ", major: "Cần sửa" };
function resultHTML(r) {
  if (!r) return "";
  const errs = r.errors.length
    ? `<ul class="errors">${r.errors
        .map((e) => `<li><span class="wrong">${esc(e.wrong)}</span> → <span class="right">${esc(e.fix)}</span><br><span class="hint">${esc(e.explain_vi)}</span></li>`)
        .join("")}</ul>`
    : `<p>Không có lỗi nào 🎉</p>`;
  return `
    <div><span class="badge ${esc(r.verdict)}">${VERDICT[r.verdict] ?? esc(r.verdict)}</span><span class="badge band">Band ~${esc(r.band)}</span></div>
    ${errs}
    ${r.errors.length ? `<div class="small-label">Câu của cậu, đã sửa</div><div class="sentence">${esc(r.corrected)}</div>` : ""}
    <div class="small-label">Phiên bản IELTS gợi ý</div>
    <div class="sentence best">${esc(r.ielts_version)}</div>
    ${r.structure_vi ? `<p class="hint">🧩 ${esc(r.structure_vi)}</p>` : ""}
    ${r.tip_vi ? `<p class="hint">💡 ${esc(r.tip_vi)}</p>` : ""}`;
}

/* ================= Ghi chú sau khi chấm ================= */
const NOTE_FIELDS = [
  { key: "rewrite", label: "Viết lại câu sau khi sửa", ph: "Tự viết lại câu sau khi xem phần chữa..." },
  { key: "teacher", label: "Câu giáo viên sửa", ph: "Chép câu giáo viên sửa (VD trong video bài học)..." },
  { key: "memo", label: "Ghi chú thêm", ph: "Từ vựng, cấu trúc cần nhớ..." },
];
const notesEditHTML = (it) => `
  <div class="notes">
    <div class="small-label">Ghi chú</div>
    ${NOTE_FIELDS.map(
      (f) => `<label class="note-label">${f.label}</label>
      <textarea class="note" data-field="${f.key}" rows="2" placeholder="${f.ph}">${esc(it.notes?.[f.key] ?? "")}</textarea>`
    ).join("")}
  </div>`;
const notesViewHTML = (it) => {
  const rows = NOTE_FIELDS.filter((f) => it.notes?.[f.key]?.trim());
  return rows.length
    ? `<div class="notes">${rows
        .map((f) => `<div class="small-label">${f.label}</div><div class="sentence note-view">${esc(it.notes[f.key])}</div>`)
        .join("")}</div>`
    : "";
};

/* ================= Bài tập ================= */
// Tách đoạn dán vào thành từng câu: ưu tiên đánh số "1." / "1)", nếu không thì mỗi dòng một câu.
function parseSentences(text) {
  const t = text.replace(/\r/g, "").trim();
  if (!t) return [];
  const numbered = /(?:^|\n)\s*\d+\s*[.)]\s+/;
  const parts = numbered.test(t) ? t.split(/(?:^|\n)\s*\d+\s*[.)]\s+/) : t.split(/\n+/);
  return parts.map((s) => s.replace(/\s*\n\s*/g, " ").trim()).filter(Boolean);
}

const currentLesson = () => data.lessons.find((l) => l.id === get(LS.current));
const openLesson = (id) => {
  set(LS.current, id);
  renderLesson();
};
const closeLesson = () => {
  localStorage.removeItem(LS.current);
  renderLesson();
};
const touch = (lesson) => {
  lesson.updatedAt = now();
  saveLocal();
  scheduleSync();
};

/* ---- Danh sách bài ---- */
function createLesson() {
  const title = $("lesson-title").value.trim();
  if (!title) return $("lesson-title").focus();
  const lesson = { id: uid(), title, createdAt: now(), updatedAt: now(), items: [] };
  data.lessons.unshift(lesson);
  $("lesson-title").value = "";
  touch(lesson);
  openLesson(lesson.id);
  $("add-vi").focus();
}
$("create-lesson").addEventListener("click", createLesson);
$("lesson-title").addEventListener("keydown", (e) => e.key === "Enter" && createLesson());

function renderLessonList() {
  $("lesson-list").innerHTML = data.lessons.length
    ? data.lessons
        .map((l) => {
          const done = l.items.filter((i) => i.result).length;
          return `
      <div class="card lesson-card" data-open="${esc(l.id)}">
        <div>
          <h3>${esc(l.title)}</h3>
          <div class="hint">${new Date(l.createdAt).toLocaleDateString("vi-VN")} · ${done}/${l.items.length} câu đã chấm</div>
        </div>
        <progress max="${l.items.length || 1}" value="${done}"></progress>
      </div>`;
        })
        .join("")
    : `<p class="hint">Chưa có bài nào. Tạo bài đầu tiên ở trên nhé.</p>`;
}
$("lesson-list").addEventListener("click", (e) => {
  const card = e.target.closest("[data-open]");
  if (card) openLesson(card.dataset.open);
});

/* ---- Một bài ---- */
function renderLesson() {
  const lesson = currentLesson();
  $("lesson-list-view").classList.toggle("hidden", !!lesson);
  $("lesson-view").classList.toggle("hidden", !lesson);
  if (!lesson) return renderLessonList();

  const done = lesson.items.filter((i) => i.result).length;
  $("lesson-name").textContent = lesson.title;
  $("lesson-progress").textContent = `${done}/${lesson.items.length} câu đã chấm`;
  $("items").innerHTML = lesson.items
    .map(
      (it, i) => `
      <div class="card item ${it.result ? "done" : ""}" data-id="${esc(it.id)}">
        <div class="vi"><span class="num">${i + 1}.</span><span class="text">${esc(it.vi)}</span>
          <button class="icon-btn edit-item" title="Sửa câu tiếng Việt">✎</button>
          <button class="icon-btn del-item" title="Xoá câu này">✕</button></div>
        <textarea class="en" rows="2" placeholder="Bản dịch tiếng Anh của cậu...">${esc(it.en)}</textarea>
        <div class="actions">
          <button class="primary grade">${it.result ? "Chấm lại" : "Chấm & chữa"}</button>
          <span class="hint">Ctrl + Enter</span>
        </div>
        ${it.result && it.stale ? `<div class="notice">Câu tiếng Việt đã được sửa sau khi chấm. Bấm <b>Chấm lại</b> để chấm theo câu mới.</div>` : ""}
        <div class="result">${resultHTML(it.result)}</div>
        ${it.result ? notesEditHTML(it) : ""}
      </div>`
    )
    .join("");
}

$("back-to-list").addEventListener("click", closeLesson);
$("rename-lesson").addEventListener("click", () => {
  const lesson = currentLesson();
  const title = prompt("Tên bài mới:", lesson.title)?.trim();
  if (!title) return;
  lesson.title = title;
  touch(lesson);
  renderLesson();
});
$("delete-lesson").addEventListener("click", () => {
  const lesson = currentLesson();
  if (!confirm(`Xoá bài "${lesson.title}" và toàn bộ câu trong bài?`)) return;
  data.lessons = data.lessons.filter((l) => l.id !== lesson.id);
  (data.deleted ??= []).push(lesson.id);
  saveLocal();
  scheduleSync();
  closeLesson();
});

/* ---- Thêm câu: từng câu hoặc nhiều câu ---- */
let bulkMode = false;
$("toggle-bulk").addEventListener("click", () => {
  bulkMode = !bulkMode;
  $("add-label").textContent = bulkMode ? "Dán nhiều câu tiếng Việt" : "Thêm câu tiếng Việt";
  $("add-vi").rows = bulkMode ? 7 : 2;
  $("add-vi").placeholder = bulkMode
    ? "Mỗi câu một dòng, hoặc đánh số 1. 2. 3. như trong file Word"
    : "Gõ một câu tiếng Việt (gợi ý từ để trong ngoặc, VD: mạng xã hội (social media))";
  $("add-btn").textContent = bulkMode ? "Thêm tất cả" : "Thêm câu";
  $("add-hint").textContent = bulkMode ? "" : "Enter để thêm · Shift + Enter xuống dòng";
  $("toggle-bulk").textContent = bulkMode ? "Nhập từng câu" : "Dán nhiều câu một lúc";
  $("add-vi").focus();
});

function addSentences() {
  const lesson = currentLesson();
  const raw = $("add-vi").value;
  const sentences = bulkMode ? parseSentences(raw) : [raw.replace(/\s*\n\s*/g, " ").trim()].filter(Boolean);
  if (!sentences.length) return $("add-vi").focus();
  const added = sentences.map((vi) => ({ id: uid(), vi, en: "", result: null, gradedAt: null }));
  lesson.items.push(...added);
  $("add-vi").value = "";
  touch(lesson);
  renderLesson();
  // chuyển con trỏ tới ô dịch của câu đầu tiên vừa thêm
  document.querySelector(`.item[data-id="${added[0].id}"] .en`)?.focus();
}
$("add-btn").addEventListener("click", addSentences);
$("add-vi").addEventListener("keydown", (e) => {
  if (!bulkMode && e.key === "Enter" && !e.shiftKey && !e.isComposing) {
    e.preventDefault();
    addSentences();
  }
});

/* ---- Dịch & chấm ---- */
const findItem = (itemId) => currentLesson()?.items.find((i) => i.id === itemId);

$("items").addEventListener("input", (e) => {
  const item = findItem(e.target.closest(".item")?.dataset.id);
  if (!item) return;
  if (e.target.classList.contains("en")) {
    item.en = e.target.value; // lưu nháp
    saveLocal();
  } else if (e.target.classList.contains("note")) {
    (item.notes ??= {})[e.target.dataset.field] = e.target.value;
    item.updatedAt = now();
    touch(currentLesson()); // lưu + đồng bộ (đợi gõ xong 1.5 giây)
  }
});
$("items").addEventListener("click", (e) => {
  const el = e.target.closest(".item");
  if (e.target.classList.contains("grade")) return gradeItem(el);
  if (e.target.classList.contains("edit-item")) return startEditVi(el);
  if (e.target.classList.contains("save-vi")) return saveEditVi(el);
  if (e.target.classList.contains("cancel-vi")) return renderLesson();
  if (e.target.classList.contains("del-item")) {
    const lesson = currentLesson();
    const item = findItem(el.dataset.id);
    if (!confirm(`Xoá câu: "${item.vi}"?`)) return;
    lesson.items = lesson.items.filter((i) => i.id !== item.id);
    (data.deleted ??= []).push(item.id);
    touch(lesson);
    renderLesson();
  }
});
$("items").addEventListener("keydown", (e) => {
  if ((e.ctrlKey || e.metaKey) && e.key === "Enter" && e.target.classList.contains("en")) gradeItem(e.target.closest(".item"));
  if (e.target.classList.contains("vi-edit")) {
    if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      saveEditVi(e.target.closest(".item"));
    }
    if (e.key === "Escape") renderLesson();
  }
});

/* ---- Sửa câu tiếng Việt ---- */
function startEditVi(el) {
  const item = findItem(el.dataset.id);
  const box = el.querySelector(".vi");
  box.innerHTML = `
    <div class="vi-editor">
      <textarea class="vi-edit" rows="2">${esc(item.vi)}</textarea>
      <div class="actions">
        <button class="primary save-vi">Lưu</button>
        <button class="cancel-vi">Huỷ</button>
        <span class="hint">Enter để lưu · Esc để huỷ</span>
      </div>
    </div>`;
  const ta = box.querySelector(".vi-edit");
  ta.focus();
  ta.setSelectionRange(ta.value.length, ta.value.length);
}
function saveEditVi(el) {
  const item = findItem(el.dataset.id);
  const vi = el.querySelector(".vi-edit").value.replace(/\s*\n\s*/g, " ").trim();
  if (!vi) return el.querySelector(".vi-edit").focus();
  if (vi !== item.vi) {
    item.vi = vi;
    item.updatedAt = now();
    if (item.result) item.stale = true; // kết quả cũ chấm theo câu trước khi sửa
    touch(currentLesson());
  }
  renderLesson();
}

async function gradeItem(el) {
  const lesson = currentLesson();
  const item = findItem(el.dataset.id);
  const en = el.querySelector(".en").value.trim();
  const out = el.querySelector(".result");
  if (!en) return (out.innerHTML = `<div class="notice">Viết bản dịch trước đã nhé.</div>`);
  const btn = el.querySelector(".grade");
  btn.disabled = true;
  btn.textContent = "Đang chấm...";
  try {
    item.en = en;
    item.result = await grade({ title: lesson.title, vi: item.vi, en });
    item.gradedAt = now();
    item.updatedAt = item.gradedAt;
    delete item.stale;
    touch(lesson);
    if (currentLesson()?.id !== lesson.id) return; // đã rời bài trong lúc chờ
    renderLesson();
    const next = document.querySelector("#items .item:not(.done) .en");
    (next ?? $("add-vi")).focus();
  } catch (err) {
    console.error(err);
    out.innerHTML = `<div class="notice">${esc(describeError(err))}</div>`;
    btn.disabled = false;
    btn.textContent = "Chấm & chữa";
  }
}

/* ================= Lịch sử ================= */
const dayKey = (iso) => new Date(iso).toLocaleDateString("sv-SE"); // YYYY-MM-DD theo giờ máy

function computeStats() {
  const graded = data.lessons.flatMap((l) => l.items.filter((i) => i.result));
  const bands = graded.map((i) => parseFloat(i.result.band)).filter((n) => !isNaN(n));
  const days = new Set(graded.map((i) => dayKey(i.gradedAt)));
  let streak = 0;
  const d = new Date();
  if (!days.has(dayKey(d.toISOString()))) d.setDate(d.getDate() - 1); // hôm nay chưa học thì tính đến hôm qua
  while (days.has(dayKey(d.toISOString()))) {
    streak++;
    d.setDate(d.getDate() - 1);
  }
  const recent = bands.slice(0, 20);
  return {
    total: graded.length,
    days: days.size,
    streak,
    avg: recent.length ? (recent.reduce((a, b) => a + b, 0) / recent.length).toFixed(1) : "-",
  };
}

function renderHistory() {
  const s = computeStats();
  $("stats").innerHTML = `
    <div class="stat"><b>${s.streak}</b><span class="hint">ngày liên tiếp</span></div>
    <div class="stat"><b>${s.days}</b><span class="hint">ngày đã học</span></div>
    <div class="stat"><b>${s.total}</b><span class="hint">câu đã chấm</span></div>
    <div class="stat"><b>${s.avg}</b><span class="hint">band TB (20 câu gần nhất)</span></div>`;

  $("history-list").innerHTML = data.lessons.length
    ? data.lessons
        .map((l) => {
          const done = l.items.filter((i) => i.result).length;
          return `
      <div class="card history-item" data-id="${esc(l.id)}">
        <div class="row">
          <div>
            <h3>${esc(l.title)}</h3>
            <div class="meta hint">${new Date(l.createdAt).toLocaleString("vi-VN")} · ${done}/${l.items.length} câu</div>
          </div>
          <div class="tools">
            <button data-open="${esc(l.id)}">Mở lại</button>
            <button class="danger" data-del="${esc(l.id)}">Xoá</button>
          </div>
        </div>
        <div class="detail">
          ${l.items
            .map(
              (it, i) => `<div class="entry"><div><b>${i + 1}.</b> ${esc(it.vi)}</div>
                <div class="hint">${esc(it.en) || "<i>chưa làm</i>"}</div>${resultHTML(it.result)}${notesViewHTML(it)}</div>`
            )
            .join("")}
        </div>
      </div>`;
        })
        .join("")
    : `<p class="hint">Chưa có bài nào.</p>`;
}

$("history-list").addEventListener("click", (e) => {
  const { open, del } = e.target.dataset;
  if (open) {
    set(LS.current, open);
    return showView("practice");
  }
  if (del) {
    if (!confirm("Xoá bài này?")) return;
    data.lessons = data.lessons.filter((l) => l.id !== del);
    (data.deleted ??= []).push(del); // để lần đồng bộ sau không kéo lại
    saveLocal();
    renderHistory();
    return scheduleSync();
  }
  if (e.target.closest(".row")) e.target.closest(".history-item").classList.toggle("open");
});

$("export-btn").addEventListener("click", () => {
  const blob = new Blob([JSON.stringify(data, null, 2)], { type: "application/json" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = `ielts-${dayKey(now())}.json`;
  a.click();
  URL.revokeObjectURL(a.href);
});
$("import-file").addEventListener("change", async (e) => {
  const file = e.target.files[0];
  e.target.value = "";
  if (!file) return;
  try {
    const incoming = JSON.parse(await file.text());
    if (!Array.isArray(incoming.lessons)) throw new Error();
    data = merge(data, incoming);
    saveLocal();
    renderHistory();
    scheduleSync();
  } catch {
    alert("File không hợp lệ.");
  }
});

/* ================= Gộp dữ liệu (máy này + GitHub) ================= */
function merge(a, b) {
  const deleted = new Set([...(a.deleted ?? []), ...(b.deleted ?? [])]);
  const byId = new Map();
  for (const l of [...b.lessons, ...a.lessons]) {
    if (deleted.has(l.id)) continue;
    const prev = byId.get(l.id);
    if (!prev) {
      const copy = structuredClone(l);
      copy.items = copy.items.filter((i) => !deleted.has(i.id));
      byId.set(l.id, copy);
      continue;
    }
    // gộp từng câu: giữ bản chấm mới hơn
    const items = new Map(prev.items.map((i) => [i.id, i]));
    for (const it of l.items) {
      if (deleted.has(it.id)) continue;
      const p = items.get(it.id);
      const stamp = (x) => x.updatedAt ?? x.gradedAt ?? "";
      if (!p || stamp(it) > stamp(p) || (!p.en && it.en)) items.set(it.id, it);
    }
    prev.items = [...items.values()];
    if ((l.updatedAt ?? "") > (prev.updatedAt ?? "")) prev.title = l.title;
    prev.updatedAt = [prev.updatedAt, l.updatedAt].sort().at(-1);
  }
  const lessons = [...byId.values()].sort((x, y) => y.createdAt.localeCompare(x.createdAt));
  return { version: 1, lessons, deleted: [...deleted] };
}

/* ================= Đồng bộ GitHub ================= */
const b64encode = (str) => {
  const bytes = new TextEncoder().encode(str);
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
};
const b64decode = (b64) => new TextDecoder().decode(Uint8Array.from(atob(b64.replace(/\n/g, "")), (c) => c.charCodeAt(0)));

let syncTimer = null;
function scheduleSync() {
  clearTimeout(syncTimer);
  syncTimer = setTimeout(() => syncGitHub(false), 1500);
}

function syncStatus(msg) {
  $("sync-status").textContent = msg;
}

async function syncGitHub(manual, attempt = 0) {
  const repo = get(LS.ghRepo);
  const token = get(LS.ghToken);
  const path = get(LS.ghPath, "data/ielts.json");
  if (!repo || !token) {
    if (manual) flash("Chưa cấu hình repo và token GitHub.");
    return;
  }
  const url = `https://api.github.com/repos/${repo}/contents/${path.split("/").map(encodeURIComponent).join("/")}`;
  const headers = { Authorization: `Bearer ${token}`, Accept: "application/vnd.github+json" };
  syncStatus("Đang đồng bộ…");
  try {
    // 1. Kéo bản trên GitHub (nếu có) và gộp
    let sha;
    const r = await fetch(url, { headers, cache: "no-store" });
    if (r.ok) {
      const file = await r.json();
      sha = file.sha;
      data = merge(data, JSON.parse(b64decode(file.content)));
      saveLocal();
    } else if (r.status !== 404) {
      throw new Error(`GitHub ${r.status}: ${(await r.json()).message}`);
    }
    // 2. Đẩy bản đã gộp lên
    const put = await fetch(url, {
      method: "PUT",
      headers,
      body: JSON.stringify({ message: `IELTS sync ${now()}`, content: b64encode(JSON.stringify(data, null, 1)), sha }),
    });
    if (put.status === 409 && attempt < 2) return syncGitHub(manual, attempt + 1); // máy khác vừa ghi, thử lại
    if (!put.ok) throw new Error(`GitHub ${put.status}: ${(await put.json()).message}`);
    syncStatus(`Đã lưu lên GitHub · ${new Date().toLocaleTimeString("vi-VN")}`);
    if (manual) flash("Đồng bộ xong ✓");
    // làm mới màn hình đang mở
    if ($("view-history").classList.contains("active")) renderHistory();
    else if (!document.activeElement?.closest?.("#items, .add-card")) renderLesson();
  } catch (err) {
    console.error(err);
    syncStatus("⚠ Chưa đồng bộ được");
    if (manual) flash(err.message);
  }
}

/* ================= Khởi động ================= */
showView(get(LS.apiKey) ? "practice" : "settings");
syncGitHub(false);
