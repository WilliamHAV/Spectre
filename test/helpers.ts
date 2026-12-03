import { testConfig, type Config } from '../src/config.ts';
import { Store } from '../src/store.ts';
import { DryRunClient, WhatsAppApiError, type SendTemplateInput } from '../src/whatsapp/client.ts';
import { SendWorker } from '../src/worker.ts';

export function setup(cfgOverrides: Partial<Config> = {}) {
  const cfg = testConfig(cfgOverrides);
  const store = new Store(':memory:');
  const client = new DryRunClient();
  let now = new Date('2026-12-03T10:00:00Z');
  const worker = new SendWorker(store, client, cfg, { now: () => now, sleep: async () => {}, log: () => {} });
  return {
    cfg,
    store,
    client,
    worker,
    setNow: (d: Date) => (now = d),
    advance: (ms: number) => (now = new Date(now.getTime() + ms)),
  };
}

export async function seedTemplates(store: Store, client: DryRunClient) {
  store.replaceTemplates(await client.listTemplates());
}

/** Make the dry-run client throw a given Meta error for the next send(s). */
export function failNext(client: DryRunClient, code: number, times = 1) {
  const original = client.sendTemplate.bind(client);
  let left = times;
  client.sendTemplate = async (input: SendTemplateInput) => {
    if (left-- > 0) throw new WhatsAppApiError(`error ${code}`, code, 400);
    return original(input);
  };
}

export const CSV = `phone,name,city,opt_in_at,opt_in_source
+27821111111,Thandi,Cape Town,2026-11-01,website checkout
+27822222222,Pieter,Durban,2026-11-02,in-store form
+27823333333,,Joburg,2026-11-03,website checkout
`;
