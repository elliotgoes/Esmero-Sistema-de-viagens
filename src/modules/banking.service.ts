import type { DatabaseSync } from 'node:sqlite';
import { recordAudit } from '../audit.ts';
import { runInTransaction } from '../database.ts';
import { ConflictError, NotFoundError, ValidationError } from '../errors.ts';
import { parseStatement } from '../ofx.ts';
import { assertRole } from '../security.ts';
import { PaymentMethods, Roles, type RequestContext } from '../types.ts';
import { assertNonEmpty, assertPositiveInt, nowIso } from '../validators.ts';
import type { FinanceService } from './finance.service.ts';

const FINANCIAL = [Roles.ADMIN, Roles.GERENTE, Roles.FINANCEIRO] as const;
type BankEntry = { id: number; posted_at: string; amount_cents: number; direction: 'entrada' | 'saida'; status: string };

export class BankingService {
  private readonly db: DatabaseSync;
  private readonly finance: FinanceService;

  constructor(db: DatabaseSync, finance: FinanceService) {
    this.db = db;
    this.finance = finance;
  }

  listAccounts(ctx: RequestContext) {
    assertRole(ctx.user, FINANCIAL);
    return this.db.prepare(
      `SELECT a.*, a.initial_balance_cents + COALESCE((SELECT SUM(t.amount_cents) FROM bank_transactions t
         WHERE t.bank_account_id = a.id AND t.status = 'conciliado'), 0) AS balance_cents
       FROM bank_accounts a ORDER BY a.name, a.id`,
    ).all();
  }

  createAccount(ctx: RequestContext, input: {
    name?: unknown; bank_code?: unknown; agency_number?: unknown; account_number?: unknown; initial_balance_cents?: number;
  }) {
    assertRole(ctx.user, FINANCIAL);
    const name = assertNonEmpty(input.name, 'nome da conta');
    const balance = input.initial_balance_cents ?? 0;
    if (!Number.isSafeInteger(balance)) throw new ValidationError('Informe um saldo inicial em centavos.');
    const text = (value: unknown) => value === '' || value == null ? null : assertNonEmpty(value, 'identificação da conta');
    return runInTransaction(this.db, () => {
      const result = this.db.prepare(
        'INSERT INTO bank_accounts (name, bank_code, agency_number, account_number, initial_balance_cents, created_at) VALUES (?, ?, ?, ?, ?, ?)',
      ).run(name, text(input.bank_code), text(input.agency_number), text(input.account_number), balance, nowIso());
      const id = Number(result.lastInsertRowid);
      recordAudit(this.db, { actorId: ctx.user.id, action: 'BANK_ACCOUNT_CREATE', entityType: 'bank_account', entityId: id, after: { name } });
      return { ...this.db.prepare('SELECT * FROM bank_accounts WHERE id = ?').get(id), balance_cents: balance };
    });
  }

  importStatement(ctx: RequestContext, input: { bank_account_id?: number; content?: unknown; format?: string }) {
    assertRole(ctx.user, FINANCIAL);
    const id = assertPositiveInt(input.bank_account_id, 'conta bancária');
    if (!this.db.prepare('SELECT 1 FROM bank_accounts WHERE id = ? AND active = 1').get(id)) {
      throw new NotFoundError('Conta bancária ativa', id);
    }
    const entries = parseStatement(assertNonEmpty(input.content, 'extrato'), input.format);
    const insert = this.db.prepare(
      `INSERT INTO bank_transactions (bank_account_id, fitid, posted_at, amount_cents, direction, description, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(bank_account_id, fitid) DO NOTHING`,
    );
    const newIds = runInTransaction(this.db, () => {
      const ids: number[] = [];
      const now = nowIso();
      for (const entry of entries) {
        const result = insert.run(id, entry.fitid, entry.posted_at, entry.amount_cents,
          entry.amount_cents > 0 ? 'entrada' : 'saida', entry.description, now);
        if (result.changes) ids.push(Number(result.lastInsertRowid));
      }
      recordAudit(this.db, { actorId: ctx.user.id, action: 'BANK_STATEMENT_IMPORT', entityType: 'bank_account', entityId: id,
        after: { imported: ids.length, duplicates: entries.length - ids.length } });
      return ids;
    });
    const read = this.db.prepare('SELECT * FROM bank_transactions WHERE id = ?');
    const suggestions = newIds.flatMap((txId) => {
      const matches = this.suggestions(read.get(txId) as unknown as BankEntry);
      return matches.length ? [{ tx_id: txId, matches }] : [];
    });
    return { imported: newIds.length, duplicates: entries.length - newIds.length, suggestions };
  }

  listReconciliation(ctx: RequestContext, account?: number, status = 'pendente', page = 1) {
    assertRole(ctx.user, FINANCIAL);
    if (!['pendente', 'conciliado', 'ignorado', 'todos'].includes(status)) throw new ValidationError('Status bancário inválido.');
    const rows = this.db.prepare(
      `SELECT t.*, a.name AS bank_account_name FROM bank_transactions t JOIN bank_accounts a ON t.bank_account_id = a.id
       WHERE (? IS NULL OR t.bank_account_id = ?) AND (? = 'todos' OR t.status = ?)
       ORDER BY t.posted_at DESC, t.id DESC LIMIT 51 OFFSET ?`,
    ).all(account ?? null, account ?? null, status, status, (page - 1) * 50);
    return { page, has_more: rows.length > 50,
      items: rows.slice(0, 50).map((row) => ({ ...row, suggestions: this.suggestions(row as unknown as BankEntry) })) };
  }

  private suggestions(entry: BankEntry) {
    if (entry.status !== 'pendente') return [];
    const incoming = entry.direction === 'entrada';
    const table = incoming ? 'receivables' : 'payables';
    const balance = incoming ? 'p.amount_cents - p.paid_cents' : 'p.amount_cents';
    const label = incoming ? "b.code || ' · Parcela ' || p.installment_no" : "b.code || ' · ' || p.description";
    return this.db.prepare(
      `SELECT p.id AS entity_id, ${label} AS label, p.due_date, ${balance} AS amount_cents,
              ABS(julianday(p.due_date) - julianday(?)) AS days_difference
       FROM ${table} p JOIN bookings b ON p.booking_id = b.id
       WHERE ${balance} = ? AND p.status IN ('pendente','atrasado','parcial') AND b.status <> 'cancelada'
         AND ABS(julianday(p.due_date) - julianday(?)) <= 5
       ORDER BY days_difference, p.due_date, p.id LIMIT 8`,
    ).all(entry.posted_at, Math.abs(entry.amount_cents), entry.posted_at)
      .map((row) => ({ ...row, entity_type: incoming ? 'receivable' : 'payable' }));
  }

  match(ctx: RequestContext, id: number, input: { matched_entity_type?: string; matched_entity_id?: number }) {
    assertRole(ctx.user, FINANCIAL);
    const type = input.matched_entity_type;
    if (type !== 'receivable' && type !== 'payable' && type !== 'ignorado') {
      throw new ValidationError('Escolha uma parcela, um repasse ou ignore o lançamento.');
    }
    const entity = type === 'ignorado' ? null : assertPositiveInt(input.matched_entity_id, 'parcela ou repasse');
    return runInTransaction(this.db, () => {
      const status = type === 'ignorado' ? 'ignorado' : 'conciliado';
      const changed = this.db.prepare(
        "UPDATE bank_transactions SET status = ?, matched_entity_type = ?, matched_entity_id = ?, reconciled_at = ? WHERE id = ? AND status = 'pendente'",
      ).run(status, entity === null ? null : type, entity, nowIso(), id);
      const tx = this.db.prepare('SELECT * FROM bank_transactions WHERE id = ?').get(id);
      if (!tx) throw new NotFoundError('Lançamento bancário', id);
      if (!changed.changes) throw new ConflictError('O lançamento já foi tratado.');
      if (entity !== null) {
        const incoming = type === 'receivable';
        const table = incoming ? 'receivables' : 'payables';
        const target = this.db.prepare(
          `SELECT p.*, b.status AS booking_status FROM ${table} p JOIN bookings b ON p.booking_id = b.id WHERE p.id = ?`,
        ).get(entity);
        if (!target) throw new NotFoundError('Parcela ou repasse', entity);
        if (target.booking_status === 'cancelada' || !['pendente', 'atrasado', 'parcial'].includes(String(target.status))) {
          throw new ConflictError('A parcela ou repasse já está encerrado.');
        }
        const balance = Number(target.amount_cents) - (incoming ? Number(target.paid_cents) : 0);
        if ((incoming ? 'entrada' : 'saida') !== tx.direction || balance !== Math.abs(Number(tx.amount_cents))) {
          throw new ValidationError('A direção e o valor do extrato devem corresponder ao saldo em aberto.');
        }
        const paidAt = String(tx.posted_at) + 'T00:00:00.000Z';
        if (incoming) this.finance.payReceivable(ctx, entity, { amount_cents: balance, method: PaymentMethods.TRANSFERENCIA, paid_at: paidAt });
        else this.finance.payPayable(ctx, entity, paidAt);
      }
      recordAudit(this.db, { actorId: ctx.user.id, action: 'BANK_RECONCILIATION', entityType: 'bank_transaction',
        entityId: id, after: { status, matched_entity_type: type, matched_entity_id: entity } });
      return tx;
    });
  }
}
