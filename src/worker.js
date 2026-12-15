import { DurableObject } from "cloudflare:workers";
import PAGE from "../public/index.html";
import HOME from "../public/home.html";
import { runFeature, clusterInput, clusterCheck, catchupInput, catchupCheck, costOf, AiError } from "./ai.mjs";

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

/* ---------------- change stamps ---------------- */
// Every item carries who created it (kb, ka) and who last changed it (cb, ca), set by the server only.
const STAMPS = ["cb", "ca", "kb", "ka"];
const GEOMETRY = new Set(["x", "y", "w", "h", "z", "a", "b", "pts", "w0", "h0"]);
const stable = (v) => Array.isArray(v) ? "[" + v.map(stable).join(",") + "]"
  : v && typeof v === "object" ? "{" + Object.keys(v).filter((k) => !STAMPS.includes(k)).sort().map((k) => JSON.stringify(k) + ":" + stable(v[k])).join(",") + "}"
  : JSON.stringify(v);
/** "add", "edit" (content), "move" (only position, size or order), or null for no real change. */
function changeKind(old, i) {
  if (!old) return "add";
  if (stable(old) === stable(i)) return null;
  const keys = new Set([...Object.keys(old), ...Object.keys(i)].filter((k) => !STAMPS.includes(k)));
  for (const k of keys) if (!GEOMETRY.has(k) && stable(old[k]) !== stable(i[k])) return "edit";
  return "move";
}
const LOG_MAX = 400;

/* ---------------- mentions ---------------- */
// "@Full Name" of someone in the people directory, or "@someone@company.com" for anyone.
const EMAIL = /^[^\s@]{1,64}@[^\s@]{1,190}\.[^\s@]{2,}$/;
const AT_EMAIL = /@([a-z0-9._%+-]+@[a-z0-9-]+(?:\.[a-z0-9-]+)+)/g;
const cleanEmail = (e) => (typeof e === "string" && EMAIL.test(e.trim()) ? e.trim().toLowerCase() : null);
function mentionsIn(text, people) {
  const out = new Set();
  if (typeof text !== "string" || !text.includes("@")) return out;
  const t = text.toLowerCase();
  for (const m of t.matchAll(AT_EMAIL)) out.add(m[1]);
  // at each "@", only the longest name that fits counts: "@Diego Cibils" is not also a mention of another "Diego"
  const named = people.filter((p) => p.name).map((p) => ({ k: p.name.toLowerCase(), email: p.email })).sort((x, y) => y.k.length - x.k.length);
  for (let i = t.indexOf("@"); i >= 0; i = t.indexOf("@", i + 1)) {
    let best = null;
    for (const p of named) {
      if (best && p.k.length < best.length) break;
      if (!t.startsWith(p.k, i + 1)) continue;
      const next = t[i + 1 + p.k.length];
      if (next !== undefined && /[\p{L}\p{N}_]/u.test(next)) continue;
      if (best === null || best === p.k) { best = p.k; out.add(p.email); } // same name twice: both people
    }
  }
  return out;
}
const escHtml = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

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
    this.aiOn = !!(await this.ctx.storage.get("ai"));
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
    const params = new URL(request.url).searchParams;
    // The Access email when there is one; otherwise the email the person typed in (display and mentions only).
    const email = cleanEmail(request.headers.get("x-user-email")) || cleanEmail(params.get("em"));
    const origin = request.headers.get("x-origin");
    if (origin && origin !== this.origin) { this.origin = origin; await this.ctx.storage.put("origin", origin); }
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
      ai: !!(await this.ctx.storage.get("ai")),
      log: ((await this.ctx.storage.get("log")) || []).slice(-150),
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
        const named = typeof m.p.n === "string" && m.p.n.trim().slice(0, 40);
        if (me.email && named && me.listed !== named) { // put this person in the people directory, under the name they use
          me.listed = named;
          try { await this.dir().seen(me.email, named); this.peopleAt = 0; } catch {}
        }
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
        // text that changed, and new comment replies: candidates for mentions (checked after the edit is out)
        const notes = [];
        for (const i of items) {
          const old = this.items.get(i.id);
          if (i.type === "comment") {
            const known = new Set((old && Array.isArray(old.msgs) ? old.msgs : []).map((x) => x && x.id));
            for (const x of i.msgs || []) if (x && !known.has(x.id) && !x.del && typeof x.text === "string" && x.text.includes("@")) notes.push({ item: i.id, text: x.text, prev: "" });
          } else if (typeof i.text === "string" && i.text.includes("@") && i.text !== (old && old.text)) {
            notes.push({ item: i.id, text: i.text, prev: old && typeof old.text === "string" ? old.text : "" });
          }
        }
        // stamp what really changed, keep the old stamps on what did not; clients cannot set them
        // an edit applied from a Claude action is stamped "Claude" (only while Claude is on for this board)
        const label = m.ai && this.aiOn ? "Claude" : me.email || this.who(me), now = Date.now(), kinds = { add: [], edit: [], move: [] };
        for (const i of items) {
          const old = this.items.get(i.id), kind = changeKind(old, i);
          for (const k of STAMPS) delete i[k];
          if (old) { i.kb = old.kb; i.ka = old.ka; i.cb = old.cb; i.ca = old.ca; } else { i.kb = label; i.ka = now; }
          if (kind) { i.cb = label; i.ca = now; kinds[kind].push(i.id); }
          for (const k of STAMPS) if (i[k] == null) delete i[k];
        }
        for (const i of items) this.items.set(i.id, i);
        await this.logChanges(label, now, kinds);
        if (notes.length) this.ctx.waitUntil(this.notifyMentions(me, notes).catch((e) => console.error("mentions", e)));
        if (items.length) {
          this.broadcast({ t: "put", id: me.id, items }, ws);
          ws.send(json({ t: "stamp", s: items.filter((i) => i.ca).map((i) => [i.id, i.cb, i.ca, i.kb || null, i.ka || null]) }));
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
        const gone = ids.filter((x) => this.items.has(x));
        for (const x of ids) this.items.delete(x);
        await this.logChanges(me.email || this.who(me), Date.now(), { del: gone });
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
      case "ai": { // Claude on or off for this board
        await this.load();
        this.aiOn = !!m.on;
        await this.ctx.storage.put("ai", this.aiOn);
        this.broadcast({ t: "ai", on: this.aiOn, by: this.who(me) });
        return;
      }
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

  /** A short activity log (who added, edited, moved or deleted what), merged per person and kind within two minutes. */
  async logChanges(by, at, kinds) {
    const entries = Object.entries(kinds).filter(([, ids]) => ids.length);
    if (!entries.length) return;
    const log = (await this.ctx.storage.get("log")) || [];
    for (const [op, ids] of entries) {
      const last = log.findLast((e) => e.by === by && e.op === op && at - e.at < 120_000);
      if (last) { last.ids = [...new Set([...last.ids, ...ids])].slice(-200); last.at = at; }
      else log.push({ at, by, op, ids: ids.slice(0, 200) });
    }
    await this.ctx.storage.put("log", log.slice(-LOG_MAX));
  }

  /* ---- Claude ---- */

  /** One Claude action on this board: checks the switch and the daily allowance, logs tokens, tells the room. */
  async aiRun(feature, body, who) {
    await this.load();
    if (!this.aiOn) return { error: "Claude is switched off on this board. Switch it on from the board menu.", status: 403 };
    const limit = Math.max(1, +this.env.AI_DAILY_LIMIT || 50);
    const take = await this.dir().aiTake(who.key, limit);
    if (!take.ok) return { error: `You have used today's ${limit} Claude actions. They reset at midnight UTC.`, status: 429 };
    let refund = true;
    const at = Array.isArray(body.at) && body.at.length === 2 && body.at.every(Number.isFinite) ? body.at.map(Math.round) : null;
    try {
      let result, run;
      if (feature === "cluster") {
        const pick = new Set(Array.isArray(body.ids) ? body.ids.filter((x) => typeof x === "string") : []);
        const notes = [...this.items.values()]
          .filter((i) => i.type === "sticky" && (!pick.size || pick.has(i.id)))
          .slice(0, 400)
          .map((i) => ({ id: i.id, text: typeof i.text === "string" ? i.text : "", color: i.color || null }));
        if (notes.length < 3) return { error: "Select at least 3 sticky notes to cluster.", status: 400 };
        this.broadcast({ t: "claude", busy: true, what: `Clustering ${notes.length} notes`, by: who.name, at });
        run = await runFeature(this.env, "cluster", { text: clusterInput(notes, body.hint), notes });
        result = clusterCheck(run.out, notes);
      } else if (feature === "catchup") {
        const now = Date.now();
        const since = Math.max(now - 30 * 86_400_000, Math.min(now, Number.isFinite(+body.since) && +body.since > 0 ? +body.since : now - 86_400_000));
        const log = (await this.ctx.storage.get("log")) || [];
        if (!log.some((e) => e.at > since)) return { result: { headline: "Nothing has changed since then.", points: [], since } };
        const { vote, ballots } = await this.voteState();
        const people = await this.people();
        const nameOf = (l) => { if (!l || !l.includes("@")) return l || "someone"; const p = people.find((x) => x.email === l); return (p && p.name) || l.split("@")[0]; };
        const ctx = { title: this.title, items: [...this.items.values()], log, vote: votePublic(vote, ballots), lastVote: (await this.ctx.storage.get("lastVote")) || null, since, now, me: { email: who.email, name: who.name }, nameOf };
        this.broadcast({ t: "claude", busy: true, what: `Catching ${who.name} up`, by: who.name, at });
        run = await runFeature(this.env, "catchup", { text: catchupInput(ctx), ctx });
        result = { ...catchupCheck(run.out, ctx.items), since };
      } else return { error: "Unknown Claude action.", status: 404 };
      refund = false;
      const u = run.usage || {};
      const entry = { at: Date.now(), by: who.name, feature, model: run.model, in: u.input_tokens || 0, out: u.output_tokens || 0,
        cr: u.cache_read_input_tokens || 0, cw: u.cache_creation_input_tokens || 0, cost: +costOf(u).toFixed(4), ms: run.ms };
      const ailog = (await this.ctx.storage.get("ailog")) || [];
      ailog.push(entry);
      await this.ctx.storage.put("ailog", ailog.slice(-300));
      return { result, used: take.n, limit };
    } catch (e) {
      if (e instanceof AiError) return { error: e.message, status: e.status };
      console.error("claude", feature, e);
      return { error: "Claude could not finish. Try again.", status: 500 };
    } finally {
      if (refund) await this.dir().aiGive(who.key, Date.now());
      this.broadcast({ t: "claude", busy: false });
    }
  }

  /** The switch, today's allowance and a 30-day token summary for the board's Claude dialog. */
  async aiStatus(who) {
    await this.load();
    const ailog = (await this.ctx.storage.get("ailog")) || [], day = new Date().toISOString().slice(0, 10);
    const recent = ailog.filter((e) => e.at > Date.now() - 30 * 86_400_000);
    const today = recent.filter((e) => new Date(e.at).toISOString().slice(0, 10) === day);
    const per = {};
    for (const e of today) { const p = (per[e.by] ||= { by: e.by, n: 0, cost: 0 }); p.n++; p.cost += e.cost || 0; }
    return {
      on: this.aiOn, configured: this.env.AI_MOCK === "1" || !!this.env.ANTHROPIC_API_KEY, mock: this.env.AI_MOCK === "1",
      limit: Math.max(1, +this.env.AI_DAILY_LIMIT || 50), used: await this.dir().aiUsed(who.key, Date.now()),
      today: Object.values(per).map((p) => ({ ...p, cost: +p.cost.toFixed(4) })),
      month: { n: recent.length, tokens: recent.reduce((t, e) => t + e.in + e.out + e.cr + e.cw, 0), cost: +recent.reduce((t, e) => t + (e.cost || 0), 0).toFixed(4) },
      last: ailog.slice(-10).reverse(),
    };
  }

  dir() { return this.env.DIRECTORY.get(this.env.DIRECTORY.idFromName("main")); }

  async people() {
    if (!this.peopleList || Date.now() - (this.peopleAt || 0) > 60_000) {
      this.peopleList = await this.dir().people();
      this.peopleAt = Date.now();
    }
    return this.peopleList;
  }

  /** New mentions go to the directory (inbox and email); anyone mentioned who is on this board now gets a nudge. */
  async notifyMentions(me, notes) {
    const people = await this.people();
    const self = me.email || "";
    const list = [];
    for (const n of notes) {
      const before = mentionsIn(n.prev, people);
      for (const to of mentionsIn(n.text, people)) {
        if (to !== self && !before.has(to) && !list.some((x) => x.to === to && x.item === n.item)) list.push({ to, item: n.item, text: n.text.slice(0, 400) });
      }
    }
    if (!list.length) return;
    const board = await this.name();
    const origin = this.origin || (this.origin = await this.ctx.storage.get("origin")) || "";
    await this.dir().mention({ board, title: this.title, origin, by: me.email || null, byName: this.who(me), list: list.slice(0, 20) });
    for (const ws of this.ctx.getWebSockets()) {
      const a = ws.deserializeAttachment();
      const hit = a && a.email && list.find((x) => x.to === a.email);
      if (hit) try { ws.send(json({ t: "mentioned", by: this.who(me), item: hit.item })); } catch {}
    }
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
    ctx.storage.sql.exec(`CREATE TABLE IF NOT EXISTS people(email TEXT PRIMARY KEY, name TEXT, seen INTEGER)`);
    ctx.storage.sql.exec(`CREATE TABLE IF NOT EXISTS mentions(
      id TEXT PRIMARY KEY, email TEXT, board TEXT, title TEXT, item TEXT, by_email TEXT, by_name TEXT,
      text TEXT, at INTEGER, read_at INTEGER, emailed INTEGER DEFAULT 0)`);
    ctx.storage.sql.exec(`CREATE INDEX IF NOT EXISTS mentions_to ON mentions(email, at)`);
    ctx.storage.sql.exec(`CREATE TABLE IF NOT EXISTS ai_use(person TEXT, day TEXT, n INTEGER, PRIMARY KEY(person, day))`);
    ctx.storage.sql.exec(`CREATE TABLE IF NOT EXISTS outbox(id TEXT PRIMARY KEY, at INTEGER, to_addr TEXT, subject TEXT, body TEXT)`);
  }

  /* ---- people and mentions ---- */

  seen(email, name) {
    email = cleanEmail(email);
    if (!email) return;
    this.ctx.storage.sql.exec(
      "INSERT INTO people(email,name,seen) VALUES (?,?,?) ON CONFLICT(email) DO UPDATE SET name=excluded.name, seen=excluded.seen",
      email, String(name || "").slice(0, 40) || null, Date.now());
  }

  people() {
    return this.ctx.storage.sql.exec("SELECT email, name FROM people ORDER BY seen DESC NULLS LAST LIMIT 500").toArray();
  }

  mention({ board, title, origin, by, byName, list }) {
    const now = Date.now();
    for (const m of list || []) {
      const to = cleanEmail(m.to);
      if (!to || !ID.test(board || "") || !ID.test(m.item || "")) continue;
      // the same mention again within ten minutes (an edit, an undo) is not news
      if (this.ctx.storage.sql.exec("SELECT 1 FROM mentions WHERE email=? AND board=? AND item=? AND at>?", to, board, m.item, now - 600_000).toArray().length) continue;
      const id = randomId(), text = String(m.text || "").slice(0, 400);
      this.ctx.storage.sql.exec("INSERT OR IGNORE INTO people(email,name,seen) VALUES (?,NULL,NULL)", to);
      const mail = this.canEmail(to, now);
      this.ctx.storage.sql.exec(
        "INSERT INTO mentions(id,email,board,title,item,by_email,by_name,text,at,emailed) VALUES (?,?,?,?,?,?,?,?,?,?)",
        id, to, board, title || "Untitled board", m.item, by, byName || "Someone", text, now, mail ? 1 : 0);
      if (mail) this.ctx.waitUntil(this.sendMail(to, { board, title: title || "Untitled board", origin, byName: byName || "Someone", item: m.item, text }).catch((e) => console.error("email", e)));
    }
  }

  /** Email only goes to the domains in EMAIL_DOMAINS, at most 30 a day per person. */
  canEmail(to, now) {
    const domains = String(this.env.EMAIL_DOMAINS || "").toLowerCase().split(/[\s,]+/).filter(Boolean);
    if (!domains.includes(to.split("@")[1])) return false;
    if (this.env.EMAIL_DRY_RUN !== "1" && !(this.env.RESEND_API_KEY && this.env.EMAIL_FROM)) return false;
    const sent = this.ctx.storage.sql.exec("SELECT COUNT(*) AS n FROM mentions WHERE email=? AND emailed=1 AND at>?", to, now - 86_400_000).one().n;
    return sent < 30;
  }

  async sendMail(to, m) {
    const base = (m.origin || this.env.APP_URL || "").replace(/\/$/, "");
    const link = `${base}/b/${m.board}#i=${m.item}`;
    const subject = `${m.byName} mentioned you on ${m.title}`.slice(0, 160);
    const text = `${m.byName} mentioned you on "${m.title}":\n\n${m.text}\n\nOpen it: ${link}\n\nAll your mentions: ${base}/\n`;
    const html = `<div style="font:15px/1.5 -apple-system,Segoe UI,Inter,sans-serif;color:#0d1b24;max-width:560px">
<p><b>${escHtml(m.byName)}</b> mentioned you on <b>${escHtml(m.title)}</b>:</p>
<blockquote style="margin:16px 0;padding:12px 16px;background:#f3f6f8;border-left:4px solid #ff2e7e;border-radius:6px;white-space:pre-wrap">${escHtml(m.text)}</blockquote>
<p><a href="${escHtml(link)}" style="display:inline-block;background:#ff2e7e;color:#fff;padding:10px 16px;border-radius:8px;text-decoration:none">Open on the board</a></p>
<p style="color:#5b6b75;font-size:13px">You get this because someone mentioned you on Expanse. <a href="${escHtml(base)}/" style="color:#5b6b75">All your mentions</a></p></div>`;
    if (this.env.EMAIL_DRY_RUN === "1") {
      this.ctx.storage.sql.exec("INSERT INTO outbox(id,at,to_addr,subject,body) VALUES (?,?,?,?,?)", randomId(), Date.now(), to, subject, text);
      return;
    }
    const r = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: { authorization: `Bearer ${this.env.RESEND_API_KEY}`, "content-type": "application/json" },
      body: json({ from: this.env.EMAIL_FROM, to: [to], subject, text, html }),
    });
    if (!r.ok) console.error("email failed", r.status, (await r.text()).slice(0, 300));
  }

  /* ---- Claude allowance: actions per person per UTC day ---- */

  aiTake(person, limit, now = Date.now()) {
    const day = new Date(now).toISOString().slice(0, 10);
    const n = this.aiUsed(person, now);
    if (n >= limit) return { ok: false, n };
    this.ctx.storage.sql.exec("INSERT INTO ai_use(person,day,n) VALUES (?,?,1) ON CONFLICT(person,day) DO UPDATE SET n=n+1", person, day);
    return { ok: true, n: n + 1 };
  }

  aiGive(person, now = Date.now()) {
    this.ctx.storage.sql.exec("UPDATE ai_use SET n=MAX(0,n-1) WHERE person=? AND day=?", person, new Date(now).toISOString().slice(0, 10));
  }

  aiUsed(person, now = Date.now()) {
    const r = this.ctx.storage.sql.exec("SELECT n FROM ai_use WHERE person=? AND day=?", person, new Date(now).toISOString().slice(0, 10)).toArray();
    return r.length ? r[0].n : 0;
  }

  outbox() {
    return this.ctx.storage.sql.exec("SELECT to_addr AS 'to', subject, body FROM outbox ORDER BY at").toArray();
  }

  inbox(email) {
    const items = this.ctx.storage.sql.exec(
      `SELECT m.id, m.board, COALESCE(b.title, m.title) AS title, m.item, m.by_email AS byEmail, m.by_name AS byName, m.text, m.at, m.read_at AS readAt,
              b.deleted_at AS deletedAt FROM mentions m LEFT JOIN boards b ON b.id = m.board
       WHERE m.email=? ORDER BY m.at DESC LIMIT 100`, email).toArray();
    return { email, items, unread: items.filter((x) => !x.readAt).length };
  }

  markRead(email, ids) {
    const now = Date.now();
    if (Array.isArray(ids)) for (const id of ids.slice(0, 200)) this.ctx.storage.sql.exec("UPDATE mentions SET read_at=? WHERE email=? AND id=? AND read_at IS NULL", now, email, String(id));
    else this.ctx.storage.sql.exec("UPDATE mentions SET read_at=? WHERE email=? AND read_at IS NULL", now, email);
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
    if (path === "/api/people" && request.method === "GET") return reply({ people: await dir().people() });

    // Mentions inbox: the Access email when Access is on; otherwise the email this browser gave.
    if (path === "/api/inbox" || path === "/api/inbox/read") {
      const body = request.method === "POST" ? await request.json().catch(() => ({})) : {};
      const email = who.enforced ? cleanEmail(by) : cleanEmail(body.email || url.searchParams.get("email")) || cleanEmail(by);
      if (!email) return reply({ error: "Tell us your email to see your mentions." }, 400);
      if (path === "/api/inbox" && request.method === "GET") return reply(await dir().inbox(email));
      if (path === "/api/inbox/read" && request.method === "POST") { await dir().markRead(email, body.ids); return reply({ ok: true }); }
      return reply({ error: "Method not allowed" }, 405);
    }
    if (path === "/api/dev/outbox" && env.EMAIL_DRY_RUN === "1") return reply({ mail: await dir().outbox() });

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

    // Claude actions: GET the board's Claude status, POST to run one feature
    m = path.match(/^\/api\/board\/([A-Za-z0-9_-]{1,40})\/ai(?:\/(cluster|catchup))?$/);
    if (m) {
      const [, id, feature] = m;
      const body = request.method === "POST" ? await request.json().catch(() => ({})) : {};
      const email = who.enforced ? cleanEmail(by) : cleanEmail(body.email || url.searchParams.get("email")) || cleanEmail(by);
      const vk = String(body.vk || url.searchParams.get("vk") || "").replace(/[^\w-]/g, "").slice(0, 40);
      const name = String(body.name || url.searchParams.get("name") || "").trim().slice(0, 40) || (email ? email.split("@")[0] : "Someone");
      const person = { key: email || (vk ? "vk:" + vk : "anon"), email, name };
      if (!feature && request.method === "GET") return reply(await board(id).aiStatus(person));
      if (feature && request.method === "POST") {
        const r = await board(id).aiRun(feature, body, person);
        return r.error ? reply({ error: r.error }, r.status || 500) : reply(r);
      }
      return reply({ error: "Method not allowed" }, 405);
    }

    m = path.match(/^\/api\/board\/([A-Za-z0-9_-]{1,40})\/(ws|assets|history)(?:\/([a-f0-9]{64}))?$/);
    if (m) {
      const [, id, what, hash] = m;
      if (what === "ws") {
        const headers = new Headers(request.headers);
        headers.set("x-board-id", id);
        headers.set("x-origin", url.origin);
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
