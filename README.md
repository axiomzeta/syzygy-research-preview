# Syzygy Research Preview

**Syzygy-PMT · Planetary Manifold Telemetry workbench (HRM 4.0)** — gated subscriber access.

> **Access model: use-only.** This service runs on our servers. Subscribers use the
> full workbench in their browser; no code is downloadable. There is intentionally
> no source-export surface in this build.

## How access works

1. Subscriber purchases the **Syzygy Research Preview** subscription ($99/mo) via Stripe.
2. The Stripe webhook (`POST /api/stripe/webhook`) provisions a per-subscriber key
   (`syz_…`) automatically.
3. The subscriber is redirected to `/welcome?session_id=…`, which reveals their key once.
4. They sign in at `/login` with email + key and receive an httpOnly session cookie (24h).
5. **Every route** — the React workbench, all `/api/*` endpoints, static assets — is
   gated by `requireSubscriber`. Only `/api/health`, `/login`, `/welcome`,
   `/api/auth/*`, `/api/checkout`, and the Stripe webhook are public.
6. Cancelling the subscription deactivates the key via webhook (plus a live
   Stripe re-check on each login, so missed webhooks can't leave stale access).

Subscriber keys live in SQLite (`$DATA_DIR/subscribers.db`, default `./data/`).
On Render, mount a persistent disk at `/data` and set `DATA_DIR=/data`.

## Environment

| Variable | Purpose |
|---|---|
| `PORT` | Server port (Render injects) |
| `NODE_ENV` | `production` on Render |
| `GEMINI_API_KEY` | Server-side Gemini key for the AI features |
| `STRIPE_SECRET_KEY` | Stripe secret key (webhook verification, checkout, subscription checks) |
| `STRIPE_WEBHOOK_SECRET` | Webhook signing secret from the Stripe dashboard |
| `STRIPE_PRICE_ID` | Price for the research-preview subscription |
| `APP_URL` | Public URL, e.g. `https://syzygy-preview.onrender.com` (checkout redirects) |
| `DATA_DIR` | Subscriber DB directory (Render disk mount) |
| `TELEMETRY_API_KEY` | Optional: required bearer key for telemetry ingestion endpoints |

## Run locally

```bash
npm install
npm run dev        # vite + express via tsx
```

## Deploy (Render)

- Web service, Node 22, build: `npm install --legacy-peer-deps && npm run build`,
  start: bundled server (see below).
- Attach a persistent disk at `/data`; set `DATA_DIR=/data`.
- Health check: `/api/health`.
- In the Stripe dashboard, point the webhook at `https://<app>/api/stripe/webhook`
  for events: `checkout.session.completed`, `customer.subscription.updated`,
  `customer.subscription.deleted`.

## Production start

`npm start` runs `tsx server.ts`. For production, bundle first:

```bash
npx esbuild server.ts --bundle --platform=node --format=cjs --packages=external \
  --outfile=dist-server/server.cjs
node dist-server/server.cjs
```

## What was removed for the research-preview build

- `src/components/PythonScriptModal.tsx` + `src/engine/pythonExport.ts` (the Python
  source viewer/exporter) and all UI entry points — subscribers cannot download
  the HRM implementation.
