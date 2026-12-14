import { DurableObject } from "cloudflare:workers";
import PAGE from "../public/index.html";
import HOME from "../public/home.html";

// Expanse: a team whiteboard on Cloudflare.
//
//  /                         board list (home)
//  /b/<id>                   a board
//  /api/me                   who is signed in (from Cloudflare Access)
//  /api/boards               list, create
//  /api/boards/<id>          rename (PATCH), move to trash (DELETE)
//  /api/boards/<id>/restore  bring back from trash (POST)
//  /api/board/<id>/ws        live connection to one board
//  /api/board/<id>/assets    image upload (POST) and download (GET .../<hash>)
//  /api/board/<id>/history   restore the board to an earlier time (POST)
//
// Each board is one SQLite-backed Durable Object (Board). A single Directory
// object keeps the list of boards that the home page shows.

const ID = /^[A-Za-z0-9_-]{1,40}$/;
const HASH = /^[a-f0-9]{64}$/;
const TYPES = new Set(["sticky", "text", "shape", "frame", "pen", "line", "image", "comment"]);
const COLORS = ["#ff2e7e", "#1f6bff", "#ff8a00", "#7a5cff", "#00a37a", "#e5484d", "#0092b8", "#b8860b"];
const IMAGE_TYPES = new Set(["image/png", "image/jpeg", "image/webp", "image/gif"]);
const MAX_ITEMS = 5000;
const MAX_ITEM_BYTES = 200_000;
const MAX_ASSET_BYTES = 1_900_000; // a stored value may be at most 2 MiB
const HISTORY_DAYS = 30;

const json = (o) => JSON.stringify(o);
const randomId = () => {
  const a = "abcdefghjkmnpqrstuvwxyz23456789";
  const b = crypto.getRandomValues(new Uint8Array(10));
  return Array.from(b, (n) => a[n % a.length]).join("");
};
const reply = (body, status = 200, headers = {}) =>
  new Response(typeof body === "string" ? body : json(body), {
    status,
    headers: { "content-type": typeof body === "string" ? "text/plain; charset=utf-8" : "application/json", ...headers },
  });
const html = (body) =>
  new Response(body, {
    headers: {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-cache",
      "x-content-type-options": "nosniff",
      "referrer-policy": "same-origin",
      "x-frame-options": "DENY",
    },
  });

function mergeComment(old, inc) {
  if (!old || old.type !== "comment") return inc;
  const list = (x) => (Array.isArray(x && x.msgs) ? x.msgs : []).filter((m) => m && typeof m.id === "string");
  const by = new Map(list(old).map((m) => [m.id, m]));
  for (const m of list(inc)) { const o = by.get(m.id); by.set(m.id, o && o.del ? o : m); }
  const msgs = [...by.values()].sort((a, b) => (+a.at || 0) - (+b.at || 0)).slice(-100);
  return { ...inc, msgs };
}

/* ---------------- facilitation: votes and timer ---------------- */
const VOTABLE = new Set(["sticky", "shape", "text", "image"]);
const bound = (v, a, b) => Math.max(a, Math.min(b, v));
// what everyone may see of a vote; ballots stay private until the vote ends
function votePublic(v, ballots) {
  if (!v) return null;
  const lists = Object.values(ballots || {});
  return {
    id: v.id, by: v.by, scope: v.scope, per: v.per, multi: v.multi, open: v.open,
    startedAt: v.startedAt, endedAt: v.endedAt || null, endedBy: v.endedBy || null,
    voters: lists.filter((l) => l.length).length, cast: lists.reduce((n, l) => n + l.length, 0),
    results: v.open ? null : v.results,
  };
}

function validItem(i) {
  return (
    i && typeof i === "object" && !Array.isArray(i) &&
    typeof i.id === "string" && ID.test(i.id) && TYPES.has(i.type) &&
    json(i).length <= MAX_ITEM_BYTES
  );
}

/* ---------------- Cloudflare Access ---------------- */
// With ACCESS_TEAM_DOMAIN and ACCESS_AUD set, every request must carry a valid
// Access token (a second lock behind Access itself), and the signed-in email
// is taken from it. Without them the app is open and the email header is
// display-only.

let jwks = null, jwksAt = 0;
const b64u = (s) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((s.length + 3) % 4)), (c) => c.charCodeAt(0));

async function identify(request, env) {
  const team = (env.ACCESS_TEAM_DOMAIN || "").trim().replace(/^https?:\/\//, "").replace(/\/.*$/, "");
  const aud = (env.ACCESS_AUD || "").trim();
  if (!team || !aud) {
    return { ok: true, enforced: false, email: request.headers.get("cf-access-authenticated-user-email") || null };
  }
  const cookie = request.headers.get("cookie") || "";
  const token = request.headers.get("cf-access-jwt-assertion") || (cookie.match(/(?:^|;\s*)CF_Authorization=([^;]+)/) || [])[1];
  if (!token) return { ok: false };
  try {
    const [h, p, s] = token.split(".");
    const header = JSON.parse(new TextDecoder().decode(b64u(h)));
    const claims = JSON.parse(new TextDecoder().decode(b64u(p)));
    if (!jwks || Date.now() - jwksAt > 3_600_000 || !jwks.find((k) => k.kid === header.kid)) {
      const r = await fetch(`https://${team}/cdn-cgi/access/certs`);
      jwks = (await r.json()).keys || [];
      jwksAt = Date.now();
    }
    const jwk = jwks.find((k) => k.kid === header.kid);
    if (!jwk || header.alg !== "RS256") return { ok: false };
    const key = await crypto.subtle.importKey("jwk", jwk, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["verify"]);
    const good = await crypto.subtle.verify("RSASSA-PKCS1-v1_5", key, b64u(s), new TextEncoder().encode(`${h}.${p}`));
    const auds = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
    const now = Date.now() / 1000;
    if (!good || !auds.includes(aud) || !(claims.exp > now) || claims.iss !== `https://${team}`) return { ok: false };
    return { ok: true, enforced: true, email: claims.email || null };
  } catch {
    return { ok: false };
  }
}

/* ---------------- one board ---------------- */

function preview(items) {
  const vis = [...items.values()].filter((i) => i.type !== "line" && i.type !== "comment" && [i.x, i.y, i.w, i.h].every(Number.isFinite));
  if (!vis.length) return null;
  let x1 = Infinity, y1 = Infinity, x2 = -Infinity, y2 = -Infinity;
  for (const i of vis) { x1 = Math.min(x1, i.x); y1 = Math.min(y1, i.y); x2 = Math.max(x2, i.x + i.w); y2 = Math.max(y2, i.y + i.h); }
  const s = 1000 / Math.max(x2 - x1, y2 - y1, 1);
  const kind = { frame: 0, sticky: 1, shape: 2, text: 3, image: 4, pen: 5 };
  return {
    w: Math.round((x2 - x1) * s), h: Math.round((y2 - y1) * s),
    r: vis
      .sort((a, b) => (a.type === "frame" ? -1 : 0) - (b.type === "frame" ? -1 : 0) || (a.z || 0) - (b.z || 0))
      .slice(0, 160)
      .map((i) => [Math.round((i.x - x1) * s), Math.round((i.y - y1) * s), Math.max(2, Math.round(i.w * s)), Math.max(2, Math.round(i.h * s)), kind[i.type] ?? 2, typeof i.color === "string" ? i.color : null]),
  };
}

const pub = ({ vk, ...rest }) => rest; // the voter key is never sent to anyone else

export class Board extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.items = null; // Map<id, item>, loaded lazily (memory is dropped on hibernation)
    this.title = null;
    // Heartbeats are answered without waking the object.
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('{"t":"ping"}', '{"t":"pong"}'));
  }

  async load() {
    if (this.items) return;
    const items = new Map();
    const rows = await this.ctx.storage.list({ prefix: "i:" });
    for (const [k, v] of rows) items.set(k.slice(2), v);
    this.title = (await this.ctx.storage.get("title")) ?? "Untitled board";
    this.items = items;
  }

  async name(id) {
    if (id && ID.test(id)) {
      if (this.boardId !== id) { this.boardId = id; await this.ctx.storage.put("name", id); }
      return id;
    }
    return this.boardId || (this.boardId = await this.ctx.storage.get("name"));
  }

  open() {
    return this.ctx.getWebSockets().filter((w) => w.readyState === 1);
  }

  peers(except) {
    const out = [];
    for (const ws of this.ctx.getWebSockets()) {
      if (ws === except || ws.readyState !== 1) continue;
      const a = ws.deserializeAttachment();
      if (a) out.push(pub(a));
    }
    return out;
  }

  broadcast(msg, except) {
    const s = json(msg);
    for (const ws of this.ctx.getWebSockets()) {
      if (ws === except) continue;
      try { ws.send(s); } catch {}
    }
  }

  // Tell the directory about this board, at most once every couple of seconds.
  async touch(edit) {
    if (edit) await this.ctx.storage.put("edited", { at: Date.now(), by: edit.by || null });
    if (!(await this.ctx.storage.getAlarm())) await this.ctx.storage.setAlarm(Date.now() + 2000);
  }

  async alarm() {
    const id = await this.name();
    if (!id) return;
    await this.load();
    const edited = (await this.ctx.storage.get("edited")) || {};
    const here = new Set(this.peers().map((p) => p.email || p.id)).size;
    const dir = this.env.DIRECTORY.get(this.env.DIRECTORY.idFromName("main"));
    await dir.report({ id, title: this.title, items: this.items.size, here, preview: preview(this.items), updatedAt: edited.at || null, updatedBy: edited.by || null });
  }

  async fetch(request) {
    if (request.headers.get("Upgrade") !== "websocket") return reply("Expected a WebSocket", 426);
    await this.name(request.headers.get("x-board-id"));
    await this.load();
    const email = request.headers.get("x-user-email") || null;
    const others = this.peers();
    const used = new Set(others.map((p) => p.color));
    const color = COLORS.find((c) => !used.has(c)) ?? COLORS[others.length % COLORS.length];
    // One vote budget per person: their Access email, or else a key their browser keeps.
    const vk = email || (new URL(request.url).searchParams.get("vk") || "").replace(/[^\w-]/g, "").slice(0, 40) || randomId();
    const me = { id: randomId(), color, email, p: {}, vk };

    const [client, server] = Object.values(new WebSocketPair());
    this.ctx.acceptWebSocket(server);
    server.serializeAttachment(me);
    const { vote, ballots } = await this.voteState();
    server.send(json({
      t: "init", you: pub(me), title: this.title, items: [...this.items.values()], peers: others,
      vote: votePublic(vote, ballots), mine: vote ? ballots[vk] || [] : [],
      timer: (await this.ctx.storage.get("timer")) || null, now: Date.now(),
      pres: await this.presState(server),
    }));
    this.broadcast({ t: "join", peer: pub(me) }, server);
    await this.touch();
    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(ws, raw) {
    if (typeof raw !== "string" || raw.length > 1_000_000) return;
    let m;
    try { m = JSON.parse(raw); } catch { return; }
    const me = ws.deserializeAttachment();
    if (!me || !m || typeof m !== "object") return;

    switch (m.t) {
      case "p": { // presence: cursor, selection, viewport, name. Not stored.
        if (!m.p || typeof m.p !== "object" || json(m.p).length > 4000) return;
        me.p = m.p;
        ws.serializeAttachment(me);
        this.broadcast({ t: "p", id: me.id, p: m.p }, ws);
        return;
      }
      case "mv": { // live drag / typing preview. Relayed, not stored.
        if (!Array.isArray(m.items) || m.items.length > 300) return;
        const items = m.items.filter(validItem);
        if (items.length) this.broadcast({ t: "mv", id: me.id, items }, ws);
        return;
      }
      case "put": {
        await this.load();
        if (!Array.isArray(m.items)) return;
        const sent = m.items.filter(validItem);
        // comment threads merge replies by id, so two people replying at once both land
        const items = sent.map((i) => (i.type === "comment" ? mergeComment(this.items.get(i.id), i) : i)).filter(validItem);
        const fresh = items.filter((i) => !this.items.has(i.id)).length;
        if (this.items.size + fresh > MAX_ITEMS) {
          ws.send(json({ t: "err", msg: `This board is full (${MAX_ITEMS} items).` }));
          return;
        }
        for (let k = 0; k < items.length; k += 128) {
          const chunk = items.slice(k, k + 128);
          await this.ctx.storage.put(Object.fromEntries(chunk.map((i) => ["i:" + i.id, i])));
        }
        for (const i of items) this.items.set(i.id, i);
        if (items.length) {
          this.broadcast({ t: "put", id: me.id, items }, ws);
          const back = items.filter((i, k) => i.type === "comment" && json(i) !== json(sent.find((x) => x.id === i.id)));
          if (back.length) ws.send(json({ t: "put", id: "server", items: back }));
          await this.touch({ by: me.email || (me.p && me.p.n) });
        }
        return;
      }
      case "del": {
        await this.load();
        if (!Array.isArray(m.ids)) return;
        const ids = m.ids.filter((x) => typeof x === "string" && ID.test(x));
        for (let k = 0; k < ids.length; k += 128) {
          await this.ctx.storage.delete(ids.slice(k, k + 128).map((x) => "i:" + x));
        }
        for (const x of ids) this.items.delete(x);
        if (ids.length) {
          this.broadcast({ t: "del", id: me.id, ids }, ws);
          await this.touch({ by: me.email || (me.p && me.p.n) });
        }
        return;
      }
      case "title": {
        if (typeof m.title !== "string") return;
        await this.setTitle(m.title, me.email || (me.p && me.p.n), ws);
        return;
      }
      case "vote":
        await this.onVote(me, m);
        return;
      case "timer":
        await this.onTimer(me, m);
        return;
      case "pres":
        await this.onPres(me, m);
        return;
      case "summon": { // bring everyone to my view: a one-off nudge, not stored
        const v = m.v;
        if (!Array.isArray(v) || v.length !== 4 || !v.every(Number.isFinite) || v[2] <= 0 || v[3] <= 0) return;
        this.broadcast({ t: "summon", id: me.id, by: this.who(me), v: v.map((n) => Math.round(n)) }, ws);
        return;
      }
      case "ping":
        ws.send(json({ t: "pong" }));
        return;
    }
  }

  async voteState() {
    const got = await this.ctx.storage.get(["vote", "ballots"]);
    return { vote: got.get("vote") || null, ballots: got.get("ballots") || {} };
  }

  // each person gets the public tally plus their own ballot
  sendVote(vote, ballots) {
    const shared = votePublic(vote, ballots);
    for (const ws of this.open()) {
      const a = ws.deserializeAttachment();
      try { ws.send(json({ t: "vote", vote: shared, mine: vote && a ? ballots[a.vk] || [] : [] })); } catch {}
    }
  }

  async onVote(me, m) {
    await this.load();
    const by = me.email || (me.p && typeof me.p.n === "string" && me.p.n.slice(0, 40)) || "Someone";
    let { vote, ballots } = await this.voteState();
    switch (m.op) {
      case "start": {
        const scope = Array.isArray(m.scope)
          ? [...new Set(m.scope)].filter((x) => typeof x === "string" && ID.test(x) && VOTABLE.has((this.items.get(x) || {}).type)).slice(0, 2000)
          : null;
        if (scope && !scope.length) return;
        vote = { id: randomId(), by, scope, per: bound(Math.round(+m.per) || 5, 1, 20), multi: !!m.multi, open: true, startedAt: Date.now(), results: null };
        ballots = {};
        break;
      }
      case "cast":
      case "uncast": {
        if (!vote || !vote.open || typeof m.item !== "string") return;
        const it = this.items.get(m.item);
        if (!it || !VOTABLE.has(it.type) || (vote.scope && !vote.scope.includes(m.item))) return;
        const mine = ballots[me.vk] || [];
        if (m.op === "cast") {
          if (mine.length >= vote.per || (!vote.multi && mine.includes(m.item))) return this.sendVote(vote, ballots);
          mine.push(m.item);
        } else {
          const k = mine.lastIndexOf(m.item);
          if (k < 0) return;
          mine.splice(k, 1);
        }
        ballots[me.vk] = mine;
        break;
      }
      case "end": {
        if (!vote || !vote.open) return;
        const results = {};
        for (const list of Object.values(ballots)) for (const id of list) results[id] = (results[id] || 0) + 1;
        Object.assign(vote, { open: false, results, endedAt: Date.now(), endedBy: by });
        break;
      }
      case "close": {
        if (!vote) return;
        if (!vote.open) await this.ctx.storage.put("lastVote", votePublic(vote, ballots)); // kept for later, e.g. a decision write-up
        await this.ctx.storage.delete(["vote", "ballots"]);
        this.sendVote(null, {});
        return;
      }
      default:
        return;
    }
    await this.ctx.storage.put({ vote, ballots });
    this.sendVote(vote, ballots);
  }

  who(me) { return (me.p && typeof me.p.n === "string" && me.p.n.trim().slice(0, 40)) || me.email || "Someone"; }

  /** The presentation, if its presenter is still connected. A stale one (presenter gone without a close event) is dropped. */
  async presState(except) {
    const pr = (await this.ctx.storage.get("pres")) || null;
    if (!pr) return null;
    const live = this.ctx.getWebSockets().some((w) => w !== except && w.deserializeAttachment()?.id === pr.peer);
    if (live) return pr;
    await this.ctx.storage.delete("pres");
    return null;
  }

  /** Present to everyone: one presenter at a time; followers fit the current frame on their own screen. */
  async onPres(me, m) {
    let pr = await this.presState();
    const frame = typeof m.frame === "string" && this.items.get(m.frame)?.type === "frame" ? m.frame : null;
    switch (m.op) {
      case "start": pr = { peer: me.id, by: this.who(me), color: me.color, frame, at: Date.now() }; break; // taking over is allowed
      case "goto": if (!pr || pr.peer !== me.id) return; pr = { ...pr, frame }; break;
      case "stop": if (!pr || (pr.peer !== me.id && !m.force)) return; pr = null; break;
      default: return;
    }
    if (pr) await this.ctx.storage.put("pres", pr); else await this.ctx.storage.delete("pres");
    this.broadcast({ t: "pres", pres: pr });
  }

  async endPresIfPresenter(me) {
    const pr = (await this.ctx.storage.get("pres")) || null;
    if (!me || !pr || pr.peer !== me.id) return;
    await this.ctx.storage.delete("pres");
    this.broadcast({ t: "pres", pres: null });
  }

  async onTimer(me, m) {
    const now = Date.now(), by = me.email || (me.p && typeof me.p.n === "string" && me.p.n.slice(0, 40)) || "Someone";
    let t = (await this.ctx.storage.get("timer")) || null;
    switch (m.op) {
      case "start": { const ms = bound(Math.round(+m.ms) || 0, 5_000, 3 * 3_600_000); t = { dur: ms, endsAt: now + ms, left: null, by }; break; }
      case "pause": if (!t || t.left != null || t.endsAt <= now) return; t.left = t.endsAt - now; t.endsAt = null; break;
      case "resume": if (!t || t.left == null) return; t.endsAt = now + t.left; t.left = null; break;
      case "add": {
        if (!t) return;
        const ms = bound(Math.round(+m.ms) || 0, -3_600_000, 3_600_000);
        if (t.left != null) t.left = Math.max(1000, t.left + ms);
        else t.endsAt = Math.max(now + 1000, Math.max(now, t.endsAt) + ms);
        t.dur = Math.max(1000, t.dur + ms);
        break;
      }
      case "stop": t = null; break;
      default: return;
    }
    if (t) await this.ctx.storage.put("timer", t); else await this.ctx.storage.delete("timer");
    this.broadcast({ t: "timer", timer: t, now });
  }

  async webSocketClose(ws, code) {
    const me = ws.deserializeAttachment();
    if (me) this.broadcast({ t: "leave", id: me.id }, ws);
    await this.endPresIfPresenter(me);
    try { ws.close(code === 1005 ? 1000 : code, "bye"); } catch {}
    await this.touch();
  }

  async webSocketError(ws) {
    const me = ws.deserializeAttachment();
    if (me) this.broadcast({ t: "leave", id: me.id }, ws);
    await this.endPresIfPresenter(me);
  }

  /* ---- called by the Worker ---- */

  async setTitle(title, by, except) {
    await this.load();
    this.title = String(title).slice(0, 120);
    await this.ctx.storage.put("title", this.title);
    this.broadcast({ t: "title", title: this.title }, except);
    await this.touch({ by });
  }

  async rename(id, title, by) {
    await this.name(id);
    await this.setTitle(title, by);
  }

  async putAsset(bytes, type) {
    const hash = [...new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))].map((b) => b.toString(16).padStart(2, "0")).join("");
    if (!(await this.ctx.storage.get("a:" + hash))) await this.ctx.storage.put("a:" + hash, { type, bytes: new Uint8Array(bytes) });
    return hash;
  }

  async getAsset(hash) {
    return (await this.ctx.storage.get("a:" + hash)) || null;
  }

  // Point-in-time recovery: Cloudflare keeps 30 days of history for SQLite-backed
  // Durable Objects. The object restarts on the chosen moment; everyone reconnects.
  async restoreTo(ts, by) {
    const at = Number(ts);
    if (!Number.isFinite(at) || at > Date.now() || at < Date.now() - HISTORY_DAYS * 86_400_000) throw new Error("That time is outside the last 30 days.");
    const bookmark = await this.ctx.storage.getBookmarkForTime(at);
    await this.ctx.storage.onNextSessionRestoreBookmark(bookmark);
    this.broadcast({ t: "restoring", by: by || null, at });
    setTimeout(() => {
      for (const ws of this.ctx.getWebSockets()) { try { ws.close(1012, "restored"); } catch {} }
      this.ctx.abort("restoring an earlier version");
    }, 150);
    return { ok: true };
  }
}

/* ---------------- the board list ---------------- */

export class Directory extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    ctx.storage.sql.exec(`CREATE TABLE IF NOT EXISTS boards(
      id TEXT PRIMARY KEY, title TEXT, created_at INTEGER, created_by TEXT,
      updated_at INTEGER, updated_by TEXT, items INTEGER DEFAULT 0, here INTEGER DEFAULT 0,
      preview TEXT, deleted_at INTEGER, deleted_by TEXT)`);
  }

  create(id, title, by) {
    const now = Date.now();
    this.ctx.storage.sql.exec(
      "INSERT OR IGNORE INTO boards(id,title,created_at,created_by,updated_at,updated_by) VALUES (?,?,?,?,?,?)",
      id, title, now, by, now, by);
  }

  report(s) {
    const exists = this.ctx.storage.sql.exec("SELECT id FROM boards WHERE id=?", s.id).toArray().length;
    if (!exists && !s.items) return; // a link opened once and left empty is not a board yet
    const now = Date.now();
    if (!exists) {
      this.ctx.storage.sql.exec(
        "INSERT INTO boards(id,title,created_at,created_by,updated_at,updated_by,items,here,preview) VALUES (?,?,?,?,?,?,?,?,?)",
        s.id, s.title, s.updatedAt || now, s.updatedBy, s.updatedAt || now, s.updatedBy, s.items, s.here, json(s.preview));
      return;
    }
    this.ctx.storage.sql.exec(
      `UPDATE boards SET title=?, items=?, here=?, preview=?,
         updated_at=COALESCE(?, updated_at), updated_by=COALESCE(?, updated_by) WHERE id=?`,
      s.title, s.items, s.here, json(s.preview), s.updatedAt, s.updatedBy, s.id);
  }

  list() {
    return this.ctx.storage.sql.exec("SELECT * FROM boards ORDER BY updated_at DESC LIMIT 1000").toArray().map((r) => ({
      id: r.id, title: r.title, createdAt: r.created_at, createdBy: r.created_by, updatedAt: r.updated_at, updatedBy: r.updated_by,
      items: r.items, here: r.here, preview: r.preview ? JSON.parse(r.preview) : null, deletedAt: r.deleted_at, deletedBy: r.deleted_by,
    }));
  }

  trash(id, by) {
    this.ctx.storage.sql.exec("UPDATE boards SET deleted_at=?, deleted_by=? WHERE id=?", Date.now(), by, id);
  }

  restore(id) {
    this.ctx.storage.sql.exec("UPDATE boards SET deleted_at=NULL, deleted_by=NULL WHERE id=?", id);
  }
}

/* ---------------- routing ---------------- */

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const path = url.pathname;
    const who = await identify(request, env);
    if (!who.ok) return reply("Sign in through Cloudflare Access to open this whiteboard.", 403);
    const by = who.email;

    // Mutating API calls must come from this site's own pages.
    if (path.startsWith("/api/") && !["GET", "HEAD"].includes(request.method) && request.headers.get("Upgrade") !== "websocket") {
      const origin = request.headers.get("origin");
      if (origin !== url.origin) return reply({ error: "Cross-site request refused." }, 403);
    }
    const dir = () => env.DIRECTORY.get(env.DIRECTORY.idFromName("main"));
    const board = (id) => env.BOARD.get(env.BOARD.idFromName(id));

    if (path === "/" || path === "/boards") return html(HOME);
    if (/^\/b\/[A-Za-z0-9_-]{1,40}\/?$/.test(path)) return html(PAGE);
    if (path === "/api/me") return reply({ email: by, access: who.enforced });

    if (path === "/api/boards") {
      if (request.method === "GET") return reply({ boards: await dir().list(), me: by });
      if (request.method === "POST") {
        const body = await request.json().catch(() => ({}));
        const id = randomId();
        const title = typeof body.title === "string" && body.title.trim() ? body.title.trim().slice(0, 120) : "Untitled board";
        await dir().create(id, title, by);
        await board(id).rename(id, title, by);
        return reply({ id }, 201);
      }
      return reply({ error: "Method not allowed" }, 405);
    }

    let m = path.match(/^\/api\/boards\/([A-Za-z0-9_-]{1,40})(\/restore)?$/);
    if (m) {
      const [, id, restore] = m;
      if (restore && request.method === "POST") { await dir().restore(id); return reply({ ok: true }); }
      if (!restore && request.method === "DELETE") { await dir().trash(id, by); return reply({ ok: true }); }
      if (!restore && request.method === "PATCH") {
        const body = await request.json().catch(() => ({}));
        if (typeof body.title !== "string" || !body.title.trim()) return reply({ error: "A title is required." }, 400);
        await board(id).rename(id, body.title.trim(), by);
        return reply({ ok: true });
      }
      return reply({ error: "Method not allowed" }, 405);
    }

    m = path.match(/^\/api\/board\/([A-Za-z0-9_-]{1,40})\/(ws|assets|history)(?:\/([a-f0-9]{64}))?$/);
    if (m) {
      const [, id, what, hash] = m;
      if (what === "ws") {
        const headers = new Headers(request.headers);
        headers.set("x-board-id", id);
        if (by) headers.set("x-user-email", by); else headers.delete("x-user-email");
        return board(id).fetch(new Request(request, { headers }));
      }
      if (what === "assets" && request.method === "POST" && !hash) {
        const type = (request.headers.get("content-type") || "").split(";")[0].trim();
        if (!IMAGE_TYPES.has(type)) return reply({ error: "Only PNG, JPEG, WebP and GIF images can be added." }, 415);
        const bytes = await request.arrayBuffer();
        if (bytes.byteLength > MAX_ASSET_BYTES) return reply({ error: "That image is too large (1.9 MB at most after resizing)." }, 413);
        return reply({ hash: await board(id).putAsset(bytes, type) }, 201);
      }
      if (what === "assets" && request.method === "GET" && hash && HASH.test(hash)) {
        const a = await board(id).getAsset(hash);
        if (!a) return reply("Not found", 404);
        return new Response(a.bytes, { headers: { "content-type": a.type, "cache-control": "private, max-age=31536000, immutable", "x-content-type-options": "nosniff" } });
      }
      if (what === "history" && request.method === "POST") {
        const body = await request.json().catch(() => ({}));
        try { return reply(await board(id).restoreTo(body.at, by)); }
        catch (e) { return reply({ error: String(e && e.message || e) }, 400); }
      }
      return reply({ error: "Not found" }, 404);
    }
    return reply("Not found", 404);
  },
};
