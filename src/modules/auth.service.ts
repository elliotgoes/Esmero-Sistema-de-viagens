import type { DatabaseSync } from 'node:sqlite';
import { parseAgencySetup } from '../agency.ts';
import { recordAudit, listAuditLogs, type AuditFilter } from '../audit.ts';
import { runInTransaction } from '../database.ts';
import { createDatabaseBackup, inspectDatabase, listDatabaseBackups } from '../db_admin.ts';
import { AuthError, ConflictError, NotFoundError, ValidationError } from '../errors.ts';
import {
  assertRole,
  DEFAULT_DISCOUNT_LIMIT_BY_ROLE,
  hashPassword,
  signAuthToken,
  type TokenPayload,
  verifyPassword,
} from '../security.ts';
import type { AuthUser, RequestContext, Role } from '../types.ts';
import { Roles } from '../types.ts';
import {
  assertEmail,
  assertNonEmpty,
  assertNumberInRange,
  nowIso,
} from '../validators.ts';

const VALID_ROLES = new Set<string>(Object.values(Roles));

export interface CreateUserInput {
  name: string;
  email: string;
  password: string;
  role: Role;
  max_discount_pct?: number;
  commission_rate_pct?: number;
  must_change_password?: boolean;
}

function toAuthUser(row: Record<string, unknown>): AuthUser {
  return {
    id: Number(row.id),
    name: String(row.name),
    email: String(row.email),
    role: String(row.role) as Role,
    max_discount_pct: Number(row.max_discount_pct),
    commission_rate_pct: Number(row.commission_rate_pct),
    active: Number(row.active),
    must_change_password: Number(row.must_change_password) === 1,
  };
}

export class AuthService {
  private readonly db: DatabaseSync;
  private readonly backupDirectory?: string;
  private lastTokenCleanup = 0;

  constructor(db: DatabaseSync, backupDirectory?: string) {
    this.db = db;
    this.backupDirectory = backupDirectory;
  }

  getAuthConfig(): { needs_setup: boolean; demo_mode: boolean } {
    return {
      needs_setup: !this.db.prepare('SELECT 1 FROM users LIMIT 1').get(),
      demo_mode: process.env.APP_ALLOW_DEMO_SEED === 'true' && process.env.APP_DESKTOP_MODE !== '1',
    };
  }

  setupFirstAdmin(input: { name?: unknown; email?: unknown; password?: unknown; agency?: unknown }): {
    token: string;
    user: AuthUser;
  } {
    if (!this.getAuthConfig().needs_setup) {
      throw new ConflictError('A configuração inicial já foi concluída');
    }
    const name = assertNonEmpty(input.name, 'name');
    const email = assertEmail(input.email, 'email');
    const password = assertNonEmpty(input.password, 'password');
    if (password.length < 10 || !/\p{Lu}/u.test(password) || !/\p{Ll}/u.test(password) || !/[0-9]/.test(password)) {
      throw new ValidationError('Use ao menos 10 caracteres, uma letra maiúscula, uma minúscula e um número');
    }
    const agency = input.agency === undefined ? null : parseAgencySetup(input.agency);
    const passwordHash = hashPassword(password);
    return runInTransaction(this.db, () => {
      const result = this.db.prepare(
        `INSERT INTO users (name, email, password_hash, role, max_discount_pct, commission_rate_pct, active, created_at)
         SELECT ?, ?, ?, ?, ?, 0, 1, ? WHERE NOT EXISTS (SELECT 1 FROM users)`,
      ).run(name, email, passwordHash, Roles.ADMIN, DEFAULT_DISCOUNT_LIMIT_BY_ROLE[Roles.ADMIN], nowIso());
      if (result.changes === 0) {
        throw new ConflictError('A configuração inicial já foi concluída');
      }
      const user = this.getUserById(Number(result.lastInsertRowid));
      if (agency) {
        this.db.prepare(
          `UPDATE agency_settings SET trade_name = ?, whatsapp = ?, cadastur = ?, pix_key = ?,
             pix_merchant_name = ?, pix_city = NULL, updated_at = ? WHERE id = 1`,
        ).run(agency.tradeName, agency.whatsapp, agency.cadastur, agency.pixKey,
          agency.pixKey ? agency.tradeName : null, nowIso());
      }
      recordAudit(this.db, {
        actorId: user.id,
        action: 'AUTH_INITIAL_SETUP',
        entityType: 'user',
        entityId: user.id,
        after: { email: user.email, role: user.role, agency_configured: Boolean(agency) },
      });
      return { token: signAuthToken(user), user };
    });
  }

  login(emailRaw: string, passwordRaw: string): { token: string; user: AuthUser } {
    const email = assertEmail(emailRaw, 'email');
    const password = assertNonEmpty(passwordRaw, 'password');

    const row = this.db
      .prepare('SELECT * FROM users WHERE email = ?')
      .get(email) as Record<string, unknown> | undefined;

    if (!row || !verifyPassword(password, String(row.password_hash))) {
      throw new AuthError('Credenciais inválidas');
    }
    if (Number(row.active) !== 1) {
      throw new AuthError('Usuário desativado');
    }

    const user = toAuthUser(row);
    const token = signAuthToken(user);
    recordAudit(this.db, {
      actorId: user.id,
      action: 'AUTH_LOGIN',
      entityType: 'user',
      entityId: user.id,
      after: { email: user.email, role: user.role },
    });
    return { token, user };
  }

  getUserById(id: number): AuthUser {
    const row = this.db
      .prepare('SELECT * FROM users WHERE id = ?')
      .get(id) as Record<string, unknown> | undefined;
    if (!row) {
      throw new NotFoundError('Usuário', id);
    }
    return toAuthUser(row);
  }

  createUser(ctx: RequestContext, input: CreateUserInput): AuthUser {
    assertRole(ctx.user, [Roles.ADMIN]);

    const name = assertNonEmpty(input.name, 'name');
    const email = assertEmail(input.email, 'email');
    const password = assertNonEmpty(input.password, 'password');
    if (password.length < 6) {
      throw new ValidationError('Senha deve ter no mínimo 6 caracteres');
    }
    if (!VALID_ROLES.has(input.role)) {
      throw new ValidationError(`Perfil inválido: ${String(input.role)}`);
    }

    const existing = this.db.prepare('SELECT id FROM users WHERE email = ?').get(email);
    if (existing) {
      throw new ConflictError(`E-mail '${email}' já cadastrado`);
    }

    const maxDiscount =
      input.max_discount_pct !== undefined
        ? assertNumberInRange(input.max_discount_pct, 0, 100, 'max_discount_pct')
        : DEFAULT_DISCOUNT_LIMIT_BY_ROLE[input.role];
    const commissionRate =
      input.commission_rate_pct !== undefined
        ? assertNumberInRange(input.commission_rate_pct, 0, 100, 'commission_rate_pct')
        : input.role === Roles.CONSULTOR
          ? 12
          : 0;

    const res = this.db
      .prepare(
        `INSERT INTO users (name, email, password_hash, role, max_discount_pct, commission_rate_pct, active, must_change_password, created_at)
         VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?)`,
      )
      .run(name, email, hashPassword(password), input.role, maxDiscount, commissionRate, input.must_change_password === true ? 1 : 0, nowIso());

    const created = this.getUserById(Number(res.lastInsertRowid));
    recordAudit(this.db, {
      actorId: ctx.user.id,
      action: 'USER_CREATE',
      entityType: 'user',
      entityId: created.id,
      after: created,
    });
    return created;
  }

  listUsers(ctx: RequestContext): AuthUser[] {
    assertRole(ctx.user, [Roles.ADMIN, Roles.GERENTE]);
    const rows = this.db
      .prepare('SELECT id, name, email, role, max_discount_pct, commission_rate_pct, active, must_change_password FROM users ORDER BY id ASC')
      .all() as Record<string, unknown>[];
    return rows.map(toAuthUser);
  }

  updateUserRole(
    ctx: RequestContext,
    userId: number,
    updates: { role?: Role; max_discount_pct?: number; commission_rate_pct?: number; active?: boolean },
  ): AuthUser {
    assertRole(ctx.user, [Roles.ADMIN]);
    const before = this.getUserById(userId);

    const nextRole = updates.role ?? before.role;
    if (!VALID_ROLES.has(nextRole)) {
      throw new ValidationError(`Perfil inválido: ${String(nextRole)}`);
    }
    const nextDiscount =
      updates.max_discount_pct !== undefined
        ? assertNumberInRange(updates.max_discount_pct, 0, 100, 'max_discount_pct')
        : updates.role !== undefined
          ? DEFAULT_DISCOUNT_LIMIT_BY_ROLE[nextRole]
          : before.max_discount_pct;
    const nextCommission =
      updates.commission_rate_pct !== undefined
        ? assertNumberInRange(updates.commission_rate_pct, 0, 100, 'commission_rate_pct')
        : before.commission_rate_pct;
    const nextActive = updates.active !== undefined ? (updates.active ? 1 : 0) : before.active;

    const updated = this.db
      .prepare(
        `UPDATE users SET role = ?, max_discount_pct = ?, commission_rate_pct = ?, active = ?
         WHERE id = ? AND (role <> 'admin' OR active <> 1 OR (? = 'admin' AND ? = 1)
           OR EXISTS (SELECT 1 FROM users WHERE role = 'admin' AND active = 1 AND id <> ?))`,
      )
      .run(nextRole, nextDiscount, nextCommission, nextActive, userId, nextRole, nextActive, userId);
    if (updated.changes === 0) throw new ConflictError('O sistema precisa manter ao menos um administrador ativo');

    const after = this.getUserById(userId);
    recordAudit(this.db, {
      actorId: ctx.user.id,
      action: 'USER_UPDATE',
      entityType: 'user',
      entityId: userId,
      before,
      after,
    });
    return after;
  }

  resetUserPassword(
    ctx: RequestContext,
    userId: number,
    input: { temporary_password?: string },
  ): AuthUser {
    assertRole(ctx.user, [Roles.ADMIN]);
    const target = this.getUserById(userId);
    const temporaryPassword = assertNonEmpty(input.temporary_password, 'temporary_password');
    if (temporaryPassword.length < 6) {
      throw new ValidationError('Senha temporária deve ter no mínimo 6 caracteres');
    }
    const passwordHash = hashPassword(temporaryPassword);
    this.db
      .prepare('UPDATE users SET password_hash = ?, must_change_password = 1 WHERE id = ?')
      .run(passwordHash, target.id);
    const after = this.getUserById(target.id);
    recordAudit(this.db, {
      actorId: ctx.user.id,
      action: 'USER_PASSWORD_RESET',
      entityType: 'user',
      entityId: target.id,
      after: { email: after.email, must_change_password: true },
    });
    return after;
  }

  queryAuditLogs(ctx: RequestContext, filter: AuditFilter): unknown[] {
    assertRole(ctx.user, [Roles.ADMIN, Roles.GERENTE, Roles.FINANCEIRO]);
    return listAuditLogs(this.db, filter);
  }

  isTokenRevoked(jti: string): boolean {
    const nowEpoch = Math.floor(Date.now() / 1000);
    if (nowEpoch - this.lastTokenCleanup >= 60) this.purgeExpiredTokens(nowEpoch);
    const row = this.db.prepare('SELECT 1 FROM revoked_tokens WHERE jti = ? AND expires_at > ?').get(jti, nowEpoch);
    return Boolean(row);
  }

  private purgeExpiredTokens(nowEpoch: number): void {
    this.db.prepare('DELETE FROM revoked_tokens WHERE expires_at <= ?').run(nowEpoch);
    this.lastTokenCleanup = nowEpoch;
  }

  revokeToken(ctx: RequestContext, tokenPayload: TokenPayload): { revoked: boolean; jti: string } {
    const nowEpoch = Math.floor(Date.now() / 1000);
    this.purgeExpiredTokens(nowEpoch);
    this.db
      .prepare('INSERT OR IGNORE INTO revoked_tokens (jti, expires_at, revoked_at) VALUES (?, ?, ?)')
      .run(tokenPayload.jti, tokenPayload.exp, nowIso());
    recordAudit(this.db, {
      actorId: ctx.user.id,
      action: 'AUTH_LOGOUT',
      entityType: 'user',
      entityId: ctx.user.id,
    });
    return { revoked: true, jti: tokenPayload.jti };
  }

  changeOwnPassword(
    ctx: RequestContext,
    input: { current_password?: string; new_password?: string },
  ): { changed: boolean; token?: string } {
    const currentPassword = assertNonEmpty(input.current_password, 'current_password');
    const newPassword = assertNonEmpty(input.new_password, 'new_password');
    if (newPassword.length < 8) {
      throw new ValidationError('Nova senha deve ter no mínimo 8 caracteres');
    }
    if (currentPassword === newPassword) {
      throw new ValidationError('Escolha uma senha diferente da atual');
    }

    const row = this.db
      .prepare('SELECT id, password_hash FROM users WHERE id = ?')
      .get(ctx.user.id) as { id: number; password_hash: string } | undefined;
    if (!row || !verifyPassword(currentPassword, row.password_hash)) {
      throw new AuthError('Senha atual incorreta');
    }

    const passwordHash = hashPassword(newPassword);
    return runInTransaction(this.db, () => {
      const update = this.db
        .prepare('UPDATE users SET password_hash = ?, must_change_password = 0 WHERE id = ? AND password_hash = ?')
        .run(passwordHash, ctx.user.id, row.password_hash);
      if (update.changes === 0) throw new ConflictError('A senha atual já foi alterada');
      recordAudit(this.db, {
        actorId: ctx.user.id,
        action: 'AUTH_PASSWORD_CHANGE',
        entityType: 'user',
        entityId: ctx.user.id,
      });
      return {
        changed: true,
        ...(ctx.user.must_change_password ? { token: signAuthToken(this.getUserById(ctx.user.id)) } : {}),
      };
    });
  }

  getDatabaseHealth(ctx: RequestContext, dbPath: string): Record<string, unknown> {
    assertRole(ctx.user, [Roles.ADMIN]);
    const checks = inspectDatabase(this.db);
    const tableRow = this.db
      .prepare(
        "SELECT COUNT(*) AS cnt FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'",
      )
      .get() as { cnt: number };
    const counts = {
      users: (this.db.prepare('SELECT COUNT(*) AS cnt FROM users').get() as { cnt: number }).cnt,
      customers: (this.db.prepare('SELECT COUNT(*) AS cnt FROM customers').get() as { cnt: number }).cnt,
      quotes: (this.db.prepare('SELECT COUNT(*) AS cnt FROM quotes').get() as { cnt: number }).cnt,
      bookings: (this.db.prepare('SELECT COUNT(*) AS cnt FROM bookings').get() as { cnt: number }).cnt,
      audit_logs: (this.db.prepare('SELECT COUNT(*) AS cnt FROM audit_logs').get() as { cnt: number }).cnt,
    };
    return {
      ok: checks.integrity === 'ok' && checks.foreign_key_violations === 0,
      ...checks,
      backup_count: listDatabaseBackups(this.backupDirectory).length,
      table_count: tableRow.cnt,
      storage: dbPath === ':memory:' ? 'memory' : 'file',
      counts,
    };
  }

  listDatabaseBackups(ctx: RequestContext): ReturnType<typeof listDatabaseBackups> {
    assertRole(ctx.user, [Roles.ADMIN]);
    return listDatabaseBackups(this.backupDirectory);
  }

  backupDatabase(ctx: RequestContext, dbPath: string): ReturnType<typeof createDatabaseBackup> {
    assertRole(ctx.user, [Roles.ADMIN]);
    const backup = createDatabaseBackup(this.db, dbPath, this.backupDirectory);
    recordAudit(this.db, {
      actorId: ctx.user.id,
      action: 'ADMIN_DB_BACKUP',
      entityType: 'database',
      entityId: backup.file_name,
      after: { file_name: backup.file_name, size_bytes: backup.size_bytes },
    });

    return backup;
  }
}
