# Spectre

Bulk WhatsApp campaigns to **opted-in** contacts, sent through Meta's official
**WhatsApp Business Platform (Cloud API)**. Spectre is built so the account stays in good
standing: it enforces consent, Meta's messaging limits and quality signals instead of trying
to get around them. Background: [docs/whatsapp-bulk-messaging-research.md](docs/whatsapp-bulk-messaging-research.md).

## Quick start (dry run, no Meta account needed)

```bash
npm install
npm start            # http://localhost:3000
```

On first start, set `ADMIN_EMAIL` and `ADMIN_PASSWORD` (12+ characters) to create your login,
or run `npm run user:add -- you@example.com`. For example:

```bash
ADMIN_EMAIL=you@example.com ADMIN_PASSWORD='choose-a-long-one' npm start
```

With no access token, Spectre runs in **dry run** mode. Nothing leaves the server, sample
templates are provided, and delivery/read receipts are simulated. Numbers ending in `0000`
fail as "not on WhatsApp". Try it with `examples/contacts.csv`, default country `ZA`.

Requires Node 22.13+ (uses the built-in `node:sqlite`).

```bash
npm test             # 42 tests
npm run typecheck
```

## How it works

1. **Import contacts** (CSV). Each row needs an opt-in record (`opt_in_at` + `opt_in_source`),
   or the importer confirms for the whole file where the contacts opted in. Rows without consent
   are rejected. People who opted out are never re-subscribed by an import.
2. **Sync templates** from your WhatsApp Business Account. Only `APPROVED` templates can be used.
3. **Create a campaign**: pick a template and fill each `{{variable}}` from a contact field (any
   CSV column) or fixed text, with an optional fallback. Preview it, then launch now or schedule it.
4. **The send worker** delivers it within the limits listed below.
5. **The webhook** updates delivered/read/failed, handles STOP/START replies, and reacts to
   quality and template changes.

## Built-in safeguards

| Safeguard | Behaviour |
|---|---|
| Consent gate | No opt-in record, no import. Opt-outs are permanent until the person sends START. |
| Messaging limit | Counts unique people reached in a rolling 24h against Meta's tier (read from the API or webhook, or your own lower cap). Anything over the limit waits for the next window. |
| Quality | YELLOW halves the daily budget. RED or FLAGGED puts **all sending on hold** until a person clears it. |
| Frequency cap | At most `MARKETING_CAP_PER_WEEK` marketing messages per person per 7 days. |
| Send window | Only sends between `SEND_WINDOW_START_HOUR` and `SEND_WINDOW_END_HOUR` (`TZ`). |
| SA marketing hours | `MARKETING_HOURS=za`: marketing only Mon–Fri 08–20, Sat 09–13, never Sundays or SA public holidays (CPA Reg. 4). Utility messages unaffected. |
| Throughput | `SEND_RATE_PER_SECOND`, with backoff on rate-limit errors (130429, 80007, 131056). |
| Error handling | 131050 (user stopped marketing) → opt-out. 131049/131026 → fail, never retried. Template errors (132xxx) → pause that campaign. Account errors (131048 spam limit, 368, 131031, 190…) → hold everything. |
| Broken messages | A contact missing a variable is skipped rather than sent "Hi ,". |
| Opt-out | STOP, UNSUBSCRIBE, CANCEL, etc. opt out instantly, drop queued messages, and send a confirmation (allowed, because the person just messaged you). |
| Template paused by Meta | Campaigns using it pause automatically. |

## Deploying and going live

**wmarketing.co.za:** follow **[docs/setup-wmarketing.md](docs/setup-wmarketing.md)**
(Spectre on `app.wmarketing.co.za`, Meta setup, and the South African POPIA/CPA rules).

General guide: **[docs/deploy.md](docs/deploy.md)**: Docker + Caddy (automatic HTTPS) on a small server,
connecting your WhatsApp Business account, webhooks, backups and security notes.

```bash
cp .env.example .env   # fill in DOMAIN, ADMIN_EMAIL, ADMIN_PASSWORD, …
docker compose up -d --build
```

## Users and audit log

- Everything except `/login`, `/healthz` and the signed `/webhook` requires a signed-in user.
- `npm run user:add -- email` and `npm run user:password -- email` manage accounts.
- The **audit log** in the dashboard records who imported which file and on what consent
  basis, and who launched, paused or resumed campaigns or cleared a hold.

## Project layout

```
src/
  index.ts            entry: config, client (live or dry run), worker, server, shutdown
  server.ts           REST API + webhook endpoint + static dashboard
  auth.ts             passwords (scrypt), sessions, login throttle, CSRF guard, headers
  worker.ts           send loop: limits, window, frequency cap, error handling
  webhook.ts          statuses, STOP/START, quality & template events, signature check
  campaigns.ts        create / preview / launch / pause / resume, account hold
  templates.ts        template analysis and per-contact rendering
  importer.ts         CSV import with consent gate
  store.ts            SQLite persistence
  whatsapp/client.ts  Cloud API client + dry-run client
  whatsapp/errors.ts  Meta error code → action
scripts/              user management, database backup
public/               dashboard + login page (vanilla HTML/JS)
test/                 node:test suites
```

## Not in this version yet

- Roles (every user can do everything) and two-factor sign-in.
- Dynamic URL buttons, text-header variables, carousel/flow templates.
- Multiple phone numbers or WhatsApp Business Accounts.
- A two-way inbox for replying to customers.
