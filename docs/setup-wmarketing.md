# Setting up Spectre on wmarketing.co.za

Spectre runs on **`app.wmarketing.co.za`**. Your website on `www.wmarketing.co.za` (and
`wmarketing.co.za`) stays exactly where it is. You only add one DNS record.

> Want Spectre on `www` instead? Only do that if nothing else is hosted there, because it would
> replace your website. Set `DOMAIN=www.wmarketing.co.za` and point `www` at the server.

## 1. Get a server

A small Linux VPS with Docker is enough. A provider with a Johannesburg or Cape Town region
keeps latency low and data in South Africa, which is simpler for POPIA. Examples: Azure
South Africa North, AWS af-south-1, or local hosts such as Afrihost, Xneelo or Hetzner SA
(1 vCPU, 1–2 GB RAM). Note the server's **public IPv4 address**.

Install Docker on it (Ubuntu): `curl -fsSL https://get.docker.com | sh`

## 2. Add the DNS record

Log in where `wmarketing.co.za`'s DNS is managed. That's usually your registrar or web host
(cPanel → Zone Editor, domains.co.za, Afrihost ClientZone, xneelo konsoleH, Cloudflare…).
Add:

| Type | Name / Host | Value | TTL |
|---|---|---|---|
| A | `app` | *your server's IPv4* | 3600 (or Auto) |

If you use Cloudflare, set the record to **DNS only** (grey cloud) at first, so Caddy can get
its certificate.

Check that it resolves. It can take from a few minutes to a few hours:

```bash
dig +short app.wmarketing.co.za     # should print the server IP
```

## 3. Deploy

```bash
git clone https://github.com/WilliamHAV/Spectre.git spectre && cd spectre
cp .env.example .env
nano .env
#   DOMAIN=app.wmarketing.co.za       (already set)
#   ADMIN_EMAIL=you@...               ADMIN_PASSWORD=<12+ characters>
#   leave WA_* empty for now → starts in DRY RUN
docker compose up -d --build
docker compose logs -f
```

Open the firewall for ports 80 and 443. Then go to **https://app.wmarketing.co.za**, sign in,
and remove `ADMIN_PASSWORD` from `.env`. Try the whole flow in dry run with
`examples/contacts.csv`.

## 4. Meta / WhatsApp setup

1. **Meta Business portfolio** (business.facebook.com) → Security Centre → **Start
   verification**. Use your registered business details (CIPC name and number, a business
   address and phone). `wmarketing.co.za` helps here: verify the domain in Business settings →
   Brand safety → Domains, using a DNS TXT record or a meta-tag on your website.
2. **Privacy policy:** Meta requires a public privacy-policy URL for the app. Publish one on
   your website, e.g. `https://www.wmarketing.co.za/privacy`. It should say you message people
   on WhatsApp with their consent, what you send, and how to opt out (reply STOP).
3. **developers.facebook.com** → Create app → type *Business* → add **WhatsApp**. Set the
   privacy policy URL, and set the app domain to `wmarketing.co.za`.
4. **Phone number:** WhatsApp → API Setup → add your business number. It can't be active in
   the WhatsApp or WhatsApp Business app at the same time. Use a dedicated number, or delete
   that app's account first. Set the display name to match your brand; Meta reviews it.
5. **Permanent token:** Business settings → Users → System users → Add (Admin) → assign the
   app and the WhatsApp account → Generate token with `whatsapp_business_messaging` and
   `whatsapp_business_management`.
6. Put these in `.env` on the server, then run `docker compose up -d`:
   ```
   WA_ACCESS_TOKEN=…           (step 5)
   WA_PHONE_NUMBER_ID=…        (WhatsApp → API Setup)
   WA_WABA_ID=…                (WhatsApp → API Setup)
   WA_APP_SECRET=…             (App settings → Basic)
   WA_WEBHOOK_VERIFY_TOKEN=…   (make up a long random string)
   ```
   The dashboard badge switches from DRY RUN to **LIVE**.
7. **Webhook:** WhatsApp → Configuration → Edit
   - Callback URL: `https://app.wmarketing.co.za/webhook`
   - Verify token: the same `WA_WEBHOOK_VERIFY_TOKEN`
   - Subscribe to: `messages`, `message_template_status_update`,
     `phone_number_quality_update`, `account_update`
8. **Templates:** in WhatsApp Manager, create e.g. one utility template and one marketing
   template. Marketing templates should name your business and end with "Reply STOP to
   unsubscribe". Once approved, click **Sync from Meta** in Spectre.
9. **Payment method:** add one in WhatsApp Manager. Template messages are billed per delivered
   message, at South African rates.

## 5. First live test

Import a CSV with only your own team's numbers, and send the utility template. Check that:
- messages arrive, and Delivered/Read update in the dashboard;
- replying **STOP** marks the contact as opted out and sends a confirmation;
- replying **START** opts them back in.

After that, start with a small segment of your most engaged opted-in customers, and keep an
eye on the quality rating for the first week before sending to larger lists.

## South African rules Spectre enforces

- **POPIA s69 (direct marketing by electronic communication):** you need the person's opt-in
  consent, or they must be an existing customer receiving marketing for similar products, and
  every message must give a way to opt out. Spectre rejects contacts without an opt-in record,
  keeps who vouched for consent in the audit log, and handles STOP automatically. Keep your own
  evidence of how consent was collected (forms, checkout tick-box wording).
- **Consumer Protection Act, Regulation 4 (`MARKETING_HOURS=za`):** marketing campaigns only
  send Mon–Fri 08:00–20:00 and Sat 09:00–13:00, never on Sundays or public holidays. Messages
  outside those hours wait in the queue. Utility messages are unaffected.
- **Opt-out registry:** under the CPA you shouldn't market to people on the National
  Opt-out Registry. Spectre doesn't check the registry yet. If you buy or import lists that
  weren't collected by you, check them against it first.

This is a summary to help you configure Spectre, not legal advice.
