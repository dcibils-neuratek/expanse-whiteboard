// Claude on the board: prompts, output schemas, input packing, validation and a mock.
// Shared by the Worker (src/worker.js) and the offline eval (evals/run.mjs), so both run the same code.
import Anthropic from "@anthropic-ai/sdk";

export const MODEL = "claude-opus-5-5";
export const PRICE = { in: 4, out: 20, cacheRead: 0.2, cacheWrite: 5 }; // USD per million tokens, Opus 5.5
export const FEATURES = {
  cluster: { effort: "medium", maxTokens: 8000 },
  catchup: { effort: "low", maxTokens: 4000 },
};

const clip = (s, n) => (typeof s === "string" ? s.replace(/\s+/g, " ").trim().slice(0, n) : "");
const ago = (ms) => {
  const m = Math.round(ms / 60000);
  return m < 60 ? `${m} min ago` : m < 1440 ? `${Math.round(m / 60)} h ago` : `${Math.round(m / 1440)} days ago`;
};

/* ---------------- cluster: group stickies into themes ---------------- */

const CLUSTER_SYSTEM = `You organise sticky notes from a team whiteboard into themes.

Group the notes by what they are about, not by colour, author or wording. Each theme should be something a facilitator would write on a frame: a short name of one to four words in sentence case, plus a one-sentence summary of what the notes in it share.

Rules:
- Use between 2 and 8 themes. Prefer fewer, clearer themes over many thin ones; a theme needs at least 2 notes.
- Every note id appears in exactly one theme, or in "unassigned" if it fits nowhere (empty, unreadable, or a lone outlier).
- Use only the ids given. Write theme names and summaries in the language most of the notes are written in.
- If the person asked for a number of themes or a way of grouping, follow it.`;

export const CLUSTER_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["themes", "unassigned"],
  properties: {
    themes: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["name", "summary", "ids"],
        properties: { name: { type: "string" }, summary: { type: "string" }, ids: { type: "array", items: { type: "string" } } },
      },
    },
    unassigned: { type: "array", items: { type: "string" } },
  },
};

export function clusterInput(notes, hint) {
  const lines = notes.map((n) => `${n.id}\t${clip(n.text, 300) || "(empty)"}`).join("\n");
  return `${notes.length} notes, one per line as id<TAB>text:\n\n${lines}` + (hint ? `\n\nThe person asked: ${clip(hint, 300)}` : "");
}

export function clusterCheck(out, notes) {
  const known = new Set(notes.map((n) => n.id)), used = new Set();
  const themes = [];
  for (const t of Array.isArray(out && out.themes) ? out.themes : []) {
    const ids = (Array.isArray(t.ids) ? t.ids : []).filter((id) => known.has(id) && !used.has(id));
    ids.forEach((id) => used.add(id));
    if (ids.length) themes.push({ name: clip(t.name, 60) || "Theme", summary: clip(t.summary, 240), ids });
  }
  const unassigned = [...known].filter((id) => !used.has(id));
  return { themes: themes.slice(0, 12), unassigned };
}

// Deterministic stand-in for tests and local work without a key: groups by colour.
function clusterMock(notes) {
  const by = new Map();
  for (const n of notes) { const k = n.color || "none"; if (!by.has(k)) by.set(k, []); by.get(k).push(n.id); }
  const names = ["First theme", "Second theme", "Third theme", "Fourth theme", "Fifth theme"];
  return { themes: [...by.values()].map((ids, i) => ({ name: names[i] || `Theme ${i + 1}`, summary: "Grouped by the test stand-in.", ids })), unassigned: [] };
}

/* ---------------- catch me up: what happened since a time ---------------- */

const CATCHUP_SYSTEM = `You brief someone who has been away from a team whiteboard on what happened since they last looked.

You get the board's activity since then (who added, edited, moved or deleted what), the items involved with their text and the frame they sit in, vote results, and new comments. Write a short briefing for the person ("you").

Rules:
- Lead with decisions and outcomes (a vote that ended, a frame that was reorganised), then notable changes, then anything that needs them (a question or @mention addressed to them).
- At most 6 points, each one or two plain sentences. Name people. Quote item text briefly where it helps.
- Attach the ids of the items each point is about, using only ids given. Deleted items have no ids to attach.
- Do not invent anything that is not in the input. If little happened, say so in one point.
- Write in the language most of the board is written in.`;

export const CATCHUP_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["headline", "points"],
  properties: {
    headline: { type: "string" },
    points: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["kind", "text", "ids"],
        properties: {
          kind: { type: "string", enum: ["decision", "change", "needs_you"] },
          text: { type: "string" },
          ids: { type: "array", items: { type: "string" } },
        },
      },
    },
  },
};

/** Pack what happened since `since` into text for the model. `ctx` = { title, items, log, vote, lastVote, since, now, me, nameOf } */
export function catchupInput(ctx) {
  const { items, log, since, now, me } = ctx;
  const name = (l) => (!l ? "someone" : l === me.email || l === me.name ? "you" : ctx.nameOf(l));
  const byId = new Map(items.map((i) => [i.id, i]));
  const frames = items.filter((i) => i.type === "frame");
  const frameOf = (i) => {
    const f = frames.find((f) => f !== i && i.x >= f.x && i.y >= f.y && i.x + (i.w || 0) <= f.x + f.w && i.y + (i.h || 0) <= f.y + f.h);
    return f ? clip(f.text, 60) : "";
  };
  const say = (i) => {
    if (!i) return "(deleted)";
    const t = i.type === "comment" ? "comment" : i.type === "line" ? "connector" : i.type;
    const where = frameOf(i);
    return `${i.id} ${t}${where ? ` in "${where}"` : ""}: "${clip(i.text, 160) || ""}"`;
  };
  const out = [`Board: "${clip(ctx.title, 120)}". Away since ${ago(now - since)}. You are ${me.name || me.email || "the reader"}.`];
  const recent = (log || []).filter((e) => e && e.at > since);
  out.push(`\nActivity (${recent.length} entries):`);
  for (const e of recent.slice(-80)) {
    const ids = (e.ids || []).slice(0, 25);
    out.push(`- ${ago(now - e.at)}, ${name(e.by)} ${{ add: "added", edit: "edited", move: "moved", del: "deleted" }[e.op] || e.op} ${e.ids.length} item(s)` +
      (e.op === "del" ? "" : ":\n" + ids.map((id) => "    " + say(byId.get(id))).join("\n")));
  }
  for (const v of [ctx.vote, ctx.lastVote]) {
    if (!v || !v.endedAt || v.endedAt < since || !v.results) continue;
    const ranked = Object.entries(v.results).sort((a, b) => b[1] - a[1]).slice(0, 8);
    out.push(`\nVote ended ${ago(now - v.endedAt)} (${v.voters} voters):\n` + ranked.map(([id, n]) => `- ${n} votes: ${say(byId.get(id))}`).join("\n"));
  }
  if (ctx.vote && ctx.vote.open) out.push(`\nA vote is running now (started by ${name(ctx.vote.by)}).`);
  const msgs = [];
  for (const c of items) if (c.type === "comment") for (const m of c.msgs || []) if (m && !m.del && m.at > since) msgs.push({ c, m });
  if (msgs.length) out.push(`\nNew comments:\n` + msgs.slice(-30).map(({ c, m }) => `- ${c.id} ${name(m.e || m.n)}${c.resolved ? " (thread resolved)" : ""}: "${clip(m.text, 240)}"`).join("\n"));
  return out.join("\n");
}

export function catchupCheck(out, items) {
  const known = new Set(items.map((i) => i.id));
  const points = (Array.isArray(out && out.points) ? out.points : []).slice(0, 6).map((p) => ({
    kind: ["decision", "change", "needs_you"].includes(p.kind) ? p.kind : "change",
    text: clip(p.text, 400),
    ids: [...new Set((Array.isArray(p.ids) ? p.ids : []).filter((id) => known.has(id)))].slice(0, 40),
  })).filter((p) => p.text);
  return { headline: clip(out && out.headline, 160) || "Here is what changed", points };
}

function catchupMock(ctx) {
  const recent = (ctx.log || []).filter((e) => e.at > ctx.since);
  const people = [...new Set(recent.map((e) => ctx.nameOf(e.by)))];
  return {
    headline: `${recent.length} updates from ${people.join(", ") || "nobody"}`,
    points: recent.slice(-6).map((e) => ({ kind: "change", text: `${ctx.nameOf(e.by)} ${e.op === "del" ? "deleted" : e.op === "add" ? "added" : e.op === "move" ? "moved" : "edited"} ${e.ids.length} item(s).`, ids: e.op === "del" ? [] : e.ids })),
  };
}

/* ---------------- one call ---------------- */

const SPEC = {
  cluster: { system: CLUSTER_SYSTEM, schema: CLUSTER_SCHEMA, mock: (a) => clusterMock(a.notes) },
  catchup: { system: CATCHUP_SYSTEM, schema: CATCHUP_SCHEMA, mock: (a) => catchupMock(a.ctx) },
};

export class AiError extends Error {
  constructor(message, status = 502) { super(message); this.status = status; }
}

/**
 * Run one feature. Returns { out, usage, model, ms }.
 * env: { ANTHROPIC_API_KEY, AI_MOCK }. args.text is the packed input; args.notes / args.ctx feed the mock.
 */
export async function runFeature(env, feature, args) {
  const spec = SPEC[feature], cfg = FEATURES[feature];
  const t0 = Date.now();
  if (env.AI_MOCK === "1") {
    return { out: spec.mock(args), usage: { input_tokens: 0, output_tokens: 0 }, model: "mock", ms: Date.now() - t0 };
  }
  if (!env.ANTHROPIC_API_KEY) throw new AiError("Claude is not set up yet: the ANTHROPIC_API_KEY secret is missing.", 503);
  const client = new Anthropic({ apiKey: env.ANTHROPIC_API_KEY, maxRetries: 2, timeout: 90_000 });
  let res;
  try {
    res = await client.beta.messages.create({
      model: MODEL,
      max_tokens: cfg.maxTokens,
      // if a safety classifier declines, the API retries on its default fallback model inside the same call
      betas: ["server-side-fallback-2026-07-01"],
      fallbacks: "default",
      output_config: { effort: cfg.effort, format: { type: "json_schema", schema: spec.schema } },
      cache_control: { type: "ephemeral" },
      system: [{ type: "text", text: spec.system }],
      messages: [{ role: "user", content: args.text }],
    });
  } catch (e) {
    if (e instanceof Anthropic.AuthenticationError) throw new AiError("Claude's API key was refused. Check the ANTHROPIC_API_KEY secret.", 503);
    if (e instanceof Anthropic.RateLimitError) throw new AiError("Claude is busy right now. Try again in a minute.", 429);
    if (e instanceof Anthropic.APIError) throw new AiError(`Claude could not answer (${e.status ?? "network"}). Try again.`, 502);
    throw e;
  }
  if (res.stop_reason === "refusal") throw new AiError("Claude declined this request.", 422);
  if (res.stop_reason === "max_tokens") throw new AiError("The board is too large for one pass. Select fewer items and try again.", 413);
  const text = res.content.filter((b) => b.type === "text").map((b) => b.text).join("");
  let out;
  try { out = JSON.parse(text); } catch { throw new AiError("Claude's answer could not be read. Try again.", 502); }
  return { out, usage: res.usage || {}, model: res.model || MODEL, ms: Date.now() - t0 };
}

export const costOf = (u) =>
  ((u.input_tokens || 0) * PRICE.in + (u.output_tokens || 0) * PRICE.out +
   (u.cache_read_input_tokens || 0) * PRICE.cacheRead + (u.cache_creation_input_tokens || 0) * PRICE.cacheWrite) / 1e6;
