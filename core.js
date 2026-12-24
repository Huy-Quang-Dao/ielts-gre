import Anthropic from "./vendor/anthropic-sdk-1.23.0.js"; // SDK chính thức, lưu sẵn trong repo (không tải từ CDN)

/* ================= Lưu trữ trên trình duyệt ================= */
export const LS = {
  apiKey: "ielts.apiKey",
  model: "ielts.model",
  vocabModel: "ielts.vocabModel",
  band: "ielts.targetBand",
  data: "ielts.data",
  current: "ielts.currentLesson",
  tab: "ielts.tab",
  ghRepo: "ielts.ghRepo",
  ghPath: "ielts.ghPath",
  ghToken: "ielts.ghToken",
  vocab: "ielts.vocab",
  vocabDirty: "ielts.vocabDirty",
  vocabSound: "ielts.vocabSound",
};
export const get = (k, d = "") => localStorage.getItem(k) ?? d;
export const set = (k, v) => localStorage.setItem(k, v);

export const now = () => new Date().toISOString();
export const uid = () => crypto.randomUUID();
export const $ = (id) => document.getElementById(id);
export const esc = (s = "") =>
  String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

// Ngày theo giờ máy, dạng YYYY-MM-DD (so sánh chuỗi được)
export const dayKey = (d = new Date()) => new Date(d).toLocaleDateString("sv-SE");
export const addDays = (day, n) => {
  const d = new Date(`${day}T00:00:00`);
  d.setDate(d.getDate() + n);
  return dayKey(d);
};

/* ================= Claude ================= */
// Server-side refusal fallback: có cho Opus 5.5 và Sonnet 5.5, không có cho Haiku 5.5.
const SUPPORTS_FALLBACK = new Set(["claude-opus-5-5", "claude-sonnet-5-5"]);

// Gọi Claude và nhận về JSON đúng theo schema
export async function askClaude({ model, system, user, schema, effort = "medium", maxTokens = 16000 }) {
  const apiKey = get(LS.apiKey);
  if (!apiKey) throw new Error("Chưa có API key. Vào tab Cài đặt để nhập.");
  const client = new Anthropic({ apiKey, dangerouslyAllowBrowser: true });
  const params = {
    model,
    max_tokens: maxTokens,
    system,
    output_config: { effort, format: { type: "json_schema", schema } },
    messages: [{ role: "user", content: user }],
  };
  const res = SUPPORTS_FALLBACK.has(model)
    ? await client.beta.messages.create({ ...params, betas: ["server-side-fallback-2026-07-01"], fallbacks: "default" })
    : await client.messages.create(params);

  if (res.stop_reason === "refusal") throw new Error("Claude từ chối xử lý yêu cầu này. Thử lại với nội dung khác nhé.");
  if (res.stop_reason === "max_tokens") throw new Error("Phản hồi bị cắt giữa chừng. Thử lại nhé.");
  return JSON.parse(res.content.filter((b) => b.type === "text").map((b) => b.text).join(""));
}

export function describeError(err) {
  if (err instanceof Anthropic.AuthenticationError) return "API key không hợp lệ. Kiểm tra lại trong Cài đặt.";
  if (err instanceof Anthropic.PermissionDeniedError) return "Key không có quyền dùng model này.";
  if (err instanceof Anthropic.RateLimitError) return "Gọi quá nhanh hoặc hết hạn mức. Đợi chút rồi thử lại.";
  if (err instanceof Anthropic.APIConnectionError) return "Không kết nối được tới Anthropic. Kiểm tra mạng.";
  if (err instanceof Anthropic.APIError) return `Lỗi API (${err.status ?? "?"}): ${err.message}`;
  return err.message || String(err);
}

/* ================= GitHub (repo dữ liệu private) ================= */
const b64encode = (str) => {
  const bytes = new TextEncoder().encode(str);
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
};
const b64decode = (b64) => new TextDecoder().decode(Uint8Array.from(atob(b64.replace(/\n/g, "")), (c) => c.charCodeAt(0)));

export function ghConfig() {
  const repo = get(LS.ghRepo);
  const token = get(LS.ghToken);
  const path = get(LS.ghPath, "data/ielts.json");
  if (!repo || !token) return null;
  const dir = path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "";
  return { repo, token, path, dir, at: (name) => (dir ? `${dir}/${name}` : name) };
}
const ghUrl = (cfg, p) =>
  `https://api.github.com/repos/${cfg.repo}/contents/${p.split("/").filter(Boolean).map(encodeURIComponent).join("/")}`;
const ghHeaders = (cfg, accept = "application/vnd.github+json") => ({ Authorization: `Bearer ${cfg.token}`, Accept: accept });
const ghFail = async (r) => {
  const body = await r.json().catch(() => ({}));
  return new Error(`GitHub ${r.status}: ${body.message ?? r.statusText}`);
};

// Đọc 1 file JSON. Trả về null nếu chưa có; { sha, json } nếu có.
export async function ghGet(cfg, p) {
  const r = await fetch(ghUrl(cfg, p), { headers: ghHeaders(cfg), cache: "no-store" });
  if (r.status === 404) return null;
  if (!r.ok) throw await ghFail(r);
  const f = await r.json();
  let text = "";
  if (f.encoding === "base64" && f.content) text = b64decode(f.content);
  else if (f.size > 0) {
    // file > 1 MB: GitHub không gửi nội dung kèm, phải lấy bản raw
    const raw = await fetch(ghUrl(cfg, p), { headers: ghHeaders(cfg, "application/vnd.github.raw+json"), cache: "no-store" });
    if (!raw.ok) throw await ghFail(raw);
    text = await raw.text();
  }
  return { sha: f.sha, json: text ? JSON.parse(text) : null };
}

// Ghi 1 file JSON. Trả về { sha } hoặc { conflict: true } nếu máy khác vừa ghi.
export async function ghPut(cfg, p, obj, sha, message) {
  const r = await fetch(ghUrl(cfg, p), {
    method: "PUT",
    headers: ghHeaders(cfg),
    body: JSON.stringify({ message, content: b64encode(JSON.stringify(obj)), sha }),
  });
  if (r.status === 409 || r.status === 422) return { conflict: true };
  if (!r.ok) throw await ghFail(r);
  return { sha: (await r.json()).content.sha };
}

// Liệt kê file trong 1 thư mục: [{ name, sha }]
export async function ghList(cfg, p) {
  const r = await fetch(ghUrl(cfg, p), { headers: ghHeaders(cfg), cache: "no-store" });
  if (r.status === 404) return [];
  if (!r.ok) throw await ghFail(r);
  const list = await r.json();
  return Array.isArray(list) ? list.filter((f) => f.type === "file").map((f) => ({ name: f.name, sha: f.sha })) : [];
}

export function syncStatus(msg) {
  $("sync-status").textContent = msg;
}
