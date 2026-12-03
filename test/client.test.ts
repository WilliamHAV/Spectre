import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CloudApiClient, parseLimitTier, WhatsAppApiError } from '../src/whatsapp/client.ts';
import { classifyError } from '../src/whatsapp/errors.ts';

function mockFetch(responses: Array<{ status: number; body: unknown }>) {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const fn = (async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    const r = responses.shift()!;
    return new Response(JSON.stringify(r.body), { status: r.status });
  }) as unknown as typeof fetch;
  return { fn, calls };
}

const opts = { accessToken: 'TOKEN', phoneNumberId: 'PNID', wabaId: 'WABA', apiVersion: 'v23.0' };

test('sendTemplate posts the Cloud API message shape', async () => {
  const m = mockFetch([{ status: 200, body: { messaging_product: 'whatsapp', messages: [{ id: 'wamid.ABC' }] } }]);
  const c = new CloudApiClient({ ...opts, fetchImpl: m.fn });
  const r = await c.sendTemplate({ to: '27821111111', templateName: 'hello_world', language: 'en_US', components: [] });
  assert.equal(r.messageId, 'wamid.ABC');
  assert.equal(m.calls[0].url, 'https://graph.facebook.com/v23.0/PNID/messages');
  assert.equal((m.calls[0].init.headers as Record<string, string>).Authorization, 'Bearer TOKEN');
  assert.deepEqual(JSON.parse(m.calls[0].init.body as string), {
    messaging_product: 'whatsapp',
    recipient_type: 'individual',
    to: '27821111111',
    type: 'template',
    template: { name: 'hello_world', language: { code: 'en_US' }, components: [] },
  });
});

test('API errors carry the Meta error code', async () => {
  const m = mockFetch([{ status: 400, body: { error: { message: '(#131026) Message undeliverable', code: 131026, error_data: { details: 'not on WhatsApp' } } } }]);
  const c = new CloudApiClient({ ...opts, fetchImpl: m.fn });
  await assert.rejects(c.sendText('1', 'x'), (e: unknown) => e instanceof WhatsAppApiError && e.code === 131026 && e.details === 'not on WhatsApp');
});

test('listTemplates follows paging', async () => {
  const m = mockFetch([
    { status: 200, body: { data: [{ name: 'a', language: 'en', status: 'APPROVED', category: 'UTILITY', components: [] }], paging: { next: 'https://graph.facebook.com/next' } } },
    { status: 200, body: { data: [{ name: 'b', language: 'en', status: 'APPROVED', category: 'MARKETING', components: [] }] } },
  ]);
  const c = new CloudApiClient({ ...opts, fetchImpl: m.fn });
  assert.deepEqual((await c.listTemplates()).map((t) => t.name), ['a', 'b']);
  assert.equal(m.calls[1].url, 'https://graph.facebook.com/next');
});

test('limit tiers and error classification', () => {
  assert.equal(parseLimitTier('TIER_250'), 250);
  assert.equal(parseLimitTier('TIER_1K'), 1000);
  assert.equal(parseLimitTier('TIER_UNLIMITED'), Infinity);
  assert.equal(parseLimitTier(undefined), null);
  assert.equal(classifyError(130429, 429).kind, 'retry');
  assert.equal(classifyError(131049, 400).kind, 'fail');
  assert.equal(classifyError(131050, 400).kind, 'fail_and_opt_out');
  assert.equal(classifyError(132001, 400).kind, 'pause_campaign');
  assert.equal(classifyError(131048, 400).kind, 'pause_all');
  assert.equal(classifyError(null, 503).kind, 'retry');
});
