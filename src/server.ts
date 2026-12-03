import express, { type NextFunction, type Request, type Response } from 'express';
import { fileURLToPath } from 'node:url';
import type { CountryCode } from 'libphonenumber-js';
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
import type { Store } from './store.ts';
import { analyzeTemplate } from './templates.ts';
import { handleWebhook, verifySignature } from './webhook.ts';
import type { WhatsAppClient } from './whatsapp/client.ts';
import { effectiveDailyLimit, inSendWindow, type SendWorker } from './worker.ts';

type RawReq = Request & { rawBody?: Buffer };

export function createServer(store: Store, client: WhatsAppClient, cfg: Config, worker: SendWorker | null) {
  const app = express();
  app.disable('x-powered-by');
  app.use(express.json({ limit: '10mb', verify: (req, _res, buf) => ((req as RawReq).rawBody = buf) }));
  app.use(express.static(fileURLToPath(new URL('../public', import.meta.url))));

  const id = (req: Request) => {
    const n = Number(req.params.id);
    if (!Number.isInteger(n)) throw new ValidationError('Bad id');
    return n;
  };

  // ---------- webhook (Meta → us) ----------
  app.get('/webhook', (req, res) => {
    if (req.query['hub.mode'] === 'subscribe' && cfg.webhookVerifyToken && req.query['hub.verify_token'] === cfg.webhookVerifyToken) {
      res.status(200).send(String(req.query['hub.challenge'] ?? ''));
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
      contacts: store.contactCounts(),
    });
  });

  app.put('/api/settings', (req, res) => {
    const { dailyLimitManual } = req.body ?? {};
    if (dailyLimitManual !== undefined) {
      const n = Number(dailyLimitManual);
      if (dailyLimitManual !== null && dailyLimitManual !== '' && !(n > 0)) throw new ValidationError('Daily limit must be a positive number');
      store.setSetting('daily_limit_manual', dailyLimitManual === null || dailyLimitManual === '' ? null : String(Math.floor(n)));
    }
    res.json({ ok: true });
  });

  app.post('/api/hold/clear', (_req, res) => {
    store.setSetting('account_hold', null);
    res.json({ ok: true });
  });

  app.post('/api/health/refresh', async (_req, res) => {
    await worker?.refreshHealth();
    res.json({ ok: true });
  });

  // ---------- contacts ----------
  app.get('/api/contacts', (req, res) => {
    const limit = Math.min(Number(req.query.limit) || 100, 500);
    const offset = Number(req.query.offset) || 0;
    res.json({ contacts: store.listContacts(limit, offset), counts: store.contactCounts() });
  });

  app.post('/api/contacts/import', (req, res) => {
    const { csv, defaultCountry, attestation, tag } = req.body ?? {};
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
    res.json(result);
  });

  app.post('/api/contacts/:id/opt-out', (req, res) => {
    store.optOut(id(req), 'Opted out manually');
    res.json({ ok: true });
  });

  app.delete('/api/contacts/:id', (req, res) => {
    store.deleteContact(id(req));
    res.json({ ok: true });
  });

  app.get('/api/inbound', (_req, res) => res.json(store.listInbound()));

  // ---------- templates ----------
  app.get('/api/templates', (_req, res) => {
    res.json(store.listTemplates().map((t) => ({ ...t, shape: analyzeTemplate(t.components) })));
  });

  app.post('/api/templates/sync', async (_req, res) => {
    const templates = await client.listTemplates();
    store.replaceTemplates(templates);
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
    res.json(launchCampaign(store, id(req), req.body?.scheduledAt ?? null));
  });

  app.post('/api/campaigns/:id/pause', (req, res) => {
    pauseCampaign(store, id(req));
    res.json({ ok: true });
  });

  app.post('/api/campaigns/:id/resume', (req, res) => {
    resumeCampaign(store, id(req));
    res.json({ ok: true });
  });

  app.use((err: Error, _req: Request, res: Response, _next: NextFunction) => {
    if (err instanceof ValidationError) {
      res.status(400).json({ error: err.message });
      return;
    }
    console.error(err);
    res.status(500).json({ error: err.message || 'Internal error' });
  });

  return app;
}
