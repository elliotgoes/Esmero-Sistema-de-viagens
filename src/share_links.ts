import crypto from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { recordAudit } from './audit.ts';
import { ConflictError, DomainError, NotFoundError, ValidationError } from './errors.ts';
import { assertRole } from './security.ts';
import type { RequestContext } from './types.ts';
import { Roles } from './types.ts';
import { assertNumberInRange, nowIso } from './validators.ts';

export type ShareEntityType = 'quote' | 'booking';

export interface ShareLinkRecord {
  id: number;
  token: string;
  entity_type: ShareEntityType;
  entity_id: number;
  expires_at: string;
  created_by: number;
  revoked_at: string | null;
  created_at: string;
  public_hash: string;
}

function toPublicHash(entityType: ShareEntityType, token: string): string {
  return entityType === 'quote' ? `#/public/proposal/${token}` : `#/public/voucher/${token}`;
}

function toRecord(row: Record<string, unknown>): ShareLinkRecord {
  const entityType = String(row.entity_type) as ShareEntityType;
  const token = String(row.token);
  return {
    id: Number(row.id),
    token,
    entity_type: entityType,
    entity_id: Number(row.entity_id),
    expires_at: String(row.expires_at),
    created_by: Number(row.created_by),
    revoked_at: (row.revoked_at as string | null) ?? null,
    created_at: String(row.created_at),
    public_hash: toPublicHash(entityType, token),
  };
}

export function getActiveShareLink(
  db: DatabaseSync,
  entityType: ShareEntityType,
  entityId: number,
): ShareLinkRecord | null {
  const row = db
    .prepare(
      `SELECT * FROM share_links
       WHERE entity_type = ? AND entity_id = ? AND revoked_at IS NULL AND expires_at > ?
       ORDER BY id DESC LIMIT 1`,
    )
    .get(entityType, entityId, nowIso()) as Record<string, unknown> | undefined;
  return row ? toRecord(row) : null;
}

export function createOrReuseShareLink(
  db: DatabaseSync,
  ctx: RequestContext,
  entityType: ShareEntityType,
  entityId: number,
  expiresInDays = 7,
  forceNew = false,
): ShareLinkRecord {
  const days = assertNumberInRange(expiresInDays, 1, 90, 'expires_in_days');
  const table = entityType === 'quote' ? 'quotes' : 'bookings';
  if (!forceNew) {
    const active = getActiveShareLink(db, entityType, entityId);
    if (active) return active;
  }

  const token = crypto.randomBytes(24).toString('base64url');
  const createdAt = nowIso();
  const expiresAt = new Date(Date.now() + days * 86_400_000).toISOString();

  const res = db
    .prepare(
      `INSERT INTO share_links (token, entity_type, entity_id, expires_at, created_by, revoked_at, created_at)
       SELECT ?, ?, e.id, ?, ?, NULL, ?
       FROM ${table} e JOIN customers c ON c.id = e.customer_id
       WHERE e.id = ? AND c.anonymized_at IS NULL`,
    )
    .run(token, entityType, expiresAt, ctx.user.id, createdAt, entityId);
  if (res.changes === 0) throw new ConflictError('Um titular anonimizado não pode ter novos links públicos.');

  const created = db
    .prepare('SELECT * FROM share_links WHERE id = ?')
    .get(Number(res.lastInsertRowid)) as Record<string, unknown>;

  recordAudit(db, {
    actorId: ctx.user.id,
    action: 'SHARE_LINK_CREATE',
    entityType,
    entityId,
    after: { expires_at: expiresAt },
  });
  return toRecord(created);
}

export function resolveShareLink(
  db: DatabaseSync,
  tokenRaw: string,
  expectedType: ShareEntityType,
): ShareLinkRecord {
  const token = tokenRaw.trim();
  if (!token) {
    throw new ValidationError('Token público obrigatório');
  }
  const row = db
    .prepare('SELECT * FROM share_links WHERE token = ? AND entity_type = ?')
    .get(token, expectedType) as Record<string, unknown> | undefined;
  if (!row) {
    throw new NotFoundError('Link público');
  }
  if (row.revoked_at !== null) {
    throw new DomainError('Este link público foi revogado pela agência', 'SHARE_LINK_REVOKED', 410);
  }
  if (String(row.expires_at) <= nowIso()) {
    throw new DomainError('Este link público expirou', 'SHARE_LINK_EXPIRED', 410);
  }
  return toRecord(row);
}

export function revokeShareLink(
  db: DatabaseSync,
  ctx: RequestContext,
  tokenRaw: string,
): { revoked: boolean; token: string } {
  assertRole(ctx.user, [Roles.ADMIN, Roles.GERENTE, Roles.CONSULTOR, Roles.OPERACIONAL]);
  const token = tokenRaw.trim();
  const row = db.prepare('SELECT * FROM share_links WHERE token = ?').get(token) as
    | Record<string, unknown>
    | undefined;
  if (!row) {
    throw new NotFoundError('Link público');
  }

  const now = nowIso();
  db.prepare('UPDATE share_links SET revoked_at = ? WHERE id = ?').run(now, Number(row.id));

  recordAudit(db, {
    actorId: ctx.user.id,
    action: 'SHARE_LINK_REVOKE',
    entityType: String(row.entity_type),
    entityId: Number(row.entity_id),
    after: { revoked_at: now },
  });
  return { revoked: true, token };
}
