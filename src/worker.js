import { DurableObject } from "cloudflare:workers";
import PAGE from "../public/index.html";

// One Durable Object per board. It keeps the board's items in its own storage,
// relays live cursors/drags between everyone connected, and survives hibernation.

const ID = /^[A-Za-z0-9_-]{1,40}$/;
const TYPES = new Set(["sticky", "text", "shape", "frame", "pen", "line"]);
const COLORS = ["#ff2e7e", "#1f6bff", "#ff8a00", "#7a5cff", "#00a37a", "#e5484d", "#0092b8", "#b8860b"];
const MAX_ITEMS = 5000;
const MAX_ITEM_BYTES = 200_000;

const json = (o) => JSON.stringify(o);
const randomId = () => {
  const a = "abcdefghjkmnpqrstuvwxyz23456789";
  const b = crypto.getRandomValues(new Uint8Array(10));
  return Array.from(b, (n) => a[n % a.length]).join("");
};

function validItem(i) {
  return (
    i && typeof i === "object" && !Array.isArray(i) &&
    typeof i.id === "string" && ID.test(i.id) && TYPES.has(i.type) &&
    json(i).length <= MAX_ITEM_BYTES
  );
}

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

  peers(except) {
    const out = [];
    for (const ws of this.ctx.getWebSockets()) {
      if (ws === except) continue;
      const a = ws.deserializeAttachment();
      if (a) out.push(a);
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

  async fetch(request) {
    if (request.headers.get("Upgrade") !== "websocket") {
      return new Response("Expected a WebSocket", { status: 426 });
    }
    await this.load();
    const others = this.peers();
    const used = new Set(others.map((p) => p.color));
    const color = COLORS.find((c) => !used.has(c)) ?? COLORS[others.length % COLORS.length];
    const me = { id: randomId(), color, p: {} };

    const [client, server] = Object.values(new WebSocketPair());
    this.ctx.acceptWebSocket(server);
    server.serializeAttachment(me);
    server.send(json({ t: "init", you: me, title: this.title, items: [...this.items.values()], peers: others }));
    this.broadcast({ t: "join", peer: me }, server);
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
        const items = m.items.filter(validItem);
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
        if (items.length) this.broadcast({ t: "put", id: me.id, items }, ws);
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
        if (ids.length) this.broadcast({ t: "del", id: me.id, ids }, ws);
        return;
      }
      case "title": {
        if (typeof m.title !== "string") return;
        await this.load();
        this.title = m.title.slice(0, 120);
        await this.ctx.storage.put("title", this.title);
        this.broadcast({ t: "title", title: this.title }, ws);
        return;
      }
      case "ping":
        ws.send(json({ t: "pong" }));
        return;
    }
  }

  async webSocketClose(ws, code) {
    const me = ws.deserializeAttachment();
    if (me) this.broadcast({ t: "leave", id: me.id }, ws);
    try { ws.close(code === 1005 ? 1000 : code, "bye"); } catch {}
  }

  async webSocketError(ws) {
    const me = ws.deserializeAttachment();
    if (me) this.broadcast({ t: "leave", id: me.id }, ws);
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === "/") {
      return Response.redirect(`${url.origin}/b/${randomId()}`, 302);
    }
    const m = url.pathname.match(/^\/api\/board\/([A-Za-z0-9_-]{1,40})\/ws$/);
    if (m) {
      const stub = env.BOARD.get(env.BOARD.idFromName(m[1]));
      return stub.fetch(request);
    }
    if (/^\/b\/[A-Za-z0-9_-]{1,40}\/?$/.test(url.pathname)) {
      return new Response(PAGE, {
        headers: {
          "content-type": "text/html; charset=utf-8",
          "cache-control": "no-cache",
          "x-content-type-options": "nosniff",
          "referrer-policy": "same-origin",
        },
      });
    }
    return new Response("Not found", { status: 404 });
  },
};
