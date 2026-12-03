import express, { type NextFunction, type Request, type Response } from 'express';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { CountryCode } from 'libphonenumber-js';
import { Auth, requireJsonForWrites, securityHeaders, SESSION_COOKIE, parseCookies, type AuthedRequest } from './auth.ts';
import {
  createCampaign,
  launchCampaign,
  pauseCampaign,
  previewCampaign,
  resumeCampaign,
  ValidationError,
} from './campaigns.ts';
import type { Config } from './config.ts';
import { importContacts } from './importer.ts';
import { describeMarketingHours, marketingAllowed } from './marketingHours.ts';
import type { Store } from './store.ts';
import { analyzeTemplate } from './templates.ts';
import { handleWebhook, verifySignature } from './webhook.ts';
import { WhatsAppApiError, type WhatsAppClient } from './whatsapp/client.ts';
import { effectiveDailyLimit, inSendWindow, type SendWorker } from './worker.ts';

type RawReq = Request & { rawBody?: Buffer };

const PUBLIC_DIR = fileURLToPath(new URL('../public', import.meta.url));

export function createServer(store: Store, client: WhatsAppClient, cfg: Config, worker: SendWorker | null) {
  const app = express();
  const auth = new Auth(store, { sessionTtlHours: cfg.sessionTtlHours });
  app.disable('x-powered-by');
  app.set('trust proxy', cfg.trustProxy);
  app.use(securityHeaders);
  app.use(express.json({ limit: '10mb', verify: (req, _res, buf) => ((req as RawReq).rawBody = buf) }));

  const id = (req: Request) => {
    const n = Number(req.params.id);
    if (!Number.isInteger(n)) throw new ValidationError('Bad id');
    return n;
  };
  const who = (req: Request) => (req as AuthedRequest).user?.email ?? null;

  // ================= public: no login =================

  app.get('/healthz', (_req, res) => {
    store.getSetting('_'); // touches the database
    res.json({ ok: true });
  });

  // Webhook (Meta → us). Authenticated by its signature, not a session.
  app.get('/webhook', (req, res) => {
    if (req.query['hub.mode'] === 'subscribe' && cfg.webhookVerifyToken && req.query['hub.verify_token'] === cfg.webhookVerifyToken) {
      res.status(200).type('text/plain').send(String(req.query['hub.challenge'] ?? ''));
    } else {
      res.sendStatus(403);
    }
  });

  app.post('/webhook', async (req: RawReq, res) => {
    if (cfg.appSecret) {
      if (!req.rawBody || !verifySignature(cfg.appSecret, req.rawBody, req.header('x-hub-signature-256'))) {
        res.sendStatus(401);
        return;
      }
    } else if (!cfg.dryRun) {
      res.sendStatus(401);
      return;
    }
    // Acknowledge quickly; Meta retries slow or failed deliveries.
    res.sendStatus(200);
    try {
      await handleWebhook(store, client, req.body);
    } catch (e) {
      console.error('[webhook] processing failed', e);
    }
  });

  app.get('/login', (req, res) => {
    if (auth.userForToken(parseCookies(req.headers.cookie)[SESSION_COOKIE])) return res.redirect(302, '/');
    res.sendFile(join(PUBLIC_DIR, 'login.html'));
  });
  app.get(['/login.js', '/style.css'], (req, res) => res.sendFile(join(PUBLIC_DIR, req.path.slice(1))));

  app.post('/auth/login', requireJsonForWrites, async (req, res) => {
    const { email, password } = req.body ?? {};
    if (typeof email !== 'string' || typeof password !== 'string') throw new ValidationError('Email and password are required');
    const r = await auth.login(email, password, req.ip ?? 'unknown');
    if ('error' in r) {
      res.status(r.status).json({ error: r.error });
      return;
    }
    res.cookie(SESSION_COOKIE, r.token, { httpOnly: true, sameSite: 'strict', secure: req.secure, expires: r.expiresAt, path: '/' });
    res.json({ ok: true });
  });

  app.post('/auth/logout', (req, res) => {
    auth.logout(parseCookies(req.headers.cookie)[SESSION_COOKIE]);
    res.clearCookie(SESSION_COOKIE, { path: '/' });
    res.json({ ok: true });
  });

  // ================= everything below needs a session =================
  app.use(auth.middleware());
  app.use('/api', requireJsonForWrites);
  app.use(express.static(PUBLIC_DIR));

  app.get('/api/me', (req, res) => res.json((req as AuthedRequest).user));

  // ---------- status ----------
  app.get('/api/status', (_req, res) => {
    const since = new Date(Date.now() - 24 * 3600_000).toISOString();
    res.json({
      dryRun: cfg.dryRun,
      qualityRating: store.getSetting('quality_rating'),
      accountHold: store.getSetting('account_hold'),
      dailyLimit: effectiveDailyLimit(store, cfg),
      dailyLimitManual: store.getSetting('daily_limit_manual'),
      dailyLimitFromMeta: store.getSetting('daily_limit_api'),
      contacted24h: store.uniqueContactedSince(since).size,
      inSendWindow: inSendWindow(new Date(), cfg),
      sendWindow: `${cfg.sendWindowStartHour}:00–${cfg.sendWindowEndHour}:00 ${cfg.timeZone}`,
      sendRatePerSecond: cfg.sendRatePerSecond,
      marketingCapPerWeek: cfg.marketingCapPerWeek,
      marketingHours: describeMarketingHours(cfg.marketingHours),
      marketingAllowedNow: marketingAllowed(new Date(), cfg.marketingHours),
      contacts: store.contactCounts(),
    });
  });

  app.put('/api/settings', (req, res) => {
    const { dailyLimitManual } = req.body ?? {};
    if (dailyLimitManual !== undefined) {
      const n = Number(dailyLimitManual);
      if (dailyLimitManual !== null && dailyLimitManual !== '' && !(n > 0)) throw new ValidationError('Daily limit must be a positive number');
      const value = dailyLimitManual === null || dailyLimitManual === '' ? null : String(Math.floor(n));
      store.setSetting('daily_limit_manual', value);
      store.audit(who(req), 'settings.daily_limit', { value });
    }
    res.json({ ok: true });
  });

  app.post('/api/hold/clear', (req, res) => {
    store.audit(who(req), 'hold.clear', { reason: store.getSetting('account_hold') });
    store.setSetting('account_hold', null);
    res.json({ ok: true });
  });

  app.post('/api/health/refresh', async (_req, res) => {
    await worker?.refreshHealth();
    res.json({ ok: true });
  });

  app.get('/api/audit', (_req, res) => res.json(store.listAudit(200)));

  // ---------- contacts ----------
  app.get('/api/contacts', (req, res) => {
    const limit = Math.min(Number(req.query.limit) || 100, 500);
    const offset = Number(req.query.offset) || 0;
    res.json({ contacts: store.listContacts(limit, offset), counts: store.contactCounts() });
  });

  app.post('/api/contacts/import', (req, res) => {
    const { csv, defaultCountry, attestation, tag, fileName } = req.body ?? {};
    if (typeof csv !== 'string' || !csv.trim()) throw new ValidationError('csv is required');
    if (attestation && (!attestation.confirmed || !String(attestation.source ?? '').trim())) {
      throw new ValidationError('To use file-level consent, describe where contacts opted in and confirm it');
    }
    let result;
    try {
      result = importContacts(store, csv, {
        defaultCountry: (defaultCountry || cfg.defaultCountry || undefined) as CountryCode | undefined,
        attestation: attestation ? { source: String(attestation.source).trim(), optInAt: attestation.optInAt } : null,
        tag: tag || null,
      });
    } catch (e) {
      throw new ValidationError((e as Error).message);
    }
    // Who vouched for consent, and on what basis, is the record you need if it's ever questioned.
    store.audit(who(req), 'contacts.import', {
      fileName: typeof fileName === 'string' ? fileName.slice(0, 200) : null,
      inserted: result.inserted,
      updated: result.updated,
      rejected: result.rejected.length,
      attestation: attestation ? String(attestation.source).trim() : null,
      tag: tag || null,
    });
    res.json(result);
  });

  app.post('/api/contacts/:id/opt-out', (req, res) => {
    const contact = store.getContact(id(req));
    if (!contact) {
      res.sendStatus(404);
      return;
    }
    store.optOut(contact.id, `Opted out manually by ${who(req)}`);
    store.audit(who(req), 'contact.opt_out', { phone: contact.phone });
    res.json({ ok: true });
  });

  app.delete('/api/contacts/:id', (req, res) => {
    const contact = store.getContact(id(req));
    if (!contact) {
      res.sendStatus(404);
      return;
    }
    store.deleteContact(contact.id);
    // Log only a masked number: the point of deleting is to forget the person.
    store.audit(who(req), 'contact.delete', { phone: contact.phone.slice(0, -4).replace(/\d/g, '•') + contact.phone.slice(-4) });
    res.json({ ok: true });
  });

  app.get('/api/inbound', (_req, res) => res.json(store.listInbound()));

  // ---------- templates ----------
  app.get('/api/templates', (_req, res) => {
    res.json(store.listTemplates().map((t) => ({ ...t, shape: analyzeTemplate(t.components) })));
  });

  app.post('/api/templates/sync', async (req, res) => {
    const templates = await client.listTemplates();
    store.replaceTemplates(templates);
    store.audit(who(req), 'templates.sync', { count: templates.length });
    res.json({ count: templates.length });
  });

  // ---------- campaigns ----------
  app.get('/api/campaigns', (_req, res) => {
    res.json(store.listCampaigns().map((c) => ({ ...c, stats: store.campaignStats(c.id) })));
  });

  app.post('/api/campaigns', (req, res) => {
    const b = req.body ?? {};
    const c = createCampaign(store, {
      name: b.name,
      templateName: b.templateName,
      templateLanguage: b.templateLanguage,
      variables: b.variables,
      headerMediaUrl: b.headerMediaUrl,
      tagFilter: b.tagFilter,
    });
    store.audit(who(req), 'campaign.create', { id: c.id, name: c.name, template: c.template_name });
    res.status(201).json(c);
  });

  app.get('/api/campaigns/:id', (req, res) => {
    const c = store.getCampaign(id(req));
    if (!c) {
      res.sendStatus(404);
      return;
    }
    res.json({ ...c, stats: store.campaignStats(c.id), messages: store.listCampaignMessages(c.id) });
  });

  app.get('/api/campaigns/:id/preview', (req, res) => {
    const c = store.getCampaign(id(req));
    if (!c) {
      res.sendStatus(404);
      return;
    }
    const p = previewCampaign(store, c);
    const limit = effectiveDailyLimit(store, cfg);
    res.json({ ...p, dailyLimit: limit, estimatedDays: limit === Infinity ? 1 : Math.max(1, Math.ceil(p.sendable / limit)) });
  });

  app.post('/api/campaigns/:id/launch', (req, res) => {
    if (store.getSetting('account_hold')) throw new ValidationError(`Sending is on hold: ${store.getSetting('account_hold')}`);
    const c = launchCampaign(store, id(req), req.body?.scheduledAt ?? null);
    store.audit(who(req), 'campaign.launch', { id: c.id, name: c.name, scheduledAt: c.scheduled_at, recipients: store.campaignStats(c.id).total });
    res.json(c);
  });

  app.post('/api/campaigns/:id/pause', (req, res) => {
    pauseCampaign(store, id(req), `Paused by ${who(req)}`);
    store.audit(who(req), 'campaign.pause', { id: id(req) });
    res.json({ ok: true });
  });

  app.post('/api/campaigns/:id/resume', (req, res) => {
    resumeCampaign(store, id(req));
    store.audit(who(req), 'campaign.resume', { id: id(req) });
    res.json({ ok: true });
  });

  app.use('/api', (_req, res) => {
    res.status(404).json({ error: 'Not found' });
  });

  app.use((err: Error & { status?: number; type?: string }, _req: Request, res: Response, _next: NextFunction) => {
    if (err instanceof ValidationError) {
      res.status(400).json({ error: err.message });
      return;
    }
    if (err.type === 'entity.parse.failed' || err.type === 'entity.too.large') {
      res.status(err.status ?? 400).json({ error: err.type === 'entity.too.large' ? 'Upload too large' : 'Invalid JSON' });
      return;
    }
    if (err instanceof WhatsAppApiError) {
      res.status(502).json({ error: `WhatsApp API: ${err.message}${err.details ? ` (${err.details})` : ''}` });
      return;
    }
    console.error(err);
    res.status(500).json({ error: 'Internal error' });
  });

  return app;
}
