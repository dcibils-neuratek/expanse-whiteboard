# Expanse whiteboard

A team whiteboard in the browser: stickies, shapes, frames, connectors, pen, with live cursors and real-time sync.

- `public/index.html` is the whole client (no build step). Opened as a plain file it runs single-player and saves to localStorage.
- `src/worker.js` is the Cloudflare Worker. `/` redirects to a new board at `/b/<id>`. Each board is one Durable Object (SQLite-backed). It stores the items and relays edits, live drags and typing, and presence (cursor, selection, viewport, name) over a hibernating WebSocket at `/api/board/<id>/ws`.

## Run and deploy

```bash
npm install
```

```bash
npx wrangler dev
```

```bash
npx wrangler deploy
```

## Continuous deploy

Every push to `main` deploys through `.github/workflows/deploy.yml`, which builds first, then runs `wrangler deploy`. You can also start it by hand from the Actions tab. It needs one repository secret, `CLOUDFLARE_API_TOKEN`: a token made from the "Edit Cloudflare Workers" template. The target account is pinned by `account_id` in `wrangler.jsonc`.

## Sync model

- Last writer wins per item. Undo history is a list of per-item patches, so undoing reverts only your own changes.
- A drag or a text edit is broadcast live and stored only on release or when you click away.
- Edits made while offline are queued and re-sent on reconnect.
- There are no accounts. Anyone with a board's link can edit it. Add Cloudflare Access in front of the Worker to limit the app to your team.
