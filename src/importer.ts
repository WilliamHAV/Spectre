import { parse } from 'csv-parse/sync';
import type { CountryCode } from 'libphonenumber-js';
import { normalizePhone } from './phone.ts';
import type { Store } from './store.ts';

export interface ImportOptions {
  defaultCountry?: CountryCode;
  /**
   * File-level consent, used for rows without their own opt_in_* columns. The person importing
   * confirms that everyone in the file agreed to WhatsApp messages from this business.
   */
  attestation?: { source: string; optInAt?: string } | null;
  /** Tag added to every imported contact, e.g. "newsletter-2026". */
  tag?: string | null;
}

export interface ImportResult {
  inserted: number;
  updated: number;
  rejected: Array<{ row: number; phone: string; reason: string }>;
}

const PHONE_COLUMNS = ['phone', 'phone_number', 'mobile', 'number', 'whatsapp', 'msisdn'];
const RESERVED = new Set([...PHONE_COLUMNS, 'name', 'tags', 'opt_in_at', 'opt_in_source']);

function normalizeHeader(h: string): string {
  return h.trim().toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '');
}

function parseDate(raw: string | undefined): string | null {
  if (!raw?.trim()) return null;
  const d = new Date(raw.trim());
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

export function importContacts(store: Store, csv: string, opts: ImportOptions = {}): ImportResult {
  const records = parse(csv, {
    columns: (header: string[]) => header.map(normalizeHeader),
    skip_empty_lines: true,
    trim: true,
    bom: true,
    relax_column_count: true,
  }) as Array<Record<string, string>>;

  const result: ImportResult = { inserted: 0, updated: 0, rejected: [] };
  if (records.length === 0) return result;

  const phoneCol = PHONE_COLUMNS.find((c) => c in records[0]);
  if (!phoneCol) throw new Error(`CSV needs a phone column (one of: ${PHONE_COLUMNS.join(', ')})`);

  const now = new Date();
  const attestedAt = opts.attestation ? parseDate(opts.attestation.optInAt) ?? now.toISOString() : null;
  const seen = new Set<string>();

  store.transaction(() => {
    records.forEach((rec, i) => {
      const rowNo = i + 2; // +1 for header, +1 for 1-based
      const rawPhone = rec[phoneCol] ?? '';
      const reject = (reason: string) => result.rejected.push({ row: rowNo, phone: rawPhone, reason });

      const phone = normalizePhone(rawPhone, opts.defaultCountry);
      if (!phone) return reject(opts.defaultCountry ? 'invalid phone number' : 'invalid phone number (no country code and no default country set)');
      if (seen.has(phone)) return reject('duplicate in file');
      seen.add(phone);

      // Consent gate: a row needs its own opt-in record or the file-level attestation.
      const rowSource = rec.opt_in_source?.trim();
      const rowAtRaw = rec.opt_in_at?.trim();
      const rowAt = parseDate(rowAtRaw);
      let optInAt: string;
      let optInSource: string;
      if (rowSource || rowAtRaw) {
        if (!rowSource) return reject('opt_in_at given without opt_in_source');
        if (!rowAt) return reject('opt_in_at missing or not a valid date');
        if (rowAt > now.toISOString()) return reject('opt_in_at is in the future');
        optInAt = rowAt;
        optInSource = rowSource;
      } else if (opts.attestation && attestedAt) {
        optInAt = attestedAt;
        optInSource = opts.attestation.source;
      } else {
        return reject('no opt-in record');
      }

      const attributes: Record<string, string> = {};
      for (const [k, v] of Object.entries(rec)) if (!RESERVED.has(k) && k && v !== undefined && v !== '') attributes[k] = v;
      const tags = (rec.tags ?? '').split(/[;,|]/).map((t) => t.trim()).filter(Boolean);
      if (opts.tag) tags.push(opts.tag);

      const outcome = store.upsertContact({ phone, name: rec.name?.trim() || null, attributes, tags, optInAt, optInSource });
      if (outcome === 'inserted') result.inserted++;
      else if (outcome === 'updated') result.updated++;
      else reject('contact previously opted out; they must opt back in themselves');
    });
  });

  return result;
}
