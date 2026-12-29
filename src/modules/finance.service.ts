import crypto from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { getAgencyBranding, getPixSettings } from '../agency.ts';
import { recordAudit } from '../audit.ts';
import { runInImmediateTransaction, runInTransaction } from '../database.ts';
import {
  ConflictError,
  NotFoundError,
  PolicyViolationError,
  ValidationError,
} from '../errors.ts';
import { formatBrl, pctOfCents, splitCents } from '../money.ts';
import { PAYMENTS_SQL } from '../payments.ts';
import { assertRole } from '../security.ts';
import { canIssuePix, makePix } from '../pix.ts';
import type { PaymentMethod, RequestContext } from '../types.ts';
import {
  BookingStatuses,
  CommissionStatuses,
  PayableStatuses,
  PaymentMethods,
  ReceivableStatuses,
  Roles,
} from '../types.ts';
import {
  addMonthsIso,
  assertIsoDate,
  assertNonEmpty,
  assertNonNegativeInt,
  assertNumberInRange,
  assertPaymentMoment,
  assertPositiveInt,
  diffDaysIso,
  nowIso,
  todayIso,
} from '../validators.ts';
import { BookingsService } from './bookings.service.ts';
import { CatalogService } from './catalog.service.ts';
import { WebhooksService } from './webhooks.service.ts';

const VALID_METHODS = new Set<string>(Object.values(PaymentMethods));
const MAX_INSTALLMENTS = 24;
const CARD_FEE_PCT = 3.2;

/** Taxa esperada quando ninguém informa outra: só o cartão tem custo padrão. */
function defaultFeeCents(method: PaymentMethod, amountCents: number): number {
  return method === PaymentMethods.CARTAO_CREDITO ? pctOfCents(amountCents, CARD_FEE_PCT) : 0;
}

/** Mês, no horário de Brasília, de um instante gravado em UTC; data sem horário continua no próprio dia. */
const localMonthSql = (column: string) =>
  `substr(CASE WHEN length(${column}) = 10 OR ${column} LIKE '%T00:00:00.000Z' THEN ${column} ELSE date(${column}, '-3 hours') END, 1, 7)`;

export interface InstallmentInput {
  method: PaymentMethod;
  due_date: string;
  amount_cents: number;
  fee_cents?: number;
  notes?: string;
}

export class FinanceService {
  private readonly db: DatabaseSync;
  private readonly bookings: BookingsService;
  private readonly catalog: CatalogService;
  private readonly webhooks: WebhooksService;

  constructor(db: DatabaseSync, webhooks?: WebhooksService) {
    this.db = db;
    this.bookings = new BookingsService(db);
    this.catalog = new CatalogService(db);
    this.webhooks = webhooks ?? new WebhooksService(db);
  }

  createReceivablesPlan(
    ctx: RequestContext,
    bookingId: number,
    input: {
      installments?: InstallmentInput[];
      num_installments?: number;
      method?: PaymentMethod;
      first_due_date?: string;
      fee_pct?: number;
    },
  ): Record<string, unknown>[] {
    assertRole(ctx.user, [Roles.ADMIN, Roles.GERENTE, Roles.FINANCEIRO, Roles.CONSULTOR]);
    const booking = this.bookings.getBookingById(bookingId);
    if (booking.status === BookingStatuses.CANCELADA) {
      throw new ConflictError('Reserva cancelada não aceita plano de parcelas');
    }

    const activeExisting = this.db
      .prepare(
        `SELECT COUNT(*) AS cnt FROM receivables WHERE booking_id = ? AND status != 'cancelado'`,
      )
      .get(bookingId) as { cnt: number };
    if (activeExisting.cnt > 0) {
      throw new ConflictError('Reserva já possui plano de recebíveis ativo');
    }

    const totalSell = Number(booking.total_sell_cents);
    if (totalSell <= 0) {
      throw new ValidationError('Reserva não possui valor de venda > 0');
    }

    let plan: InstallmentInput[];
    if (input.installments && input.installments.length > 0) {
      plan = input.installments.map((inst) => {
        if (!VALID_METHODS.has(inst.method)) {
          throw new ValidationError(`Meio de pagamento inválido: ${inst.method}`);
        }
        const amount = assertPositiveInt(inst.amount_cents, 'amount_cents');
        return {
          method: inst.method,
          due_date: assertIsoDate(inst.due_date, 'due_date'),
          amount_cents: amount,
          fee_cents:
            inst.fee_cents !== undefined
              ? assertNonNegativeInt(inst.fee_cents, 'fee_cents')
              : defaultFeeCents(inst.method, amount),
          notes: inst.notes,
        };
      });
    } else {
      const n = assertPositiveInt(input.num_installments ?? 1, 'num_installments');
      if (n > MAX_INSTALLMENTS || n > totalSell) {
        throw new ValidationError(`Informe de 1 a ${Math.min(MAX_INSTALLMENTS, totalSell)} parcelas.`);
      }
      const method = input.method ?? PaymentMethods.PIX;
      if (!VALID_METHODS.has(method)) {
        throw new ValidationError(`Meio de pagamento inválido: ${method}`);
      }
      const firstDue = input.first_due_date
        ? assertIsoDate(input.first_due_date, 'first_due_date')
        : todayIso();
      const feePct = input.fee_pct === undefined ? null : assertNumberInRange(input.fee_pct, 0, 20, 'fee_pct');

      const baseAmount = Math.floor(totalSell / n);
      const remainder = totalSell - baseAmount * n;
      plan = [];
      for (let i = 0; i < n; i++) {
        const amt = i === 0 ? baseAmount + remainder : baseAmount;
        plan.push({
          method,
          due_date: addMonthsIso(firstDue, i),
          amount_cents: amt,
          fee_cents: feePct === null ? defaultFeeCents(method, amt) : pctOfCents(amt, feePct),
        });
      }
    }

    const sumPlan = plan.reduce((acc, p) => acc + p.amount_cents, 0);
    if (sumPlan !== totalSell) {
      throw new ValidationError(
        `Soma das parcelas (${formatBrl(sumPlan)}) deve ser igual ao total da reserva (${formatBrl(totalSell)})`,
      );
    }

    runInTransaction(this.db, () => {
      const stmt = this.db.prepare(
        `INSERT INTO receivables
         (booking_id, customer_id, installment_no, method, due_date, amount_cents, paid_cents, fee_cents, status, notes)
         VALUES (?, ?, ?, ?, ?, ?, 0, ?, 'pendente', ?)`,
      );
      plan.forEach((inst, idx) => {
        stmt.run(
          bookingId,
          Number(booking.customer_id),
          idx + 1,
          inst.method,
          inst.due_date,
          inst.amount_cents,
          inst.fee_cents ?? 0,
          inst.notes?.trim() || null,
        );
      });
      recordAudit(this.db, {
        actorId: ctx.user.id,
        action: 'RECEIVABLES_PLAN_CREATE',
        entityType: 'booking',
        entityId: bookingId,
        after: { installments: plan.length, total_sell_cents: totalSell },
      });
    });

    return this.listReceivables({ booking_id: bookingId });
  }

  listReceivables(filter?: { booking_id?: number; status?: string }): Record<string, unknown>[] {
    const clauses: string[] = [];
    const params: Array<string | number> = [];
    if (filter?.booking_id !== undefined) {
      clauses.push('r.booking_id = ?');
      params.push(filter.booking_id);
    }
    if (filter?.status) {
      clauses.push('r.status = ?');
      params.push(filter.status);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    return this.db
      .prepare(
        `SELECT r.*, b.code AS booking_code, c.name AS customer_name, c.wallet_credit_cents AS customer_wallet_credit_cents
         FROM receivables r
         JOIN bookings b ON b.id = r.booking_id
         JOIN customers c ON c.id = r.customer_id
         ${where}
         ORDER BY r.due_date ASC, r.installment_no ASC`,
      )
      .all(...params) as Record<string, unknown>[];
  }

  private applyReceivablePaymentCore(
    ctx: RequestContext,
    receivableId: number,
    options: {
      amount_cents?: number;
      method: PaymentMethod;
      fee_cents?: number;
      paid_at?: string;
      notes_append?: string;
      audit_action?: string;
      audit_extra?: Record<string, unknown>;
      beforeSettleTx?: (rec: Record<string, unknown>, payAmount: number) => void;
    },
  ): Record<string, unknown> {
    assertRole(ctx.user, [Roles.ADMIN, Roles.GERENTE, Roles.FINANCEIRO]);
    const rec = this.db.prepare('SELECT * FROM receivables WHERE id = ?').get(receivableId) as
      | Record<string, unknown>
      | undefined;
    if (!rec) throw new NotFoundError('Parcela a receber', receivableId);
    if (rec.status === ReceivableStatuses.PAGO || rec.status === ReceivableStatuses.CANCELADO) {
      throw new ConflictError(`Parcela ${receivableId} já está '${rec.status}'`);
    }

    const remaining = Number(rec.amount_cents) - Number(rec.paid_cents);
    const payAmount =
      options.amount_cents !== undefined
        ? assertPositiveInt(options.amount_cents, 'amount_cents')
        : remaining;
    if (payAmount > remaining) {
      throw new ValidationError(
        `Pagamento (${formatBrl(payAmount)}) excede saldo restante da parcela (${formatBrl(remaining)})`,
      );
    }

    if (!VALID_METHODS.has(options.method)) {
      throw new ValidationError(`Meio de pagamento inválido: ${options.method}`);
    }
    // A taxa prevista se realiza na proporção do que foi pago; mudou o meio de pagamento, vale a taxa do novo meio.
    const openAfter = remaining - payAmount;
    const settledFee = Number(rec.settled_fee_cents);
    const [expectedFee = 0, plannedFee = 0] = options.method === rec.method
      ? splitCents(Number(rec.fee_cents) - settledFee, [payAmount, openAfter])
      : [defaultFeeCents(options.method, payAmount), defaultFeeCents(options.method, openAfter)];
    const chargedFee =
      options.fee_cents !== undefined ? assertNonNegativeInt(options.fee_cents, 'fee_cents') : expectedFee;
    if (chargedFee > payAmount) throw new ValidationError('A taxa não pode ser maior que o valor recebido.');
    const paidAt = options.paid_at === undefined ? nowIso() : assertPaymentMoment(options.paid_at, 'paid_at');

    runInTransaction(this.db, () => {
      const nextPaid = Number(rec.paid_cents) + payAmount;
      const nextStatus =
        nextPaid >= Number(rec.amount_cents)
          ? ReceivableStatuses.PAGO
          : ReceivableStatuses.PARCIAL;
      const mergedNotes = options.notes_append
        ? rec.notes
          ? `${String(rec.notes)} | ${options.notes_append}`
          : options.notes_append
        : ((rec.notes as string | null) ?? null);

      const updated = this.db
        .prepare(
          `UPDATE receivables SET paid_cents = ?, method = ?, fee_cents = ?, settled_fee_cents = ?, status = ?, paid_at = ?, notes = ?
           WHERE id = ? AND status = ? AND paid_cents = ? AND amount_cents = ?`,
        )
        .run(
          nextPaid,
          options.method,
          settledFee + chargedFee + plannedFee,
          settledFee + chargedFee,
          nextStatus,
          nextStatus === ReceivableStatuses.PAGO ? paidAt : null,
          mergedNotes,
          receivableId,
          String(rec.status),
          Number(rec.paid_cents),
          Number(rec.amount_cents),
        );
      if (updated.changes === 0) throw new ConflictError('A parcela foi alterada. Confira o saldo antes de tentar novamente.');
      options.beforeSettleTx?.(rec, payAmount);

      const bookingId = Number(rec.booking_id);
      const sumRow = this.db
        .prepare('SELECT COALESCE(SUM(paid_cents), 0) AS total_paid FROM receivables WHERE booking_id = ?')
        .get(bookingId) as { total_paid: number };

      this.db
        .prepare('UPDATE bookings SET total_paid_cents = ?, updated_at = ? WHERE id = ?')
        .run(sumRow.total_paid, nowIso(), bookingId);
      this.bookings.refreshOpenCommission(bookingId);

      // Se a reserva atingiu 100% paga, libera comissão prevista
      const bookingRow = this.db
        .prepare('SELECT total_sell_cents FROM bookings WHERE id = ?')
        .get(bookingId) as { total_sell_cents: number };
      if (sumRow.total_paid >= bookingRow.total_sell_cents) {
        this.db
          .prepare(
            `UPDATE commissions SET status = 'liberada', released_at = ? WHERE booking_id = ? AND status = 'prevista'`,
          )
          .run(nowIso(), bookingId);
      }

      recordAudit(this.db, {
        actorId: ctx.user.id,
        action: options.audit_action ?? 'RECEIVABLE_PAYMENT',
        entityType: 'receivable',
        entityId: receivableId,
        after: {
          paid_now: payAmount,
          paid_at: paidAt,
          method: options.method,
          fee_cents: chargedFee,
          total_paid_installment: nextPaid,
          status: nextStatus,
          ...(options.audit_extra ?? {}),
        },
      });
    });

    const updatedRec = this.db.prepare('SELECT * FROM receivables WHERE id = ?').get(receivableId) as Record<
      string,
      unknown
    >;

    this.webhooks.triggerEvent('receivable.paid', {
      receivable_id: receivableId,
      booking_id: Number(rec.booking_id),
      customer_id: Number(rec.customer_id),
      paid_now_cents: payAmount,
      method: options.method,
      status: updatedRec.status,
    });

    return updatedRec;
  }

  payReceivable(
    ctx: RequestContext,
    receivableId: number,
    input: { amount_cents?: number; method?: PaymentMethod; fee_cents?: number; paid_at?: string },
  ): Record<string, unknown> {
    assertRole(ctx.user, [Roles.ADMIN, Roles.GERENTE, Roles.FINANCEIRO]);
    const rec = this.db.prepare('SELECT * FROM receivables WHERE id = ?').get(receivableId) as
      | Record<string, unknown>
      | undefined;
    if (!rec) throw new NotFoundError('Parcela a receber', receivableId);
    const method = input.method ?? (String(rec.method) as PaymentMethod);

    return this.applyReceivablePaymentCore(ctx, receivableId, {
      amount_cents: input.amount_cents,
      method,
      fee_cents: input.fee_cents,
      paid_at: input.paid_at,
      beforeSettleTx:
        method === PaymentMethods.CREDITO_CARTEIRA
          ? (row, payAmount) => {
              const debit = this.db.prepare(
                'UPDATE customers SET wallet_credit_cents = wallet_credit_cents - ? WHERE id = ? AND wallet_credit_cents >= ?',
              ).run(payAmount, Number(row.customer_id), payAmount);
              if (debit.changes === 0) throw new PolicyViolationError('Saldo em carteira insuficiente');
            }
          : undefined,
    });
  }

  listPayables(filter?: { booking_id?: number; status?: string }): Record<string, unknown>[] {
    const clauses: string[] = [];
    const params: Array<string | number> = [];
    if (filter?.booking_id !== undefined) {
      clauses.push('p.booking_id = ?');
      params.push(filter.booking_id);
    }
    if (filter?.status) {
      clauses.push('p.status = ?');
      params.push(filter.status);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    return this.db
      .prepare(
        `SELECT p.*, s.name AS supplier_name, b.code AS booking_code
         FROM payables p
         JOIN suppliers s ON s.id = p.supplier_id
         JOIN bookings b ON b.id = p.booking_id
         ${where}
         ORDER BY p.due_date ASC, p.id ASC`,
      )
      .all(...params) as Record<string, unknown>[];
  }

  payPayable(ctx: RequestContext, payableId: number, paidOn?: string): Record<string, unknown> {
    assertRole(ctx.user, [Roles.ADMIN, Roles.GERENTE, Roles.FINANCEIRO]);
    const paidAt = paidOn === undefined ? nowIso() : assertPaymentMoment(paidOn, 'paid_at');
    const pay = this.db.prepare('SELECT * FROM payables WHERE id = ?').get(payableId) as
      | Record<string, unknown>
      | undefined;
    if (!pay) throw new NotFoundError('Conta a pagar', payableId);
    if (pay.status === PayableStatuses.PAGO || pay.status === PayableStatuses.CANCELADO) {
      throw new ConflictError(`Conta a pagar ${payableId} já está '${pay.status}'`);
    }

    this.db
      .prepare('UPDATE payables SET status = ?, paid_at = ? WHERE id = ?')
      .run(PayableStatuses.PAGO, paidAt, payableId);

    recordAudit(this.db, {
      actorId: ctx.user.id,
      action: 'PAYABLE_PAID',
      entityType: 'payable',
      entityId: payableId,
      after: { amount_cents: pay.amount_cents, paid_at: paidAt },
    });

    return this.db.prepare('SELECT * FROM payables WHERE id = ?').get(payableId) as Record<
      string,
      unknown
    >;
  }

  getReceivablePix(ctx: RequestContext, id: number): ReturnType<typeof makePix> {
    assertRole(ctx.user, [Roles.ADMIN, Roles.GERENTE, Roles.FINANCEIRO, Roles.CONSULTOR]);
    const row = this.db.prepare('SELECT r.*, b.status AS booking_status FROM receivables r JOIN bookings b ON b.id = r.booking_id WHERE r.id = ?')
      .get(id);
    if (!row) throw new NotFoundError('Parcela a receber', id);
    const balance = Number(row.amount_cents) - Number(row.paid_cents);
    if (balance <= 0 || row.status === 'cancelado' || row.status === 'pago' || row.booking_status === 'cancelada') {
      throw new ConflictError('Esta parcela não está aberta para pagamento.');
    }
    return makePix(getPixSettings(this.db), balance, 'AGENCIA' + id);
  }

  getPublicBookingPix(bookingId: number): ReturnType<typeof makePix> | null {
    const settings = getPixSettings(this.db);
    if (!canIssuePix(settings)) return null;
    const row = this.db.prepare(
      `SELECT r.id, r.amount_cents - r.paid_cents AS balance FROM receivables r
       JOIN bookings b ON b.id = r.booking_id
       WHERE r.booking_id = ? AND b.status <> 'cancelada' AND r.status IN ('pendente','atrasado','parcial')
         AND r.amount_cents > r.paid_cents
       ORDER BY r.due_date, r.id LIMIT 1`,
    ).get(bookingId);
    return row ? makePix(settings, Number(row.balance), 'AGENCIA' + row.id) : null;
  }

  getFiscalSummary(ctx: RequestContext, month: string) {
    assertRole(ctx.user, [Roles.ADMIN, Roles.GERENTE, Roles.FINANCEIRO]);
    if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) throw new ValidationError('Informe o mês no formato AAAA-MM.');
    const row = this.db.prepare(
      `SELECT
         (SELECT COALESCE(SUM(amount_cents), 0) FROM (${PAYMENTS_SQL})
           WHERE NOT from_wallet AND ${localMonthSql('paid_at')} = :month) AS received,
         (SELECT COALESCE(SUM(amount_cents), 0) FROM (
             SELECT amount_cents, processed_at AS refunded_at FROM refund_requests
             WHERE status = 'processado' AND refund_mode = 'reembolso'
             UNION ALL
             SELECT b.refund_amount_cents - COALESCE((SELECT SUM(r.amount_cents) FROM refund_requests r
               WHERE r.booking_id = b.id AND r.status = 'processado' AND r.refund_mode = 'reembolso'), 0), b.cancelled_at
             FROM bookings b WHERE b.status = 'cancelada'
           ) WHERE ${localMonthSql('refunded_at')} = :month) AS refunded,
         (SELECT COALESCE(SUM(amount_cents), 0) FROM payables
           WHERE status = 'pago' AND ${localMonthSql('paid_at')} = :month) AS suppliers`,
    ).get({ month });
    const gross = Number(row?.received ?? 0);
    const refunds = Number(row?.refunded ?? 0);
    const suppliers = Number(row?.suppliers ?? 0);
    return { month, basis: 'caixa', gross_revenue_cents: gross, refunds_cents: refunds,
      supplier_transfers_cents: suppliers, intermediation_base_cents: gross - refunds - suppliers };
  }

  markOverdueAndCheckRisk(
    ctx: RequestContext,
    asOfDate = todayIso(),
  ): {
    as_of_date: string;
    overdue_receivables_marked: number;
    overdue_payables_marked: number;
    at_risk_bookings: Record<string, unknown>[];
  } {
    assertRole(ctx.user, [Roles.ADMIN, Roles.GERENTE, Roles.FINANCEIRO, Roles.OPERACIONAL]);
    const refDate = assertIsoDate(asOfDate, 'as_of_date');

    let recMarked = 0;
    let payMarked = 0;
    runInTransaction(this.db, () => {
      const r1 = this.db
        .prepare(
          `UPDATE receivables SET status = 'atrasado'
           WHERE status IN ('pendente', 'parcial') AND due_date < ?`,
        )
        .run(refDate);
      recMarked = Number(r1.changes);

      const r2 = this.db
        .prepare(
          `UPDATE payables SET status = 'atrasado'
           WHERE status = 'pendente' AND due_date < ?`,
        )
        .run(refDate);
      payMarked = Number(r2.changes);
    });

    const atRisk = this.db
      .prepare(
        `SELECT b.id AS booking_id, b.code, b.destination, b.departure_date,
                (SELECT MIN(due_date) FROM payables
                  WHERE booking_id = b.id AND status IN ('pendente', 'atrasado')) AS next_supplier_due,
                SUM(r.amount_cents - r.paid_cents) AS overdue_client_cents
         FROM bookings b
         JOIN receivables r ON r.booking_id = b.id AND r.status = 'atrasado'
         WHERE b.status != 'cancelada'
         GROUP BY b.id`,
      )
      .all() as Record<string, unknown>[];

    return {
      as_of_date: refDate,
      overdue_receivables_marked: recMarked,
      overdue_payables_marked: payMarked,
      at_risk_bookings: atRisk,
    };
  }

  calculateCommission(ctx: RequestContext, bookingId: number): Record<string, unknown> {
    assertRole(ctx.user, [Roles.ADMIN, Roles.GERENTE, Roles.FINANCEIRO]);
    const booking = this.bookings.getBookingById(bookingId);
    if (booking.status === BookingStatuses.CANCELADA) {
      throw new ConflictError('Reserva cancelada não gera comissão');
    }

    const existing = this.db
      .prepare('SELECT * FROM commissions WHERE booking_id = ?')
      .get(bookingId) as Record<string, unknown> | undefined;
    if (existing && existing.status === CommissionStatuses.PAGA) {
      throw new ConflictError('Comissão já paga não pode ser recalculada');
    }

    const consultant = this.db
      .prepare('SELECT id, commission_rate_pct FROM users WHERE id = ?')
      .get(Number(booking.consultant_id)) as { id: number; commission_rate_pct: number };

    const baseMargin = this.bookings.resultBeforeCommission(bookingId).result;
    const rate = consultant.commission_rate_pct;
    const commissionCents = pctOfCents(Math.max(0, baseMargin), rate);
    const fullyPaid = Number(booking.total_paid_cents) >= Number(booking.total_sell_cents);
    const status = fullyPaid ? CommissionStatuses.LIBERADA : CommissionStatuses.PREVISTA;
    const releasedAt = fullyPaid ? nowIso() : null;

    if (existing) {
      this.db
        .prepare(
          `UPDATE commissions SET base_margin_cents = ?, rate_pct = ?, commission_cents = ?, status = ?, released_at = ? WHERE id = ?`,
        )
        .run(baseMargin, rate, commissionCents, status, releasedAt, Number(existing.id));
    } else {
      this.db
        .prepare(
          `INSERT INTO commissions (booking_id, consultant_id, base_margin_cents, rate_pct, commission_cents, status, released_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(bookingId, consultant.id, baseMargin, rate, commissionCents, status, releasedAt);
    }

    return this.db.prepare('SELECT * FROM commissions WHERE booking_id = ?').get(bookingId) as Record<
      string,
      unknown
    >;
  }

  listCommissions(consultantId?: number): Record<string, unknown>[] {
    const baseQuery = `SELECT c.*, b.code AS booking_code, u.name AS consultant_name
      FROM commissions c
      JOIN bookings b ON b.id = c.booking_id
      JOIN users u ON u.id = c.consultant_id`;
    if (consultantId !== undefined) {
      return this.db
        .prepare(`${baseQuery} WHERE c.consultant_id = ? ORDER BY c.id DESC`)
        .all(consultantId) as Record<string, unknown>[];
    }
    return this.db.prepare(`${baseQuery} ORDER BY c.id DESC`).all() as Record<
      string,
      unknown
    >[];
  }

  payCommission(ctx: RequestContext, commissionId: number): Record<string, unknown> {
    assertRole(ctx.user, [Roles.ADMIN, Roles.FINANCEIRO]);
    const comm = this.db.prepare('SELECT * FROM commissions WHERE id = ?').get(commissionId) as
      | Record<string, unknown>
      | undefined;
    if (!comm) throw new NotFoundError('Comissão', commissionId);
    if (comm.status !== CommissionStatuses.LIBERADA) {
      throw new ConflictError(
        `Comissão só pode ser paga quando 'liberada' (atual: '${comm.status}')`,
      );
    }

    const paidAt = nowIso();
    this.db
      .prepare('UPDATE commissions SET status = ?, paid_at = ? WHERE id = ?')
      .run(CommissionStatuses.PAGA, paidAt, commissionId);

    recordAudit(this.db, {
      actorId: ctx.user.id,
      action: 'COMMISSION_PAID',
      entityType: 'commission',
      entityId: commissionId,
      after: { commission_cents: comm.commission_cents, paid_at: paidAt },
    });

    return this.db.prepare('SELECT * FROM commissions WHERE id = ?').get(commissionId) as Record<
      string,
      unknown
    >;
  }

  private cancellationTerms(booking: Record<string, unknown>, input: {
    as_of_date?: string; override_penalty_cents?: number;
  }) {
    if (booking.status === BookingStatuses.CANCELADA) {
      throw new ConflictError('Reserva já está cancelada');
    }
    if (booking.status === BookingStatuses.CONCLUIDA) {
      throw new ConflictError('Reserva concluída não pode ser cancelada');
    }

    const asOf = input.as_of_date ? assertIsoDate(input.as_of_date, 'as_of_date') : todayIso();
    const daysBefore = diffDaysIso(asOf, String(booking.departure_date));
    const totalSell = Number(booking.total_sell_cents);
    const totalPaid = Number(booking.total_paid_cents);

    let penaltyRatePct = 80;
    if (daysBefore >= 30) penaltyRatePct = 10;
    else if (daysBefore >= 15) penaltyRatePct = 25;
    else if (daysBefore >= 7) penaltyRatePct = 50;

    const penaltyCents =
      input.override_penalty_cents !== undefined
        ? assertNonNegativeInt(input.override_penalty_cents, 'override_penalty_cents')
        : pctOfCents(totalSell, penaltyRatePct);
    if (penaltyCents > totalSell) throw new ValidationError('A multa não pode ser maior que o valor da viagem.');

    const settledRefunds = Number(booking.refund_amount_cents ?? 0) + Number(booking.credit_issued_cents ?? 0);
    const retained = Math.max(0, Math.min(totalPaid - settledRefunds, penaltyCents));
    const pending = this.pendingRefunds(Number(booking.id));
    const committedRefunds = settledRefunds + pending;
    const recoverable = this.refundableBalance(booking, retained) - pending;
    const commission = this.db.prepare('SELECT status, commission_cents FROM commissions WHERE booking_id = ?').get(Number(booking.id));
    return {
      as_of_date: asOf,
      days_before_departure: daysBefore,
      penalty_rate_applied_pct: input.override_penalty_cents !== undefined ? null : penaltyRatePct,
      penalty_cents: penaltyCents,
      total_paid_cents: totalPaid,
      retained_from_paid_cents: retained,
      settled_refunds_cents: settledRefunds,
      committed_refunds_cents: committedRefunds,
      refundable_cents: Math.max(0, recoverable),
      commission_status: commission?.status ?? null,
      commission_cancelled_cents: commission && ['prevista', 'liberada'].includes(String(commission.status))
        ? Number(commission.commission_cents) : 0,
    };
  }

  private refundableBalance(booking: Record<string, unknown>, retained = Number(booking.cancellation_penalty_cents ?? 0)): number {
    return Math.max(
      0,
      Number(booking.total_paid_cents) -
        retained -
        Number(booking.refund_amount_cents ?? 0) -
        Number(booking.credit_issued_cents ?? 0),
    );
  }

  private pendingRefunds(bookingId: number): number {
    const row = this.db
      .prepare(
        `SELECT COALESCE(SUM(amount_cents), 0) AS total FROM refund_requests
         WHERE booking_id = ? AND status IN ('solicitado', 'em_analise', 'aprovado')`,
      )
      .get(bookingId);
    return Number(row?.total ?? 0);
  }

  previewCancellation(ctx: RequestContext, bookingId: number, asOfDate?: string) {
    assertRole(ctx.user, [Roles.ADMIN, Roles.GERENTE, Roles.FINANCEIRO]);
    return this.cancellationTerms(this.bookings.getBookingById(bookingId), { as_of_date: asOfDate });
  }

  cancelBooking(
    ctx: RequestContext,
    bookingId: number,
    input: {
      reason: string;
      refund_mode: 'credito' | 'reembolso';
      as_of_date?: string;
      override_penalty_cents?: number;
      expected_paid_cents?: number;
      expected_penalty_cents?: number;
      expected_retained_cents?: number;
      expected_refundable_cents?: number;
      expected_commission_cancelled_cents?: number;
    },
  ): Record<string, unknown> {
    assertRole(ctx.user, [Roles.ADMIN, Roles.GERENTE, Roles.FINANCEIRO]);
    const reason = assertNonEmpty(input.reason, 'reason');
    if (reason.length < 5) throw new ValidationError('Explique o motivo em pelo menos cinco caracteres.');
    if (input.refund_mode !== 'credito' && input.refund_mode !== 'reembolso') {
      throw new ValidationError("refund_mode deve ser 'credito' ou 'reembolso'");
    }
    const { booking, terms, creditIssued, refundAmount } = runInImmediateTransaction(this.db, () => {
      const booking = this.bookings.getBookingById(bookingId);
      const terms = this.cancellationTerms(booking, input);
      const { days_before_departure: daysBefore, penalty_cents: penaltyCents, refundable_cents: recoverable } = terms;
      const differs = (expected: number | undefined, actual: number) => expected !== undefined && expected !== actual;
      if (
        differs(input.expected_paid_cents, terms.total_paid_cents) ||
        differs(input.expected_penalty_cents, penaltyCents) ||
        differs(input.expected_retained_cents, terms.retained_from_paid_cents) ||
        differs(input.expected_refundable_cents, recoverable) ||
        differs(input.expected_commission_cancelled_cents, terms.commission_cancelled_cents)
      ) {
        throw new ConflictError('Os valores mudaram. Abra novamente a prévia do cancelamento.');
      }
      const creditIssued = input.refund_mode === 'credito' ? recoverable : 0;
      const refundAmount = input.refund_mode === 'reembolso' ? recoverable : 0;
      const now = nowIso();
      const changed = this.db
        .prepare(
          `UPDATE bookings
           SET status = 'cancelada', cancellation_penalty_cents = ?, refund_amount_cents = refund_amount_cents + ?,
               credit_issued_cents = credit_issued_cents + ?, cancellation_reason = ?, cancelled_at = ?, updated_at = ?
           WHERE id = ? AND status = ? AND total_paid_cents = ?`,
        )
        .run(penaltyCents, refundAmount, creditIssued, reason, now, now, bookingId, String(booking.status), terms.total_paid_cents);
      if (!changed.changes) throw new ConflictError('A reserva mudou. Abra novamente a prévia do cancelamento.');

      this.db
        .prepare(`UPDATE booking_items SET status = 'cancelado' WHERE booking_id = ?`)
        .run(bookingId);

      this.db
        .prepare(
          `UPDATE receivables SET status = 'cancelado' WHERE booking_id = ? AND status IN ('pendente', 'parcial', 'atrasado')`,
        )
        .run(bookingId);

      this.db
        .prepare(
          `UPDATE payables SET status = 'cancelado' WHERE booking_id = ? AND status IN ('pendente', 'atrasado')`,
        )
        .run(bookingId);

      this.db
        .prepare(
          `UPDATE commissions SET status = 'cancelada' WHERE booking_id = ? AND status IN ('prevista', 'liberada')`,
        )
        .run(bookingId);

      if (creditIssued > 0) {
        this.db
          .prepare('UPDATE customers SET wallet_credit_cents = wallet_credit_cents + ? WHERE id = ?')
          .run(creditIssued, Number(booking.customer_id));
      }

      // A lista de passageiros pode exceder as vagas contratadas em reservas antigas.
      const seatsToRelease = Number(booking.reserved_seats ?? 0);
      if (booking.package_id != null && seatsToRelease > 0) {
        this.catalog.releasePackageSeats(Number(booking.package_id), seatsToRelease);
      }

      recordAudit(this.db, {
        actorId: ctx.user.id,
        action: 'BOOKING_CANCEL',
        entityType: 'booking',
        entityId: bookingId,
        after: {
          days_before_departure: daysBefore,
          penalty_cents: penaltyCents,
          credit_issued_cents: creditIssued,
          refund_amount_cents: refundAmount,
          reason,
        },
      });
      return { booking, terms, creditIssued, refundAmount };
    });

    this.webhooks.triggerEvent('booking.cancelled', {
      booking_id: bookingId,
      booking_code: booking.code,
      customer_id: booking.customer_id,
      reason,
      penalty_cents: terms.penalty_cents,
      credit_issued_cents: creditIssued,
      refund_amount_cents: refundAmount,
    });

    return {
      ...this.bookings.getBookingById(bookingId),
      cancellation_summary: {
        ...terms,
        credit_issued_cents: creditIssued,
        refund_amount_cents: refundAmount,
      },
    };
  }

  getBookingDre(bookingId: number): Record<string, unknown> {
    const booking = this.bookings.getBookingById(bookingId);
    const payRow = this.db
      .prepare(
        `SELECT
           COALESCE(SUM(CASE WHEN status = 'pago' THEN amount_cents ELSE 0 END), 0) AS supplier_paid_cents,
           COALESCE(SUM(CASE WHEN status IN ('pendente', 'atrasado') THEN amount_cents ELSE 0 END), 0) AS supplier_open_cents
         FROM payables WHERE booking_id = ?`,
      )
      .get(bookingId) as { supplier_paid_cents: number; supplier_open_cents: number };
    const commRow = this.db
      .prepare(
        `SELECT COALESCE(commission_cents, 0) AS commission_cents, status FROM commissions WHERE booking_id = ?`,
      )
      .get(bookingId) as { commission_cents: number; status: string } | undefined;

    const { grossRevenue, refunds, supplierCost, paymentFees, result } = this.bookings.resultBeforeCommission(bookingId);
    const commission = commRow && commRow.status !== 'cancelada' ? commRow.commission_cents : 0;
    const netProfit = result - commission;
    const netRevenue = grossRevenue - refunds;
    const marginPct = netRevenue > 0 ? Number(((netProfit / netRevenue) * 100).toFixed(2)) : 0;

    return {
      booking_id: bookingId,
      booking_code: booking.code,
      status: booking.status,
      gross_revenue_cents: grossRevenue,
      refunds_cents: refunds,
      supplier_cost_cents: supplierCost,
      payment_fees_cents: paymentFees,
      commission_cents: commission,
      net_profit_cents: netProfit,
      net_margin_pct: marginPct,
      client_paid_cents: Number(booking.total_paid_cents),
      client_open_cents:
        booking.status === BookingStatuses.CANCELADA
          ? 0
          : Math.max(0, grossRevenue - Number(booking.total_paid_cents)),
      supplier_paid_cents: payRow.supplier_paid_cents,
      supplier_open_cents: payRow.supplier_open_cents,
    };
  }

  getCashflowSummary(): Record<string, unknown> {
    const today = todayIso();
    const received = this.db
      .prepare(
        `SELECT
           COALESCE(SUM(CASE WHEN from_wallet THEN 0 ELSE amount_cents END), 0) AS total_received_cents,
           COALESCE(SUM(CASE WHEN from_wallet THEN amount_cents ELSE 0 END), 0) AS credit_used_cents
         FROM (${PAYMENTS_SQL})`,
      )
      .get() as Record<string, number>;
    const open = this.db
      .prepare(
        `SELECT
           COALESCE(SUM(CASE WHEN status = 'atrasado' OR due_date < :today THEN 0 ELSE amount_cents - paid_cents END), 0) AS to_receive_cents,
           COALESCE(SUM(CASE WHEN status = 'atrasado' OR due_date < :today THEN amount_cents - paid_cents ELSE 0 END), 0) AS overdue_receive_cents
         FROM receivables WHERE status IN ('pendente', 'parcial', 'atrasado')`,
      )
      .get({ today }) as Record<string, number>;
    const settled = this.db
      .prepare(
        `SELECT (SELECT COALESCE(SUM(settled_fee_cents), 0) FROM receivables) AS fees,
                (SELECT COALESCE(SUM(refund_amount_cents), 0) FROM bookings) AS refunds`,
      )
      .get() as { fees: number; refunds: number };

    const pay = this.db
      .prepare(
        `SELECT
           COALESCE(SUM(CASE WHEN status = 'pago' THEN amount_cents ELSE 0 END), 0) AS total_paid_suppliers_cents,
           COALESCE(SUM(CASE WHEN status IN ('pendente', 'atrasado') THEN amount_cents ELSE 0 END), 0) AS to_pay_suppliers_cents,
           COALESCE(SUM(CASE WHEN status = 'atrasado' OR (status = 'pendente' AND due_date < :today) THEN amount_cents ELSE 0 END), 0) AS overdue_payables_cents
         FROM payables WHERE status != 'cancelado'`,
      )
      .get({ today }) as Record<string, number>;

    const comm = this.db
      .prepare(
        `SELECT
           COALESCE(SUM(CASE WHEN status = 'paga' THEN commission_cents ELSE 0 END), 0) AS commissions_paid_cents,
           COALESCE(SUM(CASE WHEN status IN ('prevista', 'liberada') THEN commission_cents ELSE 0 END), 0) AS commissions_pending_cents
         FROM commissions WHERE status != 'cancelada'`,
      )
      .get() as Record<string, number>;

    const netCashPosition =
      (received.total_received_cents ?? 0) -
      settled.refunds -
      settled.fees -
      (pay.total_paid_suppliers_cents ?? 0) -
      (comm.commissions_paid_cents ?? 0);

    return {
      receivables: { ...received, ...open, total_payment_fees_cents: settled.fees },
      payables: pay,
      commissions: comm,
      refunds_paid_cents: settled.refunds,
      net_cash_position_cents: netCashPosition,
    };
  }

  getReceivableReceipt(ctx: RequestContext, receivableId: number): Record<string, unknown> {
    assertRole(ctx.user, [Roles.ADMIN, Roles.GERENTE, Roles.FINANCEIRO, Roles.CONSULTOR]);
    const row = this.db
      .prepare(
        `SELECT r.*,
                b.code AS booking_code, b.title AS booking_title, b.destination AS booking_destination,
                b.departure_date, b.return_date,
                c.name AS customer_name, c.document AS customer_document,
                c.email AS customer_email, c.phone AS customer_phone
         FROM receivables r
         JOIN bookings b ON b.id = r.booking_id
         JOIN customers c ON c.id = r.customer_id
         WHERE r.id = ?`,
      )
      .get(receivableId) as Record<string, unknown> | undefined;
    if (!row) {
      throw new NotFoundError('Parcela a receber', receivableId);
    }

    const paidCents = Number(row.paid_cents);
    const status = String(row.status);
    if (status === ReceivableStatuses.CANCELADO || paidCents <= 0) {
      throw new ConflictError(
        `Recibo disponível somente para parcela com valor recebido > 0 (status atual: '${status}')`,
      );
    }

    return {
      receipt_number: `REC-${String(row.booking_code)}-P${Number(row.installment_no)}`,
      issued_at: nowIso(),
      agency: getAgencyBranding(this.db),
      pix: status !== ReceivableStatuses.PAGO &&
        Number(row.amount_cents) > paidCents && canIssuePix(getPixSettings(this.db))
        ? this.getReceivablePix(ctx, receivableId) : null,
      payer: {
        name: String(row.customer_name),
        document: String(row.customer_document),
        email: String(row.customer_email),
        phone: String(row.customer_phone),
      },
      booking: {
        id: Number(row.booking_id),
        code: String(row.booking_code),
        title: String(row.booking_title),
        destination: String(row.booking_destination),
        departure_date: String(row.departure_date),
        return_date: String(row.return_date),
      },
      payment: {
        receivable_id: Number(row.id),
        installment_no: Number(row.installment_no),
        method: String(row.method),
        due_date: String(row.due_date),
        amount_cents: Number(row.amount_cents),
        paid_cents: paidCents,
        remaining_cents: Math.max(0, Number(row.amount_cents) - paidCents),
        fee_cents: Number(row.fee_cents),
        status,
        paid_at: (row.paid_at as string | null) ?? null,
      },
    };
  }

  createGiftVoucher(
    ctx: RequestContext,
    input: {
      code?: string;
      customer_id?: number;
      initial_amount_cents: number;
      expires_at?: string;
      notes?: string;
    },
  ): Record<string, unknown> {
    assertRole(ctx.user, [Roles.ADMIN, Roles.GERENTE, Roles.FINANCEIRO]);
    const initialAmount = assertPositiveInt(input.initial_amount_cents, 'initial_amount_cents');
    const code = input.code
      ? assertNonEmpty(input.code, 'code').toUpperCase()
      : `GV-${crypto.randomBytes(4).toString('hex').toUpperCase()}`;
    if (!/^[A-Z0-9_-]{4,32}$/.test(code)) {
      throw new ValidationError('Código do gift voucher deve ter 4-32 caracteres alfanuméricos, _ ou -');
    }
    const existing = this.db.prepare('SELECT id FROM gift_vouchers WHERE code = ?').get(code);
    if (existing) {
      throw new ConflictError(`Gift voucher '${code}' já existe`);
    }
    if (input.customer_id !== undefined) {
      const cust = this.db.prepare('SELECT id FROM customers WHERE id = ?').get(input.customer_id);
      if (!cust) throw new NotFoundError('Cliente', input.customer_id);
    }
    const expiresAt = input.expires_at ? assertIsoDate(input.expires_at, 'expires_at') : null;

    const res = this.db
      .prepare(
        `INSERT INTO gift_vouchers
         (code, customer_id, initial_amount_cents, remaining_amount_cents, expires_at, status, notes, created_by, created_at)
         VALUES (?, ?, ?, ?, ?, 'ativo', ?, ?, ?)`,
      )
      .run(
        code,
        input.customer_id ?? null,
        initialAmount,
        initialAmount,
        expiresAt,
        input.notes?.trim() || null,
        ctx.user.id,
        nowIso(),
      );

    const created = this.db
      .prepare('SELECT * FROM gift_vouchers WHERE id = ?')
      .get(Number(res.lastInsertRowid)) as Record<string, unknown>;

    recordAudit(this.db, {
      actorId: ctx.user.id,
      action: 'GIFT_VOUCHER_CREATE',
      entityType: 'gift_voucher',
      entityId: Number(res.lastInsertRowid),
      after: { code, initial_amount_cents: initialAmount, customer_id: input.customer_id ?? null },
    });

    return created;
  }

  listGiftVouchers(filter?: { status?: string; customer_id?: number }): Record<string, unknown>[] {
    const clauses: string[] = [];
    const params: Array<string | number> = [];
    if (filter?.status) {
      clauses.push('gv.status = ?');
      params.push(filter.status);
    }
    if (filter?.customer_id !== undefined) {
      clauses.push('gv.customer_id = ?');
      params.push(filter.customer_id);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    return this.db
      .prepare(
        `SELECT gv.*, c.name AS customer_name
         FROM gift_vouchers gv
         LEFT JOIN customers c ON c.id = gv.customer_id
         ${where}
         ORDER BY gv.id DESC`,
      )
      .all(...params) as Record<string, unknown>[];
  }

  redeemGiftVoucherOnReceivable(
    ctx: RequestContext,
    receivableId: number,
    input: { voucher_code: string; amount_cents?: number },
  ): Record<string, unknown> {
    assertRole(ctx.user, [Roles.ADMIN, Roles.GERENTE, Roles.FINANCEIRO]);
    const code = assertNonEmpty(input.voucher_code, 'voucher_code').toUpperCase();

    const rec = this.db.prepare('SELECT * FROM receivables WHERE id = ?').get(receivableId) as
      | Record<string, unknown>
      | undefined;
    if (!rec) throw new NotFoundError('Parcela a receber', receivableId);
    if (rec.status === ReceivableStatuses.PAGO || rec.status === ReceivableStatuses.CANCELADO) {
      throw new ConflictError(`Parcela ${receivableId} já está '${rec.status}'`);
    }

    const voucher = this.db.prepare('SELECT * FROM gift_vouchers WHERE code = ?').get(code) as
      | Record<string, unknown>
      | undefined;
    if (!voucher) throw new NotFoundError('Gift voucher', code);
    if (voucher.status !== 'ativo') {
      throw new ConflictError(`Gift voucher '${code}' está '${String(voucher.status)}'`);
    }
    if (voucher.expires_at && String(voucher.expires_at) < todayIso()) {
      this.db.prepare(`UPDATE gift_vouchers SET status = 'expirado' WHERE id = ?`).run(Number(voucher.id));
      throw new ConflictError(`Gift voucher '${code}' expirou em ${String(voucher.expires_at)}`);
    }
    if (voucher.customer_id !== null && Number(voucher.customer_id) !== Number(rec.customer_id)) {
      throw new PolicyViolationError(`Gift voucher '${code}' pertence a outro cliente`);
    }

    const voucherRemaining = Number(voucher.remaining_amount_cents);
    if (voucherRemaining <= 0) {
      throw new ConflictError(`Gift voucher '${code}' está sem saldo`);
    }

    const recRemaining = Number(rec.amount_cents) - Number(rec.paid_cents);
    const payAmount =
      input.amount_cents !== undefined
        ? assertPositiveInt(input.amount_cents, 'amount_cents')
        : Math.min(recRemaining, voucherRemaining);

    if (payAmount > voucherRemaining) {
      throw new PolicyViolationError(
        `Saldo do gift voucher '${code}' insuficiente: disponível ${formatBrl(voucherRemaining)}, solicitado ${formatBrl(payAmount)}`,
      );
    }

    const updatedRec = this.applyReceivablePaymentCore(ctx, receivableId, {
      amount_cents: payAmount,
      method: PaymentMethods.CREDITO_CARTEIRA,
      notes_append: `Gift Voucher ${code}`,
      audit_action: 'GIFT_VOUCHER_REDEEM',
      audit_extra: { voucher_code: code, voucher_id: Number(voucher.id) },
      beforeSettleTx: (row, resolvedPay) => {
        const debit = this.db.prepare(
          `UPDATE gift_vouchers SET remaining_amount_cents = remaining_amount_cents - ?,
             status = CASE WHEN remaining_amount_cents = ? THEN 'esgotado' ELSE 'ativo' END
           WHERE id = ? AND status = 'ativo' AND remaining_amount_cents >= ?
             AND (expires_at IS NULL OR expires_at >= ?) AND (customer_id IS NULL OR customer_id = ?)`,
        ).run(resolvedPay, resolvedPay, Number(voucher.id), resolvedPay, todayIso(), Number(row.customer_id));
        if (debit.changes === 0) throw new ConflictError('O gift voucher não está disponível para esse resgate');
      },
    });

    const updatedVoucher = this.db
      .prepare('SELECT * FROM gift_vouchers WHERE id = ?')
      .get(Number(voucher.id)) as Record<string, unknown>;

    return {
      receivable: updatedRec,
      voucher: updatedVoucher,
      redeemed_cents: payAmount,
    };
  }

  requestRefund(
    ctx: RequestContext,
    bookingId: number,
    input: { amount_cents: number; refund_mode?: 'reembolso' | 'credito'; reason: string },
  ): Record<string, unknown> {
    assertRole(ctx.user, [
      Roles.ADMIN,
      Roles.GERENTE,
      Roles.CONSULTOR,
      Roles.FINANCEIRO,
      Roles.OPERACIONAL,
    ]);
    const amountCents = assertPositiveInt(input.amount_cents, 'amount_cents');
    const refundMode = input.refund_mode ?? 'reembolso';
    if (refundMode !== 'reembolso' && refundMode !== 'credito') {
      throw new ValidationError("refund_mode deve ser 'reembolso' ou 'credito'");
    }
    const reason = assertNonEmpty(input.reason, 'reason');

    const createdId = runInImmediateTransaction(this.db, () => {
      const booking = this.bookings.getBookingById(bookingId);
      if (Number(booking.total_paid_cents) <= 0) {
        throw new ConflictError('Reserva não possui pagamentos recebidos para solicitar reembolso');
      }
      const remainingRefundable = Math.max(0, this.refundableBalance(booking) - this.pendingRefunds(bookingId));
      if (amountCents > remainingRefundable) {
        throw new ValidationError(
          `Valor solicitado (${formatBrl(amountCents)}) excede saldo reembolsável (${formatBrl(remainingRefundable)})`,
        );
      }
      const now = nowIso();
      const res = this.db
        .prepare(
          `INSERT INTO refund_requests
           (booking_id, customer_id, requested_by, amount_cents, refund_mode, reason, status, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, 'solicitado', ?, ?)`,
        )
        .run(bookingId, Number(booking.customer_id), ctx.user.id, amountCents, refundMode, reason, now, now);
      const id = Number(res.lastInsertRowid);
      recordAudit(this.db, {
        actorId: ctx.user.id,
        action: 'REFUND_REQUEST_CREATE',
        entityType: 'refund_request',
        entityId: id,
        after: { booking_id: bookingId, amount_cents: amountCents, refund_mode: refundMode, reason },
      });
      return id;
    });

    const created = this.getRefundRequestById(createdId);
    this.webhooks.triggerEvent('refund.requested', {
      refund_id: createdId,
      booking_id: bookingId,
      booking_code: created.booking_code,
      amount_cents: amountCents,
      refund_mode: refundMode,
    });
    return created;
  }

  private getRefundRequestById(refundId: number): Record<string, unknown> {
    const row = this.db
      .prepare(
        `SELECT rr.*, b.code AS booking_code, b.title AS booking_title, c.name AS customer_name,
                u_req.name AS requested_by_name, u_app.name AS approved_by_name
         FROM refund_requests rr
         JOIN bookings b ON b.id = rr.booking_id
         JOIN customers c ON c.id = rr.customer_id
         JOIN users u_req ON u_req.id = rr.requested_by
         LEFT JOIN users u_app ON u_app.id = rr.approved_by
         WHERE rr.id = ?`,
      )
      .get(refundId) as Record<string, unknown> | undefined;
    if (!row) throw new NotFoundError('Solicitação de reembolso', refundId);
    return row;
  }

  listRefundRequests(filter?: {
    status?: string;
    booking_id?: number;
    customer_id?: number;
  }): Record<string, unknown>[] {
    const clauses: string[] = [];
    const params: Array<string | number> = [];
    if (filter?.status) {
      clauses.push('rr.status = ?');
      params.push(filter.status);
    }
    if (filter?.booking_id !== undefined) {
      clauses.push('rr.booking_id = ?');
      params.push(filter.booking_id);
    }
    if (filter?.customer_id !== undefined) {
      clauses.push('rr.customer_id = ?');
      params.push(filter.customer_id);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    return this.db
      .prepare(
        `SELECT rr.*, b.code AS booking_code, b.title AS booking_title, c.name AS customer_name,
                u_req.name AS requested_by_name, u_app.name AS approved_by_name
         FROM refund_requests rr
         JOIN bookings b ON b.id = rr.booking_id
         JOIN customers c ON c.id = rr.customer_id
         JOIN users u_req ON u_req.id = rr.requested_by
         LEFT JOIN users u_app ON u_app.id = rr.approved_by
         ${where}
         ORDER BY rr.id DESC`,
      )
      .all(...params) as Record<string, unknown>[];
  }

  updateRefundRequest(
    ctx: RequestContext,
    refundId: number,
    input: {
      status: 'em_analise' | 'aprovado' | 'processado' | 'rejeitado';
      resolution_notes?: string;
    },
  ): Record<string, unknown> {
    assertRole(ctx.user, [Roles.ADMIN, Roles.GERENTE, Roles.FINANCEIRO]);
    const current = this.getRefundRequestById(refundId);
    const prevStatus = String(current.status);
    const nextStatus = input.status;

    const allowedTransitions: Record<string, string[]> = {
      solicitado: ['em_analise', 'aprovado', 'processado', 'rejeitado'],
      em_analise: ['aprovado', 'processado', 'rejeitado'],
      aprovado: ['processado', 'rejeitado'],
      processado: [],
      rejeitado: [],
    };
    const allowed = allowedTransitions[prevStatus] ?? [];
    if (!allowed.includes(nextStatus)) {
      throw new ConflictError(
        `Transição de reembolso inválida: '${prevStatus}' -> '${nextStatus}'`,
      );
    }

    const notes = input.resolution_notes?.trim() || (current.resolution_notes as string | null) || null;
    const now = nowIso();
    const approvedBy =
      nextStatus === 'aprovado' || nextStatus === 'processado' || nextStatus === 'rejeitado'
        ? ctx.user.id
        : ((current.approved_by as number | null) ?? null);
    const processedAt = nextStatus === 'processado' ? now : null;

    runInImmediateTransaction(this.db, () => {
      const updated = this.db
        .prepare(
          `UPDATE refund_requests
           SET status = ?, approved_by = ?, resolution_notes = ?, processed_at = COALESCE(?, processed_at), updated_at = ?
           WHERE id = ? AND status = ?`,
        )
        .run(nextStatus, approvedBy, notes, processedAt, now, refundId, prevStatus);
      if (!updated.changes) throw new ConflictError('A solicitação de reembolso já mudou de status.');

      if (nextStatus === 'processado') {
        const amount = Number(current.amount_cents);
        const booking = this.bookings.getBookingById(Number(current.booking_id));
        if (amount > this.refundableBalance(booking)) {
          throw new ConflictError('O saldo da reserva não cobre este reembolso.');
        }
        if (current.refund_mode === 'credito') {
          this.db
            .prepare('UPDATE customers SET wallet_credit_cents = wallet_credit_cents + ? WHERE id = ?')
            .run(amount, Number(current.customer_id));
          this.db
            .prepare(
              'UPDATE bookings SET credit_issued_cents = credit_issued_cents + ?, updated_at = ? WHERE id = ?',
            )
            .run(amount, now, Number(current.booking_id));
        } else {
          this.db
            .prepare(
              'UPDATE bookings SET refund_amount_cents = refund_amount_cents + ?, updated_at = ? WHERE id = ?',
            )
            .run(amount, now, Number(current.booking_id));
        }
        this.bookings.refreshOpenCommission(Number(current.booking_id));
      }

      recordAudit(this.db, {
        actorId: ctx.user.id,
        action: 'REFUND_REQUEST_UPDATE',
        entityType: 'refund_request',
        entityId: refundId,
        before: { status: prevStatus },
        after: { status: nextStatus, refund_mode: current.refund_mode, resolution_notes: notes },
      });
    });

    const updated = this.getRefundRequestById(refundId);
    this.webhooks.triggerEvent('refund.updated', {
      refund_id: refundId,
      booking_id: Number(updated.booking_id),
      booking_code: updated.booking_code,
      status: nextStatus,
      amount_cents: Number(updated.amount_cents),
      refund_mode: updated.refund_mode,
    });
    return updated;
  }

  getRefundAnalytics(): Record<string, unknown> {
    const totals = this.db
      .prepare(
        `SELECT
           COUNT(*) AS total_requests,
           COALESCE(SUM(CASE WHEN status IN ('solicitado', 'em_analise') THEN 1 ELSE 0 END), 0) AS pending_count,
           COALESCE(SUM(CASE WHEN status = 'aprovado' THEN 1 ELSE 0 END), 0) AS approved_count,
           COALESCE(SUM(CASE WHEN status = 'processado' THEN 1 ELSE 0 END), 0) AS processed_count,
           COALESCE(SUM(CASE WHEN status = 'rejeitado' THEN 1 ELSE 0 END), 0) AS rejected_count,
           COALESCE(SUM(amount_cents), 0) AS total_requested_cents,
           COALESCE(SUM(CASE WHEN status = 'processado' THEN amount_cents ELSE 0 END), 0) AS total_processed_cents,
           COALESCE(SUM(CASE WHEN status = 'processado' AND refund_mode = 'credito' THEN amount_cents ELSE 0 END), 0) AS total_wallet_credit_cents,
           COALESCE(SUM(CASE WHEN status = 'processado' AND refund_mode = 'reembolso' THEN amount_cents ELSE 0 END), 0) AS total_cash_refund_cents
         FROM refund_requests`,
      )
      .get() as Record<string, unknown>;

    const byStatus = this.db
      .prepare(
        `SELECT status, COUNT(*) AS count, COALESCE(SUM(amount_cents), 0) AS amount_cents
         FROM refund_requests
         GROUP BY status
         ORDER BY count DESC`,
      )
      .all() as Record<string, unknown>[];

    const byMode = this.db
      .prepare(
        `SELECT refund_mode, COUNT(*) AS count, COALESCE(SUM(amount_cents), 0) AS amount_cents
         FROM refund_requests
         GROUP BY refund_mode
         ORDER BY count DESC`,
      )
      .all() as Record<string, unknown>[];

    const topReasons = this.db
      .prepare(
        `SELECT reason, COUNT(*) AS count, COALESCE(SUM(amount_cents), 0) AS amount_cents
         FROM refund_requests
         GROUP BY reason
         ORDER BY count DESC, amount_cents DESC
         LIMIT 10`,
      )
      .all() as Record<string, unknown>[];

    return {
      totals,
      by_status: byStatus,
      by_mode: byMode,
      top_reasons: topReasons,
    };
  }
}
