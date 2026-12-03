# Deploying Spectre

Spectre is one Node process with a SQLite file. It needs:

- a **persistent disk** for the database (contacts, consent records, send history);
- a **public HTTPS URL**, so Meta can deliver webhooks;
- a **single instance**. The send worker and SQLite assume one process. Don't scale it out.

## Option A: a small VPS with Docker (recommended)

Any 1 vCPU / 1 GB server works (Hetzner, DigitalOcean, Lightsail…).

```bash
# on the server
git clone <your repo> spectre && cd spectre
cp .env.example .env
#   set DOMAIN, ADMIN_EMAIL, ADMIN_PASSWORD (12+ chars), DEFAULT_COUNTRY, TZ
#   leave WA_ACCESS_TOKEN empty to start in dry-run mode
docker compose up -d --build
docker compose logs -f spectre
```

Point an A record for `DOMAIN` at the server first. Caddy gets a Let's Encrypt certificate
automatically. Open `https://DOMAIN`, sign in, and remove `ADMIN_PASSWORD` from `.env`.

Add more users:

```bash
docker compose exec spectre npm run user:add -- colleague@example.com
docker compose exec spectre npm run user:password -- colleague@example.com   # reset
```

## Option B: Render / Railway / Fly.io

Use the Dockerfile. Attach a **persistent volume at `/data`**, set the environment variables from
`.env.example`, set `TRUST_PROXY=1`, and run exactly one instance. The platform provides HTTPS.
Health check path: `/healthz`.

## Connecting WhatsApp (going live)

1. Meta Business portfolio → complete **business verification**.
2. developers.facebook.com → create an app (type *Business*) → add **WhatsApp**.
3. Register your business phone number (it can't stay active in the WhatsApp app at the same time).
4. Business settings → System users → create one, assign the app and the WhatsApp account,
   and generate a **permanent token** with `whatsapp_business_messaging` and
   `whatsapp_business_management`.
5. In `.env` set:
   - `WA_ACCESS_TOKEN` (the token from step 4)
   - `WA_PHONE_NUMBER_ID`, `WA_WABA_ID` (WhatsApp → API Setup)
   - `WA_APP_SECRET` (App settings → Basic)
   - `WA_WEBHOOK_VERIFY_TOKEN` (any random string you choose)
6. Restart: `docker compose up -d`. The badge changes from DRY RUN to LIVE.
7. WhatsApp → Configuration → Webhook: callback `https://DOMAIN/webhook`, verify token from
   step 5. Subscribe to `messages`, `message_template_status_update`,
   `phone_number_quality_update` and `account_update`.
8. Create templates in WhatsApp Manager, then click **Sync from Meta** in Spectre.

**First live test:** import a CSV containing only your own team's numbers, send a utility
template, and check that delivered/read update and that replying STOP opts you out.

## Backups

The database holds your consent records, so back it up.

```bash
docker compose exec spectre npm run backup -- /data/backup.db
docker compose cp spectre:/data/backup.db ./spectre-$(date +%F).db
```

Run this from cron and copy the backups off the server.

## Security notes

- Everything except `/login`, `/healthz` and `/webhook` requires a signed-in user. `/webhook`
  only accepts requests signed with your app secret.
- Session cookies are HttpOnly, SameSite=Strict, and Secure behind HTTPS (`TRUST_PROXY=1`).
  Sessions are stored hashed and expire after `SESSION_TTL_HOURS`.
- Logins are throttled (8 failures / 15 min per IP and per email).
- The audit log records who imported which file and on what consent basis, and who
  launched, paused or resumed campaigns or cleared a hold.
- Keep `.env` out of git (it's in `.gitignore`). Rotate the access token if it leaks.
