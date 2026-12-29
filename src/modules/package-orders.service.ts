import type { DatabaseSync } from 'node:sqlite';
import { getAgencyBranding, getPixSettings } from '../agency.ts';
import { recordAudit } from '../audit.ts';
import { runInImmediateTransaction } from '../database.ts';
import { ConflictError, NotFoundError, ValidationError } from '../errors.ts';
import { pctOfCents } from '../money.ts';
import { canIssuePix, makePix } from '../pix.ts';
import { assertRole } from '../security.ts';
import { Roles, type RequestContext } from '../types.ts';
import { assertEmail, assertNonEmpty, assertNonNegativeInt, assertPositiveInt, isValidCpf, nowIso, onlyDigits, todayIso } from '../validators.ts';
import type { BookingsService } from './bookings.service.ts';
import type { CatalogService } from './catalog.service.ts';
import type { CrmService } from './crm.service.ts';
import type { FinanceService } from './finance.service.ts';
import type { WebhooksService } from './webhooks.service.ts';

const ORDER_ROLES = [Roles.ADMIN, Roles.GERENTE, Roles.CONSULTOR] as const;
const STATUSES = ['novo', 'em_atendimento', 'lista_espera', 'cancelado', 'convertido'] as const;
type Status = typeof STATUSES[number];
interface OrderRow {
  id: number;
  order_code: string;
  package_id: number;
  buyer_name: string;
  buyer_email: string;
  buyer_phone: string;
  buyer_cpf: string | null;
  seats_requested: number;
  children_count: number;
  child_unit_price_cents: number;
  installments_count: number;
  expires_at: string | null;
  unit_price_cents: number;
  discount_pct: number;
  total_cents: number;
  status: Status;
  notes: string | null;
  booking_id: number | null;
  holds_seats: number;
}

function shortText(value: unknown, field: string, max: number): string {
  const text = assertNonEmpty(value, field);
  // eslint-disable-next-line no-control-regex -- Rejeita caracteres de controle inválidos no texto.
  if (text.length > max || /[\x00-\x08\x0B\x0C\x0E-\x1F]/.test(text)) {
    throw new ValidationError(`Revise o campo '${field}'.`);
  }
  return text;
}

export class PackageOrdersService {
  private readonly db: DatabaseSync;
  private readonly catalog: CatalogService;
  private readonly crm: CrmService;
  private readonly bookings: BookingsService;
  private readonly finance: FinanceService;
  private readonly webhooks: WebhooksService;

  constructor(
    db: DatabaseSync, catalog: CatalogService, crm: CrmService, bookings: BookingsService,
    finance: FinanceService, webhooks: WebhooksService,
  ) {
    this.db = db;
    this.catalog = catalog;
    this.crm = crm;
    this.bookings = bookings;
    this.finance = finance;
    this.webhooks = webhooks;
  }

  private get(id: number): OrderRow {
    const row = this.db.prepare('SELECT * FROM package_orders WHERE id = ?').get(id) as unknown as OrderRow | undefined;
    if (!row) throw new NotFoundError('Pedido de pacote', id);
    return row;
  }

  list(ctx: RequestContext, filters: { status?: string; packageId?: number }) {
    assertRole(ctx.user, ORDER_ROLES);
    this.catalog.expirePackageOrders();
    if (filters.status && !STATUSES.some((status) => status === filters.status)) {
      throw new ValidationError('Status de pedido inválido.');
    }
    return this.db.prepare(
      `SELECT o.id, o.order_code, o.package_id, p.title AS package_name, o.buyer_name, o.buyer_email, o.buyer_phone,
              o.seats_requested, o.children_count, o.installments_count, o.unit_price_cents, o.discount_pct, o.total_cents, o.status, o.notes,
              o.booking_id, o.created_at, o.updated_at, o.expires_at, w.status AS waitlist_status
       FROM package_orders o JOIN package_templates p ON p.id = o.package_id
       LEFT JOIN package_waitlist w ON w.package_order_id = o.id
       WHERE (:status IS NULL OR o.status = :status) AND (:package_id IS NULL OR o.package_id = :package_id)
       ORDER BY o.id DESC`,
    ).all({ status: filters.status ?? null, package_id: filters.packageId ?? null });
  }

  create(packageId: number, input: Record<string, unknown>) {
    const buyerName = shortText(input.buyer_name, 'nome', 120);
    const buyerEmail = assertEmail(shortText(input.buyer_email, 'e-mail', 254));
    const buyerPhone = onlyDigits(shortText(input.buyer_phone, 'WhatsApp', 30));
    if (!/^[\d+().\-\s]+$/.test(String(input.buyer_phone)) || !/^\d{10,15}$/.test(buyerPhone)) {
      throw new ValidationError('Informe um WhatsApp com DDD.');
    }
    const cpf = input.buyer_cpf == null || input.buyer_cpf === '' ? null
      : onlyDigits(shortText(input.buyer_cpf, 'CPF', 18));
    if (cpf !== null && (!/^[\d.\-\s]+$/.test(String(input.buyer_cpf)) || !isValidCpf(cpf))) {
      throw new ValidationError('CPF inválido.');
    }
    const seats = assertPositiveInt(input.seats_requested, 'quantidade de viajantes');
    const children = assertNonNegativeInt(input.children_count ?? 0, 'quantidade de crianças');
    const installments = assertPositiveInt(input.installments_count ?? 1, 'quantidade de parcelas');
    if (!Number.isSafeInteger(seats) || children > seats) throw new ValidationError('Quantidade de viajantes inválida.');
    const notes = input.notes == null || input.notes === '' ? null : shortText(input.notes, 'observação', 800);
    const requestKey = input.request_key === undefined ? null : shortText(input.request_key, 'request_key', 64);
    if (requestKey !== null && !/^[a-z\d-]{20,64}$/i.test(requestKey)) throw new ValidationError('Identificador de envio inválido.');

    this.catalog.expirePackageOrders();
    return runInImmediateTransaction(this.db, () => {
      if (requestKey) {
        const previous = this.db.prepare('SELECT * FROM package_orders WHERE package_id = ? AND request_key = ?')
          .get(packageId, requestKey) as unknown as OrderRow | undefined;
        if (previous) {
          if (previous.buyer_email !== buyerEmail || previous.buyer_phone !== buyerPhone || previous.buyer_name !== buyerName ||
              previous.buyer_cpf !== cpf || previous.seats_requested !== seats || previous.children_count !== children ||
              previous.installments_count !== installments || previous.notes !== notes) {
            throw new ConflictError('Este envio já foi usado. Revise os dados e faça um novo pedido.');
          }
          return this.confirmation(previous);
        }
      }
      const pkg = this.catalog.getPublicPackage(packageId);
      if (pkg.status === 'encerrado') throw new ConflictError('Este pacote está encerrado para novos pedidos.');
      if (children > 0 && pkg.child_price_cents === null) throw new ValidationError('Pacote sem tarifa infantil.');
      const childPrice = pkg.child_price_cents ?? 0;
      const gross = pkg.price_cents * (seats - children) + childPrice * children;
      if (!Number.isSafeInteger(gross)) throw new ValidationError('O pedido excede o valor aceito.');
      const discount = pkg.discount_tiers.reduce((best, tier) =>
        seats >= tier.min_pax && tier.discount_pct > best ? tier.discount_pct : best, 0);
      const total = gross - pctOfCents(gross, discount);
      if (total <= 0) throw new ConflictError('Consulte a agência para confirmar o valor deste grupo.');
      if (installments > pkg.installments_max || installments > total) {
        throw new ValidationError('Quantidade de parcelas acima do permitido para este pedido.');
      }
      if (input.expected_total_cents !== undefined && input.expected_total_cents !== total) {
        throw new ConflictError('O valor do pacote mudou. Recarregue a página e confira o total.');
      }
      const now = nowIso();
      const expiresAt = new Date(Date.parse(now) + 48 * 60 * 60_000).toISOString();
      const seq = this.db.prepare("SELECT seq FROM sqlite_sequence WHERE name = 'package_orders'").get();
      const code = `PED-${todayIso().slice(0, 4)}-${String(Number(seq?.seq ?? 0) + 1).padStart(4, '0')}`;
      const earlier = this.db.prepare(
        "SELECT 1 FROM package_waitlist WHERE package_id = ? AND status = 'aguardando' AND seats_requested <= ? LIMIT 1",
      ).get(packageId, pkg.seats_available);
      const waiting = seats > pkg.seats_available || !!earlier;
      const inserted = this.db.prepare(
        `INSERT INTO package_orders (order_code, package_id, buyer_name, buyer_email, buyer_phone, buyer_cpf,
             seats_requested, unit_price_cents, discount_pct, total_cents, status, holds_seats, notes, request_key, created_at, updated_at,
             children_count, child_unit_price_cents, installments_count, expires_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(code, packageId, buyerName, buyerEmail, buyerPhone, cpf, seats, pkg.price_cents,
        discount, total, waiting ? 'lista_espera' : 'novo', waiting ? 0 : 1, notes, requestKey, now, now,
        children, childPrice, installments, expiresAt);
      const id = Number(inserted.lastInsertRowid);
      if (waiting) {
        this.db.prepare(
          'INSERT INTO package_waitlist (package_id, package_order_id, seats_requested, created_at) VALUES (?, ?, ?, ?)',
        ).run(packageId, id, seats, now);
      } else {
        this.db.prepare(
          `INSERT INTO operational_alerts (package_order_id, alert_type, severity, message, created_at)
           VALUES (?, 'novo_pedido_pacote', 'media', ?, ?)`,
        ).run(id, `Pedido ${code} aguarda atendimento para ${seats} viajante(s).`, now);
        this.webhooks.triggerEvent('package.order_created', {
          order_id: id, order_code: code, package_id: packageId, seats_requested: seats, total_cents: total,
        });
      }
      return this.confirmation(this.get(id));
    });
  }

  private confirmation(order: OrderRow) {
    const agency = getAgencyBranding(this.db);
    const digits = onlyDigits(agency.whatsapp || agency.phone || '');
    const contact = digits.length === 10 || digits.length === 11 ? '55' + digits : digits;
    const message = `Olá! Gostaria de falar sobre o pedido ${order.order_code}, para ${order.seats_requested} viajante(s).`;
    const waiting = this.db.prepare(
      `SELECT COUNT(*) AS position FROM package_waitlist ahead JOIN package_waitlist own
       ON ahead.package_id = own.package_id AND ahead.id <= own.id
       WHERE own.package_order_id = ? AND own.status = 'aguardando' AND ahead.status = 'aguardando'`,
    ).get(order.id);
    const settings = getPixSettings(this.db);
    const pix = order.holds_seats === 1 && order.installments_count === 1 && canIssuePix(settings) && order.total_cents <= 999_999_999
      ? makePix(settings, order.total_cents, order.order_code.replace(/-/g, '')) : null;
    return {
      order_code: order.order_code, status: order.status, seats_requested: order.seats_requested,
      children_count: order.children_count, installments_count: order.installments_count,
      expires_at: order.expires_at,
      unit_price_cents: order.unit_price_cents, discount_pct: order.discount_pct, total_cents: order.total_cents,
      ...(Number(waiting?.position) > 0 ? { waitlist_position: Number(waiting?.position) } : {}),
      ...(pix ? { pix_payload: pix.payload, pix_qr_svg: pix.qr_svg } : {}),
      whatsapp_url: /^\d{10,15}$/.test(contact) ? `https://wa.me/${contact}?text=${encodeURIComponent(message)}` : null,
    };
  }

  updateStatus(ctx: RequestContext, id: number, status: unknown) {
    assertRole(ctx.user, ORDER_ROLES);
    this.catalog.expirePackageOrders();
    if (status !== 'em_atendimento' && status !== 'cancelado') throw new ValidationError('Status de pedido inválido.');
    return runInImmediateTransaction(this.db, () => {
      const order = this.get(id);
      if (order.status === status) return { id, order_code: order.order_code, status };
      if (order.status === 'convertido' || order.status === 'cancelado') throw new ConflictError('Este pedido já foi encerrado.');
      const now = nowIso();
      this.db.prepare('UPDATE package_orders SET status = ?, updated_at = ?, holds_seats = ? WHERE id = ?')
        .run(status, now, status === 'cancelado' ? 0 : order.holds_seats, id);
      if (status === 'cancelado') {
        this.db.prepare("UPDATE package_waitlist SET status = 'cancelado' WHERE package_order_id = ?").run(id);
      }
      this.resolveAlert(ctx, id, now);
      recordAudit(this.db, { actorId: ctx.user.id, action: 'PACKAGE_ORDER_STATUS', entityType: 'package_order',
        entityId: id, before: { status: order.status }, after: { status } });
      return { id, order_code: order.order_code, status };
    });
  }

  convert(ctx: RequestContext, id: number) {
    assertRole(ctx.user, ORDER_ROLES);
    this.catalog.expirePackageOrders();
    return runInImmediateTransaction(this.db, () => {
      const order = this.get(id);
      if (order.status === 'convertido') return { order_code: order.order_code, status: order.status, booking_id: order.booking_id };
      if (order.status === 'cancelado') throw new ConflictError('Pedido cancelado.');
      if (order.expires_at !== null && order.expires_at <= nowIso()) throw new ConflictError('O pedido expirou.');
      const pkg = this.catalog.getPackageById(order.package_id);
      if (String(pkg.departure_date) < todayIso()) throw new ConflictError('A partida deste pacote já passou.');
      const earlier = this.db.prepare(
        `SELECT 1 FROM package_waitlist ahead JOIN package_waitlist own ON ahead.package_id = own.package_id
         WHERE own.package_order_id = ? AND ahead.id < own.id AND ahead.status = 'aguardando' AND ahead.seats_requested <= ? LIMIT 1`,
      ).get(id, Number(pkg.storefront_seats_available));
      if (earlier) throw new ConflictError('Há um pedido anterior na fila que cabe nas vagas disponíveis.');
      this.catalog.reservePackageSeats(order.package_id, order.seats_requested, id);
      const customerId = this.crm.resolvePackageBuyer(ctx, {
        name: order.buyer_name, email: order.buyer_email, phone: order.buyer_phone,
        cpf: order.buyer_cpf, orderCode: order.order_code,
      });
      const booking = this.bookings.createPackageBooking(ctx, pkg, {
        customerId, seats: order.seats_requested, total: order.total_cents,
        discount: order.unit_price_cents * (order.seats_requested - order.children_count) +
          order.child_unit_price_cents * order.children_count - order.total_cents,
      });
      this.finance.createReceivablesPlan(ctx, booking.id, { num_installments: order.installments_count, method: 'pix' });
      const now = nowIso();
      this.db.prepare(
        "UPDATE package_orders SET status = 'convertido', holds_seats = 0, customer_id = ?, booking_id = ?, updated_at = ? WHERE id = ?",
      ).run(customerId, booking.id, now, id);
      this.db.prepare("UPDATE package_waitlist SET status = 'promovido', customer_id = ? WHERE package_order_id = ?")
        .run(customerId, id);
      this.resolveAlert(ctx, id, now);
      recordAudit(this.db, { actorId: ctx.user.id, action: 'PACKAGE_ORDER_CONVERT', entityType: 'package_order',
        entityId: id, after: { customer_id: customerId, booking_id: booking.id } });
      this.webhooks.triggerEvent('booking.created', {
        booking_id: booking.id, booking_code: booking.code, package_id: order.package_id, total_sell_cents: order.total_cents,
      });
      return { order_code: order.order_code, status: 'convertido', booking_id: booking.id };
    });
  }

  private resolveAlert(ctx: RequestContext, id: number, now: string): void {
    this.db.prepare(
      "UPDATE operational_alerts SET status = 'resolvido', resolved_by = ?, resolved_at = ? WHERE package_order_id = ? AND status = 'aberto'",
    ).run(ctx.user.id, now, id);
  }
}
