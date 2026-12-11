// Abuse limits for the public demo's invoice reader (the only route that spends
// Anthropic credits). Counts live in SQLite so a restart does not reset them.
import { createHash } from 'node:crypto';
import type { Request } from 'express';
import { db } from './db.js';

export const LIMITS = {
  perIpHour: 5,
  perIpDay: 20,
  globalDay: 25,                 // Anthropic calls per UTC day, all visitors combined
  maxFileBytes: 5 * 1024 * 1024,
  maxBatchFiles: 5,
};

export const DEMO_LIMIT_MSG = 'Demo limit reached. Invoice reading is paused until tomorrow; the rest of the demo still works.';
export const IP_LIMIT_MSG = 'Upload limit reached for your connection (5 an hour, 20 a day). Please try again later.';
export const PAUSED_MSG = "Live invoice reading is paused in this demo. Here's an invoice it read earlier.";
export const BAD_TYPE_MSG = 'Only PDF, JPEG, PNG or WebP files are accepted.';

/** AI_READING=off switches the reader off: no Anthropic call is made. Read per request, so it is the only step to turn back on. */
export function aiReadingOn(): boolean {
  return String(process.env.AI_READING ?? 'on').trim().toLowerCase() !== 'off';
}

/** A sample import already in the database, for the "paused" message to link to. */
export function sampleImportUrl(): string {
  const r = db.prepare(`
    SELECT i.id, i.building_id FROM invoice_imports ii JOIN invoices i ON i.id = ii.invoice_id
    WHERE i.status IN ('entered', 'coded')
    ORDER BY (ii.source = 'upload') DESC, ii.id LIMIT 1
  `).get() as { id: number; building_id: number } | undefined;
  return r ? '/ap-review?building=' + r.building_id + '&invoice=' + r.id : '/ap-review';
}

/** nginx sets X-Real-IP; the app port is not reachable from outside the box. */
export function ipHashOf(req: Request): string {
  const ip = String(req.headers['x-real-ip'] || req.ip || '0.0.0.0');
  return createHash('sha256').update(ip).digest('hex').slice(0, 16);
}

/** Identify the file by its first bytes, never by the client-supplied type. */
export function detectMediaType(buf: Buffer): 'application/pdf' | 'image/jpeg' | 'image/png' | 'image/webp' | null {
  if (buf.length < 12) return null;
  if (buf.subarray(0, 5).toString('latin1') === '%PDF-') return 'application/pdf';
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  if (buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
  if (buf.subarray(0, 4).toString('latin1') === 'RIFF' && buf.subarray(8, 12).toString('latin1') === 'WEBP') return 'image/webp';
  return null;
}

export type Reservation = { ok: true } | { ok: false; reason: 'global' | 'ip'; message: string };

/** Check every limit and, if all pass, record the call. Call once per Anthropic request. */
export const reserveAiCall = db.transaction((ipHash: string, source: string): Reservation => {
  // Statements are prepared per call: this module loads before migrate() has created ai_usage.
  const countSince = db.prepare('SELECT COUNT(*) AS c FROM ai_usage WHERE ts >= ?');
  const countIpSince = db.prepare('SELECT COUNT(*) AS c FROM ai_usage WHERE ip_hash = ? AND ts >= ?');
  const insertUse = db.prepare('INSERT INTO ai_usage (ts, ip_hash, source) VALUES (?, ?, ?)');
  const now = new Date();
  const dayStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate())).toISOString();
  if ((countSince.get(dayStart) as { c: number }).c >= LIMITS.globalDay) return { ok: false, reason: 'global', message: DEMO_LIMIT_MSG };
  const hourAgo = new Date(now.getTime() - 3600_000).toISOString();
  const dayAgo = new Date(now.getTime() - 86_400_000).toISOString();
  if ((countIpSince.get(ipHash, hourAgo) as { c: number }).c >= LIMITS.perIpHour) return { ok: false, reason: 'ip', message: IP_LIMIT_MSG };
  if ((countIpSince.get(ipHash, dayAgo) as { c: number }).c >= LIMITS.perIpDay) return { ok: false, reason: 'ip', message: IP_LIMIT_MSG };
  insertUse.run(now.toISOString(), ipHash, source);
  return { ok: true };
});
