import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { test } from 'node:test';
import { createCampaign, launchCampaign } from '../src/campaigns.ts';
import { importContacts } from '../src/importer.ts';
import { handleWebhook, verifySignature } from '../src/webhook.ts';
import { CSV, seedTemplates, setup } from './helpers.ts';

const wrap = (field: string, value: unknown) => ({ object: 'whatsapp_business_account', entry: [{ id: 'WABA', changes: [{ field, value }] }] });
const inbound = (from: string, body: string, id = `wamid.in.${Math.random()}`) =>
  wrap('messages', { messages: [{ from, id, timestamp: '1764756000', type: 'text', text: { body } }] });

async function sentCampaign() {
  const ctx = setup();
  await seedTemplates(ctx.store, ctx.client);
  importContacts(ctx.store, CSV, { defaultCountry: 'ZA' });
  const c = createCampaign(ctx.store, { name: 'Hi', templateName: 'hello_world', templateLanguage: 'en_US' });
  launchCampaign(ctx.store, c.id);
  await ctx.worker.tick();
  return { ...ctx, campaign: c };
}

test('signature verification', () => {
  const body = Buffer.from('{"a":1}');
  const sig = 'sha256=' + createHmac('sha256', 'secret').update(body).digest('hex');
  assert.ok(verifySignature('secret', body, sig));
  assert.ok(!verifySignature('other', body, sig));
  assert.ok(!verifySignature('secret', body, undefined));
  assert.ok(!verifySignature('secret', body, 'sha256=abc'));
});

test('delivery statuses move forward only', async () => {
  const { store, campaign } = await sentCampaign();
  const m = store.listCampaignMessages(campaign.id)[0] as any;
  await handleWebhook(store, null, wrap('messages', { statuses: [{ id: m.wa_message_id, status: 'read', timestamp: '1764756100' }] }));
  await handleWebhook(store, null, wrap('messages', { statuses: [{ id: m.wa_message_id, status: 'delivered', timestamp: '1764756050' }] }));
  const after = store.getMessageByWaId(m.wa_message_id)!;
  assert.equal(after.status, 'read');
  assert.ok(after.delivered_at);
  assert.equal(store.campaignStats(campaign.id).read, 1);
});

test('a failed status with 131050 opts the contact out', async () => {
  const { store, campaign } = await sentCampaign();
  const m = store.listCampaignMessages(campaign.id)[0] as any;
  await handleWebhook(store, null, wrap('messages', { statuses: [{ id: m.wa_message_id, status: 'failed', timestamp: '1764756100', errors: [{ code: 131050, title: 'User stopped marketing' }] }] }));
  assert.equal(store.getMessageByWaId(m.wa_message_id)!.status, 'failed');
  assert.ok(store.getContact(m.contact_id)!.opted_out_at);
});

test('STOP opts out (and is idempotent), START opts back in', async () => {
  const { store, client } = await sentCampaign();
  const payload = inbound('27821111111', ' Stop ', 'wamid.in.1');
  const fx = await handleWebhook(store, client, payload);
  assert.equal(fx.optOuts, 1);
  assert.ok(store.getContactByPhone('+27821111111')!.opted_out_at);
  assert.equal((await handleWebhook(store, client, payload)).inbound, 0, 'duplicate delivery ignored');

  await handleWebhook(store, client, inbound('27821111111', 'START'));
  const c = store.getContactByPhone('+27821111111')!;
  assert.equal(c.opted_out_at, null);
  assert.equal(c.opt_in_source, 'whatsapp_start_keyword');
});

test('STOP drops queued messages for that contact', async () => {
  const ctx = setup({ defaultDailyLimit: 1 });
  await seedTemplates(ctx.store, ctx.client);
  importContacts(ctx.store, CSV, { defaultCountry: 'ZA' });
  const c = createCampaign(ctx.store, { name: 'Hi', templateName: 'hello_world', templateLanguage: 'en_US' });
  launchCampaign(ctx.store, c.id);
  await ctx.worker.tick(); // only 1 sent, 2 queued
  await handleWebhook(ctx.store, null, inbound('27822222222', 'unsubscribe'));
  assert.equal(ctx.store.campaignStats(c.id).skipped, 1);
});

test('template paused by Meta pauses its campaigns', async () => {
  const ctx = setup({ defaultDailyLimit: 1 });
  await seedTemplates(ctx.store, ctx.client);
  importContacts(ctx.store, CSV, { defaultCountry: 'ZA' });
  const c = createCampaign(ctx.store, { name: 'Hi', templateName: 'hello_world', templateLanguage: 'en_US' });
  launchCampaign(ctx.store, c.id);
  await handleWebhook(ctx.store, null, wrap('message_template_status_update', { event: 'PAUSED', message_template_name: 'hello_world', message_template_language: 'en_US', reason: 'LOW_QUALITY' }));
  const after = ctx.store.getCampaign(c.id)!;
  assert.equal(after.status, 'paused');
  assert.match(after.pause_reason!, /PAUSED \(LOW_QUALITY\)/);
});

test('quality FLAGGED holds all sending; limit tier updates are stored', async () => {
  const { store, worker } = await sentCampaign();
  await handleWebhook(store, null, wrap('phone_number_quality_update', { event: 'UPGRADE', current_limit: 'TIER_10K' }));
  assert.equal(store.getSetting('daily_limit_api'), '10000');
  await handleWebhook(store, null, wrap('phone_number_quality_update', { event: 'FLAGGED' }));
  assert.ok(store.getSetting('account_hold'));
  assert.equal((await worker.tick()).stoppedBecause, 'hold');
});
