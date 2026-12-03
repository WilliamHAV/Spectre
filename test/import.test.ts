import assert from 'node:assert/strict';
import { test } from 'node:test';
import { importContacts } from '../src/importer.ts';
import { normalizePhone } from '../src/phone.ts';
import { CSV, setup } from './helpers.ts';

test('normalizes local numbers with a default country', () => {
  assert.equal(normalizePhone('082 111 1111', 'ZA'), '+27821111111');
  assert.equal(normalizePhone('0027821111111'), '+27821111111');
  assert.equal(normalizePhone('12345', 'ZA'), null);
  assert.equal(normalizePhone('0821111111'), null, 'local number without country is rejected');
});

test('imports rows that have their own opt-in record', () => {
  const { store } = setup();
  const r = importContacts(store, CSV, { defaultCountry: 'ZA' });
  assert.equal(r.inserted, 3);
  assert.deepEqual(r.rejected, []);
  const c = store.getContactByPhone('+27821111111')!;
  assert.equal(c.name, 'Thandi');
  assert.equal(c.attributes.city, 'Cape Town');
  assert.equal(c.opt_in_source, 'website checkout');
});

test('consent gate: rows without opt-in are rejected unless the file is attested', () => {
  const { store } = setup();
  const csv = 'phone,name\n0821111111,Thandi\n0822222222,Pieter\n';
  const r1 = importContacts(store, csv, { defaultCountry: 'ZA' });
  assert.equal(r1.inserted, 0);
  assert.equal(r1.rejected.length, 2);
  assert.match(r1.rejected[0].reason, /no opt-in/);

  const r2 = importContacts(store, csv, { defaultCountry: 'ZA', attestation: { source: 'Loyalty sign-up form' } });
  assert.equal(r2.inserted, 2);
  assert.equal(store.getContactByPhone('+27821111111')!.opt_in_source, 'Loyalty sign-up form');
});

test('rejects invalid numbers, duplicates and future opt-in dates', () => {
  const { store } = setup();
  const csv = `phone,opt_in_at,opt_in_source
abc,2026-01-01,web
0821111111,2026-01-01,web
082 111 1111,2026-01-01,web
0822222222,2099-01-01,web
0823333333,,web
`;
  const r = importContacts(store, csv, { defaultCountry: 'ZA' });
  assert.equal(r.inserted, 1);
  assert.deepEqual(
    r.rejected.map((x) => x.reason),
    ['invalid phone number', 'duplicate in file', 'opt_in_at is in the future', 'opt_in_at missing or not a valid date'],
  );
});

test('re-importing never re-subscribes someone who opted out', () => {
  const { store } = setup();
  importContacts(store, CSV, { defaultCountry: 'ZA' });
  const c = store.getContactByPhone('+27821111111')!;
  store.optOut(c.id, 'Replied STOP');
  const r = importContacts(store, CSV, { defaultCountry: 'ZA' });
  assert.equal(r.updated, 2);
  assert.equal(r.rejected.length, 1);
  assert.match(r.rejected[0].reason, /previously opted out/);
  assert.ok(store.getContactByPhone('+27821111111')!.opted_out_at);
});
