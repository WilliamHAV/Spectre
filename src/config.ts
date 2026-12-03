import type { CountryCode } from 'libphonenumber-js';
import type { MarketingHoursProfile } from './marketingHours.ts';

export interface Config {
  port: number;
  dbPath: string;
  /** No real messages leave the server when true. Defaults to true when no access token is set. */
  dryRun: boolean;
  graphApiVersion: string;
  accessToken: string | null;
  phoneNumberId: string | null;
  wabaId: string | null;
  /** Used for the GET handshake when Meta registers the webhook. */
  webhookVerifyToken: string | null;
  /** Used to verify the X-Hub-Signature-256 header on webhook POSTs. */
  appSecret: string | null;
  /** Country used to read phone numbers written without a +country code. */
  defaultCountry: CountryCode | undefined;
  /** Fallback for Meta's unique-users-per-24h limit, used until the real tier is read from the API. */
  defaultDailyLimit: number;
  /** Messages per second the worker will send. Kept well under Cloud API throughput. */
  sendRatePerSecond: number;
  /** Max marketing messages a single contact may receive in 7 days. */
  marketingCapPerWeek: number;
  /** Local hours [start, end) in which campaigns may send. */
  sendWindowStartHour: number;
  sendWindowEndHour: number;
  timeZone: string;
  workerIntervalMs: number;
  /** Legal hours for MARKETING campaigns. "za" = SA Consumer Protection Act Reg. 4. */
  marketingHours: MarketingHoursProfile;
  sessionTtlHours: number;
  /** Express "trust proxy" setting. Set when running behind a TLS-terminating proxy (Caddy, nginx, Fly, Render). */
  trustProxy: string | number | boolean;
  /** If set and no users exist yet, this account is created at startup. */
  bootstrapAdmin: { email: string; password: string } | null;
}

function int(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n)) throw new Error(`${name} must be a number, got "${raw}"`);
  return n;
}

function str(name: string): string | null {
  const v = process.env[name];
  return v && v.trim() !== '' ? v.trim() : null;
}

export function loadConfig(): Config {
  const accessToken = str('WA_ACCESS_TOKEN');
  const dryRunEnv = str('DRY_RUN');
  const dryRun = dryRunEnv !== null ? dryRunEnv === 'true' : accessToken === null;

  if (!dryRun) {
    for (const k of ['WA_ACCESS_TOKEN', 'WA_PHONE_NUMBER_ID', 'WA_WABA_ID', 'WA_APP_SECRET', 'WA_WEBHOOK_VERIFY_TOKEN']) {
      if (!str(k)) throw new Error(`${k} is required when DRY_RUN is not true`);
    }
  }

  return {
    port: int('PORT', 3000),
    dbPath: str('DB_PATH') ?? 'data/spectre.db',
    dryRun,
    graphApiVersion: str('WA_GRAPH_API_VERSION') ?? 'v23.0',
    accessToken,
    phoneNumberId: str('WA_PHONE_NUMBER_ID'),
    wabaId: str('WA_WABA_ID'),
    webhookVerifyToken: str('WA_WEBHOOK_VERIFY_TOKEN'),
    appSecret: str('WA_APP_SECRET'),
    defaultCountry: (str('DEFAULT_COUNTRY')?.toUpperCase() as CountryCode | undefined) ?? undefined,
    defaultDailyLimit: int('DEFAULT_DAILY_LIMIT', 250),
    sendRatePerSecond: int('SEND_RATE_PER_SECOND', 10),
    marketingCapPerWeek: int('MARKETING_CAP_PER_WEEK', 2),
    sendWindowStartHour: int('SEND_WINDOW_START_HOUR', 8),
    sendWindowEndHour: int('SEND_WINDOW_END_HOUR', 20),
    timeZone: str('TZ') ?? Intl.DateTimeFormat().resolvedOptions().timeZone,
    workerIntervalMs: int('WORKER_INTERVAL_MS', 5000),
    marketingHours: parseMarketingHours(str('MARKETING_HOURS')),
    sessionTtlHours: int('SESSION_TTL_HOURS', 12),
    trustProxy: parseTrustProxy(str('TRUST_PROXY')),
    bootstrapAdmin: str('ADMIN_EMAIL') && str('ADMIN_PASSWORD') ? { email: str('ADMIN_EMAIL')!, password: str('ADMIN_PASSWORD')! } : null,
  };
}

function parseMarketingHours(v: string | null): MarketingHoursProfile {
  const p = (v ?? 'none').toLowerCase();
  if (p !== 'none' && p !== 'za') throw new Error(`MARKETING_HOURS must be "za" or "none", got "${v}"`);
  return p;
}

function parseTrustProxy(v: string | null): string | number | boolean {
  if (v === null || v === 'false') return false;
  if (v === 'true') return true;
  return /^\d+$/.test(v) ? Number(v) : v;
}

/** Test/dev helper: a full config with safe defaults. */
export function testConfig(overrides: Partial<Config> = {}): Config {
  return {
    port: 0,
    dbPath: ':memory:',
    dryRun: true,
    graphApiVersion: 'v23.0',
    accessToken: null,
    phoneNumberId: null,
    wabaId: null,
    webhookVerifyToken: 'verify-me',
    appSecret: null,
    defaultCountry: 'ZA',
    defaultDailyLimit: 250,
    sendRatePerSecond: 1000,
    marketingCapPerWeek: 2,
    sendWindowStartHour: 0,
    sendWindowEndHour: 24,
    timeZone: 'UTC',
    workerIntervalMs: 5000,
    marketingHours: 'none',
    sessionTtlHours: 12,
    trustProxy: false,
    bootstrapAdmin: null,
    ...overrides,
  };
}
