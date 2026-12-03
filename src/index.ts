import { hashPassword, validatePassword } from './auth.ts';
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

if (store.userCount() === 0) {
  if (cfg.bootstrapAdmin) {
    const problem = validatePassword(cfg.bootstrapAdmin.password);
    if (problem) throw new Error(`ADMIN_PASSWORD: ${problem}`);
    store.createUser(cfg.bootstrapAdmin.email, await hashPassword(cfg.bootstrapAdmin.password));
    store.audit(null, 'user.create', { email: cfg.bootstrapAdmin.email, via: 'ADMIN_EMAIL/ADMIN_PASSWORD' });
    console.log(`Created admin user ${cfg.bootstrapAdmin.email}. You can remove ADMIN_PASSWORD from the environment now.`);
  } else {
    console.warn('No users yet. Create one with: npm run user:add -- you@example.com (or set ADMIN_EMAIL and ADMIN_PASSWORD).');
  }
}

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

const server = app.listen(cfg.port, () => {
  console.log(`Spectre running on http://localhost:${cfg.port}`);
  console.log(cfg.dryRun ? 'DRY RUN: no messages will be sent to WhatsApp' : `Live: sending from phone number id ${cfg.phoneNumberId}`);
  worker.start();
});

let shuttingDown = false;
for (const sig of ['SIGTERM', 'SIGINT'] as const) {
  process.on(sig, async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`${sig}: finishing the current send batch, then stopping`);
    await worker.stop();
    server.close(() => {
      store.close();
      process.exit(0);
    });
    setTimeout(() => process.exit(1), 15_000).unref();
  });
}
