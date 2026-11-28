# PDI proxy (not the public Surge site)

Node service that the AI Invoice Import static app calls over HTTPS:

- `POST /extract` — Grok vision invoice reading (uses `XAI_API_KEY` from the environment)
- `POST /pdi/link` / `unlink` / `GET /pdi/status` — store a real C-Store login, encrypted at rest (AES-256-GCM)
- `POST /pdi/test` and `POST /pdi/import` — enqueue jobs; a box-side worker polls `/worker/claim` and runs Playwright
- `GET /pdi/jobs/:id` — job status for the site (never includes credentials)

The API key, encryption key, database URL, and worker token never ship to Surge.

## Render (production)

The public proxy is a **free** Render web service at `https://tpm-pdi-proxy.onrender.com`. Set these environment variables on Render, never in the repo:

- `XAI_API_KEY` — xAI Grok key
- `PDI_CRED_KEY` — 32-byte key as 64 hex characters
- `CORS_ORIGINS` — `https://tpm-ai-invoice-import.surge.sh,https://tpm-pricesync.surge.sh`
- `DATABASE_URL` — **Internal** Database URL of the free Render Postgres instance (`pdi-proxy-db`)
- `WORKER_TOKEN` — shared secret for the box worker (same value as on the box)
- `PORT` is provided by Render; `HOST` should be `0.0.0.0`

The free web service sleeps when idle (cold start about 30–60 seconds). The site shows “Waking up AI…” and retries `/health`. `/health` reports `persistence: "postgres"` when `DATABASE_URL` is set, and `pdiWorker: true` when the box worker has heartbeated in the last 45 seconds.

The free Postgres instance expires after 30 days unless upgraded.

## Human verification (Cloudflare Turnstile)

C-Store sign-in shows a Cloudflare “Verify you are human” checkbox. The box worker fills the username and password, then pauses the job in `needs_human_verification`. The site shows a live, cropped view of that widget (password is never included). Clicks on that image are relayed to the headed Chrome window. Only the job owner’s session can view the frame or send clicks. The job times out after 3 minutes if the box is not ticked.

## Box worker (free C-Store login / import)

Render’s free Node instance has no Chromium. A worker on this box (`bin/box-worker.mjs`, kept alive by `supervise.sh`) polls the proxy over **outbound HTTPS only**, presents `WORKER_TOKEN`, receives the decrypted login only for that request, runs the C-Store login or import headlessly, and posts status back.

**This only works while the box is up.** If the box is replaced or the supervisor is not running, Test connection and live imports will wait and then fail with a worker-offline message. The first real import against a live store must be supervised: post-login selectors have not been verified on C-Store.

`PDI_DRY_RUN=1` still exercises the Playwright module without contacting a live store, but the production worker does not set it.
