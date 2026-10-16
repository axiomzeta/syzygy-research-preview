/**
 * Syzygy Research Preview — subscriber-key access control.
 *
 * Access model: use-only, no code download. Subscribers purchase via Stripe,
 * the webhook provisions a per-subscriber key, and the Express server gates
 * every route (UI + API) behind a session cookie. The code never leaves the
 * server.
 */
import { DatabaseSync } from 'node:sqlite';
import crypto from 'crypto';
import path from 'path';
import fs from 'fs';

const DATA_DIR = process.env.DATA_DIR || path.resolve(process.cwd(), 'data');
fs.mkdirSync(DATA_DIR, { recursive: true });

const db = new DatabaseSync(path.join(DATA_DIR, 'subscribers.db'));
db.exec(`
  CREATE TABLE IF NOT EXISTS subscribers (
    key TEXT PRIMARY KEY,
    email TEXT NOT NULL,
    stripe_customer_id TEXT,
    stripe_subscription_id TEXT,
    status TEXT NOT NULL DEFAULT 'active',
    created_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_sub_email ON subscribers(email);
  CREATE INDEX IF NOT EXISTS idx_sub_subscription ON subscribers(stripe_subscription_id);
`);

export interface Subscriber {
  key: string;
  email: string;
  stripe_customer_id: string | null;
  stripe_subscription_id: string | null;
  status: string;
}

function rowToSubscriber(row: any): Subscriber {
  return {
    key: row.key,
    email: row.email,
    stripe_customer_id: row.stripe_customer_id ?? null,
    stripe_subscription_id: row.stripe_subscription_id ?? null,
    status: row.status,
  };
}

export function generateSubscriberKey(): string {
  return 'syz_' + crypto.randomBytes(32).toString('hex');
}

/** Provision a fresh key for an email; supersedes any prior active key. */
export function provisionSubscriber(
  email: string,
  stripeCustomerId: string | null,
  stripeSubscriptionId: string | null,
): string {
  const normalized = email.trim().toLowerCase();
  const key = generateSubscriberKey();
  db.prepare(`UPDATE subscribers SET status = 'superseded' WHERE email = ? AND status = 'active'`)
    .run(normalized);
  db.prepare(
    `INSERT INTO subscribers (key, email, stripe_customer_id, stripe_subscription_id, status, created_at)
     VALUES (?, ?, ?, ?, 'active', ?)`,
  ).run(key, normalized, stripeCustomerId, stripeSubscriptionId, Date.now());
  return key;
}

export function getSubscriberByKey(key: string): Subscriber | null {
  const row = db.prepare(`SELECT * FROM subscribers WHERE key = ?`).get(key);
  return row ? rowToSubscriber(row) : null;
}

export function getActiveKeyForEmail(email: string): string | null {
  const row = db
    .prepare(`SELECT key FROM subscribers WHERE email = ? AND status = 'active' ORDER BY created_at DESC LIMIT 1`)
    .get(email.trim().toLowerCase()) as any;
  return row ? row.key : null;
}

export function setSubscriptionStatus(stripeSubscriptionId: string, status: 'active' | 'cancelled'): void {
  db.prepare(`UPDATE subscribers SET status = ? WHERE stripe_subscription_id = ?`)
    .run(status, stripeSubscriptionId);
}

export function countActiveSubscribers(): number {
  const row = db.prepare(`SELECT COUNT(*) AS n FROM subscribers WHERE status = 'active'`).get() as any;
  return row.n;
}

// ── Sessions (in-memory; single instance) ────────────────────────────────

interface Session {
  key: string;
  email: string;
  expiresAt: number;
}

const sessions = new Map<string, Session>();
const SESSION_TTL_MS = 24 * 3600 * 1000;

export function createSession(key: string, email: string): string {
  const token = crypto.randomBytes(32).toString('hex');
  sessions.set(token, { key, email, expiresAt: Date.now() + SESSION_TTL_MS });
  // opportunistic cleanup
  if (sessions.size > 5000) {
    const now = Date.now();
    for (const [t, s] of sessions) if (s.expiresAt < now) sessions.delete(t);
  }
  return token;
}

export function getSession(token: string | undefined): Session | null {
  if (!token) return null;
  const s = sessions.get(token);
  if (!s) return null;
  if (Date.now() > s.expiresAt) {
    sessions.delete(token);
    return null;
  }
  return s;
}

export function destroySession(token: string | undefined): void {
  if (token) sessions.delete(token);
}
