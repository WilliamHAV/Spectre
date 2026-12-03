import { parsePhoneNumberFromString, type CountryCode } from 'libphonenumber-js';

/** Normalise a phone number to E.164 (+27821234567). Returns null when it isn't a valid number. */
export function normalizePhone(raw: string, defaultCountry?: CountryCode): string | null {
  const cleaned = raw.trim().replace(/^00/, '+');
  if (!cleaned) return null;
  const parsed = parsePhoneNumberFromString(cleaned, defaultCountry);
  if (!parsed || !parsed.isValid()) return null;
  return parsed.number;
}

/** Cloud API "to" / "from" / "wa_id" values are digits without the plus. */
export function toWaId(e164: string): string {
  return e164.replace(/^\+/, '');
}

export function fromWaId(waId: string): string {
  return waId.startsWith('+') ? waId : `+${waId}`;
}
