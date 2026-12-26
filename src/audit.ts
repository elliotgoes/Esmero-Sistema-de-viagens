import type { DatabaseSync } from 'node:sqlite';
import { nowIso } from './validators.ts';

export interface AuditInput {
  actorId: number | null;
  action: string;
  entityType: string;
  entityId: number | string;
  before?: unknown;
  after?: unknown;
}

function auditJson(value: unknown): string | null {
  if (!value || typeof value !== 'object') return null;
  return JSON.stringify(value, (key, field: unknown) => {
    const name = key.replace(/[^a-z0-9]/gi, '').toLowerCase();
    if (/password|passwd|senha|secret|token|hash|authorization|credential|signature|stacktrace/.test(name) ||
      ['jti', 'stack', 'cookie', 'apikey', 'pixkey', 'url', 'webhookurl'].includes(name)) return undefined;
    return field;
  }) ?? null;
}

function sanitizeStoredAudit(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  try {
    const parsed: unknown = JSON.parse(value);
    return parsed && typeof parsed === 'object' ? auditJson(parsed) : null;
  } catch {
    return null;
  }
}

export function recordAudit(db: DatabaseSync, input: AuditInput): void {
  db.prepare(
    `INSERT INTO audit_logs (actor_id, action, entity_type, entity_id, before_json, after_json, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    input.actorId,
    input.action,
    input.entityType,
    String(input.entityId),
    auditJson(input.before),
    auditJson(input.after),
    nowIso(),
  );
}

export interface AuditFilter {
  entityType?: string;
  entityId?: string;
  actorId?: number;
  action?: string;
  limit?: number;
}

export function listAuditLogs(db: DatabaseSync, filter: AuditFilter = {}): unknown[] {
  const clauses: string[] = [];
  const params: Array<string | number> = [];

  if (filter.entityType) {
    clauses.push('entity_type = ?');
    params.push(filter.entityType);
  }
  if (filter.entityId) {
    clauses.push('entity_id = ?');
    params.push(filter.entityId);
  }
  if (filter.actorId !== undefined) {
    clauses.push('actor_id = ?');
    params.push(filter.actorId);
  }
  if (filter.action) {
    clauses.push('action = ?');
    params.push(filter.action);
  }

  const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
  const limit = Math.min(Math.max(filter.limit ?? 100, 1), 500);
  params.push(limit);

  return db
    .prepare(
      `SELECT a.*, u.name AS actor_name, u.role AS actor_role
       FROM audit_logs a
       LEFT JOIN users u ON u.id = a.actor_id
       ${where}
       ORDER BY a.id DESC
       LIMIT ?`,
    )
    .all(...params)
    .map((row) => ({
      ...row,
      before_json: sanitizeStoredAudit(row.before_json),
      after_json: sanitizeStoredAudit(row.after_json),
    }));
}
