import type { Campaign, Store, VariableBinding } from './store.ts';
import { analyzeTemplate, renderForContact } from './templates.ts';

export class ValidationError extends Error {
  readonly status = 400;
}

export interface CreateCampaignInput {
  name: string;
  templateName: string;
  templateLanguage: string;
  variables?: Record<string, VariableBinding>;
  headerMediaUrl?: string | null;
  tagFilter?: string | null;
}

export function createCampaign(store: Store, input: CreateCampaignInput): Campaign {
  if (!input.name?.trim()) throw new ValidationError('Campaign name is required');
  const template = store.getTemplate(input.templateName, input.templateLanguage);
  if (!template) throw new ValidationError(`Template ${input.templateName} (${input.templateLanguage}) not found; sync templates first`);
  if (template.status !== 'APPROVED') throw new ValidationError(`Template is ${template.status}; only APPROVED templates can be sent`);

  const shape = analyzeTemplate(template.components);
  if (shape.unsupported.length) throw new ValidationError(`Template uses features this version can't send yet: ${shape.unsupported.join(', ')}`);

  const variables = input.variables ?? {};
  const unbound = shape.bodyVariables.filter((k) => !variables[k]);
  if (unbound.length) throw new ValidationError(`Map every template variable: missing ${unbound.map((k) => `{{${k}}}`).join(', ')}`);
  for (const [k, b] of Object.entries(variables)) {
    if (b.source === 'static' && !b.value?.trim()) throw new ValidationError(`{{${k}}} has an empty static value`);
    if (b.source === 'field' && !b.field?.trim()) throw new ValidationError(`{{${k}}} needs a contact field`);
  }

  const headerMediaUrl = input.headerMediaUrl?.trim() || null;
  if (shape.headerMedia && !headerMediaUrl) throw new ValidationError(`This template needs a ${shape.headerMedia.toLowerCase()} header URL`);
  if (headerMediaUrl && !/^https:\/\//.test(headerMediaUrl)) throw new ValidationError('Header media URL must be a public https:// link');

  return store.createCampaign({
    name: input.name.trim(),
    template_name: template.name,
    template_language: template.language,
    category: template.category,
    variables,
    header_media_url: headerMediaUrl,
    tag_filter: input.tagFilter?.trim() || null,
  });
}

export interface CampaignPreview {
  audience: number;
  sendable: number;
  missingVariables: number;
  samples: Array<{ phone: string; name: string | null; preview: string; missing: string[] }>;
}

export function previewCampaign(store: Store, campaign: Campaign): CampaignPreview {
  const template = store.getTemplate(campaign.template_name, campaign.template_language);
  if (!template) throw new ValidationError('Template no longer exists; sync templates');
  const audience = store.audience(campaign.tag_filter);
  let sendable = 0;
  const samples: CampaignPreview['samples'] = [];
  for (const c of audience) {
    const r = renderForContact(template, campaign.variables, campaign.header_media_url, c);
    if (r.ok) sendable++;
    if (samples.length < 5) samples.push({ phone: c.phone, name: c.name, preview: r.preview, missing: r.missing });
  }
  return { audience: audience.length, sendable, missingVariables: audience.length - sendable, samples };
}

/** Start now (or at `scheduledAt`). Audience is captured when the campaign actually starts. */
export function launchCampaign(store: Store, id: number, scheduledAt?: string | null): Campaign {
  const c = store.getCampaign(id);
  if (!c) throw new ValidationError('Campaign not found');
  if (c.status !== 'draft') throw new ValidationError(`Campaign is already ${c.status}`);
  if (scheduledAt) {
    const at = new Date(scheduledAt);
    if (Number.isNaN(at.getTime())) throw new ValidationError('Invalid schedule time');
    store.updateCampaign(id, { status: 'scheduled', scheduled_at: at.toISOString() });
  } else {
    startCampaign(store, id);
  }
  return store.getCampaign(id)!;
}

export function startCampaign(store: Store, id: number, now = new Date()): number {
  const c = store.getCampaign(id)!;
  const ids = store.audience(c.tag_filter).map((ct) => ct.id);
  const n = store.enqueue(id, ids);
  store.updateCampaign(id, { status: 'running', started_at: now.toISOString(), pause_reason: null });
  return n;
}

export function pauseCampaign(store: Store, id: number, reason = 'Paused by user'): void {
  const c = store.getCampaign(id);
  if (!c) throw new ValidationError('Campaign not found');
  if (c.status !== 'running' && c.status !== 'scheduled') throw new ValidationError(`Can't pause a ${c.status} campaign`);
  store.updateCampaign(id, { status: 'paused', pause_reason: reason });
}

export function resumeCampaign(store: Store, id: number): void {
  const c = store.getCampaign(id);
  if (!c) throw new ValidationError('Campaign not found');
  if (c.status !== 'paused') throw new ValidationError(`Campaign is ${c.status}, not paused`);
  if (store.getSetting('account_hold')) throw new ValidationError(`Sending is on hold: ${store.getSetting('account_hold')}. Clear the hold first.`);
  const template = store.getTemplate(c.template_name, c.template_language);
  if (template?.status !== 'APPROVED') throw new ValidationError(`Template is ${template?.status ?? 'missing'}; can't resume`);
  if (c.started_at) store.updateCampaign(id, { status: 'running', pause_reason: null });
  else store.updateCampaign(id, { status: c.scheduled_at ? 'scheduled' : 'draft', pause_reason: null });
}

/** Pause every active campaign that uses a template (e.g. Meta paused or disabled it). */
export function pauseCampaignsUsingTemplate(store: Store, name: string, language: string | null, reason: string): void {
  for (const status of ['running', 'scheduled'] as const) {
    for (const c of store.campaignsWithStatus(status)) {
      if (c.template_name === name && (!language || c.template_language === language)) {
        store.updateCampaign(c.id, { status: 'paused', pause_reason: reason });
      }
    }
  }
}

/** Account-level emergency stop: pause everything and block resuming until cleared. */
export function holdAllSending(store: Store, reason: string): void {
  store.setSetting('account_hold', reason);
  for (const status of ['running', 'scheduled'] as const) {
    for (const c of store.campaignsWithStatus(status)) store.updateCampaign(c.id, { status: 'paused', pause_reason: reason });
  }
}
