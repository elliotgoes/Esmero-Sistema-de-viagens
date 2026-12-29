import type { DatabaseSync } from 'node:sqlite';
import { getAgencyBranding } from '../agency.ts';
import { recordAudit } from '../audit.ts';
import {
  ConflictError,
  NotFoundError,
  PolicyViolationError,
  ValidationError,
} from '../errors.ts';
import { refreshPromoUsage, runInImmediateTransaction, runInTransaction } from '../database.ts';
import { formatBrl, pctOfCents, splitCents } from '../money.ts';
import { assertRole } from '../security.ts';
import {
  createOrReuseShareLink,
  getActiveShareLink,
  resolveShareLink,
  type ShareLinkRecord,
} from '../share_links.ts';
import type { RequestContext, ServiceType } from '../types.ts';
import { QuoteStatuses, Roles, ServiceTypes } from '../types.ts';
import {
  addDaysIso,
  assertIsoDate,
  assertNonEmpty,
  assertNonNegativeInt,
  assertNumberInRange,
  assertPositiveInt,
  diffDaysIso,
  nowIso,
  todayIso,
} from '../validators.ts';
import { CatalogService } from './catalog.service.ts';
import { nextBookingCode } from './bookings.service.ts';
import { CrmService } from './crm.service.ts';
import { WebhooksService } from './webhooks.service.ts';

const VALID_SERVICES = new Set<string>(Object.values(ServiceTypes));

export interface CreateQuoteInput {
  customer_id: number;
  package_id?: number;
  cost_center_code?: string;
  title: string;
  destination: string;
  country?: string;
  is_international?: boolean;
  departure_date: string;
  return_date: string;
  travelers_count?: number;
  valid_until?: string;
  notes?: string;
}

export interface AddQuoteItemInput {
  product_id?: number;
  supplier_id: number;
  service_type: ServiceType;
  description: string;
  quantity?: number;
  currency_code?: string;
  unit_cost_orig_cents: number;
  markup_pct?: number;
  fixed_fee_cents?: number;
  discount_cents?: number;
}

export interface ItineraryDayInput {
  day_number: number;
  day_date?: string;
  title: string;
  description: string;
  location?: string;
  notes?: string;
}

export class QuotesService {
  private readonly db: DatabaseSync;
  private readonly crm: CrmService;
  private readonly catalog: CatalogService;
  private readonly webhooks: WebhooksService;

  constructor(db: DatabaseSync, webhooks?: WebhooksService) {
    this.db = db;
    this.crm = new CrmService(db);
    this.catalog = new CatalogService(db);
    this.webhooks = webhooks ?? new WebhooksService(db);
  }

  private generateQuoteCode(): string {
    const row = this.db.prepare('SELECT COALESCE(MAX(id), 0) AS max_id FROM quotes').get() as {
      max_id: number;
    };
    return `COT-${todayIso().slice(0, 4)}-${String(row.max_id + 1).padStart(4, '0')}`;
  }

  createQuote(ctx: RequestContext, input: CreateQuoteInput): Record<string, unknown> {
    assertRole(ctx.user, [Roles.ADMIN, Roles.GERENTE, Roles.CONSULTOR]);
    this.crm.getCustomerById(input.customer_id);
    if (input.package_id !== undefined) {
      this.catalog.getPackageById(input.package_id);
    }

    const title = assertNonEmpty(input.title, 'title');
    const destination = assertNonEmpty(input.destination, 'destination');
    const departureDate = assertIsoDate(input.departure_date, 'departure_date');
    const returnDate = assertIsoDate(input.return_date, 'return_date');
    if (returnDate < departureDate) {
      throw new ValidationError('Data de retorno deve ser >= data de partida');
    }

    const travelersCount =
      input.travelers_count !== undefined
        ? assertPositiveInt(input.travelers_count, 'travelers_count')
        : 1;
    const validUntil = input.valid_until
      ? assertIsoDate(input.valid_until, 'valid_until')
      : addDaysIso(todayIso(), 7);

    if (input.cost_center_code) {
      const policy = this.db
        .prepare(
          'SELECT id FROM corporate_policies WHERE customer_id = ? AND cost_center_code = ? AND active = 1',
        )
        .get(input.customer_id, input.cost_center_code.trim());
      if (!policy) {
        throw new NotFoundError('Política/Centro de Custo corporativo', input.cost_center_code);
      }
    }

    const now = nowIso();
    const res = this.db
      .prepare(
        `INSERT INTO quotes
         (code, version, parent_quote_id, customer_id, consultant_id, package_id, cost_center_code, title, destination, country, is_international, departure_date, return_date, travelers_count, valid_until, status, notes, created_at, updated_at)
         VALUES (?, 1, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        this.generateQuoteCode(),
        input.customer_id,
        ctx.user.id,
        input.package_id ?? null,
        input.cost_center_code?.trim() || null,
        title,
        destination,
        input.country?.trim() || 'Brasil',
        input.is_international ? 1 : 0,
        departureDate,
        returnDate,
        travelersCount,
        validUntil,
        QuoteStatuses.RASCUNHO,
        input.notes?.trim() || null,
        now,
        now,
      );

    const created = this.getQuoteById(Number(res.lastInsertRowid));
    recordAudit(this.db, {
      actorId: ctx.user.id,
      action: 'QUOTE_CREATE',
      entityType: 'quote',
      entityId: Number(created.id),
      after: created,
    });
    return created;
  }

  getQuoteById(id: number): Record<string, unknown> {
    const quote = this.db.prepare('SELECT * FROM quotes WHERE id = ?').get(id) as
      | Record<string, unknown>
      | undefined;
    if (!quote) throw new NotFoundError('Cotação', id);

    const items = this.db
      .prepare('SELECT * FROM quote_items WHERE quote_id = ? ORDER BY id ASC')
      .all(id) as Record<string, unknown>[];
    const itinerary = this.db
      .prepare('SELECT * FROM itinerary_days WHERE quote_id = ? ORDER BY day_number ASC')
      .all(id) as Record<string, unknown>[];
    const clientFeedback = this.db
      .prepare(
        `SELECT id, action, client_name, comment, created_at
         FROM quote_client_feedback
         WHERE quote_id = ?
         ORDER BY id DESC`,
      )
      .all(id) as Record<string, unknown>[];
    const activeShareLink = getActiveShareLink(this.db, 'quote', id);

    return {
      ...quote,
      items,
      itinerary,
      manual_discount_pct: this.manualDiscountPct({ ...quote, items }),
      client_feedback: clientFeedback,
      active_share_link: activeShareLink,
    };
  }

  listQuotes(filter?: { status?: string; customer_id?: number }): Record<string, unknown>[] {
    const clauses: string[] = [];
    const params: Array<string | number> = [];
    if (filter?.status) {
      clauses.push('status = ?');
      params.push(filter.status);
    }
    if (filter?.customer_id !== undefined) {
      clauses.push('customer_id = ?');
      params.push(filter.customer_id);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    return this.db
      .prepare(`SELECT * FROM quotes ${where} ORDER BY id DESC`)
      .all(...params) as Record<string, unknown>[];
  }

  private assertQuoteEditable(quote: Record<string, unknown>): void {
    const status = String(quote.status);
    if (status !== QuoteStatuses.RASCUNHO && status !== QuoteStatuses.AGUARDANDO_APROVACAO) {
      throw new ConflictError(`Cotação no status '${status}' não pode ser editada; crie uma nova revisão`);
    }
  }

  private resetPendingApprovalIfEdited(quote: Record<string, unknown>): void {
    if (quote.status === QuoteStatuses.AGUARDANDO_APROVACAO) {
      this.db
        .prepare('UPDATE quotes SET status = ?, discount_approved_by = NULL, updated_at = ? WHERE id = ?')
        .run(QuoteStatuses.RASCUNHO, nowIso(), Number(quote.id));
    }
  }

  private computePackageTierDiscountCents(
    quote: Record<string, unknown>,
    grossBeforeQuoteDiscount: number,
  ): number {
    if (!quote.package_id || grossBeforeQuoteDiscount <= 0) return 0;
    const pkg = this.db
      .prepare('SELECT discount_tiers_json FROM package_templates WHERE id = ?')
      .get(Number(quote.package_id)) as { discount_tiers_json?: string | null } | undefined;
    if (!pkg?.discount_tiers_json) return 0;
    try {
      const tiers = JSON.parse(pkg.discount_tiers_json) as Array<{
        min_pax: number;
        discount_pct: number;
      }>;
      if (!Array.isArray(tiers)) return 0;
      const paxCount = Number(quote.travelers_count ?? 1);
      let bestPct = 0;
      for (const tier of tiers) {
        if (paxCount >= Number(tier.min_pax) && Number(tier.discount_pct) > bestPct) {
          bestPct = Number(tier.discount_pct);
        }
      }
      return pctOfCents(grossBeforeQuoteDiscount, bestPct);
    } catch {
      return 0;
    }
  }

  /** Valor do cupom sobre o subtotal atual; abaixo do pedido mínimo ele fica anexado, mas vale zero. */
  private computePromoDiscountCents(quote: Record<string, unknown>, grossBeforeQuoteDiscount: number): number {
    if (!quote.promo_code) return 0;
    const promo = this.db
      .prepare('SELECT discount_type, discount_value, min_total_cents FROM promo_codes WHERE code = ?')
      .get(String(quote.promo_code));
    if (!promo || grossBeforeQuoteDiscount < Number(promo.min_total_cents)) return 0;
    const value = Number(promo.discount_value);
    return Math.min(
      grossBeforeQuoteDiscount,
      promo.discount_type === 'percent' ? pctOfCents(grossBeforeQuoteDiscount, value) : value,
    );
  }

  /** Percentual concedido pelo consultor (desconto de item e extra); faixa do pacote e cupom não contam na alçada. */
  private manualDiscountPct(quote: Record<string, unknown>): number {
    const grossCatalog = Number(quote.subtotal_sell_cents);
    if (grossCatalog <= 0) return 0;
    const given = (quote.items as Record<string, unknown>[]).reduce(
      (sum, it) => sum + Number(it.discount_cents),
      Number(quote.manual_discount_cents),
    );
    return Math.min(100, Number(((given / grossCatalog) * 100).toFixed(2)));
  }

  /** Um rascunho pode ser compartilhado sem passar pelo envio, então a alçada é conferida também no aceite. */
  private exceedsConsultantLimit(quote: Record<string, unknown>): boolean {
    const consultant = this.db
      .prepare('SELECT max_discount_pct FROM users WHERE id = ?')
      .get(Number(quote.consultant_id));
    return this.manualDiscountPct(quote) > Number(consultant?.max_discount_pct ?? 0);
  }

  private getPromoCode(code: string): Record<string, unknown> | undefined {
    return this.db.prepare('SELECT * FROM promo_codes WHERE code = ?').get(code);
  }

  /** Motivo que impede o cupom de entrar em uma cotação hoje, ou null se ele está disponível. */
  private promoBlockReason(promo: Record<string, unknown>): string | null {
    const label = `Promo code '${String(promo.code)}'`;
    const today = todayIso();
    if (Number(promo.active) !== 1) return `${label} está inativo`;
    if (promo.valid_from && today < String(promo.valid_from)) return `${label} ainda não está vigente`;
    if (promo.valid_until && today > String(promo.valid_until)) {
      return `${label} expirado em ${String(promo.valid_until)}`;
    }
    if (promo.max_uses !== null && Number(promo.used_count) >= Number(promo.max_uses)) {
      return `${label} atingiu o limite máximo de utilizações`;
    }
    return null;
  }

  /** O cupom de uma proposta em aberto segue na revisão; o de uma encerrada só volta se ainda puder ser usado. */
  private promoForRevision(quote: Record<string, unknown>): string | null {
    const promo = quote.promo_code ? this.getPromoCode(String(quote.promo_code)) : undefined;
    if (!promo) return null;
    const closed = quote.status === QuoteStatuses.REJEITADA || quote.status === QuoteStatuses.EXPIRADA;
    return closed && this.promoBlockReason(promo) ? null : String(promo.code);
  }

  /** Refaz o total a partir dos itens: faixa do pacote e cupom são recalculados e somados ao desconto extra guardado. */
  private recalculateQuoteTotals(quoteId: number): void {
    const items = this.db
      .prepare('SELECT * FROM quote_items WHERE quote_id = ?')
      .all(quoteId) as Record<string, unknown>[];

    const quote = this.db.prepare('SELECT * FROM quotes WHERE id = ?').get(quoteId) as Record<
      string,
      unknown
    >;

    let subtotalCost = 0;
    let grossBeforeQuoteDiscount = 0;
    let itemDiscountSum = 0;

    for (const item of items) {
      subtotalCost += Number(item.cost_brl_cents);
      grossBeforeQuoteDiscount += Number(item.sell_brl_cents);
      itemDiscountSum += Number(item.discount_cents);
    }

    const promoDiscount = this.computePromoDiscountCents(quote, grossBeforeQuoteDiscount);
    const quoteDiscount = Math.min(
      grossBeforeQuoteDiscount,
      this.computePackageTierDiscountCents(quote, grossBeforeQuoteDiscount) +
        promoDiscount +
        Number(quote.manual_discount_cents),
    );

    const grossCatalogValue = grossBeforeQuoteDiscount + itemDiscountSum;
    const totalSell = grossBeforeQuoteDiscount - quoteDiscount;
    const totalDiscount = itemDiscountSum + quoteDiscount;
    const discountPct =
      grossCatalogValue > 0 ? Number(((totalDiscount / grossCatalogValue) * 100).toFixed(2)) : 0;
    const estimatedMargin = totalSell - subtotalCost;

    this.db
      .prepare(
        `UPDATE quotes
         SET subtotal_cost_cents = ?, subtotal_sell_cents = ?, discount_cents = ?, discount_pct = ?, promo_discount_cents = ?, total_sell_cents = ?, estimated_margin_cents = ?, updated_at = ?
         WHERE id = ?`,
      )
      .run(
        subtotalCost,
        grossCatalogValue,
        totalDiscount,
        discountPct,
        promoDiscount,
        totalSell,
        estimatedMargin,
        nowIso(),
        quoteId,
      );
  }

  createQuoteSupplier(
    ctx: RequestContext,
    quoteId: number,
    input: { name: string; category: ServiceType },
  ): Record<string, unknown> {
    assertRole(ctx.user, [Roles.ADMIN, Roles.GERENTE, Roles.CONSULTOR]);
    this.assertQuoteEditable(this.getQuoteById(quoteId));
    return this.catalog.createBasicSupplier(ctx, input);
  }

  addQuoteItem(ctx: RequestContext, quoteId: number, input: AddQuoteItemInput): Record<string, unknown> {
    assertRole(ctx.user, [Roles.ADMIN, Roles.GERENTE, Roles.CONSULTOR]);
    const quote = this.getQuoteById(quoteId);
    this.assertQuoteEditable(quote);
    this.catalog.getSupplierById(input.supplier_id);
    if (input.product_id !== undefined) {
      this.catalog.getProductById(input.product_id);
    }
    if (!VALID_SERVICES.has(input.service_type)) {
      throw new ValidationError(`Tipo de serviço inválido: ${input.service_type}`);
    }

    const description = assertNonEmpty(input.description, 'description');
    const quantity = input.quantity !== undefined ? assertPositiveInt(input.quantity, 'quantity') : 1;
    const unitCostOrig = assertNonNegativeInt(input.unit_cost_orig_cents, 'unit_cost_orig_cents');
    const currency = (input.currency_code ?? 'BRL').trim().toUpperCase();
    const markupPct =
      input.markup_pct !== undefined
        ? assertNumberInRange(input.markup_pct, 0, 500, 'markup_pct')
        : 12;
    const fixedFee =
      input.fixed_fee_cents !== undefined
        ? assertNonNegativeInt(input.fixed_fee_cents, 'fixed_fee_cents')
        : 0;
    const itemDiscount =
      input.discount_cents !== undefined
        ? assertNonNegativeInt(input.discount_cents, 'discount_cents')
        : 0;

    const totalOrigCents = unitCostOrig * quantity;
    const fxConv = this.catalog.convertToBrl(currency, totalOrigCents);
    const costBrl = fxConv.total_brl_cents;
    const grossSell = costBrl + pctOfCents(costBrl, markupPct) + fixedFee;
    if (itemDiscount > grossSell) {
      throw new ValidationError('Desconto do item não pode superar o preço bruto do item');
    }
    const sellBrl = grossSell - itemDiscount;
    const marginBrl = sellBrl - costBrl;

    runInTransaction(this.db, () => {
      this.db
        .prepare(
          `INSERT INTO quote_items
           (quote_id, product_id, supplier_id, service_type, description, quantity, currency_code, unit_cost_orig_cents, fx_rate_used, iof_pct, cost_brl_cents, markup_pct, fixed_fee_cents, discount_cents, sell_brl_cents, margin_brl_cents)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          quoteId,
          input.product_id ?? null,
          input.supplier_id,
          input.service_type,
          description,
          quantity,
          currency,
          unitCostOrig,
          fxConv.effective_rate,
          fxConv.iof_pct,
          costBrl,
          markupPct,
          fixedFee,
          itemDiscount,
          sellBrl,
          marginBrl,
        );
      this.resetPendingApprovalIfEdited(quote);
      this.recalculateQuoteTotals(quoteId);
    });

    return this.getQuoteById(quoteId);
  }

  removeQuoteItem(ctx: RequestContext, quoteId: number, itemId: number): Record<string, unknown> {
    assertRole(ctx.user, [Roles.ADMIN, Roles.GERENTE, Roles.CONSULTOR]);
    const quote = this.getQuoteById(quoteId);
    this.assertQuoteEditable(quote);

    runInTransaction(this.db, () => {
      const res = this.db
        .prepare('DELETE FROM quote_items WHERE id = ? AND quote_id = ?')
        .run(itemId, quoteId);
      if (res.changes === 0) {
        throw new NotFoundError('Item da cotação', itemId);
      }
      this.resetPendingApprovalIfEdited(quote);
      this.recalculateQuoteTotals(quoteId);
    });
    return this.getQuoteById(quoteId);
  }

  setItineraryDays(
    ctx: RequestContext,
    quoteId: number,
    days: ItineraryDayInput[],
  ): Record<string, unknown> {
    assertRole(ctx.user, [Roles.ADMIN, Roles.GERENTE, Roles.CONSULTOR, Roles.OPERACIONAL]);
    const quote = this.getQuoteById(quoteId);
    if (!Array.isArray(days) || days.length === 0) {
      throw new ValidationError('Roteiro precisa ter ao menos 1 dia');
    }

    runInTransaction(this.db, () => {
      this.db.prepare('DELETE FROM itinerary_days WHERE quote_id = ?').run(quoteId);
      const insertStmt = this.db.prepare(
        `INSERT INTO itinerary_days (quote_id, booking_id, day_number, day_date, title, description, location, notes)
         VALUES (?, NULL, ?, ?, ?, ?, ?, ?)`,
      );
      const seenDays = new Set<number>();
      for (const day of days) {
        const num = assertPositiveInt(day.day_number, 'day_number');
        if (seenDays.has(num)) {
          throw new ValidationError(`Dia duplicado no roteiro: ${num}`);
        }
        seenDays.add(num);
        const title = assertNonEmpty(day.title, 'title');
        const desc = assertNonEmpty(day.description, 'description');
        const dayDate = day.day_date
          ? assertIsoDate(day.day_date, 'day_date')
          : addDaysIso(String(quote.departure_date), num - 1);
        insertStmt.run(
          quoteId,
          num,
          dayDate,
          title,
          desc,
          day.location?.trim() || null,
          day.notes?.trim() || null,
        );
      }
    });

    return this.getQuoteById(quoteId);
  }

  submitQuote(
    ctx: RequestContext,
    quoteId: number,
    extraDiscountCents?: number,
  ): Record<string, unknown> {
    assertRole(ctx.user, [Roles.ADMIN, Roles.GERENTE, Roles.CONSULTOR]);
    const quote = this.getQuoteById(quoteId);
    this.assertQuoteEditable(quote);
    const items = quote.items as Record<string, unknown>[];
    if (items.length === 0) {
      throw new ValidationError('Cotação não pode ser enviada sem itens');
    }
    const extra =
      extraDiscountCents !== undefined
        ? assertNonNegativeInt(extraDiscountCents, 'extra_discount_cents')
        : undefined;

    if (extra !== undefined) {
      this.db.prepare('UPDATE quotes SET manual_discount_cents = ? WHERE id = ?').run(extra, quoteId);
    }
    this.recalculateQuoteTotals(quoteId);
    const updated = this.getQuoteById(quoteId);

    const needsApproval =
      this.manualDiscountPct(updated) > ctx.user.max_discount_pct && updated.discount_approved_by === null;
    const nextStatus = needsApproval
      ? QuoteStatuses.AGUARDANDO_APROVACAO
      : QuoteStatuses.ENVIADA;

    this.db
      .prepare('UPDATE quotes SET status = ?, updated_at = ? WHERE id = ?')
      .run(nextStatus, nowIso(), quoteId);

    const finalQuote = this.getQuoteById(quoteId);
    recordAudit(this.db, {
      actorId: ctx.user.id,
      action: needsApproval ? 'QUOTE_PENDING_DISCOUNT_APPROVAL' : 'QUOTE_SUBMIT',
      entityType: 'quote',
      entityId: quoteId,
      after: { status: nextStatus, discount_pct: Number(finalQuote.discount_pct) },
    });
    return finalQuote;
  }

  approveQuoteDiscount(ctx: RequestContext, quoteId: number): Record<string, unknown> {
    assertRole(ctx.user, [Roles.ADMIN, Roles.GERENTE]);
    const quote = this.getQuoteById(quoteId);
    if (quote.status !== QuoteStatuses.AGUARDANDO_APROVACAO) {
      throw new ConflictError(`Cotação ${quoteId} não está aguardando aprovação de desconto`);
    }

    this.db
      .prepare('UPDATE quotes SET status = ?, discount_approved_by = ?, updated_at = ? WHERE id = ?')
      .run(QuoteStatuses.ENVIADA, ctx.user.id, nowIso(), quoteId);

    recordAudit(this.db, {
      actorId: ctx.user.id,
      action: 'QUOTE_DISCOUNT_APPROVED',
      entityType: 'quote',
      entityId: quoteId,
      after: { approved_by: ctx.user.id, discount_pct: quote.discount_pct },
    });
    return this.getQuoteById(quoteId);
  }

  approveQuoteByClient(ctx: RequestContext, quoteId: number): Record<string, unknown> {
    assertRole(ctx.user, [Roles.ADMIN, Roles.GERENTE, Roles.CONSULTOR]);
    const quote = this.getQuoteById(quoteId);
    if (quote.status !== QuoteStatuses.ENVIADA) {
      throw new ConflictError(
        `Somente cotações no status 'enviada' podem ser aprovadas (atual: '${quote.status}')`,
      );
    }

    this.db
      .prepare('UPDATE quotes SET status = ?, updated_at = ? WHERE id = ?')
      .run(QuoteStatuses.APROVADA, nowIso(), quoteId);

    recordAudit(this.db, {
      actorId: ctx.user.id,
      action: 'QUOTE_CLIENT_APPROVED',
      entityType: 'quote',
      entityId: quoteId,
    });
    return this.getQuoteById(quoteId);
  }

  rejectQuote(ctx: RequestContext, quoteId: number, reason: string): Record<string, unknown> {
    assertRole(ctx.user, [Roles.ADMIN, Roles.GERENTE, Roles.CONSULTOR]);
    const quote = this.getQuoteById(quoteId);
    if (
      quote.status !== QuoteStatuses.ENVIADA &&
      quote.status !== QuoteStatuses.AGUARDANDO_APROVACAO
    ) {
      throw new ConflictError(`Cotação '${quote.status}' não pode ser rejeitada`);
    }
    const cleanReason = assertNonEmpty(reason, 'reason');
    this.db
      .prepare('UPDATE quotes SET status = ?, rejection_reason = ?, updated_at = ? WHERE id = ?')
      .run(QuoteStatuses.REJEITADA, cleanReason, nowIso(), quoteId);
    if (quote.promo_code) refreshPromoUsage(this.db, String(quote.promo_code));

    recordAudit(this.db, {
      actorId: ctx.user.id,
      action: 'QUOTE_REJECTED',
      entityType: 'quote',
      entityId: quoteId,
      after: { reason: cleanReason },
    });
    return this.getQuoteById(quoteId);
  }

  reviseQuote(ctx: RequestContext, quoteId: number): Record<string, unknown> {
    assertRole(ctx.user, [Roles.ADMIN, Roles.GERENTE, Roles.CONSULTOR]);
    const oldQuote = this.getQuoteById(quoteId);
    if (oldQuote.status === QuoteStatuses.CONVERTIDA || oldQuote.status === QuoteStatuses.SUBSTITUIDA) {
      throw new ConflictError(`Cotação '${oldQuote.status}' não pode gerar revisão`);
    }
    const today = todayIso();
    const validUntil = String(oldQuote.valid_until) < today ? addDaysIso(today, 7) : String(oldQuote.valid_until);
    const promoCode = this.promoForRevision(oldQuote);

    const newId = runInTransaction(this.db, () => {
      const now = nowIso();
      const nextVersion = Number(oldQuote.version) + 1;
      const newCode = `${String(oldQuote.code).replace(/-v\d+$/, '')}-v${nextVersion}`;

      this.db
        .prepare('UPDATE quotes SET status = ?, updated_at = ? WHERE id = ?')
        .run(QuoteStatuses.SUBSTITUIDA, now, quoteId);

      const res = this.db
        .prepare(
          `INSERT INTO quotes
           (code, version, parent_quote_id, customer_id, consultant_id, package_id, cost_center_code, title, destination, country, is_international, departure_date, return_date, travelers_count, valid_until, status, promo_code, notes, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          newCode,
          nextVersion,
          quoteId,
          Number(oldQuote.customer_id),
          ctx.user.id,
          (oldQuote.package_id as number | null) ?? null,
          (oldQuote.cost_center_code as string | null) ?? null,
          String(oldQuote.title),
          String(oldQuote.destination),
          String(oldQuote.country),
          Number(oldQuote.is_international),
          String(oldQuote.departure_date),
          String(oldQuote.return_date),
          Number(oldQuote.travelers_count),
          validUntil,
          QuoteStatuses.RASCUNHO,
          promoCode,
          (oldQuote.notes as string | null) ?? null,
          now,
          now,
        );

      const createdId = Number(res.lastInsertRowid);
      const items = oldQuote.items as Record<string, unknown>[];
      const copyItem = this.db.prepare(
        `INSERT INTO quote_items
         (quote_id, product_id, supplier_id, service_type, description, quantity, currency_code, unit_cost_orig_cents, fx_rate_used, iof_pct, cost_brl_cents, markup_pct, fixed_fee_cents, discount_cents, sell_brl_cents, margin_brl_cents)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      for (const it of items) {
        copyItem.run(
          createdId,
          (it.product_id as number | null) ?? null,
          Number(it.supplier_id),
          String(it.service_type),
          String(it.description),
          Number(it.quantity),
          String(it.currency_code),
          Number(it.unit_cost_orig_cents),
          Number(it.fx_rate_used),
          Number(it.iof_pct),
          Number(it.cost_brl_cents),
          Number(it.markup_pct),
          Number(it.fixed_fee_cents),
          Number(it.discount_cents),
          Number(it.sell_brl_cents),
          Number(it.margin_brl_cents),
        );
      }

      const itinerary = oldQuote.itinerary as Record<string, unknown>[];
      const copyDay = this.db.prepare(
        `INSERT INTO itinerary_days (quote_id, booking_id, day_number, day_date, title, description, location, notes)
         VALUES (?, NULL, ?, ?, ?, ?, ?, ?)`,
      );
      for (const day of itinerary) {
        copyDay.run(
          createdId,
          Number(day.day_number),
          (day.day_date as string | null) ?? null,
          String(day.title),
          String(day.description),
          (day.location as string | null) ?? null,
          (day.notes as string | null) ?? null,
        );
      }

      this.recalculateQuoteTotals(createdId);
      if (oldQuote.promo_code) refreshPromoUsage(this.db, String(oldQuote.promo_code));
      return createdId;
    });

    recordAudit(this.db, {
      actorId: ctx.user.id,
      action: 'QUOTE_REVISE',
      entityType: 'quote',
      entityId: newId,
      before: { parent_quote_id: quoteId, version: oldQuote.version },
    });
    return this.getQuoteById(newId);
  }

  expireOverdueQuotes(ctx: RequestContext, asOfDate = todayIso()): { expired_ids: number[]; count: number } {
    assertRole(ctx.user, [Roles.ADMIN, Roles.GERENTE, Roles.CONSULTOR, Roles.OPERACIONAL]);
    const refDate = assertIsoDate(asOfDate, 'as_of_date');

    const rows = this.db
      .prepare(
        `SELECT id FROM quotes
         WHERE status IN ('rascunho', 'aguardando_aprovacao', 'enviada')
           AND valid_until < ?`,
      )
      .all(refDate) as { id: number }[];

    const ids = rows.map((r) => r.id);
    if (ids.length > 0) {
      const now = nowIso();
      runInTransaction(this.db, () => {
        const stmt = this.db.prepare('UPDATE quotes SET status = ?, updated_at = ? WHERE id = ?');
        for (const id of ids) {
          stmt.run(QuoteStatuses.EXPIRADA, now, id);
        }
        refreshPromoUsage(this.db);
        recordAudit(this.db, {
          actorId: ctx.user.id,
          action: 'QUOTES_EXPIRE_SWEEP',
          entityType: 'quote',
          entityId: ids.join(','),
          after: { as_of_date: refDate, expired_count: ids.length },
        });
      });
    }
    return { expired_ids: ids, count: ids.length };
  }

  convertToBooking(
    ctx: RequestContext,
    quoteId: number,
    options: { as_of_date?: string; override_corporate_policy?: boolean } = {},
  ): Record<string, unknown> {
    assertRole(ctx.user, [Roles.ADMIN, Roles.GERENTE, Roles.CONSULTOR]);
    const asOf = options.as_of_date ? assertIsoDate(options.as_of_date, 'as_of_date') : todayIso();
    const quote = this.getQuoteById(quoteId);

    if (quote.status !== QuoteStatuses.APROVADA) {
      throw new ConflictError(
        `Cotação deve estar 'aprovada' para converter em reserva (atual: '${quote.status}')`,
      );
    }
    if (String(quote.valid_until) < asOf) {
      throw new PolicyViolationError(
        `Cotação expirada em ${quote.valid_until}; gere nova revisão antes de converter`,
      );
    }

    const quoteItems = quote.items as Record<string, unknown>[];
    if (quoteItems.length === 0) {
      throw new ValidationError('Cotação não possui itens');
    }
    // O desconto da cotação sai de cada serviço na proporção do preço: a soma dos itens é o total da reserva.
    const listedPrices = quoteItems.map((it) => Number(it.sell_brl_cents));
    const quoteDiscount = listedPrices.reduce((sum, price) => sum + price, 0) - Number(quote.total_sell_cents);
    const discountShares = splitCents(quoteDiscount, listedPrices);
    const items = quoteItems.map((it, index) => {
      const sell = Number(it.sell_brl_cents) - (discountShares[index] ?? 0);
      return { ...it, sell_brl_cents: sell, margin_brl_cents: sell - Number(it.cost_brl_cents) } as Record<string, unknown>;
    });

    // Validação corporativa (F33)
    if (quote.cost_center_code) {
      const policy = this.db
        .prepare(
          'SELECT * FROM corporate_policies WHERE customer_id = ? AND cost_center_code = ? AND active = 1',
        )
        .get(Number(quote.customer_id), String(quote.cost_center_code)) as
        | Record<string, unknown>
        | undefined;
      if (policy) {
        const totalSell = Number(quote.total_sell_cents);
        const maxTotal = Number(policy.max_total_booking_cents);
        const canOverride =
          Boolean(options.override_corporate_policy) &&
          (ctx.user.role === Roles.ADMIN || ctx.user.role === Roles.GERENTE);

        if (totalSell > maxTotal && !canOverride) {
          throw new PolicyViolationError(
            `Valor da viagem (${formatBrl(totalSell)}) excede teto do centro de custo '${policy.cost_center_code}' (${formatBrl(maxTotal)})`,
          );
        }
        if (policy.max_flight_cents !== null && !canOverride) {
          const flightSpend = items
            .filter((it) => it.service_type === ServiceTypes.AEREO)
            .reduce((acc, it) => acc + Number(it.sell_brl_cents), 0);
          if (flightSpend > Number(policy.max_flight_cents)) {
            throw new PolicyViolationError(
              `Gasto com aéreo (${formatBrl(flightSpend)}) excede teto corporativo (${formatBrl(policy.max_flight_cents)})`,
            );
          }
        }
        if (policy.max_daily_hotel_cents !== null && !canOverride) {
          const hotelSpend = items
            .filter((it) => it.service_type === ServiceTypes.HOSPEDAGEM)
            .reduce((acc, it) => acc + Number(it.sell_brl_cents), 0);
          if (hotelSpend > 0) {
            const nights = Math.max(
              1,
              diffDaysIso(String(quote.departure_date), String(quote.return_date)),
            );
            const dailyHotel = Math.round(hotelSpend / nights);
            if (dailyHotel > Number(policy.max_daily_hotel_cents)) {
              throw new PolicyViolationError(
                `Diária média de hotel (${formatBrl(dailyHotel)} em ${nights} noites) excede teto corporativo (${formatBrl(policy.max_daily_hotel_cents)})`,
              );
            }
          }
        }
      }
    }

    const bookingId = runInImmediateTransaction(this.db, () => {
      const current = this.db.prepare('SELECT status FROM quotes WHERE id = ?').get(quoteId);
      if (current?.status !== QuoteStatuses.APROVADA) throw new ConflictError('A cotação já mudou de status.');
      const packageId = (quote.package_id as number | null) ?? null;
      const reservedSeats = packageId === null ? 0 : Number(quote.travelers_count);
      const allocation =
        packageId === null
          ? undefined
          : (this.db
              .prepare(
                `SELECT w.id FROM package_waitlist w
                 WHERE w.package_id = ? AND w.customer_id = ? AND w.seats_requested = ?
                   AND w.status = 'promovido' AND w.package_order_id IS NULL
                   AND NOT EXISTS (SELECT 1 FROM bookings b WHERE b.waitlist_entry_id = w.id)
                 ORDER BY w.id LIMIT 1`,
              )
              .get(packageId, Number(quote.customer_id), reservedSeats) as { id: number } | undefined);
      if (packageId !== null && !allocation) {
        this.catalog.reservePackageSeats(packageId, reservedSeats);
      }

      const now = nowIso();
      const bookingCode = nextBookingCode(this.db);
      const bRes = this.db
        .prepare(
          `INSERT INTO bookings
           (code, quote_id, customer_id, consultant_id, package_id, cost_center_code, title, destination, country, is_international, departure_date, return_date, status, total_cost_cents, total_sell_cents, discount_cents, total_paid_cents, created_at, updated_at, reserved_seats, waitlist_entry_id)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pendente', ?, ?, ?, 0, ?, ?, ?, ?)`,
        )
        .run(
          bookingCode,
          quoteId,
          Number(quote.customer_id),
          Number(quote.consultant_id),
          packageId,
          (quote.cost_center_code as string | null) ?? null,
          String(quote.title),
          String(quote.destination),
          String(quote.country),
          Number(quote.is_international),
          String(quote.departure_date),
          String(quote.return_date),
          Number(quote.subtotal_cost_cents),
          Number(quote.total_sell_cents),
          Number(quote.discount_cents),
          now,
          now,
          reservedSeats,
          allocation?.id ?? null,
        );

      const createdBookingId = Number(bRes.lastInsertRowid);
      const insertItem = this.db.prepare(
        `INSERT INTO booking_items
         (booking_id, supplier_id, service_type, description, quantity, currency_code, cost_brl_cents, sell_brl_cents, margin_brl_cents, status, supplier_deadline)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'solicitado', ?)`,
      );
      const insertPayable = this.db.prepare(
        `INSERT INTO payables
         (booking_id, booking_item_id, supplier_id, description, due_date, amount_cents, status)
         VALUES (?, ?, ?, ?, ?, ?, 'pendente')`,
      );

      for (const it of items) {
        const supplier = this.catalog.getSupplierById(Number(it.supplier_id));
        const termDays = Number(supplier.payment_term_days);
        const defaultDue = addDaysIso(asOf, termDays);
        const deadline =
          defaultDue > String(quote.departure_date) ? String(quote.departure_date) : defaultDue;

        const itemRes = insertItem.run(
          createdBookingId,
          Number(it.supplier_id),
          String(it.service_type),
          String(it.description),
          Number(it.quantity),
          String(it.currency_code),
          Number(it.cost_brl_cents),
          Number(it.sell_brl_cents),
          Number(it.margin_brl_cents),
          deadline,
        );
        const bookingItemId = Number(itemRes.lastInsertRowid);
        insertPayable.run(
          createdBookingId,
          bookingItemId,
          Number(it.supplier_id),
          `Repasse ${String(supplier.name)} - ${String(it.description)}`,
          deadline,
          Number(it.cost_brl_cents),
        );
      }

      // Copiar roteiro da cotação para a reserva
      const itinerary = quote.itinerary as Record<string, unknown>[];
      const copyDay = this.db.prepare(
        `INSERT INTO itinerary_days (quote_id, booking_id, day_number, day_date, title, description, location, notes)
         VALUES (NULL, ?, ?, ?, ?, ?, ?, ?)`,
      );
      for (const day of itinerary) {
        copyDay.run(
          createdBookingId,
          Number(day.day_number),
          (day.day_date as string | null) ?? null,
          String(day.title),
          String(day.description),
          (day.location as string | null) ?? null,
          (day.notes as string | null) ?? null,
        );
      }

      this.db
        .prepare('UPDATE quotes SET status = ?, updated_at = ? WHERE id = ?')
        .run(QuoteStatuses.CONVERTIDA, now, quoteId);

      recordAudit(this.db, {
        actorId: ctx.user.id,
        action: 'QUOTE_CONVERT_TO_BOOKING',
        entityType: 'booking',
        entityId: createdBookingId,
        after: { quote_id: quoteId, booking_code: bookingCode },
      });

      return createdBookingId;
    });

    const booking = this.db.prepare('SELECT * FROM bookings WHERE id = ?').get(bookingId) as Record<
      string,
      unknown
    >;
    const bookingItems = this.db
      .prepare('SELECT * FROM booking_items WHERE booking_id = ?')
      .all(bookingId) as Record<string, unknown>[];

    this.webhooks.triggerEvent('booking.created', {
      booking_id: bookingId,
      booking_code: booking.code,
      quote_id: quoteId,
      customer_id: booking.customer_id,
      destination: booking.destination,
      total_sell_cents: booking.total_sell_cents,
    });

    return { ...booking, items: bookingItems };
  }

  duplicateQuote(
    ctx: RequestContext,
    quoteId: number,
    input: {
      customer_id?: number;
      title?: string;
      departure_date?: string;
      return_date?: string;
    } = {},
  ): Record<string, unknown> {
    assertRole(ctx.user, [Roles.ADMIN, Roles.GERENTE, Roles.CONSULTOR]);
    const source = this.getQuoteById(quoteId);
    const targetCustomerId = input.customer_id ?? Number(source.customer_id);
    this.crm.getCustomerById(targetCustomerId);

    const depDate = input.departure_date
      ? assertIsoDate(input.departure_date, 'departure_date')
      : String(source.departure_date);
    const retDate = input.return_date
      ? assertIsoDate(input.return_date, 'return_date')
      : String(source.return_date);
    if (retDate < depDate) {
      throw new ValidationError('Data de retorno deve ser >= data de partida');
    }

    const title = input.title?.trim() || `${String(source.title)} (Cópia)`;
    const validUntil = addDaysIso(todayIso(), 7);
    const now = nowIso();
    const newCode = this.generateQuoteCode();

    const newId = runInTransaction(this.db, () => {
      const qRes = this.db
        .prepare(
          `INSERT INTO quotes
           (code, version, parent_quote_id, customer_id, consultant_id, package_id, cost_center_code, title, destination, country, is_international, departure_date, return_date, travelers_count, valid_until, status, notes, created_at, updated_at)
           VALUES (?, 1, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'rascunho', ?, ?, ?)`,
        )
        .run(
          newCode,
          targetCustomerId,
          ctx.user.id,
          (source.package_id as number | null) ?? null,
          targetCustomerId === Number(source.customer_id)
            ? ((source.cost_center_code as string | null) ?? null)
            : null,
          title,
          String(source.destination),
          String(source.country),
          Number(source.is_international),
          depDate,
          retDate,
          Number(source.travelers_count),
          validUntil,
          (source.notes as string | null) ?? null,
          now,
          now,
        );

      const createdId = Number(qRes.lastInsertRowid);
      const items = source.items as Record<string, unknown>[];
      const copyItem = this.db.prepare(
        `INSERT INTO quote_items
         (quote_id, product_id, supplier_id, service_type, description, quantity, currency_code, unit_cost_orig_cents, fx_rate_used, iof_pct, cost_brl_cents, markup_pct, fixed_fee_cents, discount_cents, sell_brl_cents, margin_brl_cents)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      for (const it of items) {
        copyItem.run(
          createdId,
          (it.product_id as number | null) ?? null,
          Number(it.supplier_id),
          String(it.service_type),
          String(it.description),
          Number(it.quantity),
          String(it.currency_code),
          Number(it.unit_cost_orig_cents),
          Number(it.fx_rate_used),
          Number(it.iof_pct),
          Number(it.cost_brl_cents),
          Number(it.markup_pct),
          Number(it.fixed_fee_cents),
          Number(it.discount_cents),
          Number(it.sell_brl_cents),
          Number(it.margin_brl_cents),
        );
      }

      const itinerary = source.itinerary as Record<string, unknown>[];
      const copyDay = this.db.prepare(
        `INSERT INTO itinerary_days (quote_id, booking_id, day_number, day_date, title, description, location, notes)
         VALUES (?, NULL, ?, ?, ?, ?, ?, ?)`,
      );
      for (const day of itinerary) {
        copyDay.run(
          createdId,
          Number(day.day_number),
          (day.day_date as string | null) ?? null,
          String(day.title),
          String(day.description),
          (day.location as string | null) ?? null,
          (day.notes as string | null) ?? null,
        );
      }

      this.recalculateQuoteTotals(createdId);
      return createdId;
    });

    recordAudit(this.db, {
      actorId: ctx.user.id,
      action: 'QUOTE_DUPLICATE',
      entityType: 'quote',
      entityId: newId,
      before: { source_quote_id: quoteId },
    });
    return this.getQuoteById(newId);
  }

  createShareLink(
    ctx: RequestContext,
    quoteId: number,
    expiresInDays = 7,
    forceNew = false,
  ): ShareLinkRecord {
    assertRole(ctx.user, [Roles.ADMIN, Roles.GERENTE, Roles.CONSULTOR]);
    const quote = this.getQuoteById(quoteId);
    if (quote.status === QuoteStatuses.SUBSTITUIDA) {
      throw new ConflictError('Cotação substituída por nova versão não pode ser compartilhada');
    }
    return createOrReuseShareLink(this.db, ctx, 'quote', quoteId, expiresInDays, forceNew);
  }

  getPublicProposalByToken(token: string): Record<string, unknown> {
    const link = resolveShareLink(this.db, token, 'quote');
    const quote = this.getQuoteById(link.entity_id);
    const customer = this.crm.getCustomerById(Number(quote.customer_id));

    const rawItems = quote.items as Record<string, unknown>[];
    const rawItinerary = quote.itinerary as Record<string, unknown>[];
    const feedback = quote.client_feedback as Record<string, unknown>[];

    return {
      share_token: link.token,
      expires_at: link.expires_at,
      agency: getAgencyBranding(this.db),
      proposal: {
        id: Number(quote.id),
        code: String(quote.code),
        version: Number(quote.version),
        title: String(quote.title),
        destination: String(quote.destination),
        country: String(quote.country),
        is_international: Boolean(quote.is_international),
        departure_date: String(quote.departure_date),
        return_date: String(quote.return_date),
        travelers_count: Number(quote.travelers_count),
        valid_until: String(quote.valid_until),
        status: String(quote.status),
        customer_name: String(customer.name),
        subtotal_sell_cents: Number(quote.subtotal_sell_cents),
        discount_cents: Number(quote.discount_cents),
        discount_pct: Number(quote.discount_pct),
        total_sell_cents: Number(quote.total_sell_cents),
        notes: (quote.notes as string | null) ?? null,
      },
      items: rawItems.map((it) => ({
        id: Number(it.id),
        service_type: String(it.service_type),
        description: String(it.description),
        quantity: Number(it.quantity),
        discount_cents: Number(it.discount_cents),
        sell_brl_cents: Number(it.sell_brl_cents),
      })),
      itinerary: rawItinerary.map((d) => ({
        day_number: Number(d.day_number),
        day_date: (d.day_date as string | null) ?? null,
        title: String(d.title),
        description: String(d.description),
        location: (d.location as string | null) ?? null,
      })),
      feedback,
    };
  }

  respondPublicProposal(
    token: string,
    input: { action?: string; client_name?: string; comment?: string },
  ): Record<string, unknown> {
    const link = resolveShareLink(this.db, token, 'quote');
    const quoteId = link.entity_id;
    const quote = this.getQuoteById(quoteId);

    const action = typeof input.action === 'string' ? input.action.trim() : '';
    if (action !== 'aprovar' && action !== 'solicitar_ajuste') {
      throw new ValidationError("Campo 'action' deve ser 'aprovar' ou 'solicitar_ajuste'");
    }

    const blockedStatuses = new Set<string>([
      QuoteStatuses.CONVERTIDA,
      QuoteStatuses.EXPIRADA,
      QuoteStatuses.REJEITADA,
      QuoteStatuses.SUBSTITUIDA,
    ]);
    if (blockedStatuses.has(String(quote.status))) {
      throw new ConflictError(`Proposta no status '${quote.status}' não aceita mais resposta pública`);
    }
    if (String(quote.valid_until) < todayIso()) {
      throw new ConflictError(`Proposta vencida em ${String(quote.valid_until)}`);
    }
    if (
      action === 'aprovar' &&
      (quote.status === QuoteStatuses.AGUARDANDO_APROVACAO ||
        (quote.status === QuoteStatuses.RASCUNHO && this.exceedsConsultantLimit(quote)))
    ) {
      throw new ConflictError('Proposta aguarda aprovação interna de desconto antes do aceite do cliente');
    }

    const clientName = input.client_name?.trim() || null;
    const comment = input.comment?.trim() || null;
    if (action === 'solicitar_ajuste' && !comment) {
      throw new ValidationError('Descreva o ajuste desejado no comentário');
    }

    const now = nowIso();
    const feedbackId = runInTransaction(this.db, () => {
      const fRes = this.db
        .prepare(
          `INSERT INTO quote_client_feedback (quote_id, action, client_name, comment, created_at)
           VALUES (?, ?, ?, ?, ?)`,
        )
        .run(quoteId, action, clientName, comment, now);

      if (
        action === 'aprovar' &&
        (quote.status === QuoteStatuses.RASCUNHO || quote.status === QuoteStatuses.ENVIADA)
      ) {
        this.db
          .prepare('UPDATE quotes SET status = ?, updated_at = ? WHERE id = ?')
          .run(QuoteStatuses.APROVADA, now, quoteId);
      }

      const who = clientName ?? 'Cliente';
      const detail = comment ? `: ${comment}` : '';
      this.db
        .prepare(
          `INSERT INTO operational_alerts (booking_id, quote_id, traveler_id, alert_type, severity, message, due_date, status, created_at)
           VALUES (NULL, ?, NULL, ?, ?, ?, ?, 'aberto', ?)`,
        )
        .run(
          quoteId,
          action === 'aprovar' ? 'PROPOSTA_APROVADA_CLIENTE' : 'PROPOSTA_AJUSTE_SOLICITADO',
          action === 'aprovar' ? 'baixa' : 'media',
          action === 'aprovar'
            ? `${who} aprovou a proposta ${String(quote.code)} pelo portal público${detail}`
            : `${who} solicitou ajuste na proposta ${String(quote.code)}${detail}`,
          String(quote.valid_until),
          now,
        );

      recordAudit(this.db, {
        actorId: null,
        action: action === 'aprovar' ? 'PUBLIC_PROPOSAL_APPROVE' : 'PUBLIC_PROPOSAL_ADJUST',
        entityType: 'quote',
        entityId: quoteId,
        after: { action, client_name: clientName, comment },
      });

      return Number(fRes.lastInsertRowid);
    });

    const feedback = this.db
      .prepare('SELECT id, action, client_name, comment, created_at FROM quote_client_feedback WHERE id = ?')
      .get(feedbackId) as Record<string, unknown>;

    this.webhooks.triggerEvent(
      action === 'aprovar' ? 'quote.client_approved' : 'quote.client_adjustment',
      {
        quote_id: quoteId,
        quote_code: quote.code,
        action,
        client_name: clientName,
        comment,
      },
    );

    return {
      feedback,
      proposal: this.getPublicProposalByToken(token),
    };
  }

  applyPromoCode(ctx: RequestContext, quoteId: number, codeRaw: string): Record<string, unknown> {
    assertRole(ctx.user, [Roles.ADMIN, Roles.GERENTE, Roles.CONSULTOR]);
    const code = assertNonEmpty(codeRaw, 'code').toUpperCase();
    const quote = this.getQuoteById(quoteId);
    this.assertQuoteEditable(quote);
    const items = quote.items as Record<string, unknown>[];
    if (items.length === 0) {
      throw new ValidationError('Adicione ao menos 1 item antes de aplicar promo code');
    }

    const promo = this.getPromoCode(code);
    if (!promo) {
      throw new NotFoundError('Promo code', code);
    }
    if (quote.promo_code === code) {
      throw new ConflictError(`Promo code '${code}' já está aplicado nesta cotação`);
    }
    const blocked = this.promoBlockReason(promo);
    if (blocked) throw new ConflictError(blocked);

    const grossBeforeQuoteDiscount = items.reduce(
      (sum, it) => sum + Number(it.sell_brl_cents ?? 0),
      0,
    );
    const minTotal = Number(promo.min_total_cents ?? 0);
    if (grossBeforeQuoteDiscount < minTotal) {
      throw new PolicyViolationError(
        `Subtotal da cotação (${formatBrl(grossBeforeQuoteDiscount)}) abaixo do mínimo (${formatBrl(minTotal)}) para o promo code '${code}'`,
      );
    }

    runInTransaction(this.db, () => {
      this.db.prepare('UPDATE quotes SET promo_code = ? WHERE id = ?').run(code, quoteId);
      this.recalculateQuoteTotals(quoteId);
      refreshPromoUsage(this.db, code);
      if (quote.promo_code) refreshPromoUsage(this.db, String(quote.promo_code));

      recordAudit(this.db, {
        actorId: ctx.user.id,
        action: 'QUOTE_APPLY_PROMO',
        entityType: 'quote',
        entityId: quoteId,
        after: { promo_code: code, promo_discount_cents: this.getQuoteById(quoteId).promo_discount_cents },
      });
    });

    return this.getQuoteById(quoteId);
  }
}
