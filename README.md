# PDI proxy (not the public Surge site)

Node service that the AI Invoice Import static app calls over HTTPS:

- `POST /extract` — Grok vision invoice reading (uses `XAI_API_KEY` from the environment)
- `POST /pdi/link` / `test` / `unlink` / `GET /pdi/status` — store a real C-Store login, encrypted at rest (AES-256-GCM)
- `POST /pdi/import` — Playwright worker that imports a Tripi EDI file and applies prices (first live run must be supervised)

The API key and the encryption key never ship to Surge. Default listen address is `127.0.0.1:8787`. A Cloudflare quick tunnel makes it reachable from the public site. Quick tunnels (and this process) **do not survive a box restart**; the public URL also changes if the tunnel is recreated.

`PDI_DRY_RUN=1` exercises login/import without contacting a live store.


## Render (production)

The public proxy is a **free** Render web service. Set these environment variables on Render, never in the repo:

- `XAI_API_KEY` — xAI Grok key
- `PDI_CRED_KEY` — 32-byte key as 64 hex characters
- `CORS_ORIGINS` — `https://tpm-ai-invoice-import.surge.sh,https://tpm-pricesync.surge.sh`
- `DATABASE_URL` — internal URL of the free Render Postgres instance (`pdi-proxy-db`)
- `PORT` is provided by Render

The free web service sleeps when idle (cold start about 30–60 seconds). The site shows “Waking up AI…” and retries `/health`. The free Postgres instance expires after 30 days unless upgraded. Live PDI C-Store writes need Chromium, which does not fit on the free Node instance; AI extraction still runs without it.
