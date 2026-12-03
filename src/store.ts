import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

export type MessageStatus = 'queued' | 'sent' | 'delivered' | 'read' | 'failed' | 'skipped';
export type CampaignStatus = 'draft' | 'scheduled' | 'running' | 'paused' | 'completed';

export interface Contact {
  id: number;
  phone: string;
  name: string | null;
  attributes: Record<string, string>;
  tags: string[];
  opt_in_at: string;
  opt_in_source: string;
  opted_out_at: string | null;
  opt_out_reason: string | null;
  last_inbound_at: string | null;
  created_at: string;
}

export interface TemplateRow {
  id: number;
  name: string;
  language: string;
  category: string;
  status: string;
  components: TemplateComponent[];
  synced_at: string;
}

export interface TemplateComponent {
  type: 'HEADER' | 'BODY' | 'FOOTER' | 'BUTTONS' | string;
  format?: 'TEXT' | 'IMAGE' | 'VIDEO' | 'DOCUMENT' | 'LOCATION' | string;
  text?: string;
  buttons?: Array<{ type: string; text?: string; url?: string; example?: unknown }>;
  example?: unknown;
}

export type VariableBinding =
  | { source: 'field'; field: string; fallback?: string }
  | { source: 'static'; value: string };

export interface Campaign {
  id: number;
  name: string;
  template_name: string;
  template_language: string;
  category: string;
  variables: Record<string, VariableBinding>;
  header_media_url: string | null;
  tag_filter: string | null;
  status: CampaignStatus;
  pause_reason: string | null;
  scheduled_at: string | null;
  created_at: string;
  started_at: string | null;
  completed_at: string | null;
}

export interface MessageRow {
  id: number;
  campaign_id: number;
  contact_id: number;
  wa_message_id: string | null;
  status: MessageStatus;
  error_code: number | null;
  error_message: string | null;
  attempts: number;
  next_attempt_at: string | null;
  sent_at: string | null;
  delivered_at: string | null;
  read_at: string | null;
  failed_at: string | null;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS contacts (
  id INTEGER PRIMARY KEY,
  phone TEXT NOT NULL UNIQUE,
  name TEXT,
  attributes TEXT NOT NULL DEFAULT '{}',
  tags TEXT NOT NULL DEFAULT '',
  opt_in_at TEXT NOT NULL,
  opt_in_source TEXT NOT NULL,
  opted_out_at TEXT,
  opt_out_reason TEXT,
  last_inbound_at TEXT,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS templates (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  language TEXT NOT NULL,
  category TEXT NOT NULL,
  status TEXT NOT NULL,
  components TEXT NOT NULL DEFAULT '[]',
  synced_at TEXT NOT NULL,
  UNIQUE (name, language)
);
CREATE TABLE IF NOT EXISTS campaigns (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  template_name TEXT NOT NULL,
  template_language TEXT NOT NULL,
  category TEXT NOT NULL,
  variables TEXT NOT NULL DEFAULT '{}',
  header_media_url TEXT,
  tag_filter TEXT,
  status TEXT NOT NULL,
  pause_reason TEXT,
  scheduled_at TEXT,
  created_at TEXT NOT NULL,
  started_at TEXT,
  completed_at TEXT
);
CREATE TABLE IF NOT EXISTS messages (
  id INTEGER PRIMARY KEY,
  campaign_id INTEGER NOT NULL REFERENCES campaigns(id),
  contact_id INTEGER NOT NULL REFERENCES contacts(id) ON DELETE CASCADE,
  wa_message_id TEXT UNIQUE,
  status TEXT NOT NULL,
  error_code INTEGER,
  error_message TEXT,
  attempts INTEGER NOT NULL DEFAULT 0,
  next_attempt_at TEXT,
  sent_at TEXT,
  delivered_at TEXT,
  read_at TEXT,
  failed_at TEXT,
  UNIQUE (campaign_id, contact_id)
);
CREATE INDEX IF NOT EXISTS messages_status ON messages (status, campaign_id);
CREATE INDEX IF NOT EXISTS messages_sent_at ON messages (sent_at);
CREATE TABLE IF NOT EXISTS inbound_messages (
  id INTEGER PRIMARY KEY,
  wa_message_id TEXT UNIQUE,
  phone TEXT NOT NULL,
  type TEXT NOT NULL,
  text TEXT,
  received_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY,
  email TEXT NOT NULL UNIQUE COLLATE NOCASE,
  password_hash TEXT NOT NULL,
  created_at TEXT NOT NULL,
  last_login_at TEXT
);
CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS audit_log (
  id INTEGER PRIMARY KEY,
  at TEXT NOT NULL,
  user_email TEXT,
  action TEXT NOT NULL,
  detail TEXT NOT NULL DEFAULT '{}'
);
CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
`;

type Row = Record<string, unknown>;

const nowIso = () => new Date().toISOString();

function parseContact(r: Row): Contact {
  return {
    ...(r as unknown as Contact),
    attributes: JSON.parse(r.attributes as string),
    tags: (r.tags as string) ? (r.tags as string).split(';') : [],
  };
}

function parseCampaign(r: Row): Campaign {
  return { ...(r as unknown as Campaign), variables: JSON.parse(r.variables as string) };
}

function parseTemplate(r: Row): TemplateRow {
  return { ...(r as unknown as TemplateRow), components: JSON.parse(r.components as string) };
}

export interface UpsertContactInput {
  phone: string;
  name: string | null;
  attributes: Record<string, string>;
  tags: string[];
  optInAt: string;
  optInSource: string;
}

export class Store {
  readonly db: DatabaseSync;

  constructor(path: string) {
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
    this.db = new DatabaseSync(path);
    this.db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;');
    this.db.exec(SCHEMA);
  }

  transaction<T>(fn: () => T): T {
    this.db.exec('BEGIN');
    try {
      const out = fn();
      this.db.exec('COMMIT');
      return out;
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
  }

  close(): void {
    this.db.close();
  }

  // ---------- users & sessions ----------
  createUser(email: string, passwordHash: string): number {
    const r = this.db.prepare('INSERT INTO users (email, password_hash, created_at) VALUES (?, ?, ?)').run(email.trim().toLowerCase(), passwordHash, nowIso());
    return Number(r.lastInsertRowid);
  }

  setUserPassword(email: string, passwordHash: string): boolean {
    return this.db.prepare('UPDATE users SET password_hash = ? WHERE email = ?').run(passwordHash, email.trim().toLowerCase()).changes > 0;
  }

  getUserByEmail(email: string): { id: number; email: string; password_hash: string } | null {
    return (this.db.prepare('SELECT id, email, password_hash FROM users WHERE email = ?').get(email.trim().toLowerCase()) as any) ?? null;
  }

  userCount(): number {
    return Number((this.db.prepare('SELECT COUNT(*) AS n FROM users').get() as Row).n);
  }

  createSession(tokenHash: string, userId: number, expiresAt: string): void {
    this.db.prepare('INSERT INTO sessions (token_hash, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)').run(tokenHash, userId, nowIso(), expiresAt);
    this.db.prepare('UPDATE users SET last_login_at = ? WHERE id = ?').run(nowIso(), userId);
  }

  getSessionUser(tokenHash: string, now = nowIso()): { id: number; email: string } | null {
    return (
      (this.db
        .prepare('SELECT u.id, u.email FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token_hash = ? AND s.expires_at > ?')
        .get(tokenHash, now) as any) ?? null
    );
  }

  deleteSession(tokenHash: string): void {
    this.db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(tokenHash);
  }

  deleteExpiredSessions(now = nowIso()): void {
    this.db.prepare('DELETE FROM sessions WHERE expires_at <= ?').run(now);
  }

  deleteUserSessions(userId: number): void {
    this.db.prepare('DELETE FROM sessions WHERE user_id = ?').run(userId);
  }

  // ---------- audit ----------
  audit(userEmail: string | null, action: string, detail: Record<string, unknown> = {}): void {
    this.db.prepare('INSERT INTO audit_log (at, user_email, action, detail) VALUES (?, ?, ?, ?)').run(nowIso(), userEmail, action, JSON.stringify(detail));
  }

  listAudit(limit = 100): Array<{ id: number; at: string; user_email: string | null; action: string; detail: Record<string, unknown> }> {
    return (this.db.prepare('SELECT * FROM audit_log ORDER BY id DESC LIMIT ?').all(limit) as Row[]).map((r) => ({
      ...(r as any),
      detail: JSON.parse(r.detail as string),
    }));
  }

  // ---------- settings ----------
  getSetting(key: string): string | null {
    const r = this.db.prepare('SELECT value FROM settings WHERE key = ?').get(key) as Row | undefined;
    return r ? (r.value as string) : null;
  }

  setSetting(key: string, value: string | null): void {
    if (value === null) this.db.prepare('DELETE FROM settings WHERE key = ?').run(key);
    else this.db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, value);
  }

  // ---------- contacts ----------
  getContactByPhone(phone: string): Contact | null {
    const r = this.db.prepare('SELECT * FROM contacts WHERE phone = ?').get(phone) as Row | undefined;
    return r ? parseContact(r) : null;
  }

  getContact(id: number): Contact | null {
    const r = this.db.prepare('SELECT * FROM contacts WHERE id = ?').get(id) as Row | undefined;
    return r ? parseContact(r) : null;
  }

  /**
   * Insert or update a contact. Never clears an existing opt-out: someone who said STOP
   * can only opt back in themselves (e.g. by sending START).
   */
  upsertContact(input: UpsertContactInput): 'inserted' | 'updated' | 'opted_out' {
    const existing = this.getContactByPhone(input.phone);
    if (!existing) {
      this.db
        .prepare(
          `INSERT INTO contacts (phone, name, attributes, tags, opt_in_at, opt_in_source, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(input.phone, input.name, JSON.stringify(input.attributes), input.tags.join(';'), input.optInAt, input.optInSource, nowIso());
      return 'inserted';
    }
    const attributes = { ...existing.attributes, ...input.attributes };
    const tags = [...new Set([...existing.tags, ...input.tags])];
    this.db
      .prepare('UPDATE contacts SET name = COALESCE(?, name), attributes = ?, tags = ? WHERE id = ?')
      .run(input.name, JSON.stringify(attributes), tags.join(';'), existing.id);
    return existing.opted_out_at ? 'opted_out' : 'updated';
  }

  listContacts(limit = 100, offset = 0): Contact[] {
    return (this.db.prepare('SELECT * FROM contacts ORDER BY id DESC LIMIT ? OFFSET ?').all(limit, offset) as Row[]).map(parseContact);
  }

  contactCounts(): { total: number; optedIn: number; optedOut: number } {
    const r = this.db
      .prepare(`SELECT COUNT(*) AS total, SUM(opted_out_at IS NULL) AS opted_in, SUM(opted_out_at IS NOT NULL) AS opted_out FROM contacts`)
      .get() as Row;
    return { total: Number(r.total), optedIn: Number(r.opted_in ?? 0), optedOut: Number(r.opted_out ?? 0) };
  }

  /** Contacts who may receive a campaign: opted in, not opted out, optional tag filter. */
  audience(tagFilter: string | null): Contact[] {
    const rows = this.db.prepare('SELECT * FROM contacts WHERE opted_out_at IS NULL ORDER BY id').all() as Row[];
    const contacts = rows.map(parseContact);
    return tagFilter ? contacts.filter((c) => c.tags.includes(tagFilter)) : contacts;
  }

  optOut(contactId: number, reason: string, at = nowIso()): void {
    this.db.prepare('UPDATE contacts SET opted_out_at = COALESCE(opted_out_at, ?), opt_out_reason = COALESCE(opt_out_reason, ?) WHERE id = ?').run(at, reason, contactId);
    // Anything still waiting to go to this contact is dropped.
    this.db
      .prepare(`UPDATE messages SET status = 'skipped', error_message = 'opted_out' WHERE contact_id = ? AND status = 'queued'`)
      .run(contactId);
  }

  optIn(contactId: number, source: string, at = nowIso()): void {
    this.db.prepare('UPDATE contacts SET opted_out_at = NULL, opt_out_reason = NULL, opt_in_at = ?, opt_in_source = ? WHERE id = ?').run(at, source, contactId);
  }

  deleteContact(id: number): void {
    this.db.prepare('DELETE FROM contacts WHERE id = ?').run(id);
  }

  touchInbound(phone: string, at: string): void {
    this.db.prepare('UPDATE contacts SET last_inbound_at = ? WHERE phone = ?').run(at, phone);
  }

  recordInbound(waMessageId: string, phone: string, type: string, text: string | null, at: string): boolean {
    const r = this.db
      .prepare('INSERT OR IGNORE INTO inbound_messages (wa_message_id, phone, type, text, received_at) VALUES (?, ?, ?, ?, ?)')
      .run(waMessageId, phone, type, text, at);
    return r.changes > 0; // false = duplicate webhook delivery
  }

  listInbound(limit = 50): Row[] {
    return this.db.prepare('SELECT * FROM inbound_messages ORDER BY id DESC LIMIT ?').all(limit) as Row[];
  }

  // ---------- templates ----------
  replaceTemplates(templates: Array<Omit<TemplateRow, 'id' | 'synced_at'>>): void {
    const at = nowIso();
    this.transaction(() => {
      this.db.exec('DELETE FROM templates');
      const stmt = this.db.prepare('INSERT INTO templates (name, language, category, status, components, synced_at) VALUES (?, ?, ?, ?, ?, ?)');
      for (const t of templates) stmt.run(t.name, t.language, t.category, t.status, JSON.stringify(t.components), at);
    });
  }

  listTemplates(): TemplateRow[] {
    return (this.db.prepare('SELECT * FROM templates ORDER BY name, language').all() as Row[]).map(parseTemplate);
  }

  getTemplate(name: string, language: string): TemplateRow | null {
    const r = this.db.prepare('SELECT * FROM templates WHERE name = ? AND language = ?').get(name, language) as Row | undefined;
    return r ? parseTemplate(r) : null;
  }

  setTemplateStatus(name: string, language: string | null, status: string): void {
    if (language) this.db.prepare('UPDATE templates SET status = ? WHERE name = ? AND language = ?').run(status, name, language);
    else this.db.prepare('UPDATE templates SET status = ? WHERE name = ?').run(status, name);
  }

  // ---------- campaigns ----------
  createCampaign(c: Pick<Campaign, 'name' | 'template_name' | 'template_language' | 'category' | 'variables' | 'header_media_url' | 'tag_filter'>): Campaign {
    const r = this.db
      .prepare(
        `INSERT INTO campaigns (name, template_name, template_language, category, variables, header_media_url, tag_filter, status, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'draft', ?)`,
      )
      .run(c.name, c.template_name, c.template_language, c.category, JSON.stringify(c.variables), c.header_media_url, c.tag_filter, nowIso());
    return this.getCampaign(Number(r.lastInsertRowid))!;
  }

  getCampaign(id: number): Campaign | null {
    const r = this.db.prepare('SELECT * FROM campaigns WHERE id = ?').get(id) as Row | undefined;
    return r ? parseCampaign(r) : null;
  }

  listCampaigns(): Campaign[] {
    return (this.db.prepare('SELECT * FROM campaigns ORDER BY id DESC').all() as Row[]).map(parseCampaign);
  }

  campaignsWithStatus(status: CampaignStatus): Campaign[] {
    return (this.db.prepare('SELECT * FROM campaigns WHERE status = ? ORDER BY id').all(status) as Row[]).map(parseCampaign);
  }

  updateCampaign(id: number, fields: Partial<Pick<Campaign, 'status' | 'pause_reason' | 'scheduled_at' | 'started_at' | 'completed_at'>>): void {
    const keys = Object.keys(fields) as Array<keyof typeof fields>;
    if (!keys.length) return;
    const sql = `UPDATE campaigns SET ${keys.map((k) => `${k} = ?`).join(', ')} WHERE id = ?`;
    this.db.prepare(sql).run(...keys.map((k) => fields[k] ?? null), id);
  }

  campaignStats(id: number): Record<MessageStatus, number> & { total: number } {
    const rows = this.db.prepare('SELECT status, COUNT(*) AS n FROM messages WHERE campaign_id = ? GROUP BY status').all(id) as Row[];
    const out = { queued: 0, sent: 0, delivered: 0, read: 0, failed: 0, skipped: 0, total: 0 };
    for (const r of rows) {
      out[r.status as MessageStatus] = Number(r.n);
      out.total += Number(r.n);
    }
    return out;
  }

  // ---------- messages ----------
  enqueue(campaignId: number, contactIds: number[]): number {
    let n = 0;
    this.transaction(() => {
      const stmt = this.db.prepare(`INSERT OR IGNORE INTO messages (campaign_id, contact_id, status) VALUES (?, ?, 'queued')`);
      for (const id of contactIds) n += Number(stmt.run(campaignId, id).changes);
    });
    return n;
  }

  /** Queued messages of running campaigns that are due, oldest campaign first. */
  dueMessages(now: string, limit: number, excludeMarketing = false): MessageRow[] {
    return this.db
      .prepare(
        `SELECT m.* FROM messages m JOIN campaigns c ON c.id = m.campaign_id
         WHERE m.status = 'queued' AND c.status = 'running' AND (m.next_attempt_at IS NULL OR m.next_attempt_at <= ?)
           AND (? = 0 OR c.category <> 'MARKETING')
         ORDER BY c.id, m.id LIMIT ?`,
      )
      .all(now, excludeMarketing ? 1 : 0, limit) as unknown as MessageRow[];
  }

  getMessage(id: number): MessageRow | null {
    return (this.db.prepare('SELECT * FROM messages WHERE id = ?').get(id) as unknown as MessageRow) ?? null;
  }

  getMessageByWaId(waId: string): MessageRow | null {
    return (this.db.prepare('SELECT * FROM messages WHERE wa_message_id = ?').get(waId) as unknown as MessageRow) ?? null;
  }

  markSent(id: number, waMessageId: string, at: string): void {
    this.db.prepare(`UPDATE messages SET status = 'sent', wa_message_id = ?, sent_at = ?, attempts = attempts + 1 WHERE id = ?`).run(waMessageId, at, id);
  }

  markFailed(id: number, code: number | null, message: string, at: string): void {
    this.db.prepare(`UPDATE messages SET status = 'failed', error_code = ?, error_message = ?, failed_at = ? WHERE id = ?`).run(code, message, at, id);
  }

  markSkipped(id: number, reason: string): void {
    this.db.prepare(`UPDATE messages SET status = 'skipped', error_message = ? WHERE id = ?`).run(reason, id);
  }

  scheduleRetry(id: number, at: string, code: number | null, message: string): void {
    this.db
      .prepare(`UPDATE messages SET attempts = attempts + 1, next_attempt_at = ?, error_code = ?, error_message = ? WHERE id = ?`)
      .run(at, code, message, id);
  }

  /** Apply a delivery status from a webhook. Never moves a message backwards (read → delivered). */
  applyStatus(waMessageId: string, status: 'sent' | 'delivered' | 'read' | 'failed', at: string, code: number | null, error: string | null): MessageRow | null {
    const msg = this.getMessageByWaId(waMessageId);
    if (!msg) return null;
    const rank: Record<string, number> = { queued: 0, sent: 1, delivered: 2, read: 3, failed: 4, skipped: 4 };
    if (status === 'failed') {
      this.markFailed(msg.id, code, error ?? 'failed', at);
    } else if (rank[status] > rank[msg.status]) {
      const col = status === 'sent' ? 'sent_at' : status === 'delivered' ? 'delivered_at' : 'read_at';
      this.db.prepare(`UPDATE messages SET status = ?, ${col} = COALESCE(${col}, ?) WHERE id = ?`).run(status, at, msg.id);
      if (status === 'read') this.db.prepare('UPDATE messages SET delivered_at = COALESCE(delivered_at, ?) WHERE id = ?').run(at, msg.id);
    }
    return this.getMessageByWaId(waMessageId);
  }

  /** Distinct contacts sent a campaign message since `since`: what counts against Meta's messaging limit. */
  uniqueContactedSince(since: string): Set<number> {
    const rows = this.db.prepare('SELECT DISTINCT contact_id FROM messages WHERE sent_at >= ?').all(since) as Row[];
    return new Set(rows.map((r) => Number(r.contact_id)));
  }

  marketingSentSince(contactId: number, since: string): number {
    const r = this.db
      .prepare(
        `SELECT COUNT(*) AS n FROM messages m JOIN campaigns c ON c.id = m.campaign_id
         WHERE m.contact_id = ? AND c.category = 'MARKETING' AND m.sent_at >= ?`,
      )
      .get(contactId, since) as Row;
    return Number(r.n);
  }

  hasPendingMessages(campaignId: number): boolean {
    const r = this.db.prepare(`SELECT 1 FROM messages WHERE campaign_id = ? AND status = 'queued' LIMIT 1`).get(campaignId);
    return r !== undefined;
  }

  listCampaignMessages(campaignId: number, limit = 200): Row[] {
    return this.db
      .prepare(
        `SELECT m.*, ct.phone, ct.name FROM messages m JOIN contacts ct ON ct.id = m.contact_id
         WHERE m.campaign_id = ? ORDER BY m.id LIMIT ?`,
      )
      .all(campaignId, limit) as Row[];
  }
}
