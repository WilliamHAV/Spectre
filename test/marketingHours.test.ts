import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createCampaign, launchCampaign } from '../src/campaigns.ts';
import { importContacts } from '../src/importer.ts';
import { easterSunday, marketingAllowed, zaPublicHolidays } from '../src/marketingHours.ts';
import { CSV, seedTemplates, setup } from './helpers.ts';

// SAST is UTC+2 all year, so 08:00 SAST = 06:00Z.
const sast = (isoLocal: string) => new Date(`${isoLocal}+02:00`);

test('Easter dates', () => {
  assert.deepEqual(easterSunday(2026), [4, 5]);
  assert.deepEqual(easterSunday(2027), [3, 28]);
  assert.deepEqual(easterSunday(2025), [4, 20]);
});

test('SA public holidays incl. Easter and Sunday→Monday substitution', () => {
  const h = zaPublicHolidays(2026);
  assert.ok(h.has('2026-04-03'), 'Good Friday');
  assert.ok(h.has('2026-04-06'), 'Family Day');
  assert.ok(h.has('2026-12-16'));
  // 2026-08-09 (Women's Day) is a Sunday, so Monday 10 Aug is also a holiday.
  assert.ok(h.has('2026-08-10'));
  assert.ok(!h.has('2026-08-11'));
});

test('za profile: weekday, Saturday, Sunday and holiday rules', () => {
  assert.ok(marketingAllowed(sast('2026-12-03T08:00:00'), 'za'), 'Thursday 08:00');
  assert.ok(!marketingAllowed(sast('2026-12-03T07:59:00'), 'za'));
  assert.ok(marketingAllowed(sast('2026-12-03T19:59:00'), 'za'));
  assert.ok(!marketingAllowed(sast('2026-12-03T20:00:00'), 'za'));
  assert.ok(!marketingAllowed(sast('2026-12-05T08:30:00'), 'za'), 'Saturday before 09:00');
  assert.ok(marketingAllowed(sast('2026-12-05T12:59:00'), 'za'));
  assert.ok(!marketingAllowed(sast('2026-12-05T13:00:00'), 'za'), 'Saturday after 13:00');
  assert.ok(!marketingAllowed(sast('2026-12-06T10:00:00'), 'za'), 'Sunday');
  assert.ok(!marketingAllowed(sast('2026-12-16T10:00:00'), 'za'), 'Day of Reconciliation (Wednesday)');
  assert.ok(marketingAllowed(sast('2026-12-06T10:00:00'), 'none'));
});

test('worker holds marketing outside legal hours but still sends utility messages', async () => {
  const ctx = setup({ marketingHours: 'za' });
  ctx.setNow(sast('2026-12-06T10:00:00')); // Sunday
  await seedTemplates(ctx.store, ctx.client);
  importContacts(ctx.store, CSV, { defaultCountry: 'ZA' });
  const promo = createCampaign(ctx.store, {
    name: 'Promo',
    templateName: 'monthly_offer',
    templateLanguage: 'en',
    headerMediaUrl: 'https://example.com/a.jpg',
    variables: { '1': { source: 'field', field: 'name', fallback: 'there' }, '2': { source: 'static', value: '20%' } },
  });
  launchCampaign(ctx.store, promo.id);
  const util = createCampaign(ctx.store, { name: 'Notice', templateName: 'hello_world', templateLanguage: 'en_US' });
  launchCampaign(ctx.store, util.id);

  const r = await ctx.worker.tick();
  assert.equal(r.sent, 3, 'only the utility campaign goes out on Sunday');
  assert.equal(ctx.store.campaignStats(promo.id).queued, 3);
  assert.equal(ctx.store.getCampaign(promo.id)!.status, 'running');

  ctx.setNow(sast('2026-12-07T08:00:00')); // Monday 08:00
  assert.equal((await ctx.worker.tick()).sent, 3);
});
