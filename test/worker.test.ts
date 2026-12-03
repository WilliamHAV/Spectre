import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createCampaign, launchCampaign, ValidationError } from '../src/campaigns.ts';
import { importContacts } from '../src/importer.ts';
import { CSV, failNext, seedTemplates, setup } from './helpers.ts';

const offer = { name: 'Dec offer', templateName: 'monthly_offer', templateLanguage: 'en', headerMediaUrl: 'https://example.com/a.jpg' };
const offerVars = { '1': { source: 'field' as const, field: 'name', fallback: 'there' }, '2': { source: 'static' as const, value: '20%' } };

async function ready(cfg = {}) {
  const ctx = setup(cfg);
  await seedTemplates(ctx.store, ctx.client);
  importContacts(ctx.store, CSV, { defaultCountry: 'ZA' });
  return ctx;
}

test('campaign validation: template must be approved and fully mapped', async () => {
  const { store } = await ready();
  assert.throws(() => createCampaign(store, { ...offer, templateName: 'old_promo' }), /PAUSED/);
  assert.throws(() => createCampaign(store, { ...offer, variables: { '1': offerVars['1'] } }), /missing \{\{2\}\}/);
  assert.throws(() => createCampaign(store, { ...offer, variables: offerVars, headerMediaUrl: null }), /image header/);
  assert.throws(() => createCampaign(store, { ...offer, variables: offerVars, headerMediaUrl: 'http://x' }), ValidationError);
  assert.ok(createCampaign(store, { ...offer, variables: offerVars }));
});

test('sends personalised template messages and completes the campaign', async () => {
  const { store, client, worker } = await ready();
  const c = createCampaign(store, { ...offer, variables: offerVars });
  launchCampaign(store, c.id);
  const r = await worker.tick();
  assert.equal(r.sent, 3);
  assert.equal(client.sent.length, 3);
  const first = client.sent[0];
  assert.equal(first.to, '27821111111');
  assert.deepEqual(first.components, [
    { type: 'header', parameters: [{ type: 'image', image: { link: 'https://example.com/a.jpg' } }] },
    { type: 'body', parameters: [{ type: 'text', text: 'Thandi' }, { type: 'text', text: '20%' }] },
  ]);
  // Contact without a name falls back to "there".
  assert.equal(client.sent[2].components[1].parameters[0].text, 'there');
  await worker.tick();
  assert.equal(store.getCampaign(c.id)!.status, 'completed');
});

test('named-parameter templates send parameter_name', async () => {
  const { store, client, worker } = await ready();
  const c = createCampaign(store, {
    name: 'Ready',
    templateName: 'order_ready',
    templateLanguage: 'en',
    variables: { customer_name: { source: 'field', field: 'name', fallback: 'customer' }, order_id: { source: 'field', field: 'city' } },
  });
  launchCampaign(store, c.id);
  await worker.tick();
  assert.deepEqual(client.sent[0].components[0].parameters[0], { type: 'text', parameter_name: 'customer_name', text: 'Thandi' });
});

test('skips contacts missing a variable rather than sending a broken message', async () => {
  const { store, client, worker } = await ready();
  const c = createCampaign(store, { ...offer, variables: { '1': { source: 'field', field: 'name' }, '2': offerVars['2'] } });
  launchCampaign(store, c.id);
  const r = await worker.tick();
  assert.equal(r.sent, 2);
  assert.equal(r.skipped, 1);
  assert.equal(client.sent.length, 2);
});

test('respects the unique-users-per-24h limit and resumes after the window rolls', async () => {
  const { store, worker, advance } = await ready({ defaultDailyLimit: 2 });
  const c = createCampaign(store, { ...offer, variables: offerVars });
  launchCampaign(store, c.id);
  const r1 = await worker.tick();
  assert.equal(r1.sent, 2);
  assert.equal(r1.stoppedBecause, 'daily_limit');
  assert.equal(store.getCampaign(c.id)!.status, 'running');

  advance(23 * 3600_000);
  assert.equal((await worker.tick()).sent, 0);
  advance(2 * 3600_000);
  assert.equal((await worker.tick()).sent, 1);
});

test('YELLOW quality halves the daily budget', async () => {
  const { store, worker } = await ready({ defaultDailyLimit: 2 });
  store.setSetting('quality_rating', 'YELLOW');
  const c = createCampaign(store, { ...offer, variables: offerVars });
  launchCampaign(store, c.id);
  assert.equal((await worker.tick()).sent, 1);
});

test('marketing frequency cap per contact per week', async () => {
  const { store, worker } = await ready({ marketingCapPerWeek: 1 });
  const a = createCampaign(store, { ...offer, variables: offerVars });
  launchCampaign(store, a.id);
  await worker.tick();
  const b = createCampaign(store, { ...offer, name: 'Second', variables: offerVars });
  launchCampaign(store, b.id);
  const r = await worker.tick();
  assert.equal(r.sent, 0);
  assert.equal(r.skipped, 3);
  // Utility templates aren't subject to the marketing cap.
  const u = createCampaign(store, { name: 'Hi', templateName: 'hello_world', templateLanguage: 'en_US' });
  launchCampaign(store, u.id);
  assert.equal((await worker.tick()).sent, 3);
});

test('outside the send window nothing goes out', async () => {
  // The clock in tests is 10:00 UTC.
  const { store, worker, advance } = await ready({ sendWindowStartHour: 11, sendWindowEndHour: 20, timeZone: 'UTC' });
  const c = createCampaign(store, { ...offer, variables: offerVars });
  launchCampaign(store, c.id);
  assert.equal((await worker.tick()).stoppedBecause, 'outside_send_window');
  advance(3600_000);
  assert.equal((await worker.tick()).sent, 3);
});

test('scheduled campaigns start at their time', async () => {
  const { store, worker, advance } = await ready();
  const c = createCampaign(store, { ...offer, variables: offerVars });
  launchCampaign(store, c.id, '2026-12-03T12:00:00Z');
  assert.equal((await worker.tick()).sent, 0);
  advance(2 * 3600_000);
  assert.equal((await worker.tick()).sent, 3);
});

test('error 131050 (user stopped marketing) opts the contact out', async () => {
  const { store, client, worker } = await ready();
  failNext(client, 131050);
  const c = createCampaign(store, { ...offer, variables: offerVars });
  launchCampaign(store, c.id);
  const r = await worker.tick();
  assert.equal(r.failed, 1);
  assert.equal(r.sent, 2);
  assert.ok(store.getContactByPhone('+27821111111')!.opted_out_at);
});

test('rate-limit errors back off and retry later; undeliverable numbers are not retried', async () => {
  const { store, client, worker, advance } = await ready();
  failNext(client, 130429);
  const c = createCampaign(store, { ...offer, variables: offerVars });
  launchCampaign(store, c.id);
  const r1 = await worker.tick();
  assert.equal(r1.retried, 1);
  assert.equal(r1.stoppedBecause, 'rate_limited');
  assert.equal((await worker.tick()).sent, 2); // the other two go; the first is waiting for its backoff
  advance(61_000);
  assert.equal((await worker.tick()).sent, 1);

  failNext(client, 131026);
  const d = createCampaign(store, { name: 'U', templateName: 'hello_world', templateLanguage: 'en_US' });
  launchCampaign(store, d.id);
  const r2 = await worker.tick();
  assert.equal(r2.failed, 1);
  advance(3600_000);
  await worker.tick();
  assert.equal(store.campaignStats(d.id).failed, 1);
  assert.equal(store.getCampaign(d.id)!.status, 'completed');
});

test('template errors pause the campaign; account errors put all sending on hold', async () => {
  const { store, client, worker } = await ready();
  failNext(client, 132015);
  const c = createCampaign(store, { ...offer, variables: offerVars });
  launchCampaign(store, c.id);
  await worker.tick();
  assert.equal(store.getCampaign(c.id)!.status, 'paused');
  assert.equal(store.campaignStats(c.id).queued, 3);

  failNext(client, 131048);
  const d = createCampaign(store, { name: 'U', templateName: 'hello_world', templateLanguage: 'en_US' });
  launchCampaign(store, d.id);
  const r = await worker.tick();
  assert.equal(r.stoppedBecause, 'hold');
  assert.match(store.getSetting('account_hold')!, /131048/);
  assert.equal(store.getCampaign(d.id)!.status, 'paused');
  assert.equal((await worker.tick()).stoppedBecause, 'hold');
});

test('respects the configured send rate per tick', async () => {
  const { store, worker } = await ready({ sendRatePerSecond: 1, workerIntervalMs: 2000 });
  const c = createCampaign(store, { ...offer, variables: offerVars });
  launchCampaign(store, c.id);
  assert.equal((await worker.tick()).sent, 2);
  assert.equal((await worker.tick()).sent, 1);
});
