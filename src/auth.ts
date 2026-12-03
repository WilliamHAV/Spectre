import { createHash, randomBytes, scrypt as scryptCb, timingSafeEqual, type ScryptOptions } from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';
import type { Store } from './store.ts';

const scrypt = (pw: string, salt: Buffer, len: number, opts: ScryptOptions) =>
  new Promise<Buffer>((resolve, reject) => scryptCb(pw, salt, len, opts, (err, key) => (err ? reject(err) : resolve(key))));

const SCRYPT = { N: 16384, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };
const KEY_LEN = 32;
export const MIN_PASSWORD_LENGTH = 12;
export const SESSION_COOKIE = 'spectre_session';

/** Format: scrypt$N$r$p$salt(b64)$hash(b64) */
export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  const key = await scrypt(password, salt, KEY_LEN, SCRYPT);
  return ['scrypt', SCRYPT.N, SCRYPT.r, SCRYPT.p, salt.toString('base64'), key.toString('base64')].join('$');
}

export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const [alg, n, r, p, saltB64, hashB64] = stored.split('$');
  if (alg !== 'scrypt' || !saltB64 || !hashB64) return false;
  const expected = Buffer.from(hashB64, 'base64');
  const key = await scrypt(password, Buffer.from(saltB64, 'base64'), expected.length, { N: Number(n), r: Number(r), p: Number(p), maxmem: SCRYPT.maxmem });
  return timingSafeEqual(key, expected);
}

export function validatePassword(password: unknown): string | null {
  if (typeof password !== 'string' || password.length < MIN_PASSWORD_LENGTH) return `Password must be at least ${MIN_PASSWORD_LENGTH} characters`;
  return null;
}

/** Sessions are stored by the SHA-256 of the token, so a leaked database can't be replayed. */
const hashToken = (token: string) => createHash('sha256').update(token).digest('hex');

export function parseCookies(header: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of (header ?? '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

export interface AuthedRequest extends Request {
  user?: { id: number; email: string };
}

/** Simple per-key failure counter: N failures within the window locks the key until it expires. */
export class LoginThrottle {
  private readonly failures = new Map<string, number[]>();
  constructor(
    private readonly maxFailures = 8,
    private readonly windowMs = 15 * 60_000,
    private readonly now: () => number = Date.now,
  ) {}

  private recent(key: string): number[] {
    const cutoff = this.now() - this.windowMs;
    const list = (this.failures.get(key) ?? []).filter((t) => t > cutoff);
    if (list.length) this.failures.set(key, list);
    else this.failures.delete(key);
    return list;
  }

  isLocked(key: string): boolean {
    return this.recent(key).length >= this.maxFailures;
  }

  fail(key: string): void {
    this.failures.set(key, [...this.recent(key), this.now()]);
  }

  reset(key: string): void {
    this.failures.delete(key);
  }
}

export interface AuthOptions {
  sessionTtlHours: number;
}

export class Auth {
  private readonly throttle = new LoginThrottle();
  // Used to spend the same time on unknown emails as on wrong passwords.
  private readonly dummyHash = hashPassword(randomBytes(16).toString('hex'));

  constructor(
    private readonly store: Store,
    private readonly opts: AuthOptions,
  ) {}

  async login(email: string, password: string, ip: string): Promise<{ token: string; expiresAt: Date } | { error: string; status: number }> {
    const keys = [`ip:${ip}`, `email:${email.trim().toLowerCase()}`];
    if (keys.some((k) => this.throttle.isLocked(k))) return { error: 'Too many failed attempts. Try again in 15 minutes.', status: 429 };

    const user = this.store.getUserByEmail(email);
    const ok = user ? await verifyPassword(password, user.password_hash) : (await verifyPassword(password, await this.dummyHash), false);
    if (!user || !ok) {
      keys.forEach((k) => this.throttle.fail(k));
      return { error: 'Wrong email or password', status: 401 };
    }
    keys.forEach((k) => this.throttle.reset(k));

    const token = randomBytes(32).toString('base64url');
    const expiresAt = new Date(Date.now() + this.opts.sessionTtlHours * 3600_000);
    this.store.deleteExpiredSessions();
    this.store.createSession(hashToken(token), user.id, expiresAt.toISOString());
    this.store.audit(user.email, 'login', { ip });
    return { token, expiresAt };
  }

  logout(token: string | undefined): void {
    if (token) this.store.deleteSession(hashToken(token));
  }

  userForToken(token: string | undefined): { id: number; email: string } | null {
    return token ? this.store.getSessionUser(hashToken(token)) : null;
  }

  /** Protects everything after it. API calls get 401; page loads are sent to /login. */
  middleware() {
    return (req: AuthedRequest, res: Response, next: NextFunction) => {
      const user = this.userForToken(parseCookies(req.headers.cookie)[SESSION_COOKIE]);
      if (user) {
        req.user = user;
        return next();
      }
      if (req.path.startsWith('/api/')) {
        res.status(401).json({ error: 'Not signed in' });
        return;
      }
      res.redirect(302, '/login');
    };
  }
}

/**
 * State-changing API calls must be JSON. A cross-site HTML form can't send that without a
 * CORS preflight we never approve, so together with SameSite=Strict cookies this blocks CSRF.
 */
export function requireJsonForWrites(req: Request, res: Response, next: NextFunction) {
  if (req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS') return next();
  if (!req.is('application/json')) {
    res.status(415).json({ error: 'Content-Type must be application/json' });
    return;
  }
  next();
}

export function securityHeaders(_req: Request, res: Response, next: NextFunction) {
  res.setHeader(
    'Content-Security-Policy',
    "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: https:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
  );
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'same-origin');
  res.setHeader('X-Frame-Options', 'DENY');
  next();
}
