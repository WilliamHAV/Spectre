import type { TemplateComponent, TemplateRow } from '../store.ts';

export interface TemplateParameter {
  type: 'text' | 'image' | 'video' | 'document';
  text?: string;
  parameter_name?: string;
  image?: { link: string };
  video?: { link: string };
  document?: { link: string };
}

export interface SendComponent {
  type: 'header' | 'body' | 'button';
  sub_type?: string;
  index?: string;
  parameters: TemplateParameter[];
}

export interface SendTemplateInput {
  /** E.164 without the plus, e.g. 27821234567 */
  to: string;
  templateName: string;
  language: string;
  components: SendComponent[];
}

export interface PhoneHealth {
  qualityRating: string | null;
  /** Unique users per rolling 24h, or null if it couldn't be read. */
  dailyLimit: number | null;
}

export interface WhatsAppClient {
  readonly dryRun: boolean;
  sendTemplate(input: SendTemplateInput): Promise<{ messageId: string }>;
  /** Free-form text. Only allowed inside the 24h customer service window. */
  sendText(to: string, body: string): Promise<{ messageId: string }>;
  listTemplates(): Promise<Array<Omit<TemplateRow, 'id' | 'synced_at'>>>;
  getPhoneHealth(): Promise<PhoneHealth>;
}

export class WhatsAppApiError extends Error {
  constructor(
    message: string,
    readonly code: number | null,
    readonly httpStatus: number | null,
    readonly details: string | null = null,
  ) {
    super(message);
    this.name = 'WhatsAppApiError';
  }
}

/** "TIER_1K" → 1000, "TIER_UNLIMITED" → Infinity */
export function parseLimitTier(tier: unknown): number | null {
  if (typeof tier === 'number') return tier;
  if (typeof tier !== 'string') return null;
  const m = /^TIER_(\d+)(K)?$/i.exec(tier.trim());
  if (m) return Number(m[1]) * (m[2] ? 1000 : 1);
  if (/UNLIMITED/i.test(tier)) return Number.POSITIVE_INFINITY;
  return null;
}

export interface CloudApiOptions {
  accessToken: string;
  phoneNumberId: string;
  wabaId: string;
  apiVersion: string;
  fetchImpl?: typeof fetch;
}

export class CloudApiClient implements WhatsAppClient {
  readonly dryRun = false;
  private readonly base: string;
  private readonly fetchImpl: typeof fetch;

  constructor(private readonly opts: CloudApiOptions) {
    this.base = `https://graph.facebook.com/${opts.apiVersion}`;
    this.fetchImpl = opts.fetchImpl ?? fetch;
  }

  private async call(path: string, init: RequestInit = {}): Promise<any> {
    let res: Response;
    try {
      res = await this.fetchImpl(path.startsWith('http') ? path : `${this.base}${path}`, {
        ...init,
        headers: { Authorization: `Bearer ${this.opts.accessToken}`, 'Content-Type': 'application/json', ...(init.headers ?? {}) },
      });
    } catch (e) {
      throw new WhatsAppApiError(`Network error: ${(e as Error).message}`, null, null);
    }
    const body = await res.json().catch(() => ({}));
    if (!res.ok || body.error) {
      const err = body.error ?? {};
      throw new WhatsAppApiError(err.message ?? `HTTP ${res.status}`, err.code ?? null, res.status, err.error_data?.details ?? null);
    }
    return body;
  }

  async sendTemplate(input: SendTemplateInput) {
    const body = await this.call(`/${this.opts.phoneNumberId}/messages`, {
      method: 'POST',
      body: JSON.stringify({
        messaging_product: 'whatsapp',
        recipient_type: 'individual',
        to: input.to,
        type: 'template',
        template: { name: input.templateName, language: { code: input.language }, components: input.components },
      }),
    });
    return { messageId: body.messages[0].id as string };
  }

  async sendText(to: string, text: string) {
    const body = await this.call(`/${this.opts.phoneNumberId}/messages`, {
      method: 'POST',
      body: JSON.stringify({ messaging_product: 'whatsapp', recipient_type: 'individual', to, type: 'text', text: { body: text } }),
    });
    return { messageId: body.messages[0].id as string };
  }

  async listTemplates() {
    const out: Array<Omit<TemplateRow, 'id' | 'synced_at'>> = [];
    let url: string | null = `/${this.opts.wabaId}/message_templates?fields=name,language,status,category,components&limit=100`;
    while (url) {
      const page: any = await this.call(url);
      for (const t of page.data ?? []) {
        out.push({ name: t.name, language: t.language, category: t.category, status: t.status, components: t.components as TemplateComponent[] });
      }
      url = page.paging?.next ?? null;
    }
    return out;
  }

  async getPhoneHealth(): Promise<PhoneHealth> {
    // Quality is reliable on the phone number node. The limit field moved to the business
    // portfolio in late 2025, so we ask for it but tolerate its absence.
    try {
      const body = await this.call(`/${this.opts.phoneNumberId}?fields=quality_rating,whatsapp_business_manager_messaging_limit`);
      return { qualityRating: body.quality_rating ?? null, dailyLimit: parseLimitTier(body.whatsapp_business_manager_messaging_limit) };
    } catch {
      const body = await this.call(`/${this.opts.phoneNumberId}?fields=quality_rating`);
      return { qualityRating: body.quality_rating ?? null, dailyLimit: null };
    }
  }
}

/**
 * Stand-in used when no credentials are configured. Nothing leaves the server. Numbers ending
 * in 0000 fail as "not on WhatsApp" so the error paths can be exercised.
 */
export class DryRunClient implements WhatsAppClient {
  readonly dryRun = true;
  private seq = 0;
  readonly sent: SendTemplateInput[] = [];
  /** Called with simulated delivery statuses so the dashboard shows something realistic. */
  onSimulatedStatus: ((waMessageId: string, to: string, status: 'delivered' | 'read') => void) | null = null;

  async sendTemplate(input: SendTemplateInput) {
    if (input.to.endsWith('0000')) {
      throw new WhatsAppApiError('Message undeliverable', 131026, 400, 'Recipient is not a WhatsApp user (dry run)');
    }
    this.sent.push(input);
    const messageId = `wamid.DRYRUN.${Date.now()}.${++this.seq}`;
    if (this.onSimulatedStatus) {
      const cb = this.onSimulatedStatus;
      setTimeout(() => cb(messageId, input.to, 'delivered'), 1500).unref();
      if (this.seq % 2 === 0) setTimeout(() => cb(messageId, input.to, 'read'), 4000).unref();
    }
    return { messageId };
  }

  async sendText(_to: string, _body: string) {
    return { messageId: `wamid.DRYRUN.text.${++this.seq}` };
  }

  async listTemplates() {
    return [
      {
        name: 'hello_world',
        language: 'en_US',
        category: 'UTILITY',
        status: 'APPROVED',
        components: [
          { type: 'HEADER', format: 'TEXT', text: 'Hello World' },
          { type: 'BODY', text: 'Welcome and congratulations!! This message demonstrates your ability to send a WhatsApp message notification from the Cloud API.' },
          { type: 'FOOTER', text: 'WhatsApp Business Platform sample message' },
        ],
      },
      {
        name: 'monthly_offer',
        language: 'en',
        category: 'MARKETING',
        status: 'APPROVED',
        components: [
          { type: 'HEADER', format: 'IMAGE' },
          { type: 'BODY', text: 'Hi {{1}}, this month you get {{2}} off your next order. Reply STOP to unsubscribe.' },
          { type: 'FOOTER', text: 'Spectre demo store' },
        ],
      },
      {
        name: 'order_ready',
        language: 'en',
        category: 'UTILITY',
        status: 'APPROVED',
        components: [{ type: 'BODY', text: 'Hi {{customer_name}}, your order {{order_id}} is ready for collection.' }],
      },
      {
        name: 'old_promo',
        language: 'en',
        category: 'MARKETING',
        status: 'PAUSED',
        components: [{ type: 'BODY', text: 'Last chance, {{1}}!' }],
      },
    ];
  }

  async getPhoneHealth(): Promise<PhoneHealth> {
    return { qualityRating: 'GREEN', dailyLimit: null };
  }
}
