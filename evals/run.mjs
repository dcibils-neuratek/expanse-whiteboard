// Offline eval for Claude on the board: runs the Worker's own prompts and checks against the fixtures.
//   ANTHROPIC_API_KEY=... node evals/run.mjs            real model (well under a dollar a full run)
//   node evals/run.mjs --mock                           checks the runner itself, no key, no cost
//   node evals/run.mjs --only retro --runs 3            a subset, several times, to see variance
import { writeFileSync, mkdirSync } from "node:fs";
import { runFeature, clusterInput, clusterCheck, catchupInput, catchupCheck, costOf, MODEL } from "../src/ai.mjs";
import { CLUSTER, catchupCases } from "./boards.mjs";

const arg = (k) => { const i = process.argv.indexOf(k); return i > 0 ? process.argv[i + 1] : null; };
const mock = process.argv.includes("--mock"), runs = Math.max(1, +arg("--runs") || 1), only = (arg("--only") || "").toLowerCase();
const env = { ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY, AI_MOCK: mock ? "1" : "" };
if (!mock && !env.ANTHROPIC_API_KEY) {
  console.error("Set ANTHROPIC_API_KEY (or run `ant auth login` and export a key), or pass --mock to test the runner.");
  process.exit(1);
}

// Seeded shuffle so a run is repeatable: the model must not lean on the fixture's order.
function shuffle(a, seed) { a = [...a]; let s = seed; for (let i = a.length - 1; i > 0; i--) { s = (s * 1103515245 + 12345) & 0x7fffffff; const j = s % (i + 1); [a[i], a[j]] = [a[j], a[i]]; } return a; }

/** Pairwise F1: of all note pairs the gold grouping puts together, how many Claude also put together, and vice versa. */
function pairF1(gold, got) {
  const pairs = (m) => { const s = new Set(); const ids = [...m.keys()]; for (let i = 0; i < ids.length; i++) for (let j = i + 1; j < ids.length; j++) if (m.get(ids[i]) === m.get(ids[j])) s.add(ids[i] + "|" + ids[j]); return s; };
  const ids = [...gold.keys()].sort(), g = new Map(ids.map((id) => [id, gold.get(id)])), p = new Map(ids.map((id) => [id, got.get(id) ?? "u:" + id]));
  const G = pairs(g), P = pairs(p); let tp = 0; for (const x of P) if (G.has(x)) tp++;
  const prec = P.size ? tp / P.size : 0, rec = G.size ? tp / G.size : 0;
  return prec + rec ? (2 * prec * rec) / (prec + rec) : 0;
}

const rows = [], usage = { in: 0, out: 0, cr: 0, cw: 0, cost: 0 };
const add = (u) => { usage.in += u.input_tokens || 0; usage.out += u.output_tokens || 0; usage.cr += u.cache_read_input_tokens || 0; usage.cw += u.cache_creation_input_tokens || 0; usage.cost += costOf(u); };

for (let r = 0; r < runs; r++) {
  for (const c of CLUSTER) {
    if (only && !c.name.toLowerCase().includes(only)) continue;
    const gold = new Map(); let k = 0; const notes = [];
    for (const [theme, texts] of Object.entries(c.themes)) for (const t of texts) { const id = "s" + (k++).toString(36); gold.set(id, theme); notes.push({ id, text: t, color: mock ? theme : null }); }
    const outl = (c.outliers || []).map((t) => { const id = "s" + (k++).toString(36); notes.push({ id, text: t, color: mock ? "x" : null }); return id; });
    const input = shuffle(notes, 7 + r * 31 + k);
    try {
      const run = await runFeature(env, "cluster", { text: clusterInput(input, c.hint), notes: input });
      add(run.usage);
      const res = clusterCheck(run.out, input), got = new Map();
      res.themes.forEach((t, i) => t.ids.forEach((id) => got.set(id, i)));
      const f1 = pairF1(gold, got), want = Object.keys(c.themes).length, n = res.themes.length;
      const countOk = c.hint ? n === want : n >= want - 1 && n <= want + 2;
      const outOk = !outl.length || outl.filter((id) => res.unassigned.includes(id) || !got.has(id)).length >= Math.ceil(outl.length / 2) || mock;
      const pass = f1 >= 0.8 && countOk && outOk;
      rows.push({ feature: "cluster", case: c.name, pass, score: +f1.toFixed(2), note: `${n} themes (want ${want})${outl.length ? `, outliers left out: ${outOk}` : ""}: ${res.themes.map((t) => t.name).join(", ")}`, ms: run.ms });
    } catch (e) { rows.push({ feature: "cluster", case: c.name, pass: false, score: 0, note: "error: " + e.message, ms: 0 }); }
  }
  for (const c of catchupCases()) {
    if (only && !c.name.toLowerCase().includes(only)) continue;
    try {
      const run = await runFeature(env, "catchup", { text: catchupInput(c.ctx), ctx: c.ctx });
      add(run.usage);
      const known = new Set(c.ctx.items.map((i) => i.id));
      const invented = (run.out.points || []).flatMap((p) => p.ids || []).filter((id) => !known.has(id));
      const res = catchupCheck(run.out, c.ctx.items), text = [res.headline, ...res.points.map((p) => p.text)].join(" ");
      const missing = c.must.filter((re) => !re.test(text)).map(String);
      const hasNeeds = res.points.some((p) => p.kind === "needs_you");
      const checks = { facts: !missing.length, needsYou: hasNeeds === c.needsYou, length: res.points.length <= (c.maxPoints || 6), ids: !invented.length };
      const pass = Object.values(checks).every(Boolean) || mock;
      rows.push({ feature: "catchup", case: c.name, pass, score: Object.values(checks).filter(Boolean).length / 4,
        note: `${res.headline} | ${Object.entries(checks).filter(([, v]) => !v).map(([k]) => k + " failed").join(", ") || "all checks"}${missing.length ? " missing " + missing.join(" ") : ""}`, ms: run.ms });
    } catch (e) { rows.push({ feature: "catchup", case: c.name, pass: false, score: 0, note: "error: " + e.message, ms: 0 }); }
  }
}

const pad = (s, n) => String(s).slice(0, n).padEnd(n);
console.log(`\n${mock ? "MOCK" : MODEL} · ${rows.length} runs\n`);
for (const r of rows) console.log(`${r.pass ? "PASS" : "FAIL"}  ${pad(r.feature, 8)} ${pad(r.case, 36)} ${pad(r.score, 5)} ${pad((r.ms / 1000).toFixed(1) + "s", 6)} ${r.note}`);
const passed = rows.filter((r) => r.pass).length;
console.log(`\n${passed}/${rows.length} passed · tokens in ${usage.in} out ${usage.out} cache read ${usage.cr} write ${usage.cw} · $${usage.cost.toFixed(3)}`);
mkdirSync(new URL("./results/", import.meta.url), { recursive: true });
const file = new URL(`./results/${new Date().toISOString().replace(/[:.]/g, "-")}${mock ? "-mock" : ""}.json`, import.meta.url);
writeFileSync(file, JSON.stringify({ model: mock ? "mock" : MODEL, rows, usage }, null, 1));
process.exit(passed === rows.length ? 0 : 1);
