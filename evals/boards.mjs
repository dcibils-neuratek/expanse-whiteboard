// Eval fixtures for Claude on the board. Each cluster case lists the grouping a good facilitator would make;
// the runner shuffles the notes and scores Claude's grouping against it. Catch-up cases are small board
// histories with facts the brief must carry.

export const CLUSTER = [
  { name: "Product feedback", themes: {
    Onboarding: ["Signup asks for too much before I see value", "Took me 20 minutes to invite my team", "The empty board on day one is intimidating", "Tutorial video is too long"],
    Pricing: ["Per-seat pricing punishes us for growing", "Not clear what the Pro plan adds", "Annual discount is hidden", "We need a plan for guests who only comment"],
    Performance: ["Boards with 2,000 stickies lag when zooming", "Export to PDF times out on big boards", "Laggy cursor on hotel wifi"],
    Integrations: ["Want Jira cards from stickies", "Google Drive images should embed", "Need SSO with Okta"],
  } },
  { name: "Sprint retro", themes: {
    "What went well": ["Shipped the billing migration on time", "Pairing on the parser saved days", "Great support from design on the new flow"],
    "What hurt": ["Staging was down for two days", "Too many meetings on Wednesday", "Specs changed mid-sprint twice", "Flaky e2e tests blocked merges"],
    "Try next": ["Freeze scope after planning", "Quarantine flaky tests automatically", "No-meeting Wednesday mornings"],
  } },
  { name: "AI-native operations audit", themes: {
    "Automate now": ["Invoice matching is 100% rules, fully automatable", "Weekly KPI deck is copy-paste from 4 tools", "Lead enrichment done by hand from LinkedIn", "Support ticket triage by keyword"],
    "Human judgement": ["Pricing exceptions for strategic accounts", "Hiring final interviews", "Partner negotiations", "Crisis communications"],
    "Data gaps": ["CRM has 30% duplicate accounts", "No single source for product usage", "Contracts live in email attachments"],
    "Risks": ["Regulated data cannot leave the EU", "Model errors in invoices hit cash flow", "Team fears replacement, low adoption"],
  } },
  { name: "Customer interview notes", themes: {
    "Time pressure": ["'I prep every workshop the night before'", "Wants templates that are ready in 5 minutes", "Hates rebuilding the same board each week"],
    "Remote collaboration": ["Half the team is in another timezone", "Async comments matter more than live sessions", "Wants to see who changed what while she slept"],
    "Executive reporting": ["Needs a one-page summary for the CEO", "Screenshots of boards end up in slides", "Board outcomes get lost after the meeting"],
  } },
  { name: "Spanish: lanzamiento", themes: {
    Marketing: ["Campaña en LinkedIn la semana previa", "Webinar con un cliente de referencia", "Nota de prensa para medios de tecnología"],
    Ventas: ["Capacitar al equipo comercial en el nuevo plan", "Lista de 50 cuentas objetivo", "Descuento de lanzamiento por 30 días"],
    Producto: ["Cerrar los bugs críticos antes del viernes", "Documentación de la API actualizada", "Tour guiado dentro de la app"],
  } },
  { name: "Noisy board with outliers", outliers: ["asdf", "", "lunch?"], themes: {
    Security: ["Rotate the API keys quarterly", "Turn on 2FA for every admin", "Audit who has production access"],
    Hiring: ["Open a senior backend role", "Write the take-home exercise", "Book the onsite panel"],
    Office: ["Fix the meeting room screen", "Order standing desks", "Coffee machine is broken again"],
  } },
  { name: "Facilitator asked for two themes", hint: "Split these into just two groups: quick wins and big bets.", themes: {
    "Quick wins": ["Add keyboard shortcut cheat sheet", "Rename confusing 'Workspace' label", "Default sticky colour per person", "Show board owner on the home page"],
    "Big bets": ["Real-time AI facilitation", "Offline mode with conflict-free sync", "Marketplace for templates", "Native iPad app with pencil"],
  } },
  { name: "Strategy SWOT dump", themes: {
    Strengths: ["Founders have shipped two exits", "Deep AI infrastructure know-how", "Loyal early customers in LATAM"],
    Weaknesses: ["Brand unknown in the US", "Small sales team", "Product depends on one cloud vendor"],
    Opportunities: ["Mid-market companies want AI operating models", "Public sector digitisation budgets", "Partnerships with consultancies"],
    Threats: ["Incumbents bundle AI for free", "Model price drops commoditise features", "Talent poaching by big tech"],
  } },
  { name: "Event planning", themes: {
    Venue: ["Shortlist three venues near the station", "Check wheelchair access", "Confirm AV and projector"],
    Speakers: ["Invite the keynote by Friday", "Collect slides a week before", "Prepare speaker intros"],
    Logistics: ["Order badges and lanyards", "Vegetarian and vegan catering", "Arrange shuttle from the hotel"],
    Promotion: ["Landing page with agenda", "Email the customer list", "Post countdown on LinkedIn"],
  } },
  { name: "Large mixed board", themes: {
    "Reliability": ["Pager fatigue on the data team", "Alerts without runbooks", "Postmortems never get actioned", "Database failover untested", "Backups not restored in a year", "On-call handover is a Slack message"],
    "Developer experience": ["CI takes 40 minutes", "Local setup needs 3 days", "No preview environments", "Monorepo tooling is slow", "Code review queue is 2 days", "Docs are out of date"],
    "Cost": ["Cloud bill grew 60% this quarter", "Idle GPU instances over weekends", "Logging volume is our second biggest cost", "Unused SaaS seats", "Data warehouse queries scan full tables"],
    "Security": ["Secrets in environment files", "No dependency scanning", "Shared admin accounts", "Laptops without disk encryption", "Old employees still in GitHub org"],
  } },
];

const H = 3_600_000;
const NOW = Date.UTC(2026, 11, 15, 12);

/** Builds catch-up cases. Each has a ctx in the Worker's shape plus facts the brief must carry. */
export function catchupCases() {
  const people = { "diego@ex.com": "Diego", "ana@ex.com": "Ana", "lee@ex.com": "Lee" };
  const nameOf = (l) => people[l] || (l || "").split("@")[0] || "someone";
  const me = { email: "lee@ex.com", name: "Lee" };
  const frame = (id, x, y, text) => ({ id, type: "frame", x, y, w: 1000, h: 800, text });
  const note = (id, x, y, text) => ({ id, type: "sticky", x, y, w: 200, h: 200, text });
  return [
    {
      name: "Vote ended and a decision was taken",
      must: [/pricing|usage/i, /vote/i], needsYou: false,
      ctx: {
        title: "Q1 bets", since: NOW - 26 * H, now: NOW, me, nameOf,
        items: [frame("f1", 0, 0, "Q1 bets"), note("a", 40, 80, "Usage-based pricing"), note("b", 300, 80, "Enterprise SSO"), note("c", 560, 80, "Mobile app")],
        log: [{ at: NOW - 20 * H, by: "diego@ex.com", op: "add", ids: ["a", "b", "c"] }, { at: NOW - 3 * H, by: "ana@ex.com", op: "edit", ids: ["a"] }],
        vote: null,
        lastVote: { open: false, voters: 4, by: "diego@ex.com", endedAt: NOW - 2 * H, results: { a: 7, b: 3, c: 1 } },
      },
    },
    {
      name: "Someone asked Lee a question",
      must: [/lee|you/i, /deadline|friday/i], needsYou: true,
      ctx: {
        title: "Launch plan", since: NOW - 8 * H, now: NOW, me, nameOf,
        items: [note("n1", 0, 0, "Press release draft"), note("n2", 240, 0, "Webinar with Acme"),
          { id: "c1", type: "comment", x: 10, y: 10, w: 24, h: 24, msgs: [{ e: "ana@ex.com", n: "Ana", at: NOW - 2 * H, text: "@Lee can you confirm the press release deadline is Friday?" }] }],
        log: [{ at: NOW - 6 * H, by: "ana@ex.com", op: "add", ids: ["n1", "n2"] }, { at: NOW - 2 * H, by: "ana@ex.com", op: "add", ids: ["c1"] }],
        vote: null, lastVote: null,
      },
    },
    {
      name: "Quiet day",
      must: [/little|minor|one|small|only/i], needsYou: false, maxPoints: 2,
      ctx: {
        title: "Roadmap", since: NOW - 24 * H, now: NOW, me, nameOf,
        items: [note("r1", 0, 0, "Offline mode")],
        log: [{ at: NOW - 5 * H, by: "diego@ex.com", op: "move", ids: ["r1"] }],
        vote: null, lastVote: null,
      },
    },
  ];
}

export const CATCHUP_NOW = NOW;
