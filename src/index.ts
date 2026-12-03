import { loadConfig } from './config.ts';
import { createServer } from './server.ts';
import { Store } from './store.ts';
import { handleWebhook } from './webhook.ts';
import { CloudApiClient, DryRunClient, type WhatsAppClient } from './whatsapp/client.ts';
import { SendWorker } from './worker.ts';

try {
  process.loadEnvFile('.env');
} catch {
  // No .env file: use the real environment only.
}

const cfg = loadConfig();
const store = new Store(cfg.dbPath);

let client: WhatsAppClient;
if (cfg.dryRun) {
  const dry = new DryRunClient();
  // Simulate Meta's delivery webhooks so the dashboard behaves like production.
  dry.onSimulatedStatus = (id, to, status) => {
    void handleWebhook(store, null, {
      object: 'whatsapp_business_account',
      entry: [{ changes: [{ field: 'messages', value: { statuses: [{ id, status, recipient_id: to, timestamp: String(Math.floor(Date.now() / 1000)) }] } }] }],
    });
  };
  client = dry;
} else {
  client = new CloudApiClient({
    accessToken: cfg.accessToken!,
    phoneNumberId: cfg.phoneNumberId!,
    wabaId: cfg.wabaId!,
    apiVersion: cfg.graphApiVersion,
  });
}

const worker = new SendWorker(store, client, cfg);
const app = createServer(store, client, cfg, worker);

app.listen(cfg.port, () => {
  console.log(`Spectre running on http://localhost:${cfg.port}`);
  console.log(cfg.dryRun ? 'DRY RUN: no messages will be sent to WhatsApp' : `Live: sending from phone number id ${cfg.phoneNumberId}`);
  worker.start();
});
