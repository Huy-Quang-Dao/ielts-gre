import { LS, get, set, $, esc, dayKey, addDays, uid, now, askClaude, describeError, ghConfig, ghGet, ghPut, ghList, syncStatus } from "./core.js?v=7";

/* =========================================================
   TỪ VỰNG
   V (localStorage + GitHub data/vocab.json) = tiến độ học:
     words: { "abandon": { s: ngày học lần đầu, k: 1 nếu đã biết sẵn, d: ngày ôn tiếp,
                           i: khoảng cách (ngày), e: độ dễ, r: số lần ôn, l: số lần quên, t: ms sửa } }
     decks: [ { id, title, words: [...], vi: { word: nghĩa tự nhập }, createdAt, updatedAt } ]  (bộ từ riêng)
     log:   { "2026-12-23": { n: từ mới, r: lượt ôn, c: lượt đúng, x: XP } }
     settings: { daily, deck, t },  best: { rain, sprint, memory, match }
   cards (IndexedDB + GitHub data/vocab-cards/<chữ cái>.json) = thẻ từ Claude soạn
   ========================================================= */
const LISTS_URL = "vocab/lists.json?v=7";
const EMPTY = () => ({ version: 1, words: {}, decks: [], log: {}, settings: { daily: 50, deck: "ngsl", t: 0 }, best: {}, deleted: [] });

let V = { ...EMPTY(), ...JSON.parse(get(LS.vocab, "{}")) };
let cards = {};
let cardShas = {};
let lists = { decks: [] };
// Thư viện bộ từ lớn (Oxford, AWL, BNC/COCA, VUS, Flyer...) nằm trong repo private: data/vocab-library.json
let library = { decks: [] };
let librarySha = "";
const dirty = new Set(JSON.parse(get(LS.vocabDirty, "[]")));

const key = (w) => String(w).trim().toLowerCase().replace(/\s+/g, " ");
const shard = (k) => (/^[a-z]/.test(k) ? k[0] : "_");
const today = () => dayKey();
const shuffle = (a) => {
  a = [...a];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
};

/* ---------- IndexedDB (thẻ từ có thể lên tới vài MB, quá lớn cho localStorage) ---------- */
const idb = (() => {
  let dbp;
  const open = () =>
    (dbp ??= new Promise((res, rej) => {
      const r = indexedDB.open("ielts-lab", 1);
      r.onupgradeneeded = () => r.result.createObjectStore("kv");
      r.onsuccess = () => res(r.result);
      r.onerror = () => rej(r.error);
    }));
  const run = async (mode, fn) => {
    const db = await open();
    return new Promise((res, rej) => {
      const q = fn(db.transaction("kv", mode).objectStore("kv"));
      q.onsuccess = () => res(q.result);
      q.onerror = () => rej(q.error);
    });
  };
  return { get: (k) => run("readonly", (s) => s.get(k)), set: (k, v) => run("readwrite", (s) => s.put(v, k)) };
})();

const ready = (async () => {
  try {
    cards = (await idb.get("cards")) ?? {};
    cardShas = (await idb.get("shas")) ?? {};
    library = (await idb.get("library")) ?? { decks: [] };
    librarySha = (await idb.get("librarySha")) ?? "";
  } catch (err) {
    console.error(err);
  }
  if (dropLibraryDupes()) saveV(false);
  try {
    lists = await (await fetch(LISTS_URL)).json();
  } catch (err) {
    console.error(err);
  }
})();

function saveV(sync = true) {
  set(LS.vocab, JSON.stringify(V));
  if (sync) scheduleVocabSync();
}
let cardsTimer;
function saveCards() {
  set(LS.vocabDirty, JSON.stringify([...dirty]));
  clearTimeout(cardsTimer);
  cardsTimer = setTimeout(() => {
    idb.set("cards", cards).catch(console.error);
    idb.set("shas", cardShas).catch(console.error);
  }, 400);
}

/* ---------- Thống kê ---------- */
const logToday = () => (V.log[today()] ??= { n: 0, r: 0, c: 0, x: 0 });
const addXP = (n) => (logToday().x += n);
const totalXP = () => Object.values(V.log).reduce((a, d) => a + (d.x || 0), 0);
function streak() {
  const days = new Set(Object.entries(V.log).filter(([, d]) => d.n + d.r > 0).map(([k]) => k));
  let n = 0;
  let d = today();
  if (!days.has(d)) d = addDays(d, -1);
  while (days.has(d)) {
    n++;
    d = addDays(d, -1);
  }
  return n;
}

/* ---------- Lặp lại ngắt quãng (kiểu SM-2) ----------
   q: 0 = sai / quên, 1 = khó (gần đúng), 2 = đúng, 3 = rất dễ */
function rate(w, q) {
  const k = key(w);
  const t = today();
  const s = (V.words[k] ??= {});
  if (!s.s) {
    s.s = t;
    logToday().n++;
  }
  const e = s.e ?? 2.5;
  if (q === 0) {
    if (s.r) s.l = (s.l || 0) + 1;
    s.e = Math.max(1.3, e - 0.2);
    s.i = 0;
    s.d = t; // ôn lại ngay hôm nay
  } else {
    const i = !s.i ? (q === 3 ? 4 : 1) : q === 1 ? s.i * 1.2 : q === 2 ? s.i * e : s.i * e * 1.3;
    s.e = Math.min(3, Math.max(1.3, e + (q === 1 ? -0.15 : q === 3 ? 0.15 : 0)));
    s.i = Math.max(1, Math.round(i));
    s.d = addDays(t, s.i);
    s.r = (s.r || 0) + 1;
  }
  delete s.k;
  s.t = Date.now();
}
// Sai trong game: đưa từ về hàng ôn hôm nay, không trừ điểm độ dễ
function nudge(w) {
  const s = V.words[key(w)];
  if (s?.s && !s.k && (s.d ?? "") > today()) {
    s.d = today();
    s.t = Date.now();
  }
}
function markKnown(w) {
  V.words[key(w)] = { ...(V.words[key(w)] ?? {}), k: 1, t: Date.now() };
}
function resetWord(w) {
  V.words[key(w)] = { t: Date.now() }; // về trạng thái "chưa học" (giữ mốc thời gian để đồng bộ)
}

const stOf = (w) => V.words[key(w)];
const isNew = (w) => {
  const s = stOf(w);
  return !s || (!s.s && !s.k);
};
const isLearned = (k) => !!(V.words[k]?.s && !V.words[k]?.k);
const dueWords = () =>
  Object.entries(V.words)
    .filter(([, s]) => s.s && !s.k && s.d && s.d <= today())
    .sort((a, b) => a[1].d.localeCompare(b[1].d))
    .map(([k]) => k);
const learnedWords = () => Object.keys(V.words).filter(isLearned);

/* ---------- Bộ từ ---------- */
const allDecks = () => {
  const libIds = new Set(library.decks.map((d) => d.id));
  return [
    ...lists.decks.map((d) => ({ ...d, builtin: true })),
    ...library.decks.map((d) => ({ ...d, builtin: true })),
    ...V.decks.filter((d) => !libIds.has(d.id)),
  ];
};
// Bộ từ đã chuyển sang thư viện thì bỏ bản cũ trong tiến độ (cho file tiến độ nhẹ)
function dropLibraryDupes() {
  const libIds = new Set(library.decks.map((d) => d.id));
  const dupes = V.decks.filter((d) => libIds.has(d.id)).map((d) => d.id);
  if (!dupes.length) return false;
  V.decks = V.decks.filter((d) => !libIds.has(d.id));
  V.deleted = [...new Set([...(V.deleted ?? []), ...dupes])];
  return true;
}
const activeDeck = () => allDecks().find((d) => d.id === V.settings.deck) ?? allDecks()[0];
const nextNew = (n, skip = 0, deck = activeDeck()) => (deck ? deck.words.filter(isNew).slice(skip, skip + n) : []);
const userMeaning = (k) => V.decks.find((d) => d.vi?.[k])?.vi[k] ?? library.decks.find((d) => d.vi?.[k])?.vi[k] ?? "";
const deckProgress = (d) => d.words.filter((w) => !isNew(w)).length;

/* ---------- Thẻ từ do Claude soạn ---------- */
const CARD_PROMPT = `You write vocabulary flashcards for a Vietnamese learner preparing for IELTS Academic.
For every English word or phrase in the list, return one card, in the same order, with "word" exactly as given.
- ipa: British IPA between slashes.
- pos: part of speech in short English (n, v, adj, adv, phr v, idiom...). If several, the one most useful for IELTS.
- vi: the Vietnamese meaning(s) most useful for IELTS, short (max ~10 words). If the learner gave a meaning, keep it (you may refine it).
- ex: one natural example sentence (max 20 words) in the style of an IELTS Writing Task 2 essay or Reading passage, using the word.
- form: the exact form of the word as it appears in ex (e.g. "abandoned"), so it can be blanked out.
- ex_vi: Vietnamese translation of ex.
- col: 2-3 common, useful collocations with the word (English only).
- fam: up to 4 other members of the word family with part of speech, e.g. "economic (adj)"; [] if none.
- tip: a short, vivid memory hook in Vietnamese (max 20 words): a sound-alike, an image, a little story or a word root. Make it easy to remember; a bit funny is fine.
- emo: one emoji that evokes the meaning.
- level: CEFR level A1-C2.`;

const str = { type: "string" };
const CARD_SCHEMA = {
  type: "object",
  properties: {
    cards: {
      type: "array",
      items: {
        type: "object",
        properties: {
          word: str, ipa: str, pos: str, vi: str, ex: str, form: str, ex_vi: str,
          col: { type: "array", items: str }, fam: { type: "array", items: str },
          tip: str, emo: str, level: str,
        },
        required: ["word", "ipa", "pos", "vi", "ex", "form", "ex_vi", "col", "fam", "tip", "emo", "level"],
        additionalProperties: false,
      },
    },
  },
  required: ["cards"],
  additionalProperties: false,
};

const inflight = new Map();
async function ensureCards(words) {
  const need = [...new Set(words.map(key))].filter((k) => !cards[k] && !inflight.has(k));
  for (let i = 0; i < need.length; i += 20) {
    const batch = need.slice(i, i + 20);
    const p = genBatch(batch).finally(() => batch.forEach((k) => inflight.delete(k)));
    batch.forEach((k) => inflight.set(k, p));
  }
  await Promise.all([...new Set(words.map((w) => inflight.get(key(w))).filter(Boolean))]);
}
async function genBatch(ks) {
  const lines = ks.map((k) => (userMeaning(k) ? `${k} — learner's meaning: ${userMeaning(k)}` : k)).join("\n");
  const res = await askClaude({
    model: get(LS.vocabModel, "claude-sonnet-5-5"),
    system: CARD_PROMPT,
    schema: CARD_SCHEMA,
    effort: "low",
    user: `Target band: ${get(LS.band, "7.0")}\nWords:\n${lines}`,
  });
  res.cards.forEach((c, i) => {
    const k = ks.includes(key(c.word)) ? key(c.word) : ks[i];
    if (!k) return;
    cards[k] = { ...c, t: Date.now() };
    dirty.add(shard(k));
  });
  saveCards();
  scheduleVocabSync();
}
const cardOf = (k) =>
  cards[key(k)] ?? { word: k, vi: userMeaning(key(k)) || "(chưa có nghĩa)", ipa: "", pos: "", ex: "", form: "", ex_vi: "", col: [], fam: [], tip: "", emo: "📘" };

/* ---------- Âm thanh, phát âm, hiệu ứng ---------- */
let soundOn = get(LS.vocabSound, "1") === "1";
let actx;
function beep(kind) {
  if (!soundOn) return;
  try {
    actx ??= new AudioContext();
    const notes = { ok: [660, 880], bad: [220, 160], win: [523, 659, 784, 1046], tick: [500] }[kind] ?? [440];
    notes.forEach((f, i) => {
      const o = actx.createOscillator();
      const g = actx.createGain();
      const t0 = actx.currentTime + i * 0.09;
      o.type = kind === "bad" ? "triangle" : "sine";
      o.frequency.value = f;
      g.gain.setValueAtTime(0.13, t0);
      g.gain.exponentialRampToValueAtTime(0.001, t0 + 0.2);
      o.connect(g).connect(actx.destination);
      o.start(t0);
      o.stop(t0 + 0.22);
    });
  } catch {}
}
function speak(w) {
  if (!("speechSynthesis" in window) || !w) return;
  speechSynthesis.cancel();
  const u = new SpeechSynthesisUtterance(w);
  const voices = speechSynthesis.getVoices();
  const v = voices.find((x) => x.lang === "en-GB") ?? voices.find((x) => x.lang?.startsWith("en"));
  if (v) u.voice = v;
  u.lang = v?.lang ?? "en-GB";
  u.rate = 0.9;
  speechSynthesis.speak(u);
}
function confetti() {
  const box = document.createElement("div");
  box.className = "confetti";
  const colors = ["#2f5bd3", "#1a7f4b", "#f2a900", "#e4572e", "#8e44ad"];
  for (let i = 0; i < 70; i++) {
    const p = document.createElement("i");
    p.style.left = `${Math.random() * 100}%`;
    p.style.background = colors[i % colors.length];
    p.style.animationDelay = `${Math.random() * 0.4}s`;
    p.style.animationDuration = `${1.4 + Math.random() * 1.4}s`;
    box.appendChild(p);
  }
  document.body.appendChild(box);
  setTimeout(() => box.remove(), 3200);
}
function toast(msg) {
  const t = document.createElement("div");
  t.className = "toast";
  t.textContent = msg;
  document.body.appendChild(t);
  setTimeout(() => t.remove(), 2600);
}
const inField = (e) => !!e.target?.matches?.("input, textarea, select");
// Hẹn giờ chỉ chạy nếu vẫn còn ở màn hình đã đặt hẹn (tránh ghi đè khi đã rời game)
const later = (fn, ms) => {
  const me = screen;
  setTimeout(() => screen === me && fn(), ms);
};
const pulse = (el, cls) => {
  if (!el) return;
  el.classList.remove(cls);
  void el.offsetWidth;
  el.classList.add(cls);
};

/* =========================================================
   Điều hướng trong tab Từ vựng
   ========================================================= */
let screen = { name: "home" };
let H = {}; // xử lý sự kiện của màn hình hiện tại
let cleanup = null;
const root = () => $("vocab-root");

function go(name, opts = {}) {
  cleanup?.();
  cleanup = null;
  H = {};
  screen = { name, ...opts };
  render();
  window.scrollTo({ top: 0 });
}
function render() {
  H = {};
  const fn = { home, learn: learnScreen, review: reviewScreen, decks: decksScreen, filter: filterScreen, book: bookScreen, game: gameScreen }[screen.name];
  (fn ?? home)(root());
}
export function renderVocab() {
  ready.then(() => {
    if (!root().innerHTML) go("home");
    else if (screen.name === "home") render();
  });
}
const vocabVisible = () => $("view-vocab").classList.contains("active");

// Sự kiện dùng chung, gắn 1 lần
export function initVocab() {
  const r = root();
  r.addEventListener("click", (e) => {
    const a = e.target.closest("[data-act]");
    if (!a || a.disabled) return;
    const act = a.dataset.act;
    if (H[act]) return H[act](a, e);
    if (act === "home") return go("home");
    if (act === "speak") return speak(a.dataset.w);
    if (act === "sound") {
      soundOn = !soundOn;
      set(LS.vocabSound, soundOn ? "1" : "0");
      a.textContent = soundOn ? "🔊 Âm thanh: bật" : "🔇 Âm thanh: tắt";
    }
  });
  r.addEventListener("input", (e) => H.input?.(e));
  r.addEventListener("change", (e) => H.change?.(e));
  document.addEventListener("keydown", (e) => {
    if (vocabVisible()) H.key?.(e);
  });
  ready.then(() => syncVocab(false));
}

const backBtn = `<button class="link" data-act="home">← Từ vựng</button>`;
const spk = (w, cls = "") => `<button class="spk ${cls}" data-act="speak" data-w="${esc(w)}" title="Nghe phát âm">🔊</button>`;

function ring(v, max) {
  const r = 42;
  const c = 2 * Math.PI * r;
  const p = Math.min(1, v / Math.max(1, max));
  return `<svg viewBox="0 0 100 100" class="ring" aria-label="${v}/${max}">
    <circle cx="50" cy="50" r="${r}" class="ring-bg"/>
    <circle cx="50" cy="50" r="${r}" class="ring-fg${p >= 1 ? " full" : ""}" stroke-dasharray="${(c * p).toFixed(1)} ${c.toFixed(1)}" transform="rotate(-90 50 50)"/>
    <text x="50" y="50" text-anchor="middle" class="ring-num">${v}</text>
    <text x="50" y="67" text-anchor="middle" class="ring-sub">/ ${max} từ</text></svg>`;
}

/* =========================================================
   Trang chính
   ========================================================= */
const GAMES = [
  { id: "memory", emo: "🧠", name: "Lật thẻ trí nhớ", desc: "Lật 2 thẻ, tìm cặp từ – nghĩa", min: 6 },
  { id: "rain", emo: "🌧️", name: "Mưa từ", desc: "Nghĩa rơi xuống, gõ từ tiếng Anh trước khi chạm đất", min: 6 },
  { id: "match", emo: "🔗", name: "Nối cặp", desc: "Nối từ với nghĩa nhanh nhất có thể", min: 5 },
  { id: "sprint", emo: "⚡", name: "Thử thách 60 giây", desc: "Trả lời liên tục, giữ combo nhân điểm", min: 4 },
  { id: "listen", emo: "🎧", name: "Nghe & gõ", desc: "Nghe phát âm, gõ đúng chính tả", min: 4 },
  { id: "cloze", emo: "✏️", name: "Điền chỗ trống", desc: "Điền từ vào câu ví dụ kiểu IELTS", min: 4 },
];
const bestText = (id) => {
  const b = V.best?.[id];
  if (!b) return "";
  return id === "memory" ? `Kỷ lục: ${b} lượt` : id === "match" ? `Kỷ lục: ${b}s` : `Kỷ lục: ${b} điểm`;
};

function home(el) {
  const goal = V.settings.daily ?? 50;
  const lt = logToday();
  const due = dueWords().length;
  const deck = activeDeck();
  const remain = Math.max(0, goal - lt.n);
  const xp = totalXP();
  const learned = learnedWords().length;
  const known = Object.values(V.words).filter((s) => s.k).length;
  const pool = new Set(allDecks().flatMap((d) => d.words.map(key)));
  const have = Object.keys(V.words).filter((k) => V.words[k].s || V.words[k].k).length;
  el.innerHTML = `
    <div class="card v-hero">
      ${ring(lt.n, goal)}
      <div class="v-hero-body">
        <h2>Hôm nay</h2>
        <div class="v-chips">
          <span class="chip">🔥 ${streak()} ngày liên tiếp</span>
          <span class="chip">⭐ Cấp ${Math.floor(xp / 500) + 1} · ${xp.toLocaleString("vi-VN")} XP</span>
          <span class="chip">🔁 ${due} từ cần ôn</span>
        </div>
        <div class="actions">
          <button class="primary big" data-act="learn">${remain > 0 ? `📘 Học từ mới <small>(còn ${remain})</small>` : `🎉 Xong mục tiêu! Học thêm 10 từ`}</button>
          <button class="big ${due ? "due" : ""}" data-act="review" ${due ? "" : "disabled"}>🔁 Ôn tập${due ? ` <small>(${due})</small>` : ""}</button>
        </div>
        <div class="goal-row">
          <label for="v-goal">Mục tiêu mỗi ngày</label>
          <input id="v-goal" type="number" min="5" max="300" step="5" value="${goal}" /> <span class="hint">từ mới · học ít hơn hay nhiều hơn tuỳ hôm, không sao cả</span>
        </div>
      </div>
    </div>

    <div class="card deck-card">
      <div>
        <div class="small-label">Đang học</div>
        <h3>${esc(deck?.title ?? "Chưa có bộ từ")}</h3>
        ${deck ? `<progress max="${deck.words.length}" value="${deckProgress(deck)}"></progress>
        <span class="hint">${deckProgress(deck)}/${deck.words.length} từ</span>` : ""}
      </div>
      <div class="deck-tools">
        <button data-act="decks">📚 Bộ từ & thêm từ CAM</button>
        <button data-act="filter">🧹 Lọc từ đã biết</button>
        <button data-act="book">📒 Sổ từ (${learned})</button>
      </div>
    </div>

    <div class="card bank-card">
      <div><b>🏦 Kho từ: ${have.toLocaleString("vi-VN")} / 15.000</b> <span class="hint">từ đã học hoặc đã biết · kho có ${pool.size.toLocaleString("vi-VN")} từ</span></div>
      <progress class="wide" max="15000" value="${Math.min(15000, have)}"></progress>
    </div>

    <h2 class="v-h2">🎮 Trò chơi</h2>
    <div class="games">
      ${GAMES.map(
        (g) => `<button class="game-tile" data-act="game" data-g="${g.id}">
          <span class="g-emo">${g.emo}</span><b>${g.name}</b><span class="hint">${g.desc}</span>
          <span class="g-best">${bestText(g.id)}</span></button>`
      ).join("")}
    </div>

    <div class="v-foot hint">
      <span>Tổng: ${learned} từ đang học · ${known} từ đã biết sẵn</span>
      <button class="link" data-act="sound">${soundOn ? "🔊 Âm thanh: bật" : "🔇 Âm thanh: tắt"}</button>
    </div>
    <p class="hint credit">Danh sách NGSL 1.2 & NAWL 1.2 của Browne, Culligan & Phillips (2013), newgeneralservicelist.com, giấy phép CC BY-SA 4.0.</p>`;

  H.learn = () => startLearn();
  H.review = () => startReview();
  H.decks = () => go("decks");
  H.filter = () => go("filter");
  H.book = () => go("book");
  H.game = (a) => go("game", { g: a.dataset.g });
  H.change = (e) => {
    if (e.target.id !== "v-goal") return;
    const n = Math.min(300, Math.max(5, parseInt(e.target.value, 10) || 50));
    V.settings = { ...V.settings, daily: n, t: Date.now() };
    saveV();
    go("home");
  };
}

/* =========================================================
   Học từ mới: thẻ lật → nối cặp → trắc nghiệm → gõ từ
   ========================================================= */
const CHUNK = 10;

async function startLearn() {
  const goal = V.settings.daily ?? 50;
  const remain = goal - logToday().n;
  const n = remain > 0 ? Math.min(CHUNK, remain) : CHUNK;
  const words = nextNew(n);
  if (!words.length) return toast("Bộ từ này đã học hết! Chọn bộ khác trong 📚 Bộ từ nhé.");
  go("learn", { stage: "loading", words, idx: 0, flipped: false, learn: [], fails: new Set() });
  try {
    await ensureCards(words);
  } catch (err) {
    console.error(err);
    if (screen.name !== "learn") return;
    root().innerHTML = `${backBtn}<div class="card"><div class="notice">${esc(describeError(err))}</div>
      <div class="actions"><button class="primary" data-act="retry">Thử lại</button></div></div>`;
    H.retry = () => startLearn();
    return;
  }
  ensureCards(nextNew(CHUNK, n)).catch(() => {}); // soạn trước lô sau cho nhanh
  if (screen.name !== "learn") return;
  screen.stage = "cards";
  render();
}

function learnScreen(el) {
  const S = screen;
  if (S.stage === "loading") {
    el.innerHTML = `${backBtn}<div class="card loading"><div class="spinner"></div>Claude đang soạn thẻ cho ${S.words.length} từ…</div>`;
    return;
  }
  if (S.stage === "cards") return flashcardStage(el);
  if (S.stage === "match") {
    el.innerHTML = `${backBtn}<div class="stage-title">🔗 Nối từ với nghĩa</div><div id="stage"></div>`;
    return runMatch($("stage"), S.learn, () => {
      S.stage = "quiz";
      render();
    });
  }
  if (S.stage === "quiz") {
    el.innerHTML = `${backBtn}<div class="stage-title">🎯 Kiểm tra nhanh</div><div id="stage"></div>`;
    const queue = [
      ...shuffle(S.learn).map((w) => ({ w, t: "mcMeaning" })),
      ...shuffle(S.learn).map((w) => ({ w, t: "typeWord" })),
    ];
    return runQuiz($("stage"), queue, {
      onAnswer: (q, res) => {
        if (res < 2) S.fails.add(key(q.w));
        if (res === 2) addXP(10);
      },
      onEnd: () => {
        for (const w of S.learn) {
          rate(w, S.fails.has(key(w)) ? 0 : 2);
          addXP(5);
        }
        saveV();
        S.stage = "done";
        render();
      },
    });
  }
  if (S.stage === "done") {
    const lt = logToday();
    const goal = V.settings.daily ?? 50;
    confetti();
    beep("win");
    const ok = S.learn.filter((w) => !S.fails.has(key(w)));
    el.innerHTML = `${backBtn}
      <div class="card done-card">
        <div class="big-emo">🎉</div>
        <h2>Xong lượt này!</h2>
        <p>Hôm nay: <b>${lt.n}/${goal}</b> từ mới.${S.learn.length ? ` Thuộc ngay: <b>${ok.length}/${S.learn.length}</b>.` : ""}
        ${S.fails.size ? `<br><span class="hint">Các từ còn sai sẽ quay lại trong phần Ôn tập hôm nay.</span>` : ""}</p>
        <div class="word-cloud">${S.learn.map((w) => `<span class="chip ${S.fails.has(key(w)) ? "bad" : "good"}">${esc(cardOf(w).emo)} ${esc(cardOf(w).word)}</span>`).join("")}</div>
        <div class="actions center">
          <button class="primary big" data-act="more">📘 ${lt.n < goal ? "Học tiếp" : "Học thêm"} ${CHUNK} từ</button>
          ${S.learn.length >= 6 ? `<button class="big" data-act="play">🧠 Chơi lật thẻ với từ vừa học</button>` : ""}
          <button class="big" data-act="home">Về trang chính</button>
        </div>
      </div>`;
    H.more = () => startLearn();
    H.play = () => go("game", { g: "memory", words: S.learn.slice(0, 8) });
  }
}

function cardBackHTML(c) {
  const hl = c.form && c.ex ? esc(c.ex).replace(esc(c.form), `<mark>${esc(c.form)}</mark>`) : esc(c.ex);
  return `
    <div class="fc-vi">${esc(c.vi)}</div>
    ${c.ex ? `<div class="fc-ex">“${hl}”<div class="hint">${esc(c.ex_vi)}</div></div>` : ""}
    ${c.col?.length ? `<div class="fc-row"><span class="small-label">Cụm hay dùng</span> ${c.col.map((x) => `<span class="chip">${esc(x)}</span>`).join(" ")}</div>` : ""}
    ${c.fam?.length ? `<div class="fc-row"><span class="small-label">Họ từ</span> ${c.fam.map((x) => `<span class="chip soft">${esc(x)}</span>`).join(" ")}</div>` : ""}
    ${c.tip ? `<div class="fc-tip">💡 ${esc(c.tip)}</div>` : ""}`;
}

function flashcardStage(el) {
  const S = screen;
  const w = S.words[S.idx];
  const c = cardOf(w);
  el.innerHTML = `${backBtn}
    <div class="stage-title">📘 Làm quen từ mới <span class="hint">${S.idx + 1}/${S.words.length}</span></div>
    <progress class="wide" max="${S.words.length}" value="${S.idx}"></progress>
    <div class="flashcard ${S.flipped ? "flipped" : ""}" data-act="flip">
      <div class="fc-inner">
        <div class="fc-face fc-front">
          <div class="fc-emo">${esc(c.emo)}</div>
          <div class="fc-word">${esc(c.word)}</div>
          <div class="fc-ipa">${esc(c.ipa)} <span class="pos">${esc(c.pos)}</span> ${c.level ? `<span class="pos">${esc(c.level)}</span>` : ""}</div>
          <div class="hint">Đoán nghĩa trong đầu rồi bấm để lật (Space)</div>
        </div>
        <div class="fc-face fc-back">
          <div class="fc-word small">${esc(c.emo)} ${esc(c.word)} ${spk(c.word)}</div>
          ${cardBackHTML(c)}
        </div>
      </div>
    </div>
    <div class="actions center ${S.flipped ? "" : "invisible"}">
      <button class="big" data-act="known">✅ Biết rồi, bỏ qua <small>(K)</small></button>
      <button class="primary big" data-act="next">📘 Học từ này → <small>(Enter)</small></button>
    </div>`;
  if (!S.flipped) speak(c.word);
  const flip = () => {
    S.flipped = true;
    $("vocab-root").querySelector(".flashcard").classList.add("flipped");
    $("vocab-root").querySelector(".actions.invisible")?.classList.remove("invisible");
  };
  const advance = (knew) => {
    if (knew) markKnown(w);
    else S.learn.push(w);
    S.idx++;
    S.flipped = false;
    if (S.idx < S.words.length) return render();
    saveV();
    S.stage = !S.learn.length ? "done" : S.learn.length >= 3 ? "match" : "quiz";
    render();
  };
  H.flip = (a, e) => {
    if (e.target.closest("[data-act=speak]")) return;
    if (!S.flipped) flip();
  };
  H.speak = (a) => speak(a.dataset.w);
  H.known = () => advance(true);
  H.next = () => advance(false);
  H.key = (e) => {
    if (inField(e)) return;
    if (!S.flipped && (e.key === " " || e.key === "Enter")) {
      e.preventDefault();
      flip();
    } else if (S.flipped && e.key === "Enter") {
      e.preventDefault();
      advance(false);
    } else if (S.flipped && (e.key === "k" || e.key === "K")) advance(true);
  };
}

/* =========================================================
   Câu hỏi trắc nghiệm / gõ từ (dùng cho học, ôn tập, game)
   ========================================================= */
const blanked = (c) => {
  if (!c.ex || !c.form) return null;
  const i = c.ex.toLowerCase().indexOf(c.form.toLowerCase());
  return i < 0 ? null : { before: c.ex.slice(0, i), after: c.ex.slice(i + c.form.length), answer: c.ex.slice(i, i + c.form.length) };
};
const QTYPES_ALL = ["mcMeaning", "mcWord", "typeWord", "listen", "cloze"];
const typeFits = (t, w) => t !== "cloze" || !!blanked(cardOf(w));

function distractors(w, field, n = 3) {
  const k = key(w);
  const c = cardOf(w);
  const pool = Object.entries(cards).filter(([kk, cc]) => kk !== k && cc[field] && cc[field] !== c[field]);
  const samePos = shuffle(pool.filter(([, cc]) => cc.pos === c.pos));
  const rest = shuffle(pool.filter(([, cc]) => cc.pos !== c.pos));
  return [...samePos, ...rest].slice(0, n).map(([, cc]) => cc[field]);
}

function lev(a, b) {
  const m = a.length;
  const n = b.length;
  const d = Array.from({ length: m + 1 }, (_, i) => [i, ...Array(n).fill(0)]);
  for (let j = 1; j <= n; j++) d[0][j] = j;
  for (let i = 1; i <= m; i++)
    for (let j = 1; j <= n; j++) d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
  return d[m][n];
}
// 2 = đúng, 1 = gần đúng (sai 1 chữ với từ dài), 0 = sai
function checkTyped(input, answers) {
  const v = key(input);
  const keys = answers.filter(Boolean).map(key);
  if (keys.includes(v)) return 2;
  if (v.length >= 5 && keys.some((a) => a.length >= 6 && lev(v, a) === 1)) return 1;
  return 0;
}

function questionHTML(q) {
  const c = cardOf(q.w);
  const hintLetters = (word) =>
    word
      .split("")
      .map((ch, i) => (i === 0 || ch === " " || ch === "-" ? esc(ch) : "_"))
      .join(" ");
  switch (q.t) {
    case "mcMeaning":
      q.opts ??= shuffle([c.vi, ...distractors(q.w, "vi")]);
      q.ans = c.vi;
      return `<div class="q-prompt"><div class="q-word">${esc(c.word)} ${spk(c.word)}</div><div class="fc-ipa">${esc(c.ipa)}</div></div>
        <div class="q-label hint">Nghĩa đúng là?</div>
        <div class="opts">${q.opts.map((o, i) => `<button class="opt" data-act="opt" data-i="${i}"><kbd>${i + 1}</kbd> ${esc(o)}</button>`).join("")}</div>`;
    case "mcWord":
      q.opts ??= shuffle([c.word, ...distractors(q.w, "word")]);
      q.ans = c.word;
      return `<div class="q-prompt"><div class="q-emo">${esc(c.emo)}</div><div class="q-mean">${esc(c.vi)}</div><div class="hint">${esc(c.pos)}</div></div>
        <div class="q-label hint">Từ tiếng Anh là?</div>
        <div class="opts">${q.opts.map((o, i) => `<button class="opt" data-act="opt" data-i="${i}"><kbd>${i + 1}</kbd> ${esc(o)}</button>`).join("")}</div>`;
    case "typeWord":
      return `<div class="q-prompt"><div class="q-emo">${esc(c.emo)}</div><div class="q-mean">${esc(c.vi)}</div>
        <div class="hint">${esc(c.pos)} · <span class="letters">${hintLetters(c.word)}</span></div></div>
        ${typeBox()}`;
    case "listen":
      return `<div class="q-prompt"><button class="spk huge" data-act="speak" data-w="${esc(c.word)}">🔊</button>
        <div class="hint">Nghe và gõ lại từ (bấm loa để nghe lại)</div></div>${typeBox()}`;
    case "cloze": {
      const b = blanked(c);
      return `<div class="q-prompt"><div class="q-cloze">${esc(b.before)}<span class="blank">${hintLetters(b.answer)}</span>${esc(b.after)}</div>
        <div class="hint">${esc(c.ex_vi)}</div></div>${typeBox()}`;
    }
  }
  return "";
}
const typeBox = () => `<div class="type-row"><input id="q-input" type="text" autocomplete="off" autocapitalize="off" spellcheck="false" placeholder="Gõ từ tiếng Anh…" />
  <button class="primary" data-act="check">Kiểm tra</button></div>`;

function feedbackHTML(q, res) {
  const c = cardOf(q.w);
  const head = res === 2 ? `<b class="ok-text">✅ Chính xác!</b>` : res === 1 ? `<b class="warn-text">🟡 Gần đúng, chú ý chính tả</b>` : `<b class="bad-text">❌ Chưa đúng</b>`;
  return `<div class="feedback ${res === 2 ? "ok" : res === 1 ? "near" : "bad"}">
    ${head}
    <div class="fb-word">${esc(c.emo)} <b>${esc(c.word)}</b> ${esc(c.ipa)} ${spk(c.word)} – ${esc(c.vi)}</div>
    ${res < 2 && c.tip ? `<div class="fc-tip">💡 ${esc(c.tip)}</div>` : ""}
    ${res < 2 ? `<div class="actions"><button class="primary" data-act="cont">Tiếp tục <small>(Enter)</small></button></div>` : ""}
  </div>`;
}

// Chạy 1 hàng câu hỏi. onAnswer(q, res) chỉ gọi ở lần trả lời đầu của mỗi câu.
function runQuiz(el, queue, { onAnswer, onEnd, retryWrong = true }) {
  let total = queue.length;
  let done = 0;
  let q = null;
  let answered = false;
  let shownAt = 0;
  const show = () => {
    q = queue.shift();
    if (!q) return onEnd();
    answered = false;
    shownAt = Date.now();
    el.innerHTML = `<progress class="wide" max="${total}" value="${done}"></progress>
      <div class="card quiz-card" id="quiz-card">${questionHTML(q)}<div id="fb"></div></div>`;
    if (q.t === "mcMeaning" || q.t === "listen") speak(cardOf(q.w).word);
    $("q-input")?.focus();
  };
  const finish = (res, chosenBtn) => {
    if (answered) return;
    answered = true;
    const c = cardOf(q.w);
    done++;
    if (!q.retry) onAnswer?.(q, res, Date.now() - shownAt);
    if (res < 2 && retryWrong && !q.retry) {
      queue.push({ w: q.w, t: "typeWord", retry: true });
      total++;
    }
    beep(res === 2 ? "ok" : res === 1 ? "tick" : "bad");
    const card = $("quiz-card");
    pulse(card, res === 2 ? "pop" : "shake");
    el.querySelectorAll(".opt").forEach((b) => {
      b.disabled = true;
      if (q.opts?.[+b.dataset.i] === q.ans) b.classList.add("right-opt");
    });
    chosenBtn?.classList.add(res === 2 ? "right-opt" : "wrong-opt");
    const inp = $("q-input");
    if (inp) {
      inp.disabled = true;
      inp.classList.add(res === 2 ? "ok" : "bad");
    }
    $("fb").innerHTML = feedbackHTML(q, res);
    if (q.t !== "mcMeaning" && q.t !== "listen") speak(c.word);
    const mine = q;
    if (res === 2) later(() => q === mine && answered && show(), 900);
  };
  H.opt = (a) => finish(q.opts[+a.dataset.i] === q.ans ? 2 : 0, a);
  H.check = () => {
    const v = $("q-input")?.value.trim();
    if (!v) return $("q-input")?.focus();
    const c = cardOf(q.w);
    const b = q.t === "cloze" ? blanked(c) : null;
    finish(checkTyped(v, [c.word, b?.answer, c.form && q.t === "cloze" ? c.form : null]));
  };
  H.cont = () => show();
  H.speak = (a) => speak(a.dataset.w);
  H.key = (e) => {
    if (!answered && e.key === "Enter" && e.target.id === "q-input") {
      e.preventDefault();
      return H.check();
    }
    if (answered && e.key === "Enter") {
      e.preventDefault();
      return show();
    }
    if (!answered && q?.opts && /^[1-4]$/.test(e.key) && !inField(e)) {
      const btn = el.querySelector(`.opt[data-i="${+e.key - 1}"]`);
      if (btn) H.opt(btn);
    }
  };
  show();
}

/* =========================================================
   Ôn tập theo lịch
   ========================================================= */
async function startReview() {
  const words = dueWords().slice(0, 40);
  if (!words.length) return toast("Chưa có từ nào cần ôn 👍");
  go("review", { stage: "loading", words, right: 0, wrong: [] });
  try {
    await ensureCards(words);
  } catch (err) {
    if (screen.name !== "review") return;
    root().innerHTML = `${backBtn}<div class="card"><div class="notice">${esc(describeError(err))}</div></div>`;
    return;
  }
  if (screen.name !== "review") return;
  screen.stage = "quiz";
  render();
}

function pickType(w) {
  const s = stOf(w) ?? {};
  // từ mới học: trắc nghiệm nhiều hơn; từ đã ôn vài lần: gõ, nghe, điền chỗ trống nhiều hơn
  const pool = (s.r ?? 0) < 2 ? ["mcMeaning", "mcWord", "typeWord", "mcMeaning"] : QTYPES_ALL;
  return shuffle(pool.filter((t) => typeFits(t, w)))[0];
}

function reviewScreen(el) {
  const S = screen;
  if (S.stage === "loading") {
    el.innerHTML = `${backBtn}<div class="card loading"><div class="spinner"></div>Đang chuẩn bị ${S.words.length} từ…</div>`;
    return;
  }
  if (S.stage === "quiz") {
    el.innerHTML = `${backBtn}<div class="stage-title">🔁 Ôn tập <span class="hint">${S.words.length} từ</span></div><div id="stage"></div>`;
    return runQuiz($("stage"), shuffle(S.words).map((w) => ({ w, t: pickType(w) })), {
      onAnswer: (q, res, ms) => {
        const lt = logToday();
        lt.r++;
        if (res === 2) {
          lt.c++;
          S.right++;
          addXP(10);
        } else S.wrong.push(q.w);
        rate(q.w, res === 2 ? (ms < 3500 && q.t.startsWith("mc") ? 2 : ms < 6000 ? 3 : 2) : res);
        saveV();
      },
      onEnd: () => {
        S.stage = "done";
        render();
      },
    });
  }
  if (S.stage === "done") {
    confetti();
    beep("win");
    const more = dueWords().length;
    el.innerHTML = `${backBtn}<div class="card done-card">
      <div class="big-emo">🏆</div><h2>Ôn xong!</h2>
      <p>Đúng <b>${S.right}/${S.words.length}</b> từ ngay lần đầu.</p>
      ${S.wrong.length ? `<p class="hint">Cần chú ý:</p><div class="word-cloud">${S.wrong.map((w) => `<span class="chip bad">${esc(cardOf(w).emo)} ${esc(cardOf(w).word)} – ${esc(cardOf(w).vi)}</span>`).join("")}</div>` : ""}
      <div class="actions center">
        ${more ? `<button class="primary big" data-act="again">🔁 Ôn tiếp (${more})</button>` : ""}
        <button class="big" data-act="home">Về trang chính</button>
      </div></div>`;
    H.again = () => startReview();
  }
}

/* =========================================================
   Bộ từ: chọn bộ, thêm bộ từ riêng (dán danh sách / lấy từ đoạn văn)
   ========================================================= */
// Mỗi dòng: "word", "word - nghĩa", "word: nghĩa", "word (n) /ipa/ nghĩa", "word<Tab>nghĩa"...
export function parseWordList(text) {
  let lines = text.replace(/\r/g, "").split("\n").map((l) => l.trim()).filter(Boolean);
  if (lines.length === 1 && lines[0].includes(",") && !/\t|:|=| [-–—] /.test(lines[0])) lines = lines[0].split(",");
  const out = [];
  const seen = new Set();
  for (let l of lines) {
    l = l.replace(/^(\d+\s*[.)]|[-•*+●▪])\s*/, "").trim();
    const m = l.match(/^(.*?)(\t| [-–—] |\s*[:=]\s)(.*)$/) ?? l.match(/^(.*?)(\t|[:=])(.*)$/);
    let w = m ? m[1] : l;
    let vi = m ? m[3] : "";
    // bỏ loại từ (n), phiên âm /.../ [...] khỏi phần từ; phần thừa sau từ tiếng Anh coi là nghĩa
    const parts = w.match(/^([A-Za-z][A-Za-z'’ .-]*?)\s*((?:\(.*?\)|\/.*?\/|\[.*?\]).*)?$/);
    if (!parts) continue;
    w = parts[1].replace(/[’]/g, "'").replace(/[.\s]+$/, "");
    const extra = (parts[2] ?? "").replace(/\(.*?\)|\/.*?\/|\[.*?\]/g, "").trim();
    vi = (vi || extra).replace(/\(.*?\)|\/.*?\//g, "").replace(/^[\s:=\-–—]+/, "").trim();
    const k = key(w);
    if (!k || k.length > 40 || seen.has(k)) continue;
    seen.add(k);
    out.push({ w: k, vi });
  }
  return out;
}

const EXTRACT_SCHEMA = {
  type: "object",
  properties: {
    items: {
      type: "array",
      items: { type: "object", properties: { word: str, vi: str }, required: ["word", "vi"], additionalProperties: false },
    },
  },
  required: ["items"],
  additionalProperties: false,
};

// Nhóm bộ từ theo nguồn: phần tên trước " · "
function deckGroups(decks) {
  const groups = new Map();
  const act = activeDeck()?.id;
  for (const d of decks) {
    const name = d.title.includes(" · ") ? d.title.slice(0, d.title.indexOf(" · ")) : d.builtin ? "NGSL & NAWL" : "Bộ từ của cậu";
    const g = groups.get(name) ?? { name, decks: [], total: 0, done: 0, open: false };
    g.decks.push(d);
    g.total += d.words.length;
    g.done += deckProgress(d);
    if (d.id === act || name === "Bộ từ của cậu") g.open = true;
    groups.set(name, g);
  }
  return [...groups.values()];
}

function decksScreen(el) {
  const S = screen;
  const decks = allDecks();
  const userDecks = V.decks;
  el.innerHTML = `${backBtn}
    <h2 class="v-h2">📚 Bộ từ</h2>
    <p class="hint">Chọn một bộ để học. Từ trùng giữa các bộ chỉ cần học một lần, tiến độ tính chung.</p>
    ${deckGroups(decks)
      .map(
        (g) => `<details class="deck-group" ${g.open ? "open" : ""}>
          <summary><b>${esc(g.name)}</b> <span class="hint">${g.decks.length} bộ · ${g.done.toLocaleString("vi-VN")}/${g.total.toLocaleString("vi-VN")} từ</span></summary>
          ${g.decks
            .map((d) => {
              const p = deckProgress(d);
              const active = d.id === activeDeck()?.id;
              const sub = d.title.includes(" · ") ? d.title.slice(d.title.indexOf(" · ") + 3) : d.title;
              return `<div class="card deck-row ${active ? "active" : ""}">
                <div class="deck-info"><h3>${esc(sub)}</h3>
                  <progress max="${d.words.length}" value="${p}"></progress> <span class="hint">${p}/${d.words.length} từ</span></div>
                <div class="deck-tools">
                  ${active ? `<span class="chip good">Đang học</span>` : `<button data-act="use" data-id="${esc(d.id)}">Học bộ này</button>`}
                  ${d.builtin ? "" : `<button class="danger" data-act="del" data-id="${esc(d.id)}">Xoá</button>`}
                </div></div>`;
            })
            .join("")}
        </details>`
      )
      .join("")}

    <div class="card add-card">
      <h3>➕ Thêm từ (VD: từ vựng Cambridge IELTS)</h3>
      <div class="seg">
        <button class="${S.mode !== "passage" ? "on" : ""}" data-act="mode" data-m="list">Dán danh sách từ</button>
        <button class="${S.mode === "passage" ? "on" : ""}" data-act="mode" data-m="passage">Lấy từ đoạn văn (Claude lọc)</button>
      </div>
      ${
        S.mode === "passage"
          ? `<p class="hint">Dán đoạn Reading hoặc transcript Listening cậu vừa làm (VD trong sách CAM). Claude sẽ chọn ra những từ đáng học nhất.</p>
             <textarea id="v-passage" rows="8" placeholder="Dán đoạn văn tiếng Anh vào đây…">${esc(S.passage ?? "")}</textarea>
             <div class="actions"><button class="primary" data-act="extract">✨ Claude lọc từ</button><span id="v-ex-status" class="hint"></span></div>
             <div id="v-picked">${S.picked ? pickedHTML(S.picked) : ""}</div>`
          : `<p class="hint">Mỗi dòng một từ. Có thể kèm nghĩa: <code>abandon - từ bỏ</code>, <code>abandon: từ bỏ</code>, <code>abandon (v) /əˈbændən/ từ bỏ</code>, hoặc dán thẳng từ Excel/Quizlet. Không có nghĩa thì Claude sẽ tự soạn.</p>
             <textarea id="v-list" rows="8" placeholder="sustainable - bền vững&#10;deteriorate - xấu đi&#10;urbanisation">${esc(S.list ?? "")}</textarea>
             <div class="hint" id="v-parse-info"></div>`
      }
      ${S.mode === "passage" && !S.picked ? "" : `
      <div class="target-row">
        <label for="v-target">Thêm vào</label>
        <select id="v-target">
          <option value="">Bộ mới…</option>
          ${userDecks.map((d) => `<option value="${esc(d.id)}" ${S.target === d.id ? "selected" : ""}>${esc(d.title)}</option>`).join("")}
        </select>
        <input id="v-title" type="text" placeholder="Tên bộ mới, VD: CAM 18 – Test 1 Reading" value="${esc(S.title ?? "")}" ${S.target ? "hidden" : ""} />
        <button class="primary" data-act="save">Lưu bộ từ</button>
      </div>`}
    </div>`;

  const updateParseInfo = () => {
    const info = $("v-parse-info");
    if (!info) return;
    const items = parseWordList($("v-list").value);
    info.textContent = items.length ? `Nhận được ${items.length} từ: ${items.slice(0, 8).map((x) => x.w).join(", ")}${items.length > 8 ? "…" : ""}` : "";
  };
  updateParseInfo();

  H.use = (a) => {
    V.settings = { ...V.settings, deck: a.dataset.id, t: Date.now() };
    saveV();
    toast("Đã chọn bộ từ ✓");
    go("home");
  };
  H.del = (a) => {
    const d = V.decks.find((x) => x.id === a.dataset.id);
    if (!d || !confirm(`Xoá bộ "${d.title}"? (Tiến độ các từ đã học vẫn được giữ.)`)) return;
    V.decks = V.decks.filter((x) => x.id !== d.id);
    V.deleted = [...(V.deleted ?? []), d.id];
    if (V.settings.deck === d.id) V.settings = { ...V.settings, deck: "ngsl", t: Date.now() };
    saveV();
    render();
  };
  H.mode = (a) => {
    S.mode = a.dataset.m;
    render();
  };
  H.input = (e) => {
    if (e.target.id === "v-list") {
      S.list = e.target.value;
      updateParseInfo();
    }
    if (e.target.id === "v-passage") S.passage = e.target.value;
    if (e.target.id === "v-title") S.title = e.target.value;
  };
  H.change = (e) => {
    if (e.target.id === "v-target") {
      S.target = e.target.value;
      $("v-title").hidden = !!S.target;
    }
    if (e.target.classList.contains("pick")) S.picked[+e.target.dataset.i].on = e.target.checked;
  };
  H.extract = async (a) => {
    const text = $("v-passage").value.trim();
    if (text.length < 40) return $("v-passage").focus();
    a.disabled = true;
    $("v-ex-status").textContent = "Claude đang đọc đoạn văn…";
    try {
      const res = await askClaude({
        model: get(LS.vocabModel, "claude-sonnet-5-5"),
        effort: "low",
        schema: EXTRACT_SCHEMA,
        system: `From an English text (usually an IELTS Reading passage or Listening transcript), pick the words and fixed phrases most worth learning for a Vietnamese learner aiming at IELTS band ${get(LS.band, "7.0")}.
Skip proper names, numbers and very basic words (CEFR A1-A2). Prefer academic words, topic vocabulary and useful collocations.
Give each in dictionary form (lemma; keep phrases as phrases) with a short Vietnamese meaning as used in the text. At most 40 items, most useful first.`,
        user: text.slice(0, 20000),
      });
      S.picked = res.items.map((x) => ({ w: key(x.word), vi: x.vi, on: !isLearned(key(x.word)) }));
      if (!S.title) S.title = "";
      render();
    } catch (err) {
      console.error(err);
      $("v-ex-status").textContent = describeError(err);
      a.disabled = false;
    }
  };
  H.save = () => {
    const items = S.mode === "passage" ? (S.picked ?? []).filter((x) => x.on) : parseWordList($("v-list")?.value ?? "");
    if (!items.length) return toast("Chưa có từ nào để lưu.");
    let deck = V.decks.find((d) => d.id === S.target);
    if (!deck) {
      const title = ($("v-title")?.value ?? "").trim();
      if (!title) return $("v-title").focus();
      deck = { id: uid(), title, words: [], vi: {}, createdAt: now(), updatedAt: now() };
      V.decks.push(deck);
    }
    deck.vi ??= {};
    let added = 0;
    for (const { w, vi } of items) {
      if (!deck.words.includes(w)) {
        deck.words.push(w);
        added++;
      }
      if (vi) deck.vi[w] = vi;
    }
    deck.updatedAt = now();
    V.settings = { ...V.settings, deck: deck.id, t: Date.now() };
    saveV();
    toast(`Đã thêm ${added} từ vào "${deck.title}" và chọn học bộ này ✓`);
    go("decks", { mode: S.mode });
  };
}

const pickedHTML = (picked) => `
  <div class="small-label">Chọn từ muốn học (${picked.length})</div>
  <div class="pick-list">${picked
    .map(
      (x, i) => `<label class="pick-item ${isLearned(x.w) ? "learned" : ""}"><input type="checkbox" class="pick" data-i="${i}" ${x.on ? "checked" : ""}/>
      <b>${esc(x.w)}</b> <span class="hint">${esc(x.vi)}${isLearned(x.w) ? " · đã học" : ""}</span></label>`
    )
    .join("")}</div>`;

/* =========================================================
   Lọc nhanh từ đã biết (để không phải học lại "house", "money"...)
   ========================================================= */
function filterScreen(el) {
  const S = screen;
  S.unk ??= new Set();
  const skip = new Set(S.skipUnk ?? []);
  const words = (activeDeck()?.words ?? []).filter((w) => isNew(w) && !skip.has(w)).slice(0, 40);
  el.innerHTML = `${backBtn}
    <h2 class="v-h2">🧹 Lọc từ đã biết</h2>
    <p class="hint">Bấm vào những từ cậu <b>chưa chắc nghĩa</b> (chuyển màu cam). Các từ còn lại sẽ được đánh dấu "đã biết" và bỏ qua khi học.
    Bộ: <b>${esc(activeDeck()?.title ?? "")}</b></p>
    ${
      words.length
        ? `<div class="filter-grid">${words.map((w) => `<button class="fchip ${S.unk.has(w) ? "unk" : ""}" data-act="tog" data-w="${esc(w)}">${esc(w)}</button>`).join("")}</div>
           <div class="actions">
             <button class="primary" data-act="confirm">Xong, lọc tiếp 40 từ →</button>
             <button data-act="home">Dừng lọc</button>
             <span class="hint">Đã lọc: ${S.count ?? 0} từ đã biết</span>
           </div>`
        : `<p>Hết từ để lọc trong bộ này 🎉</p>`
    }`;
  H.tog = (a) => {
    const w = a.dataset.w;
    S.unk.has(w) ? S.unk.delete(w) : S.unk.add(w);
    a.classList.toggle("unk");
  };
  H.confirm = () => {
    let n = 0;
    for (const w of words)
      if (!S.unk.has(w)) {
        markKnown(w);
        n++;
      }
    // từ chưa biết: giữ nguyên là từ mới, nhưng không hiện lại trong màn lọc này
    S.count = (S.count ?? 0) + n;
    S.skipUnk = [...(S.skipUnk ?? []), ...words.filter((w) => S.unk.has(w))];
    saveV();
    render();
  };
}

/* =========================================================
   Sổ từ: tra lại các từ đã học
   ========================================================= */
function bookScreen(el) {
  const S = screen;
  S.q ??= "";
  S.tab ??= "learning";
  const all = S.tab === "known" ? Object.keys(V.words).filter((k) => V.words[k].k) : learnedWords();
  const list = all
    .filter((k) => !S.q || k.includes(key(S.q)) || (cards[k]?.vi ?? "").toLowerCase().includes(S.q.toLowerCase()))
    .sort((a, b) => (V.words[b].t ?? 0) - (V.words[a].t ?? 0));
  const status = (k) => {
    const s = V.words[k];
    if (s.k) return `<span class="chip soft">đã biết</span>`;
    if ((s.i ?? 0) >= 21) return `<span class="chip good">⭐ nhớ lâu</span>`;
    if ((s.d ?? "") <= today()) return `<span class="chip bad">cần ôn</span>`;
    return `<span class="chip soft">ôn ${new Date(`${s.d}T00:00:00`).toLocaleDateString("vi-VN", { day: "2-digit", month: "2-digit" })}</span>`;
  };
  el.innerHTML = `${backBtn}
    <h2 class="v-h2">📒 Sổ từ</h2>
    <div class="seg">
      <button class="${S.tab === "learning" ? "on" : ""}" data-act="tab" data-t="learning">Đang học (${learnedWords().length})</button>
      <button class="${S.tab === "known" ? "on" : ""}" data-act="tab" data-t="known">Đã biết sẵn (${Object.values(V.words).filter((s) => s.k).length})</button>
    </div>
    <input id="v-search" type="text" placeholder="Tìm từ hoặc nghĩa…" value="${esc(S.q)}" />
    <div class="book-list">
      ${
        list
          .slice(0, 200)
          .map((k) => {
            const c = cards[k];
            return `<div class="card book-item ${S.open === k ? "open" : ""}" data-act="open" data-k="${esc(k)}">
            <div class="book-row"><span>${esc(c?.emo ?? "")} <b>${esc(c?.word ?? k)}</b> <span class="hint">${esc(c?.ipa ?? "")}</span> – ${esc(c?.vi ?? userMeaning(k))}</span>${status(k)}</div>
            ${
              S.open === k
                ? `<div class="book-detail">${c ? `${spk(c.word)} <span class="pos">${esc(c.pos)}</span>${cardBackHTML(c)}` : `<p class="hint">Chưa có thẻ.</p>`}
                  <div class="actions">
                    <button data-act="regen" data-k="${esc(k)}">✨ Soạn lại thẻ</button>
                    <button data-act="reset" data-k="${esc(k)}">↺ Học lại từ đầu</button>
                  </div></div>`
                : ""
            }</div>`;
          })
          .join("") || `<p class="hint">Chưa có từ nào.</p>`
      }
      ${list.length > 200 ? `<p class="hint">Đang hiện 200/${list.length} từ, gõ để tìm thêm.</p>` : ""}
    </div>`;
  H.tab = (a) => {
    S.tab = a.dataset.t;
    S.open = null;
    render();
  };
  H.input = (e) => {
    if (e.target.id !== "v-search") return;
    S.q = e.target.value;
    render();
    const s = $("v-search");
    s.focus();
    s.setSelectionRange(s.value.length, s.value.length);
  };
  H.open = (a, e) => {
    if (e.target.closest("button")) return;
    S.open = S.open === a.dataset.k ? null : a.dataset.k;
    render();
  };
  H.speak = (a) => speak(a.dataset.w);
  H.regen = async (a) => {
    const k = a.dataset.k;
    a.disabled = true;
    a.textContent = "Đang soạn…";
    const old = cards[k];
    delete cards[k];
    try {
      await ensureCards([k]);
    } catch (err) {
      if (old) cards[k] = old;
      toast(describeError(err));
    }
    render();
  };
  H.reset = (a) => {
    resetWord(a.dataset.k);
    saveV();
    toast("Từ này sẽ xuất hiện lại khi học từ mới.");
    render();
  };
}

/* =========================================================
   Trò chơi
   ========================================================= */
// Chọn từ cho game: ưu tiên từ hay quên / mới học, trộn ngẫu nhiên
function gamePool(n, filter = () => true) {
  const learned = learnedWords().filter((k) => cards[k] && filter(k));
  const weak = learned.sort((a, b) => (V.words[b].l ?? 0) - (V.words[a].l ?? 0) || (V.words[a].i ?? 0) - (V.words[b].i ?? 0));
  let pool = shuffle(weak.slice(0, Math.max(n * 3, 30))).slice(0, n);
  if (pool.length < n) pool = [...pool, ...shuffle(Object.keys(cards).filter((k) => !pool.includes(k) && filter(k))).slice(0, n - pool.length)];
  return pool;
}
function saveBest(id, val, lowerIsBetter = false) {
  const b = V.best?.[id];
  const better = b == null || (lowerIsBetter ? val < b : val > b);
  if (better) {
    V.best = { ...(V.best ?? {}), [id]: val };
    saveV();
  }
  return better;
}
const gameEnd = (el, { emo, title, lines, words = [], again }) => {
  el.innerHTML = `${backBtn}<div class="card done-card">
    <div class="big-emo">${emo}</div><h2>${title}</h2>${lines}
    ${words.length ? `<p class="hint">Từ cần nhớ thêm:</p><div class="word-cloud">${words.map((w) => `<span class="chip bad">${esc(cardOf(w).emo)} ${esc(cardOf(w).word)} – ${esc(cardOf(w).vi)}</span>`).join("")}</div>` : ""}
    <div class="actions center"><button class="primary big" data-act="again">Chơi lại</button><button class="big" data-act="home">Về trang chính</button></div></div>`;
  H.again = again;
};

function gameScreen(el) {
  const g = GAMES.find((x) => x.id === screen.g);
  const words = screen.words ?? gamePool(g.id === "rain" ? 30 : g.id === "match" ? 10 : g.id === "sprint" ? 40 : g.id === "memory" ? 8 : 10, g.id === "cloze" ? (k) => !!blanked(cards[k]) : undefined);
  if (words.length < g.min) {
    el.innerHTML = `${backBtn}<div class="card done-card"><div class="big-emo">${g.emo}</div><h2>${g.name}</h2>
      <p>Cần ít nhất ${g.min} từ đã học (đã có thẻ) để chơi. Học thêm vài từ mới trước nhé!</p>
      <div class="actions center"><button class="primary big" data-act="learn">📘 Học từ mới</button></div></div>`;
    H.learn = () => startLearn();
    return;
  }
  ({ memory: gameMemory, rain: gameRain, match: gameMatch, sprint: gameSprint, listen: gameQuiz, cloze: gameQuiz })[g.id](el, words, g);
}

/* ---------- 🧠 Lật thẻ trí nhớ ---------- */
function gameMemory(el, words) {
  const ws = words.slice(0, 8);
  const tiles = shuffle(ws.flatMap((w) => [{ w, side: "en" }, { w, side: "vi" }]));
  let open = [];
  let moves = 0;
  let matched = 0;
  const start = Date.now();
  const missed = new Set();
  el.innerHTML = `${backBtn}
    <div class="game-head"><span class="stage-title">🧠 Lật thẻ trí nhớ</span><span class="chip">Lượt: <b id="mm-moves">0</b></span><span class="chip">⏱ <b id="mm-time">0</b>s</span></div>
    <div class="memory-grid cols-${tiles.length > 12 ? 4 : 4}">
      ${tiles
        .map((t, i) => {
          const c = cardOf(t.w);
          return `<button class="mtile" data-act="flip" data-i="${i}">
            <span class="m-in"><span class="m-front">?</span>
            <span class="m-back ${t.side}">${t.side === "en" ? `<b>${esc(c.word)}</b>` : `<span class="m-emo">${esc(c.emo)}</span><span>${esc(c.vi)}</span>`}</span></span></button>`;
        })
        .join("")}
    </div>`;
  const timer = setInterval(() => ($("mm-time").textContent = Math.round((Date.now() - start) / 1000)), 1000);
  cleanup = () => clearInterval(timer);
  H.flip = (a) => {
    const i = +a.dataset.i;
    if (a.classList.contains("open") || open.length === 2) return;
    a.classList.add("open");
    if (tiles[i].side === "en") speak(cardOf(tiles[i].w).word);
    open.push({ i, a });
    if (open.length < 2) return;
    moves++;
    $("mm-moves").textContent = moves;
    const [x, y] = open;
    if (tiles[x.i].w === tiles[y.i].w) {
      beep("ok");
      [x.a, y.a].forEach((b) => b.classList.add("matched"));
      open = [];
      if (++matched === ws.length) {
        clearInterval(timer);
        const secs = Math.round((Date.now() - start) / 1000);
        const best = saveBest("memory", moves, true);
        addXP(ws.length * 3);
        saveV();
        confetti();
        beep("win");
        later(
          () =>
            gameEnd(el, {
              emo: "🧠",
              title: best ? "Kỷ lục mới!" : "Hoàn thành!",
              lines: `<p><b>${moves}</b> lượt lật · ${secs} giây</p>`,
              words: [...missed],
              again: () => go("game", { g: "memory" }),
            }),
          900
        );
      }
    } else {
      beep("bad");
      if (moves > ws.length) [x, y].forEach((o) => tiles[o.i] && missed.add(tiles[o.i].w));
      setTimeout(() => {
        [x.a, y.a].forEach((b) => b.classList.remove("open"));
        open = [];
      }, 900);
    }
  };
}

/* ---------- 🌧️ Mưa từ ---------- */
function gameRain(el, words) {
  let lives = 3;
  let score = 0;
  let combo = 1;
  let drops = [];
  let order = shuffle(words);
  let spawnAt = 0;
  let last = 0;
  let raf = 0;
  let over = false;
  const missed = new Set();
  el.innerHTML = `${backBtn}
    <div class="game-head"><span class="stage-title">🌧️ Mưa từ</span>
      <span class="chip" id="rn-lives">❤️❤️❤️</span><span class="chip">Điểm: <b id="rn-score">0</b></span><span class="chip" id="rn-combo">x1</span></div>
    <div class="rain-field" id="rn-field"><div class="rain-ground"></div></div>
    <div class="type-row"><input id="rn-input" type="text" autocomplete="off" autocapitalize="off" spellcheck="false" placeholder="Gõ từ tiếng Anh rồi Enter…" /></div>
    <p class="hint">Mỗi giọt là một nghĩa tiếng Việt. Gõ đúng từ tiếng Anh để phá giọt trước khi chạm đất. Đúng liên tiếp để tăng combo.</p>`;
  const field = $("rn-field");
  const input = $("rn-input");
  input.focus();
  const spawn = () => {
    if (!order.length) order = shuffle(words);
    const w = order.pop();
    const c = cardOf(w);
    const d = document.createElement("div");
    d.className = "drop";
    d.innerHTML = `<span class="d-emo">${esc(c.emo)}</span>${esc(c.vi)}`;
    d.style.left = `${4 + Math.random() * 62}%`;
    field.appendChild(d);
    drops.push({ w, el: d, y: -10 });
  };
  const endGame = () => {
    over = true;
    cancelAnimationFrame(raf);
    const best = saveBest("rain", score);
    addXP(Math.round(score / 5));
    saveV();
    if (best && score > 0) confetti();
    beep("win");
    missed.forEach(nudge);
    saveV();
    later(
      () =>
        gameEnd(el, {
          emo: "🌧️",
          title: best && score > 0 ? "Kỷ lục mới!" : "Hết lượt!",
          lines: `<p>Điểm: <b>${score}</b>${V.best?.rain ? ` · Kỷ lục: ${V.best.rain}` : ""}</p>`,
          words: [...missed],
          again: () => go("game", { g: "rain" }),
        }),
      700
    );
  };
  const loop = (ts) => {
    if (over) return;
    if (!vocabVisible() || screen.name !== "game") {
      last = 0; // tạm dừng khi rời tab
      raf = requestAnimationFrame(loop);
      return;
    }
    const dt = last ? Math.min(0.05, (ts - last) / 1000) : 0;
    last = ts;
    const speed = 34 + Math.min(70, score * 0.25); // px/giây
    const gap = Math.max(1300, 3200 - score * 9); // ms giữa 2 giọt
    if (ts >= spawnAt) {
      spawn();
      spawnAt = ts + gap;
    }
    const h = field.clientHeight - 46;
    for (const d of [...drops]) {
      d.y += speed * dt;
      d.el.style.transform = `translateY(${d.y}px)`;
      if (d.y >= h) {
        drops = drops.filter((x) => x !== d);
        d.el.classList.add("miss");
        d.el.innerHTML = `${esc(cardOf(d.w).word)}`;
        setTimeout(() => d.el.remove(), 700);
        missed.add(d.w);
        lives--;
        combo = 1;
        beep("bad");
        pulse(field, "shake");
        $("rn-lives").textContent = "❤️".repeat(Math.max(0, lives)) + "🖤".repeat(3 - Math.max(0, lives));
        $("rn-combo").textContent = "x1";
        if (lives <= 0) return endGame();
      }
    }
    raf = requestAnimationFrame(loop);
  };
  raf = requestAnimationFrame(loop);
  cleanup = () => {
    over = true;
    cancelAnimationFrame(raf);
  };
  H.key = (e) => {
    if (e.target !== input || e.key !== "Enter" || over) return;
    e.preventDefault();
    const v = key(input.value);
    if (!v) return;
    const hit = drops.filter((d) => key(cardOf(d.w).word) === v || key(d.w) === v).sort((a, b) => b.y - a.y)[0];
    if (hit) {
      drops = drops.filter((x) => x !== hit);
      score += 10 * combo;
      combo = Math.min(5, combo + 1);
      hit.el.classList.add("hit");
      hit.el.innerHTML = `+${10 * (combo - 1 || 1)} ${esc(cardOf(hit.w).word)}`;
      setTimeout(() => hit.el.remove(), 500);
      speak(cardOf(hit.w).word);
      beep("ok");
      $("rn-score").textContent = score;
      $("rn-combo").textContent = `x${combo}`;
      pulse($("rn-combo"), "pop");
      input.value = "";
    } else {
      combo = 1;
      $("rn-combo").textContent = "x1";
      beep("bad");
      pulse(input, "shake");
      input.select();
    }
  };
}

/* ---------- 🔗 Nối cặp ---------- */
function runMatch(el, words, onDone) {
  const rounds = [];
  for (let i = 0; i < words.length; i += 5) rounds.push(words.slice(i, i + 5));
  if (rounds.length > 1 && rounds.at(-1).length < 3) rounds[rounds.length - 2].push(...rounds.pop());
  let r = 0;
  let mistakes = 0;
  const start = Date.now();
  const missed = new Set();
  const showRound = () => {
    const ws = rounds[r];
    const left = shuffle(ws);
    const right = shuffle(ws);
    let sel = null;
    let left_n = ws.length;
    el.innerHTML = `<div class="hint">Lượt ${r + 1}/${rounds.length} · bấm một từ rồi bấm nghĩa của nó</div>
      <div class="match-grid">
        <div class="mcol">${left.map((w) => `<button class="mbtn en" data-act="pick" data-side="en" data-w="${esc(w)}">${esc(cardOf(w).word)}</button>`).join("")}</div>
        <div class="mcol">${right.map((w) => `<button class="mbtn vi" data-act="pick" data-side="vi" data-w="${esc(w)}">${esc(cardOf(w).emo)} ${esc(cardOf(w).vi)}</button>`).join("")}</div>
      </div>`;
    H.pick = (a) => {
      if (a.classList.contains("done")) return;
      if (!sel || sel.dataset.side === a.dataset.side) {
        sel?.classList.remove("sel");
        sel = a;
        a.classList.add("sel");
        if (a.dataset.side === "en") speak(cardOf(a.dataset.w).word);
        return;
      }
      if (sel.dataset.w === a.dataset.w) {
        [sel, a].forEach((b) => {
          b.classList.remove("sel");
          b.classList.add("done");
        });
        beep("ok");
        sel = null;
        if (--left_n === 0) {
          r++;
          later(() => (r < rounds.length ? showRound() : onDone({ mistakes, secs: Math.round((Date.now() - start) / 1000), missed })), 450);
        }
      } else {
        mistakes++;
        missed.add(sel.dataset.w);
        beep("bad");
        [sel, a].forEach((b) => pulse(b, "shake"));
        sel.classList.remove("sel");
        sel = null;
      }
    };
  };
  showRound();
}
function gameMatch(el, words) {
  el.innerHTML = `${backBtn}<div class="game-head"><span class="stage-title">🔗 Nối cặp</span></div><div id="stage"></div>`;
  runMatch($("stage"), words.slice(0, 10), ({ mistakes, secs, missed }) => {
    const best = saveBest("match", secs, true);
    addXP(20);
    missed.forEach(nudge);
    saveV();
    confetti();
    beep("win");
    gameEnd(el, {
      emo: "🔗",
      title: best ? "Kỷ lục mới!" : "Hoàn thành!",
      lines: `<p><b>${secs}</b> giây · ${mistakes} lần nối sai</p>`,
      words: [...missed],
      again: () => go("game", { g: "match" }),
    });
  });
}

/* ---------- ⚡ Thử thách 60 giây ---------- */
function gameSprint(el, words) {
  const LIMIT = 60;
  let score = 0;
  let combo = 1;
  let left = LIMIT;
  let order = shuffle(words);
  let q = null;
  let lock = false;
  const wrong = new Set();
  el.innerHTML = `${backBtn}
    <div class="game-head"><span class="stage-title">⚡ 60 giây</span><span class="chip">Điểm: <b id="sp-score">0</b></span><span class="chip" id="sp-combo">x1</span><span class="chip">⏱ <b id="sp-left">${LIMIT}</b></span></div>
    <progress class="wide timer" id="sp-bar" max="${LIMIT}" value="${LIMIT}"></progress>
    <div class="card quiz-card" id="sp-card"></div>`;
  const next = () => {
    if (!order.length) order = shuffle(words);
    const w = order.pop();
    const c = cardOf(w);
    const t = Math.random() < 0.5 ? "mcMeaning" : "mcWord";
    q = { w, t, opts: shuffle(t === "mcMeaning" ? [c.vi, ...distractors(w, "vi")] : [c.word, ...distractors(w, "word")]) };
    q.ans = t === "mcMeaning" ? c.vi : c.word;
    $("sp-card").innerHTML = questionHTML(q).replace(/<button class="spk[^>]*>🔊<\/button>/g, "");
    lock = false;
  };
  const end = () => {
    clearInterval(timer);
    lock = true;
    const best = saveBest("sprint", score);
    addXP(Math.round(score / 5));
    wrong.forEach(nudge);
    saveV();
    if (best && score > 0) confetti();
    beep("win");
    gameEnd(el, {
      emo: "⚡",
      title: best && score > 0 ? "Kỷ lục mới!" : "Hết giờ!",
      lines: `<p>Điểm: <b>${score}</b>${V.best?.sprint ? ` · Kỷ lục: ${V.best.sprint}` : ""}</p>`,
      words: [...wrong],
      again: () => go("game", { g: "sprint" }),
    });
  };
  const timer = setInterval(() => {
    if (!vocabVisible()) return; // tạm dừng khi rời tab
    left--;
    $("sp-left").textContent = left;
    $("sp-bar").value = left;
    if (left <= 10) beep("tick");
    if (left <= 0) end();
  }, 1000);
  cleanup = () => clearInterval(timer);
  const answer = (btn) => {
    if (lock) return;
    lock = true;
    const ok = q.opts[+btn.dataset.i] === q.ans;
    if (ok) {
      score += 10 * combo;
      combo = Math.min(5, combo + 1);
      beep("ok");
      btn.classList.add("right-opt");
    } else {
      combo = 1;
      wrong.add(q.w);
      beep("bad");
      btn.classList.add("wrong-opt");
      $("sp-card").querySelectorAll(".opt").forEach((b) => q.opts[+b.dataset.i] === q.ans && b.classList.add("right-opt"));
    }
    $("sp-score").textContent = score;
    $("sp-combo").textContent = `x${combo}`;
    pulse($("sp-card"), ok ? "pop" : "shake");
    later(() => left > 0 && next(), ok ? 250 : 900);
  };
  H.opt = answer;
  H.key = (e) => {
    if (/^[1-4]$/.test(e.key)) {
      const b = $("sp-card").querySelector(`.opt[data-i="${+e.key - 1}"]`);
      if (b) answer(b);
    }
  };
  next();
}

/* ---------- 🎧 Nghe & gõ, ✏️ Điền chỗ trống ---------- */
function gameQuiz(el, words, g) {
  el.innerHTML = `${backBtn}<div class="game-head"><span class="stage-title">${g.emo} ${g.name}</span></div><div id="stage"></div>`;
  let right = 0;
  const wrong = [];
  runQuiz(
    $("stage"),
    words.slice(0, 10).map((w) => ({ w, t: g.id })),
    {
      retryWrong: false,
      onAnswer: (q, res) => {
        if (res === 2) {
          right++;
          addXP(10);
        } else {
          wrong.push(q.w);
          nudge(q.w);
        }
      },
      onEnd: () => {
        saveV();
        const n = Math.min(10, words.length);
        if (right === n) confetti();
        beep("win");
        gameEnd(el, {
          emo: g.emo,
          title: right === n ? "Tuyệt đối!" : "Hoàn thành!",
          lines: `<p>Đúng <b>${right}/${n}</b></p>`,
          words: wrong,
          again: () => go("game", { g: g.id }),
        });
      },
    }
  );
}

/* =========================================================
   Đồng bộ GitHub: data/vocab.json + data/vocab-cards/<chữ cái>.json
   ========================================================= */
export function mergeV(a, b) {
  const out = EMPTY();
  const del = new Set([...(a.deleted ?? []), ...(b.deleted ?? [])]);
  out.deleted = [...del];
  out.words = { ...(b.words ?? {}) };
  for (const [k, s] of Object.entries(a.words ?? {})) {
    const o = out.words[k];
    if (!o || (s.t ?? 0) >= (o.t ?? 0)) out.words[k] = s;
  }
  const decks = new Map();
  for (const d of [...(b.decks ?? []), ...(a.decks ?? [])]) {
    if (del.has(d.id)) continue;
    const p = decks.get(d.id);
    if (!p) {
      decks.set(d.id, structuredClone(d));
      continue;
    }
    const newer = (d.updatedAt ?? "") > (p.updatedAt ?? "");
    p.words = [...new Set([...p.words, ...d.words])];
    p.vi = newer ? { ...p.vi, ...d.vi } : { ...d.vi, ...p.vi };
    if (newer) p.title = d.title;
    p.updatedAt = [p.updatedAt, d.updatedAt].sort().at(-1);
  }
  out.decks = [...decks.values()].sort((x, y) => (x.createdAt ?? "").localeCompare(y.createdAt ?? ""));
  for (const src of [b.log ?? {}, a.log ?? {}])
    for (const [day, v] of Object.entries(src)) {
      const o = (out.log[day] ??= { n: 0, r: 0, c: 0, x: 0 });
      for (const f of ["n", "r", "c", "x"]) o[f] = Math.max(o[f] ?? 0, v[f] ?? 0);
    }
  out.settings = (a.settings?.t ?? 0) >= (b.settings?.t ?? 0) ? { ...EMPTY().settings, ...a.settings } : { ...EMPTY().settings, ...b.settings };
  out.best = { ...(b.best ?? {}) };
  for (const [k, v] of Object.entries(a.best ?? {})) {
    const lower = k === "memory" || k === "match";
    if (out.best[k] == null || (lower ? v < out.best[k] : v > out.best[k])) out.best[k] = v;
  }
  return out;
}
function mergeCards(remote) {
  let changed = false;
  for (const [k, c] of Object.entries(remote ?? {}))
    if (!cards[k] || (c.t ?? 0) > (cards[k].t ?? 0)) {
      cards[k] = c;
      changed = true;
    }
  return changed;
}
const shardObj = (s) => Object.fromEntries(Object.entries(cards).filter(([k]) => shard(k) === s));

// Kéo tiến độ trên GitHub về, gộp, rồi đẩy bản đã gộp lên
async function ghPutVocab(cfg) {
  const p = cfg.at("vocab.json");
  for (let attempt = 0; ; attempt++) {
    const remote = await ghGet(cfg, p);
    if (remote?.json) {
      V = mergeV(V, remote.json);
      dropLibraryDupes();
      saveV(false);
    }
    const res = await ghPut(cfg, p, V, remote?.sha, `vocab sync ${now()}`);
    if (!res.conflict) return;
    if (attempt >= 2) throw new Error("GitHub đang bận, thử lại sau nhé.");
  }
}

let vTimer = null;
let vRunning = false;
let vAgain = false;
function scheduleVocabSync() {
  clearTimeout(vTimer);
  vTimer = setTimeout(() => syncVocab(false), 2500);
}
export async function syncVocab(manual) {
  await ready;
  const cfg = ghConfig();
  if (!cfg) return;
  if (vRunning) {
    vAgain = true;
    return;
  }
  vRunning = true;
  syncStatus("Đang đồng bộ…");
  try {
    let pulled = false;
    // 1. tiến độ
    await ghPutVocab(cfg);
    // 2. thư viện bộ từ (chỉ tải khi file thay đổi)
    const files = await ghList(cfg, cfg.dir);
    const lib = files.find((f) => f.name === "vocab-library.json");
    if (lib && lib.sha !== librarySha) {
      const r = await ghGet(cfg, cfg.at("vocab-library.json"));
      if (r?.json?.decks) {
        library = r.json;
        librarySha = r.sha;
        await idb.set("library", library);
        await idb.set("librarySha", librarySha);
        pulled = true;
      }
    }
    if (dropLibraryDupes()) {
      saveV(false);
      await ghPutVocab(cfg);
    }
    // 3. thẻ từ: chỉ tải các file đã đổi, chỉ đẩy các file có thẻ mới
    const dir = cfg.at("vocab-cards");
    const listing = await ghList(cfg, dir);
    const remoteSha = {};
    for (const f of listing) {
      const s = f.name.replace(/\.json$/, "");
      remoteSha[s] = f.sha;
      if (cardShas[s] === f.sha) continue;
      const r = await ghGet(cfg, `${dir}/${f.name}`);
      if (mergeCards(r?.json)) pulled = true;
      cardShas[s] = r?.sha;
      // máy này có thẻ mà bản trên GitHub chưa có (hoặc cũ hơn) → cần đẩy lên
      const local = shardObj(s);
      if (Object.keys(local).some((k) => !r?.json?.[k] || (local[k].t ?? 0) > (r.json[k].t ?? 0))) dirty.add(s);
    }
    for (const s of [...dirty]) {
      for (let attempt = 0; ; attempt++) {
        const res = await ghPut(cfg, `${dir}/${s}.json`, shardObj(s), remoteSha[s], `vocab cards ${s}`);
        if (!res.conflict) {
          cardShas[s] = res.sha;
          dirty.delete(s);
          break;
        }
        if (attempt >= 2) throw new Error("GitHub đang bận, thử lại sau nhé.");
        const r = await ghGet(cfg, `${dir}/${s}.json`);
        mergeCards(r?.json);
        remoteSha[s] = r?.sha;
      }
    }
    saveCards();
    syncStatus(`Đã lưu lên GitHub · ${new Date().toLocaleTimeString("vi-VN")}`);
    if (vocabVisible() && (screen.name === "home" || (pulled && (screen.name === "book" || screen.name === "decks")))) render();
  } catch (err) {
    console.error(err);
    syncStatus("⚠ Chưa đồng bộ được từ vựng");
    if (manual) toast(err.message);
  } finally {
    vRunning = false;
    if (vAgain) {
      vAgain = false;
      scheduleVocabSync();
    }
  }
}
