import type { Contact, TemplateComponent, TemplateRow, VariableBinding } from './store.ts';
import type { SendComponent, TemplateParameter } from './whatsapp/client.ts';

const VAR_RE = /\{\{\s*([A-Za-z0-9_]+)\s*\}\}/g;

export interface TemplateShape {
  /** Body variable keys in order: ["1","2"] for positional, ["first_name"] for named. */
  bodyVariables: string[];
  named: boolean;
  headerMedia: 'IMAGE' | 'VIDEO' | 'DOCUMENT' | null;
  /** Reasons this MVP can't send the template, if any. */
  unsupported: string[];
}

function varsIn(text: string | undefined): string[] {
  if (!text) return [];
  const keys: string[] = [];
  for (const m of text.matchAll(VAR_RE)) if (!keys.includes(m[1])) keys.push(m[1]);
  return keys;
}

export function analyzeTemplate(components: TemplateComponent[]): TemplateShape {
  const unsupported: string[] = [];
  const header = components.find((c) => c.type === 'HEADER');
  const body = components.find((c) => c.type === 'BODY');
  const buttons = components.find((c) => c.type === 'BUTTONS');

  let headerMedia: TemplateShape['headerMedia'] = null;
  if (header?.format === 'IMAGE' || header?.format === 'VIDEO' || header?.format === 'DOCUMENT') headerMedia = header.format;
  else if (header?.format === 'LOCATION') unsupported.push('location headers');
  else if (varsIn(header?.text).length) unsupported.push('variables in a text header');

  for (const b of buttons?.buttons ?? []) {
    if (varsIn(b.url).length) unsupported.push('dynamic URL buttons');
    if (b.type === 'COPY_CODE' || b.type === 'OTP' || b.type === 'FLOW' || b.type === 'CATALOG' || b.type === 'MPM') unsupported.push(`${b.type} buttons`);
  }

  const bodyVariables = varsIn(body?.text);
  const named = bodyVariables.some((k) => !/^\d+$/.test(k));
  if (!named) bodyVariables.sort((a, b) => Number(a) - Number(b));
  return { bodyVariables, named, headerMedia, unsupported: [...new Set(unsupported)] };
}

/** Value of a contact field for a binding: "name", "phone", or any imported CSV column. */
export function resolveBinding(binding: VariableBinding, contact: Contact): string | null {
  if (binding.source === 'static') return binding.value;
  const f = binding.field;
  const raw = f === 'name' ? contact.name : f === 'phone' ? contact.phone : contact.attributes[f];
  const v = (raw ?? '').trim();
  if (v) return v;
  return binding.fallback?.trim() || null;
}

export interface RenderResult {
  ok: boolean;
  /** Variables with no value for this contact (message must not be sent). */
  missing: string[];
  components: SendComponent[];
  preview: string;
}

export function renderForContact(
  template: TemplateRow,
  variables: Record<string, VariableBinding>,
  headerMediaUrl: string | null,
  contact: Contact,
): RenderResult {
  const shape = analyzeTemplate(template.components);
  const components: SendComponent[] = [];
  const missing: string[] = [];

  if (shape.headerMedia) {
    const kind = shape.headerMedia.toLowerCase() as 'image' | 'video' | 'document';
    if (!headerMediaUrl) missing.push('header media');
    else components.push({ type: 'header', parameters: [{ type: kind, [kind]: { link: headerMediaUrl } } as TemplateParameter] });
  }

  const values: Record<string, string> = {};
  if (shape.bodyVariables.length) {
    const params: TemplateParameter[] = [];
    for (const key of shape.bodyVariables) {
      const binding = variables[key];
      const value = binding ? resolveBinding(binding, contact) : null;
      if (value === null) {
        missing.push(`{{${key}}}`);
        continue;
      }
      values[key] = value;
      params.push(shape.named ? { type: 'text', parameter_name: key, text: value } : { type: 'text', text: value });
    }
    components.push({ type: 'body', parameters: params });
  }

  const bodyText = template.components.find((c) => c.type === 'BODY')?.text ?? '';
  const preview = bodyText.replace(VAR_RE, (_m, k: string) => values[k] ?? `{{${k}}}`);
  return { ok: missing.length === 0, missing, components, preview };
}
