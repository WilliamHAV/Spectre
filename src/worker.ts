import type { Config } from './config.ts';
import { holdAllSending, startCampaign } from './campaigns.ts';
import { toWaId } from './phone.ts';
import type { Store, TemplateRow } from './store.ts';
import { marketingAllowed } from './marketingHours.ts';
import { renderForContact } from './templates.ts';
import { WhatsAppApiError, type WhatsAppClient } from './whatsapp/client.ts';
import { classifyError, MAX_RETRIES } from './whatsapp/errors.ts';

const DAY_MS = 24 * 60 * 60 * 1000;

export interface TickReport {
  sent: number;
  skipped: number;
  failed: number;
  retried: number;
  /** Why the tick stopped early, if it did. */
  stoppedBecause: null | 'hold' | 'outside_send_window' | 'daily_limit' | 'rate_limited' | 'nothing_due';
}

export function localHour(now: Date, timeZone: string): number {
  return Number(new Intl.DateTimeFormat('en-GB', { hour: '2-digit', hourCycle: 'h23', timeZone }).format(now));
}

export function inSendWindow(now: Date, cfg: Pick<Config, 'sendWindowStartHour' | 'sendWindowEndHour' | 'timeZone'>): boolean {
  const h = localHour(now, cfg.timeZone);
  return h >= cfg.sendWindowStartHour && h < cfg.sendWindowEndHour;
}

/**
 * Unique users we may reach per rolling 24h. A manual setting wins (use it to stay below the tier
 * on purpose), then the tier read from Meta, then the configured default. A YELLOW quality
 * rating halves it as a precaution.
 */
export function effectiveDailyLimit(store: Store, cfg: Config): number {
  const manual = Number(store.getSetting('daily_limit_manual'));
  const api = Number(store.getSetting('daily_limit_api'));
  let limit = manual > 0 ? manual : api > 0 ? api : cfg.defaultDailyLimit;
  if (store.getSetting('quality_rating') === 'YELLOW') limit = Math.floor(limit / 2);
  return limit;
}

export interface WorkerDeps {
  now?: () => Date;
  sleep?: (ms: number) => Promise<void>;
  log?: (msg: string) => void;
}

export class SendWorker {
  private timer: NodeJS.Timeout | null = null;
  private running = false;
  private inFlight: Promise<void> | null = null;
  private stopped = false;
  private lastHealthCheck = 0;
  private readonly now: () => Date;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly log: (msg: string) => void;

  constructor(
    private readonly store: Store,
    private readonly client: WhatsAppClient,
    private readonly cfg: Config,
    deps: WorkerDeps = {},
  ) {
    this.now = deps.now ?? (() => new Date());
    this.sleep = deps.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.log = deps.log ?? ((m) => console.log(`[worker] ${m}`));
  }

  start(): void {
    this.stopped = false;
    const loop = async () => {
      if (this.running || this.stopped) return;
      this.running = true;
      try {
        if (Date.now() - this.lastHealthCheck > 15 * 60_000) await this.refreshHealth();
        const r = await this.tick();
        if (r.sent || r.failed || r.skipped) this.log(`sent=${r.sent} failed=${r.failed} skipped=${r.skipped} retried=${r.retried} stop=${r.stoppedBecause}`);
      } catch (e) {
        this.log(`tick error: ${(e as Error).message}`);
      } finally {
        this.running = false;
      }
    };
    const run = () => {
      if (!this.running) this.inFlight = loop();
    };
    this.timer = setInterval(run, this.cfg.workerIntervalMs);
    run();
  }

  /** Stop scheduling batches and wait for the current one to finish recording its results. */
  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    await this.inFlight;
  }

  /** Read quality rating and limit tier from Meta. A RED rating stops all sending. */
  async refreshHealth(): Promise<void> {
    this.lastHealthCheck = Date.now();
    try {
      const h = await this.client.getPhoneHealth();
      if (h.qualityRating) this.store.setSetting('quality_rating', h.qualityRating);
      if (h.dailyLimit) this.store.setSetting('daily_limit_api', String(h.dailyLimit));
      if (h.qualityRating === 'RED' && !this.store.getSetting('account_hold')) {
        holdAllSending(this.store, 'Quality rating is RED: review recent campaigns before sending more');
      }
    } catch (e) {
      this.log(`health check failed: ${(e as Error).message}`);
    }
  }

  async tick(): Promise<TickReport> {
    const report: TickReport = { sent: 0, skipped: 0, failed: 0, retried: 0, stoppedBecause: null };
    const now = this.now();
    const nowIso = now.toISOString();

    if (this.store.getSetting('account_hold')) return { ...report, stoppedBecause: 'hold' };

    for (const c of this.store.campaignsWithStatus('scheduled')) {
      if (c.scheduled_at && c.scheduled_at <= nowIso) {
        const n = startCampaign(this.store, c.id, now);
        this.log(`campaign ${c.id} started, ${n} recipients queued`);
      }
    }

    if (!inSendWindow(now, this.cfg)) return { ...report, stoppedBecause: 'outside_send_window' };

    const contacted = this.store.uniqueContactedSince(new Date(now.getTime() - DAY_MS).toISOString());
    let budget = effectiveDailyLimit(this.store, this.cfg) - contacted.size;
    const maxSends = Math.max(1, Math.ceil((this.cfg.sendRatePerSecond * this.cfg.workerIntervalMs) / 1000));
    const gapMs = 1000 / this.cfg.sendRatePerSecond;
    const weekAgo = new Date(now.getTime() - 7 * DAY_MS).toISOString();
    // Outside legal marketing hours, marketing messages simply wait; utility messages still go.
    const marketingOk = marketingAllowed(now, this.cfg.marketingHours);

    const templates = new Map<number, TemplateRow | null>();
    const due = this.store.dueMessages(nowIso, maxSends * 3, !marketingOk);
    if (due.length === 0) {
      this.completeFinished(nowIso);
      return { ...report, stoppedBecause: 'nothing_due' };
    }

    for (const msg of due) {
      if (report.sent + report.failed >= maxSends) break;

      // Re-read each time: the campaign may have been paused by an error earlier in this tick.
      const campaign = this.store.getCampaign(msg.campaign_id)!;
      if (!templates.has(campaign.id)) templates.set(campaign.id, this.store.getTemplate(campaign.template_name, campaign.template_language));
      if (campaign.status !== 'running') continue; // paused mid-tick
      const template = templates.get(campaign.id);
      if (!template || template.status !== 'APPROVED') {
        this.store.updateCampaign(campaign.id, { status: 'paused', pause_reason: `Template ${template?.status ?? 'missing'}` });
        continue;
      }

      const contact = this.store.getContact(msg.contact_id);
      if (!contact || contact.opted_out_at) {
        this.store.markSkipped(msg.id, 'opted_out');
        report.skipped++;
        continue;
      }
      if (campaign.category === 'MARKETING' && this.store.marketingSentSince(contact.id, weekAgo) >= this.cfg.marketingCapPerWeek) {
        this.store.markSkipped(msg.id, `frequency_cap (${this.cfg.marketingCapPerWeek} marketing messages / 7 days)`);
        report.skipped++;
        continue;
      }
      const rendered = renderForContact(template, campaign.variables, campaign.header_media_url, contact);
      if (!rendered.ok) {
        this.store.markSkipped(msg.id, `missing ${rendered.missing.join(', ')}`);
        report.skipped++;
        continue;
      }

      const isNewRecipient = !contacted.has(contact.id);
      if (isNewRecipient && budget <= 0) {
        report.stoppedBecause = 'daily_limit';
        break;
      }

      if (report.sent + report.failed > 0) await this.sleep(gapMs);

      try {
        const { messageId } = await this.client.sendTemplate({
          to: toWaId(contact.phone),
          templateName: template.name,
          language: template.language,
          components: rendered.components,
        });
        this.store.markSent(msg.id, messageId, this.now().toISOString());
        contacted.add(contact.id);
        if (isNewRecipient) budget--;
        report.sent++;
      } catch (e) {
        const err = e instanceof WhatsAppApiError ? e : new WhatsAppApiError((e as Error).message, null, null);
        const text = err.details ? `${err.message}: ${err.details}` : err.message;
        const action = classifyError(err.code, err.httpStatus);
        const at = this.now().toISOString();

        if (action.kind === 'retry') {
          if (msg.attempts + 1 >= MAX_RETRIES) {
            this.store.markFailed(msg.id, err.code, `gave up after ${MAX_RETRIES} attempts: ${text}`, at);
            report.failed++;
          } else {
            const delay = action.backoffMs * 2 ** msg.attempts;
            this.store.scheduleRetry(msg.id, new Date(now.getTime() + delay).toISOString(), err.code, text);
            report.retried++;
          }
          if (err.code === 4 || err.code === 80007 || err.code === 130429) {
            report.stoppedBecause = 'rate_limited';
            break;
          }
        } else if (action.kind === 'fail') {
          this.store.markFailed(msg.id, err.code, text, at);
          report.failed++;
        } else if (action.kind === 'fail_and_opt_out') {
          this.store.markFailed(msg.id, err.code, text, at);
          this.store.optOut(contact.id, `Stopped marketing messages in WhatsApp (${err.code})`, at);
          report.failed++;
        } else if (action.kind === 'pause_campaign') {
          // Leave the message queued so it goes out if the campaign is fixed and resumed.
          this.store.updateCampaign(campaign.id, { status: 'paused', pause_reason: `Meta error ${err.code}: ${text}` });
          this.log(`campaign ${campaign.id} paused: ${text}`);
        } else {
          holdAllSending(this.store, `Meta error ${err.code}: ${text}`);
          this.log(`ALL SENDING ON HOLD: ${text}`);
          return { ...report, stoppedBecause: 'hold' };
        }
      }
    }

    this.completeFinished(nowIso);
    return report;
  }

  private completeFinished(nowIso: string): void {
    for (const c of this.store.campaignsWithStatus('running')) {
      if (!this.store.hasPendingMessages(c.id)) this.store.updateCampaign(c.id, { status: 'completed', completed_at: nowIso });
    }
  }
}
