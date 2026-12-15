# Expanse whiteboard

A team whiteboard in the browser, with live cursors and real-time sync. It includes:

- **Content:** stickies, shapes, text, frames, pen, images, connectors with labels and routing styles, and threaded comments.
- **Layout:** snapping guides, align and distribute, group, lock, and multi-item resize.
- **Getting started:** templates.
- **Output:** PNG and SVG export.
- **Presenting:** frames become slides in reading order (Shift+P, arrow keys); "Present to everyone" makes the room follow along, with leave and rejoin; "Bring everyone to me" pulls every view to yours.
- **Change stamps:** every item records who added it and who last changed it, and when (set by the server, kept out of undo). The selected item shows it; opening a board you have visited before tells you what others changed or removed since, with a button to jump to it. The board also keeps a short activity log, ready for an AI "catch me up".
- **Mentions:** type `@` in a sticky, shape, text or comment to pick a teammate (or write `@someone@company.com`). They get a live nudge if they are on the board, an entry in the inbox on the home page, and an email if email is set up. Links open the board on the item.
- **Facilitation:** voting sessions (on the selection or the whole board, hidden until the facilitator ends the vote, with a ranked list and "select top 3") and a shared timer with pause, +1 min and a chime.
- **Claude (off until switched on per board):** "Cluster" groups selected stickies (or the whole board) into named theme frames, moved for everyone and undone in one step; "Catch me up" writes a short brief of what changed since your last visit (or the last day), each point linked to its items. Claude's edits are stamped "Claude", everyone sees when it is working, and the board menu shows usage and cost.
- **Safety:** a board home page with trash, and restore to any minute in the last 30 days.

- `public/index.html` is the whole board client (no build step). Opened as a plain file it runs single-player and saves to localStorage.
- `public/home.html` is the board list at `/`.
- `src/worker.js` is the Cloudflare Worker:
  - Each board is one SQLite-backed Durable Object (`Board`). It stores items and images, and relays edits, live drags and typing, and presence over a hibernating WebSocket at `/api/board/<id>/ws`.
  - A single `Directory` Durable Object keeps the board list (titles, previews, who is in, trash).

## Run, test and deploy

```bash
npm install
```

```bash
npx wrangler dev
```

```bash
npx playwright test
```

```bash
npx wrangler deploy
```

The tests in `tests/` start `wrangler dev` on port 8788. They then drive real browsers through it:
- two people editing one board live,
- the home page,
- comments,
- templates, layout and connectors,
- export.

## Continuous integration and deploy

`.github/workflows/deploy.yml` runs on every push and pull request. It checks that the Worker builds, then runs the end-to-end tests.

On `main` only, and only after the tests pass, it runs `wrangler deploy`. It needs one repository secret, `CLOUDFLARE_API_TOKEN`: a token made from the "Edit Cloudflare Workers" template. The target account is pinned by `account_id` in `wrangler.jsonc`.

## Restricting it to your team (Cloudflare Access)

Without Access, anyone with the URL can open and edit every board. To limit the app to your team:

1. In the Cloudflare dashboard, go to Workers & Pages → expanse-whiteboard → Settings → Domains & Routes. On the workers.dev route, enable Cloudflare Access.
   - Alternatively, in Zero Trust → Access → Applications, add a self-hosted application for the Worker's hostname.
2. Edit the application's policy so it allows your team, for example by emails ending in your company domain.
3. Copy two values:
   - the application's **Audience (AUD) tag**,
   - your **team domain**, `<team>.cloudflareaccess.com`.
4. Put them in `wrangler.jsonc` under `vars` as `ACCESS_AUD` and `ACCESS_TEAM_DOMAIN`, then deploy.

With both set, the Worker verifies the Access JWT on every request, using RS256 against your team's certificates. It rejects requests without a valid token, even ones that bypass Access through another route. People then appear under their real email in the facepile and on the board list. With either value empty, the Worker trusts no identity and the app is open.

## Mention emails

Mentions always land in the in-app inbox. To also send email, the Worker uses [Resend](https://resend.com):

1. In Resend, add and verify your sending domain (it adds the DNS records for you when the domain is on Cloudflare), then create an API key with sending access.
2. In the Cloudflare dashboard, open Workers & Pages → expanse-whiteboard → Settings → Variables and Secrets, and add three **secrets** (secrets survive deploys; plain variables set there are overwritten by the next deploy):
   - `RESEND_API_KEY`: the key from step 1.
   - `EMAIL_FROM`: the sender, e.g. `Expanse <expanse@yourcompany.com>` on the verified domain.
   - `EMAIL_DOMAINS`: the recipient domains allowed to get email, comma-separated, e.g. `yourcompany.com`. Nobody else is emailed, so the app cannot be used to send mail to strangers.

Each person gets at most 30 mention emails a day, and the same mention on the same item is not repeated within ten minutes. Without Cloudflare Access, people type their own email when they join a board, so treat the inbox as convenience, not privacy: it only shows text that is already on the team's boards.

## Claude

Claude features call the Anthropic API from the Worker. Nothing is sent until someone switches Claude on for a board (board menu → Claude on this board) and then asks it to do something; it then sees only that board.

1. In the [Claude Console](https://platform.claude.com), create an API key for this app and set a monthly spend limit for its workspace.
2. In the Cloudflare dashboard, open Workers & Pages → expanse-whiteboard → Settings → Variables and Secrets, and add the **secret** `ANTHROPIC_API_KEY`. Optionally add `AI_DAILY_LIMIT` (default 50): Claude actions per person per day, across all boards.

Every action is logged on its board with tokens and cost (Opus 5.5 at list price). Expect a few cents per action (Claude thinks before answering, and thinking is billed as output); the eval prints real numbers. Without Cloudflare Access the daily allowance is keyed on what the browser reports, so it guards against accidents, not abuse: the Console spend limit is the hard cap. Without the key, the features say Claude is not set up.

Tests run with `AI_MOCK=1`, which swaps the model for a predictable stand-in (themes by colour, a list of log entries), so CI never calls the API. The prompts are checked against real boards with the eval set: `ANTHROPIC_API_KEY=... node evals/run.mjs` runs 10 clustering boards and 3 catch-up histories against the model, prints a pass/fail table with token cost, and saves results to `evals/results/`. `node evals/run.mjs --mock` checks the runner without a key.

## Sync model

- Last writer wins per item. Undo history is a list of per-item patches, so undoing reverts only your own changes.
- A drag or a text edit is broadcast live and stored only on release or when you click away.
- Edits made while offline are queued and re-sent on reconnect.
- Comment threads merge replies by id on the server, so two people replying at once both land.
- Restoring a board uses Durable Object point-in-time recovery. Everyone connected reloads onto the restored state. `wrangler dev` does not support it, so it only works when deployed.
