/**
 * What to do when the Cloud API rejects a message. Codes are from Meta's
 * "Error codes" reference for the WhatsApp Business Platform.
 */
export type ErrorAction =
  /** Transient: try this message again later. */
  | { kind: 'retry'; backoffMs: number }
  /** This recipient can't get the message; move on. */
  | { kind: 'fail' }
  /** The recipient asked not to receive marketing: fail and suppress them. */
  | { kind: 'fail_and_opt_out' }
  /** Something about the campaign itself is wrong (template, media): stop this campaign. */
  | { kind: 'pause_campaign' }
  /** The account or number is in trouble: stop ALL sending until a human looks. */
  | { kind: 'pause_all' };

const RATE_LIMIT = new Set([4, 80007, 130429]);
const TRANSIENT = new Set([1, 2, 131000, 131016]);
const PAIR_RATE_LIMIT = 131056;
const USER_STOPPED_MARKETING = 131050;
const CAMPAIGN_LEVEL = new Set([132000, 132001, 132005, 132007, 132012, 132015, 132016, 131053]);
const ACCOUNT_LEVEL = new Set([
  190, // access token expired / invalid
  10, 200, // permission
  368, // temporarily blocked for policy violations
  131031, // account locked
  131042, // payment / eligibility problem
  131048, // spam rate limit: too many messages blocked or reported
  133010, // phone number not registered
]);

export function classifyError(code: number | null, httpStatus: number | null): ErrorAction {
  if (code === null) {
    // Network failure or a 5xx without a body.
    return httpStatus !== null && httpStatus < 500 ? { kind: 'fail' } : { kind: 'retry', backoffMs: 30_000 };
  }
  if (RATE_LIMIT.has(code)) return { kind: 'retry', backoffMs: 60_000 };
  if (code === PAIR_RATE_LIMIT) return { kind: 'retry', backoffMs: 10 * 60_000 };
  if (TRANSIENT.has(code)) return { kind: 'retry', backoffMs: 30_000 };
  if (code === USER_STOPPED_MARKETING) return { kind: 'fail_and_opt_out' };
  if (CAMPAIGN_LEVEL.has(code)) return { kind: 'pause_campaign' };
  if (ACCOUNT_LEVEL.has(code)) return { kind: 'pause_all' };
  // 131026 undeliverable, 131049 per-user marketing limit ("healthy ecosystem"),
  // 131047 outside 24h window, 131009/131008 bad params, 100 invalid param, etc.
  // Never retry these in a loop: repeated sends to people who can't or won't receive
  // them are exactly what hurts quality.
  return { kind: 'fail' };
}

export const MAX_RETRIES = 3;
