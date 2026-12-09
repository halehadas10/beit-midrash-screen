import { ADMIN_HTML } from "./admin.js";
import { DISPLAY_HTML } from "./display.js";

const CHUNK = 8 * 1024 * 1024;
const MAX_TOTAL = 200 * 1024 * 1024;
const enc = new TextEncoder();
const J = (o, s = 200) => new Response(JSON.stringify(o), { status: s, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" } });

async function hmac(secret, msg) {
  const k = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const s = await crypto.subtle.sign("HMAC", k, enc.encode(msg));
  return [...new Uint8Array(s)].map(b => b.toString(16).padStart(2, "0")).join("");
}
function eq(a, b) { if (a.length !== b.length) return false; let r = 0; for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i); return r === 0; }
async function authed(req, env) {
  const t = (req.headers.get("authorization") || "").replace(/^Bearer /, "");
  if (!t || !env.ADMIN_PASSWORD) return false;
  return eq(t, await hmac(env.ADMIN_PASSWORD, "bms-admin-v1"));
}
async function getCfg(env) {
  const c = await env.SCREEN.get("config", "json");
  return c || { v: 1, items: [], music: [], ticker: "", slideSeconds: 10 };
}
async function putCfg(env, c) { c.v = Date.now(); await env.SCREEN.put("config", JSON.stringify(c)); return c; }
function todayIL() { return new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Jerusalem" }).format(new Date()); }
function activeNow(it) {
  if (it.enabled === false) return false;
  const t = todayIL();
  if (it.from && t < it.from) return false;
  if (it.until && t > it.until) return false;
  return true;
}
function publicCfg(c) {
  return { v: c.v, ticker: c.ticker || "", slideSeconds: c.slideSeconds || 10, musicVolume: c.musicVolume ?? 0.4,
    items: c.items.filter(activeNow), music: (c.music || []).filter(m => m.enabled !== false) };
}
const rid = () => crypto.randomUUID().replace(/-/g, "").slice(0, 12);

async function serveMedia(req, env, id) {
  const c = await getCfg(env);
  const m = c.items.find(i => i.id === id) || (c.music || []).find(i => i.id === id);
  if (!m) return new Response("not found", { status: 404 });
  const size = m.size;
  const h = { "content-type": m.mime || "application/octet-stream", "accept-ranges": "bytes", "cache-control": "public, max-age=31536000, immutable" };
  let start = 0, end = size - 1, status = 200;
  const r = req.headers.get("range");
  if (r) {
    const mm = /bytes=(\d*)-(\d*)/.exec(r);
    if (mm) {
      if (mm[1] !== "") { start = +mm[1]; if (mm[2] !== "") end = Math.min(+mm[2], size - 1); }
      else if (mm[2] !== "") { start = Math.max(0, size - +mm[2]); }
      if (start > end || start >= size) return new Response("bad range", { status: 416, headers: { "content-range": `bytes */${size}` } });
      status = 206; h["content-range"] = `bytes ${start}-${end}/${size}`;
    }
  }
  h["content-length"] = String(end - start + 1);
  if (req.method === "HEAD") return new Response(null, { status, headers: h });
  const first = Math.floor(start / CHUNK), last = Math.floor(end / CHUNK);
  const { readable, writable } = new TransformStream();
  (async () => {
    const w = writable.getWriter();
    try {
      for (let n = first; n <= last; n++) {
        const buf = await env.SCREEN.get(`m:${id}:${n}`, "arrayBuffer");
        if (!buf) throw new Error("missing chunk");
        const cs = n * CHUNK;
        const a = Math.max(start, cs) - cs, b = Math.min(end, cs + buf.byteLength - 1) - cs;
        await w.write(new Uint8Array(buf, a, b - a + 1));
      }
      await w.close();
    } catch (e) { try { await w.abort(e); } catch (_) {} }
  })();
  return new Response(readable, { status, headers: h });
}
async function delMedia(env, m) {
  const n = Math.ceil((m.size || 0) / CHUNK);
  for (let i = 0; i < n; i++) await env.SCREEN.delete(`m:${m.id}:${i}`);
}

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    const p = url.pathname;
    try {
      if (p === "/" || p === "/display") return new Response(DISPLAY_HTML, { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } });
      if (p === "/admin") return new Response(ADMIN_HTML, { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } });
      if (p === "/api/playlist") { const c = await getCfg(env); return new Response(JSON.stringify(publicCfg(c)), { headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", "access-control-allow-origin": "*" } }); }
      if (p === "/api/version") { const c = await getCfg(env); return J({ v: c.v, today: todayIL() }); }
      if (p.startsWith("/media/")) return serveMedia(req, env, p.slice(7));
      if (p === "/api/login" && req.method === "POST") {
        const b = await req.json().catch(() => ({}));
        if (env.ADMIN_PASSWORD && typeof b.password === "string" && eq(b.password, env.ADMIN_PASSWORD)) return J({ token: await hmac(env.ADMIN_PASSWORD, "bms-admin-v1") });
        await new Promise(r => setTimeout(r, 800));
        return J({ error: "bad password" }, 401);
      }
      if (p.startsWith("/api/admin/")) {
        if (!(await authed(req, env))) return J({ error: "unauthorized" }, 401);
        const c = await getCfg(env);
        if (p === "/api/admin/config" && req.method === "GET") return J(c);
        if (p === "/api/admin/config" && req.method === "PUT") {
          const b = await req.json();
          // only settings and ordering/flags; media entries are managed via upload/delete
          const byId = new Map([...c.items, ...(c.music || [])].map(i => [i.id, i]));
          const clean = (arr) => (arr || []).filter(i => byId.has(i.id)).map(i => ({ ...byId.get(i.id), name: String(i.name ?? byId.get(i.id).name).slice(0, 120), enabled: i.enabled !== false,
            duration: Math.min(600, Math.max(2, +i.duration || 10)), sound: !!i.sound, from: i.from || "", until: i.until || "", fit: i.fit === "cover" ? "cover" : "contain",
            ...(byId.get(i.id).type === "text" ? { text: String(i.text || "").slice(0, 2000), bg: i.bg || "#14213d", fg: i.fg || "#ffffff" } : {}) }));
          c.items = clean(b.items);
          c.music = clean(b.music);
          c.ticker = String(b.ticker || "").slice(0, 300);
          c.slideSeconds = Math.min(120, Math.max(3, +b.slideSeconds || 10));
          c.musicVolume = Math.min(1, Math.max(0, isFinite(+b.musicVolume) ? +b.musicVolume : 0.4));
          return J(await putCfg(env, c));
        }
        if (p === "/api/admin/text" && req.method === "POST") {
          const b = await req.json();
          c.items.push({ id: rid(), type: "text", name: String(b.name || "הודעה").slice(0, 120), text: String(b.text || "").slice(0, 2000), bg: b.bg || "#14213d", fg: b.fg || "#ffffff", duration: +b.duration || 12, enabled: true, size: 0 });
          return J(await putCfg(env, c));
        }
        if (p === "/api/admin/upload-start" && req.method === "POST") {
          const b = await req.json();
          const kind = b.kind === "music" ? "music" : (String(b.mime).startsWith("video/") ? "video" : "image");
          const total = [...c.items, ...(c.music || [])].reduce((s, i) => s + (i.size || 0), 0);
          if (total + b.size > MAX_TOTAL) return J({ error: "אין מקום בשרת (מקסימום 200MB). מחק קבצים ישנים." }, 413);
          if (b.size > 120 * 1024 * 1024) return J({ error: "קובץ גדול מדי (מקסימום 120MB)" }, 413);
          return J({ id: rid(), chunk: CHUNK, kind });
        }
        if (p === "/api/admin/upload-part" && req.method === "PUT") {
          const id = url.searchParams.get("id"), n = +url.searchParams.get("n");
          if (!/^[a-z0-9]{12}$/.test(id) || !(n >= 0)) return J({ error: "bad" }, 400);
          const buf = await req.arrayBuffer();
          if (buf.byteLength > CHUNK) return J({ error: "chunk too large" }, 413);
          await env.SCREEN.put(`m:${id}:${n}`, buf);
          return J({ ok: true });
        }
        if (p === "/api/admin/upload-finish" && req.method === "POST") {
          const b = await req.json();
          if (!/^[a-z0-9]{12}$/.test(b.id)) return J({ error: "bad" }, 400);
          const n = Math.ceil(b.size / CHUNK);
          for (let i = 0; i < n; i++) { const e = await env.SCREEN.get(`m:${b.id}:${i}`, "arrayBuffer"); if (!e) return J({ error: "missing part " + i }, 400); }
          const it = { id: b.id, type: b.kind, name: String(b.name || "קובץ").slice(0, 120), mime: b.mime, size: b.size, duration: b.kind === "image" ? (c.slideSeconds || 10) : 10, enabled: true, sound: false, fit: "contain" };
          if (b.kind === "music") (c.music = c.music || []).push(it); else c.items.push(it);
          return J(await putCfg(env, c));
        }
        if (p === "/api/admin/delete-all" && req.method === "POST") {
          const all = c.items; c.items = [];
          await putCfg(env, c);
          for (const m of all) { try { await delMedia(env, m); } catch (_) {} }
          return J(c);
        }
        if (p === "/api/admin/delete" && req.method === "POST") {
          const b = await req.json();
          const m = c.items.find(i => i.id === b.id) || (c.music || []).find(i => i.id === b.id);
          if (!m) return J({ error: "not found" }, 404);
          c.items = c.items.filter(i => i.id !== b.id); c.music = (c.music || []).filter(i => i.id !== b.id);
          await putCfg(env, c); await delMedia(env, m);
          return J(c);
        }
        return J({ error: "not found" }, 404);
      }
      if (p === "/app.apk") {
        const buf = await env.SCREEN.get("app:apk", "arrayBuffer");
        if (!buf) return new Response("no apk", { status: 404 });
        return new Response(buf, { headers: { "content-type": "application/vnd.android.package-archive", "content-length": String(buf.byteLength), "cache-control": "no-store", "content-disposition": "attachment; filename=BeitMidrashScreen.apk" } });
      }
      if (p === "/api/app-version") {
        const v = await env.SCREEN.get("app:version", "json");
        if (!v) return J({ error: "no version" }, 404);
        return new Response(JSON.stringify(v), { headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" } });
      }
      return new Response("not found", { status: 404 });
    } catch (e) { return J({ error: String(e && e.message || e) }, 500); }
  },
};
