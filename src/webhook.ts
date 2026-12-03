import { createHmac, timingSafeEqual } from 'node:crypto';
import { holdAllSending, pauseCampaignsUsingTemplate } from './campaigns.ts';
import { fromWaId } from './phone.ts';
import type { Store } from './store.ts';
import { parseLimitTier, type WhatsAppClient } from './whatsapp/client.ts';

export const STOP_WORDS = new Set(['stop', 'stopall', 'unsubscribe', 'cancel', 'end', 'quit', 'opt out', 'optout', 'opt-out', 'remove me']);
export const START_WORDS = new Set(['start', 'subscribe', 'opt in', 'optin', 'opt-in', 'unstop']);

export function verifySignature(appSecret: string, rawBody: Buffer, header: string | undefined): boolean {
  if (!header?.startsWith('sha256=')) return false;
  const expected = createHmac('sha256', appSecret).update(rawBody).digest();
  const given = Buffer.from(header.slice(7), 'hex');
  return given.length === expected.length && timingSafeEqual(given, expected);
}

function keyword(text: string | null | undefined): string {
  return (text ?? '').trim().toLowerCase().replace(/[.!]+$/, '');
}

const tsToIso = (ts: string | number | undefined) => (ts ? new Date(Number(ts) * 1000).toISOString() : new Date().toISOString());

export interface WebhookEffects {
  statuses: number;
  inbound: number;
  optOuts: number;
  optIns: number;
}

/**
 * Process one webhook payload from Meta. Idempotent: Meta retries deliveries, so the same
 * status or message may arrive more than once.
 */
export async function handleWebhook(store: Store, client: WhatsAppClient | null, payload: any): Promise<WebhookEffects> {
  const fx: WebhookEffects = { statuses: 0, inbound: 0, optOuts: 0, optIns: 0 };
  if (payload?.object !== 'whatsapp_business_account') return fx;

  for (const entry of payload.entry ?? []) {
    for (const change of entry.changes ?? []) {
      const v = change.value ?? {};
      switch (change.field) {
        case 'messages':
          await handleMessagesField(store, client, v, fx);
          break;
        case 'phone_number_quality_update':
          handleQualityUpdate(store, v);
          break;
        case 'message_template_status_update':
          handleTemplateStatus(store, v);
          break;
        case 'account_update':
          if (/BAN|RESTRICT|DISABLE/i.test(String(v.event ?? ''))) holdAllSending(store, `Account update from Meta: ${v.event}`);
          break;
      }
    }
  }
  return fx;
}

async function handleMessagesField(store: Store, client: WhatsAppClient | null, v: any, fx: WebhookEffects) {
  for (const s of v.statuses ?? []) {
    const err = s.errors?.[0];
    const msg = store.applyStatus(s.id, s.status, tsToIso(s.timestamp), err?.code ?? null, err ? `${err.title ?? ''}${err.error_data?.details ? `: ${err.error_data.details}` : ''}` : null);
    fx.statuses++;
    // 131050: the user turned off marketing messages from this business in WhatsApp.
    if (msg && err?.code === 131050) {
      store.optOut(msg.contact_id, 'Stopped marketing messages in WhatsApp (131050)');
      fx.optOuts++;
    }
  }

  for (const m of v.messages ?? []) {
    const phone = fromWaId(m.from);
    const at = tsToIso(m.timestamp);
    const text: string | null = m.text?.body ?? m.button?.text ?? m.interactive?.button_reply?.title ?? null;
    if (!store.recordInbound(m.id, phone, m.type, text, at)) continue; // duplicate delivery
    fx.inbound++;
    store.touchInbound(phone, at);

    const contact = store.getContactByPhone(phone);
    const word = keyword(text);
    if (contact && STOP_WORDS.has(word)) {
      store.optOut(contact.id, `Replied "${text}"`, at);
      fx.optOuts++;
      // A free-form reply is fine: they just messaged us, so the 24h service window is open.
      await client?.sendText(m.from, "You've been unsubscribed and won't get more messages from us. Reply START to opt back in.").catch(() => {});
    } else if (contact && contact.opted_out_at && START_WORDS.has(word)) {
      store.optIn(contact.id, 'whatsapp_start_keyword', at);
      fx.optIns++;
      await client?.sendText(m.from, "You're subscribed again. Reply STOP at any time to unsubscribe.").catch(() => {});
    }
  }
}

function handleQualityUpdate(store: Store, v: any) {
  const event = String(v.event ?? '').toUpperCase();
  const limit = parseLimitTier(v.current_limit ?? v.messaging_limit_tier ?? v.new_limit);
  if (limit) store.setSetting('daily_limit_api', String(limit));
  if (event === 'FLAGGED') {
    store.setSetting('quality_rating', 'RED');
    holdAllSending(store, 'Phone number flagged for low quality by Meta');
  } else if (event === 'UNFLAGGED') {
    store.setSetting('quality_rating', 'GREEN');
  } else if (event === 'DOWNGRADE') {
    store.setSetting('quality_rating', 'YELLOW');
  }
}

function handleTemplateStatus(store: Store, v: any) {
  const name: string | undefined = v.message_template_name;
  const event = String(v.event ?? '').toUpperCase();
  if (!name || !event) return;
  const language: string | null = v.message_template_language ?? null;
  store.setTemplateStatus(name, language, event);
  if (event !== 'APPROVED') {
    pauseCampaignsUsingTemplate(store, name, language, `Template ${name} is now ${event}${v.reason ? ` (${v.reason})` : ''}`);
  }
}
