import type { DatabaseSync } from 'node:sqlite';
import { getAgencyBranding } from '../agency.ts';
import { recordAudit } from '../audit.ts';
import { csvSafeCell } from '../csv.ts';
import { runInImmediateTransaction, runInTransaction } from '../database.ts';
import {
  AuthError,
  ConflictError,
  NotFoundError,
  PolicyViolationError,
  ValidationError,
} from '../errors.ts';
import { buildBookingIcal } from '../ical.ts';
import { pctOfCents } from '../money.ts';
import { assertRole } from '../security.ts';
import {
  createOrReuseShareLink,
  getActiveShareLink,
  resolveShareLink,
  type ShareLinkRecord,
} from '../share_links.ts';
import type {
  BookingItemStatus,
  BookingStatus,
  RequestContext,
  RoomType,
} from '../types.ts';
import {
  BookingItemStatuses,
  BookingStatuses,
  DocumentTypes,
  Roles,
  RoomTypes,
  ServiceTypes,
} from '../types.ts';
import {
  addDaysIso,
  addMonthsIso,
  assertIsoDate,
  assertNonEmpty,
  assertNonNegativeInt,
  assertPositiveInt,
  nowIso,
  onlyDigits,
  todayIso,
} from '../validators.ts';
import { CatalogService } from './catalog.service.ts';
import { CrmService } from './crm.service.ts';
import { WebhooksService } from './webhooks.service.ts';

const ALLOWED_TRANSITIONS: Record<BookingStatus, BookingStatus[]> = {
  [BookingStatuses.PENDENTE]: [BookingStatuses.CONFIRMADA],
  [BookingStatuses.CONFIRMADA]: [BookingStatuses.EMITIDA],
  [BookingStatuses.EMITIDA]: [BookingStatuses.EM_VIAGEM],
  [BookingStatuses.EM_VIAGEM]: [BookingStatuses.CONCLUIDA],
  [BookingStatuses.CONCLUIDA]: [],
  [BookingStatuses.CANCELADA]: [],
};

const VOUCHER_STATUSES = new Set<string>([
  BookingStatuses.CONFIRMADA,
  BookingStatuses.EMITIDA,
  BookingStatuses.EM_VIAGEM,
  BookingStatuses.CONCLUIDA,
]);
const VALID_ITEM_STATUSES = new Set<string>(Object.values(BookingItemStatuses));
const VALID_ROOM_TYPES = new Set<string>(Object.values(RoomTypes));
const ROOM_CAPACITY: Record<RoomType, number> = {
  [RoomTypes.SINGLE]: 1,
  [RoomTypes.DUPLO]: 2,
  [RoomTypes.TRIPLO]: 3,
  [RoomTypes.FAMILIA]: 6,
};

interface BookingInsuranceInput {
  insurer_name: string;
  plan_name: string;
  policy_number: string;
  coverage_start: string;
  coverage_end: string;
  medical_coverage_usd?: number | null;
  emergency_phone?: string | null;
}

export function nextBookingCode(db: DatabaseSync): string {
  const tail = db.prepare('SELECT COALESCE(MAX(id), 0) AS id FROM bookings').get();
  return `RES-${todayIso().slice(0, 4)}-${String(Number(tail?.id) + 1).padStart(4, '0')}`;
}

export class BookingsService {
  private readonly db: DatabaseSync;
  private readonly crm: CrmService;
  private readonly catalog: CatalogService;
  private readonly webhooks: WebhooksService;

  constructor(db: DatabaseSync, webhooks = new WebhooksService(db)) {
    this.db = db;
    this.crm = new CrmService(db);
    this.catalog = new CatalogService(db);
    this.webhooks = webhooks;
  }

  createStandaloneBooking(
    ctx: RequestContext,
    input: {
      customer_id: number;
      package_id?: number;
      seats?: number;
      title?: string;
      destination?: string;
      country?: string;
      is_international?: boolean;
      departure_date?: string;
      return_date?: string;
      total_sell_cents: number;
    },
  ): Record<string, unknown> {
    assertRole(ctx.user, [Roles.ADMIN, Roles.GERENTE, Roles.CONSULTOR]);
    const customerId = assertPositiveInt(input.customer_id, 'customer_id');
    const total = assertPositiveInt(input.total_sell_cents, 'total_sell_cents');
    const packageId = input.package_id === undefined ? null : assertPositiveInt(input.package_id, 'package_id');
    const bookingId = runInImmediateTransaction(this.db, () => {
      this.crm.getCustomerById(customerId);
      if (packageId !== null) {
        const pkg = this.catalog.getPackageById(packageId);
        if (
          (input.departure_date !== undefined && input.departure_date !== pkg.departure_date) ||
          (input.return_date !== undefined && input.return_date !== pkg.return_date)
        ) {
          throw new ValidationError('Use as datas da saída em grupo selecionada.');
        }
        const seats = assertPositiveInt(input.seats ?? 1, 'seats');
        this.catalog.reservePackageSeats(packageId, seats);
        return this.createPackageBooking(ctx, pkg, { customerId, seats, total, discount: 0 }).id;
      }

      const destination = assertNonEmpty(input.destination, 'destination');
      const departure = assertIsoDate(input.departure_date, 'departure_date');
      const returnDate = assertIsoDate(input.return_date, 'return_date');
      if (returnDate < departure) throw new ValidationError('A data de retorno deve ser posterior ou igual à partida.');
      const now = nowIso();
      const result = this.db
        .prepare(
          `INSERT INTO bookings (code, customer_id, consultant_id, title, destination, country, is_international,
             departure_date, return_date, total_sell_cents, reserved_seats, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)`,
        )
        .run(
          nextBookingCode(this.db),
          customerId,
          ctx.user.id,
          input.title?.trim() || destination,
          destination,
          input.country?.trim() || 'Brasil',
          Number(input.is_international === true),
          departure,
          returnDate,
          total,
          now,
          now,
        );
      return Number(result.lastInsertRowid);
    });
    const booking = this.getBookingById(bookingId);
    recordAudit(this.db, {
      actorId: ctx.user.id,
      action: 'BOOKING_CREATE',
      entityType: 'booking',
      entityId: bookingId,
      after: { customer_id: customerId, package_id: packageId, total_sell_cents: total },
    });
    this.webhooks.triggerEvent('booking.created', {
      booking_id: bookingId,
      booking_code: booking.code,
      package_id: packageId,
      total_sell_cents: total,
    });
    return booking;
  }

  createPackageBooking(ctx: RequestContext, pkg: Record<string, unknown>, input: {
    customerId: number; seats: number; total: number; discount: number;
  }): { id: number; code: string } {
    assertRole(ctx.user, [Roles.ADMIN, Roles.GERENTE, Roles.CONSULTOR]);
    const now = nowIso();
    const code = nextBookingCode(this.db);
    const cost = Number(pkg.cost_per_pax_cents) * input.seats;
    if (!Number.isSafeInteger(cost)) throw new ValidationError('Custo do pacote excede o limite aceito.');
    const departure = String(pkg.departure_date);
    const inserted = this.db.prepare(
      `INSERT INTO bookings (code, package_id, customer_id, consultant_id, title, destination, country, is_international, reserved_seats,
         departure_date, return_date, total_cost_cents, total_sell_cents, discount_cents, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(code, Number(pkg.id), input.customerId, ctx.user.id, String(pkg.title), String(pkg.destination), String(pkg.country),
      Number(pkg.is_international), input.seats, departure, String(pkg.return_date), cost, input.total, input.discount, now, now);
    const id = Number(inserted.lastInsertRowid);
    const supplier = pkg.supplier_id == null ? this.ownPackageSupplier()
      : this.db.prepare('SELECT id, name, payment_term_days FROM suppliers WHERE id = ?').get(Number(pkg.supplier_id));
    if (!supplier) throw new NotFoundError('Fornecedor do pacote');
    const dueDate = addDaysIso(todayIso(), Number(supplier.payment_term_days));
    const deadline = pkg.supplier_id == null ? null : dueDate < departure ? dueDate : departure;
    const item = this.db.prepare(
      `INSERT INTO booking_items (booking_id, supplier_id, service_type, description, quantity, currency_code,
           cost_brl_cents, sell_brl_cents, margin_brl_cents, supplier_deadline)
       VALUES (?, ?, 'pacote', ?, ?, 'BRL', ?, ?, ?, ?)`,
    ).run(id, Number(supplier.id), String(pkg.title), input.seats, cost, input.total, input.total - cost, deadline);
    if (deadline && cost > 0) {
      this.db.prepare(
        `INSERT INTO payables (booking_id, booking_item_id, supplier_id, description, due_date, amount_cents)
         VALUES (?, ?, ?, ?, ?, ?)`,
      ).run(id, Number(item.lastInsertRowid), Number(supplier.id), `Repasse ${String(supplier.name)} - ${String(pkg.title)}`, deadline, cost);
    }
    return { id, code };
  }

  private ownPackageSupplier() {
    const name = 'Operação própria da agência';
    const own = this.db.prepare(
      "SELECT id, name, payment_term_days FROM suppliers WHERE name = ? AND category = 'pacote' AND document IS NULL ORDER BY id LIMIT 1",
    ).get(name);
    if (own) return own;
    const inserted = this.db.prepare("INSERT INTO suppliers (name, category, payment_term_days, created_at) VALUES (?, 'pacote', 0, ?)")
      .run(name, nowIso());
    return { id: Number(inserted.lastInsertRowid), name, payment_term_days: 0 };
  }

  getBookingById(id: number): Record<string, unknown> {
    const booking = this.db.prepare('SELECT * FROM bookings WHERE id = ?').get(id) as
      | Record<string, unknown>
      | undefined;
    if (!booking) throw new NotFoundError('Reserva', id);

    const items = this.db
      .prepare(
        `SELECT bi.*, s.name AS supplier_name
         FROM booking_items bi
         JOIN suppliers s ON s.id = bi.supplier_id
         WHERE bi.booking_id = ?
         ORDER BY bi.id ASC`,
      )
      .all(id) as Record<string, unknown>[];

    const travelers = this.db
      .prepare(
        `SELECT bt.*, t.full_name, t.birth_date, t.category, t.cpf, t.seat_preference, t.meal_preference, t.emergency_contact
         FROM booking_travelers bt
         JOIN travelers t ON t.id = bt.traveler_id
         WHERE bt.booking_id = ?
         ORDER BY bt.id ASC`,
      )
      .all(id) as Record<string, unknown>[];

    const itinerary = this.db
      .prepare('SELECT * FROM itinerary_days WHERE booking_id = ? ORDER BY day_number ASC')
      .all(id) as Record<string, unknown>[];

    const receivables = this.db
      .prepare('SELECT * FROM receivables WHERE booking_id = ? ORDER BY installment_no ASC')
      .all(id) as Record<string, unknown>[];

    const payables = this.db
      .prepare(
        `SELECT p.*, s.name AS supplier_name
         FROM payables p
         JOIN suppliers s ON s.id = p.supplier_id
         WHERE p.booking_id = ?
         ORDER BY p.due_date ASC, p.id ASC`,
      )
      .all(id) as Record<string, unknown>[];

    const activeShareLink = VOUCHER_STATUSES.has(String(booking.status))
      ? getActiveShareLink(this.db, 'booking', id) : null;

    return { ...booking, items, travelers, itinerary, receivables, payables, active_share_link: activeShareLink };
  }

  listBookings(filter?: {
    status?: string;
    customer_id?: number;
    consultant_id?: number;
    destination?: string;
  }): Record<string, unknown>[] {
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
    if (filter?.consultant_id !== undefined) {
      clauses.push('consultant_id = ?');
      params.push(filter.consultant_id);
    }
    if (filter?.destination) {
      clauses.push('destination LIKE ?');
      params.push(`%${filter.destination.trim()}%`);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    return this.db
      .prepare(`SELECT * FROM bookings ${where} ORDER BY id DESC`)
      .all(...params) as Record<string, unknown>[];
  }

  updateBookingStatus(
    ctx: RequestContext,
    bookingId: number,
    nextStatus: BookingStatus,
    overrideReason?: string,
  ): Record<string, unknown> {
    assertRole(ctx.user, [Roles.ADMIN, Roles.GERENTE, Roles.OPERACIONAL, Roles.CONSULTOR]);
    if (nextStatus === BookingStatuses.CANCELADA) {
      throw new ValidationError('Use o endpoint de cancelamento (/cancel) para cancelar reservas com cálculo de multa');
    }

    const booking = this.getBookingById(bookingId);
    const current = String(booking.status) as BookingStatus;
    const allowed = ALLOWED_TRANSITIONS[current] ?? [];
    if (!allowed.includes(nextStatus)) {
      throw new ConflictError(
        `Transição de status inválida na reserva ${bookingId}: '${current}' -> '${nextStatus}'`,
      );
    }

    if (nextStatus === BookingStatuses.EMITIDA) {
      const items = booking.items as Record<string, unknown>[];
      const unready = items.filter(
        (it) =>
          it.status !== BookingItemStatuses.CANCELADO &&
          it.status !== BookingItemStatuses.EMITIDO &&
          it.status !== BookingItemStatuses.CONFIRMADO,
      );
      if (unready.length > 0) {
        throw new PolicyViolationError(
          `Não é possível marcar reserva como 'emitida': há ${unready.length} item(ns) ainda não confirmados/emitidos`,
        );
      }
    }

    runInImmediateTransaction(this.db, () => {
      const blockers =
        nextStatus === BookingStatuses.EM_VIAGEM
          ? this.checkPreDepartureReadiness(bookingId).blockers
          : [];
      const reason = blockers.length > 0 ? overrideReason?.trim() : undefined;
      if (blockers.length > 0) {
        if (!reason) throw new PolicyViolationError(`Embarque bloqueado: ${blockers.join('; ')}`);
        assertRole(ctx.user, [Roles.ADMIN, Roles.GERENTE]);
      }
      const result = this.db
        .prepare('UPDATE bookings SET status = ?, updated_at = ? WHERE id = ? AND status = ?')
        .run(nextStatus, nowIso(), bookingId, current);
      if (!result.changes) throw new ConflictError('A reserva já mudou de status.');

      recordAudit(this.db, {
        actorId: ctx.user.id,
        action: 'BOOKING_STATUS_CHANGE',
        entityType: 'booking',
        entityId: bookingId,
        before: { status: current },
        after: { status: nextStatus, ...(reason ? { override_reason: reason, blockers } : {}) },
      });
    });
    return this.getBookingById(bookingId);
  }

  private validateRoom(
    bookingId: number,
    travelerId: number,
    label: string | null,
    requested: RoomType | null,
  ): RoomType | null {
    if (requested && !VALID_ROOM_TYPES.has(requested)) throw new ValidationError(`Tipo de quarto inválido: ${requested}`);
    if (!label) return requested;
    const roommates = this.db
      .prepare(
        'SELECT room_label, room_type FROM booking_travelers WHERE booking_id = ? AND traveler_id <> ? AND room_label IS NOT NULL',
      )
      .all(bookingId, travelerId)
      .filter((row) => String(row.room_label).toLowerCase() === label.toLowerCase());
    const roomType = requested ?? (roommates.find((row) => row.room_type)?.room_type as RoomType | undefined);
    if (!roomType) throw new ValidationError('Escolha o tipo do quarto.');
    if (roommates.some((row) => row.room_type && row.room_type !== roomType)) {
      throw new PolicyViolationError(`Quarto '${label}' já tem outro tipo de acomodação.`);
    }
    if (roommates.length >= ROOM_CAPACITY[roomType]) {
      throw new PolicyViolationError(`Quarto '${label}' (${roomType}) já atingiu lotação máxima`);
    }
    return roomType;
  }

  assignTraveler(
    ctx: RequestContext,
    bookingId: number,
    input: {
      traveler_id: number;
      room_label?: string;
      room_type?: RoomType;
      special_notes?: string;
    },
  ): Record<string, unknown> {
    assertRole(ctx.user, [Roles.ADMIN, Roles.GERENTE, Roles.CONSULTOR, Roles.OPERACIONAL]);
    runInImmediateTransaction(this.db, () => {
      const booking = this.getBookingById(bookingId);
      if (booking.status === BookingStatuses.CANCELADA || booking.status === BookingStatuses.CONCLUIDA) {
        throw new ConflictError(`Reserva '${booking.status}' não aceita alteração de passageiros`);
      }
      this.crm.getTravelerById(input.traveler_id);
      const travelers = booking.travelers as Record<string, unknown>[];
      if (travelers.some((tr) => tr.traveler_id === input.traveler_id)) {
        throw new ConflictError(`Passageiro ${input.traveler_id} já alocado nesta reserva`);
      }
      if (booking.package_id != null && travelers.length >= Number(booking.reserved_seats)) {
        throw new ConflictError('Todas as vagas desta reserva de pacote já estão ocupadas.');
      }
      const label = input.room_label?.trim() || null;
      const type = this.validateRoom(bookingId, input.traveler_id, label, input.room_type ?? null);
      this.db
        .prepare(
          `INSERT INTO booking_travelers (booking_id, traveler_id, room_label, room_type, special_notes)
           VALUES (?, ?, ?, ?, ?)`,
        )
        .run(bookingId, input.traveler_id, label, type, input.special_notes?.trim() || null);
    });

    return this.getBookingById(bookingId);
  }

  updateTravelerRoom(
    ctx: RequestContext,
    bookingId: number,
    travelerId: number,
    input: { room_label?: string | null; room_type?: RoomType | null; special_notes?: string | null },
  ): Record<string, unknown> {
    assertRole(ctx.user, [Roles.ADMIN, Roles.GERENTE, Roles.CONSULTOR, Roles.OPERACIONAL]);
    const booking = this.getBookingById(bookingId);
    if (booking.status === BookingStatuses.CANCELADA || booking.status === BookingStatuses.CONCLUIDA) {
      throw new ConflictError(`Reserva '${booking.status}' não permite alterar rooming`);
    }

    const row = this.db
      .prepare('SELECT * FROM booking_travelers WHERE booking_id = ? AND traveler_id = ?')
      .get(bookingId, travelerId) as Record<string, unknown> | undefined;
    if (!row) {
      throw new NotFoundError('Alocação de passageiro na reserva', travelerId);
    }

    const requestedRoomType =
      input.room_type === undefined
        ? (row.room_type as RoomType | null)
        : input.room_type;
    const nextRoomLabel =
      input.room_label === undefined
        ? (row.room_label as string | null)
        : input.room_label?.trim() || null;
    const nextNotes =
      input.special_notes === undefined
        ? (row.special_notes as string | null)
        : input.special_notes?.trim() || null;

    runInImmediateTransaction(this.db, () => {
      const nextRoomType = this.validateRoom(bookingId, travelerId, nextRoomLabel, requestedRoomType);
      const result = this.db
        .prepare(
          `UPDATE booking_travelers SET room_label = ?, room_type = ?, special_notes = ?
           WHERE booking_id = ? AND traveler_id = ? AND room_label IS ? AND room_type IS ? AND special_notes IS ?
             AND EXISTS (SELECT 1 FROM bookings WHERE id = ? AND status NOT IN ('cancelada', 'concluida'))`,
        )
        .run(
          nextRoomLabel,
          nextRoomType,
          nextNotes,
          bookingId,
          travelerId,
          row.room_label as string | null,
          row.room_type as string | null,
          row.special_notes as string | null,
          bookingId,
        );
      if (!result.changes) throw new ConflictError('A alocação já mudou. Atualize a reserva.');

      recordAudit(this.db, {
        actorId: ctx.user.id,
        action: 'BOOKING_ROOM_UPDATE',
        entityType: 'booking',
        entityId: bookingId,
        before: { traveler_id: travelerId, room_label: row.room_label, room_type: row.room_type },
        after: { traveler_id: travelerId, room_label: nextRoomLabel, room_type: nextRoomType },
      });
    });

    return this.getBookingById(bookingId);
  }

  removeTraveler(
    ctx: RequestContext,
    bookingId: number,
    travelerId: number,
  ): Record<string, unknown> {
    assertRole(ctx.user, [Roles.ADMIN, Roles.GERENTE, Roles.CONSULTOR, Roles.OPERACIONAL]);
    const booking = this.getBookingById(bookingId);
    if (booking.status === BookingStatuses.CANCELADA || booking.status === BookingStatuses.CONCLUIDA) {
      throw new ConflictError(`Reserva '${booking.status}' não permite remover passageiros`);
    }

    const res = this.db
      .prepare('DELETE FROM booking_travelers WHERE booking_id = ? AND traveler_id = ?')
      .run(bookingId, travelerId);
    if (res.changes === 0) {
      throw new NotFoundError('Alocação de passageiro na reserva', travelerId);
    }

    recordAudit(this.db, {
      actorId: ctx.user.id,
      action: 'BOOKING_TRAVELER_REMOVE',
      entityType: 'booking',
      entityId: bookingId,
      before: { traveler_id: travelerId },
    });

    return this.getBookingById(bookingId);
  }

  getRoomingList(bookingId: number): Record<string, unknown> {
    const booking = this.getBookingById(bookingId);
    const travelers = booking.travelers as Record<string, unknown>[];
    const rooms = new Map<string, { room_label: string; room_type: string | null; travelers: Record<string, unknown>[] }>();
    const unassigned: Record<string, unknown>[] = [];

    for (const tr of travelers) {
      const label = tr.room_label as string | null;
      if (!label) {
        unassigned.push(tr);
        continue;
      }
      const key = label.toLowerCase();
      const existing = rooms.get(key);
      if (existing) {
        existing.travelers.push(tr);
        existing.room_type ??= (tr.room_type as string | null) ?? null;
      } else {
        rooms.set(key, {
          room_label: label,
          room_type: (tr.room_type as string | null) ?? null,
          travelers: [tr],
        });
      }
    }

    return {
      booking_id: bookingId,
      booking_code: booking.code,
      rooms: Array.from(rooms.values()),
      unassigned_travelers: unassigned,
    };
  }

  exportRoomingCsv(bookingId: number): { filename: string; csv: string } {
    const booking = this.getBookingById(bookingId);
    const travelers = booking.travelers as Record<string, unknown>[];
    const rows = [
      ['Quarto', 'Tipo', 'Passageiro', 'Categoria', 'Observações'],
      ...travelers.map((traveler) => [
        traveler.room_label ?? 'Sem quarto',
        traveler.room_type,
        traveler.full_name,
        traveler.category,
        traveler.special_notes,
      ]),
    ];
    return {
      filename: `rooming-${String(booking.code).toLowerCase()}.csv`,
      csv: '\uFEFF' + rows.map((row) => row.map((cell) => csvSafeCell(cell)).join(',')).join('\r\n') + '\r\n',
    };
  }

  updateItemPnr(
    ctx: RequestContext,
    bookingId: number,
    itemId: number,
    input: {
      pnr_code?: string;
      ticket_number?: string;
      status?: BookingItemStatus;
      supplier_deadline?: string;
      notes?: string;
    },
  ): Record<string, unknown> {
    assertRole(ctx.user, [Roles.ADMIN, Roles.GERENTE, Roles.OPERACIONAL]);
    const booking = this.getBookingById(bookingId);
    if (booking.status === BookingStatuses.CANCELADA) {
      throw new ConflictError('Reserva cancelada não aceita atualização de localizador');
    }

    const item = this.db
      .prepare('SELECT * FROM booking_items WHERE id = ? AND booking_id = ?')
      .get(itemId, bookingId) as Record<string, unknown> | undefined;
    if (!item) throw new NotFoundError('Item da reserva', itemId);

    const nextStatus = input.status ?? (String(item.status) as BookingItemStatus);
    if (!VALID_ITEM_STATUSES.has(nextStatus)) {
      throw new ValidationError(`Status de item inválido: ${nextStatus}`);
    }
    const deadline = input.supplier_deadline
      ? assertIsoDate(input.supplier_deadline, 'supplier_deadline')
      : (item.supplier_deadline as string | null);

    runInTransaction(this.db, () => {
      this.db
        .prepare(
          `UPDATE booking_items SET pnr_code = ?, ticket_number = ?, status = ?, supplier_deadline = ?, notes = ? WHERE id = ?`,
        )
        .run(
          input.pnr_code !== undefined ? input.pnr_code.trim().toUpperCase() || null : (item.pnr_code as string | null),
          input.ticket_number !== undefined ? input.ticket_number.trim() || null : (item.ticket_number as string | null),
          nextStatus,
          deadline,
          input.notes !== undefined ? input.notes.trim() || null : (item.notes as string | null),
          itemId,
        );
      if (nextStatus !== item.status) this.syncSupplierCosts(bookingId, itemId, nextStatus);
    });

    // Auto-promove reserva de 'pendente' para 'confirmada' se houver ao menos 1 item ativo e todos ativos estiverem confirmados/emitidos
    if (booking.status === BookingStatuses.PENDENTE) {
      const allItems = this.db
        .prepare('SELECT status FROM booking_items WHERE booking_id = ?')
        .all(bookingId) as { status: string }[];
      const hasActiveReady = allItems.some(
        (i) =>
          i.status === BookingItemStatuses.CONFIRMADO ||
          i.status === BookingItemStatuses.EMITIDO,
      );
      const allReady =
        hasActiveReady &&
        allItems.every(
          (i) =>
            i.status === BookingItemStatuses.CONFIRMADO ||
            i.status === BookingItemStatuses.EMITIDO ||
            i.status === BookingItemStatuses.CANCELADO,
        );
      if (allReady) {
        this.db
          .prepare('UPDATE bookings SET status = ?, updated_at = ? WHERE id = ?')
          .run(BookingStatuses.CONFIRMADA, nowIso(), bookingId);
      }
    }

    recordAudit(this.db, {
      actorId: ctx.user.id,
      action: 'BOOKING_ITEM_PNR_UPDATE',
      entityType: 'booking_item',
      entityId: itemId,
      before: { pnr_code: item.pnr_code, ticket_number: item.ticket_number, status: item.status },
      after: { pnr_code: input.pnr_code, ticket_number: input.ticket_number, status: nextStatus },
    });
    return this.getBookingById(bookingId);
  }

  /**
   * Serviço cancelado não gera repasse: a conta em aberto é encerrada e sai do custo da reserva.
   * Repasse já pago continua no custo, e reativar o serviço reabre a conta. O preço ao cliente não muda.
   */
  private syncSupplierCosts(bookingId: number, itemId: number, status: BookingItemStatus): void {
    if (status === BookingItemStatuses.CANCELADO) {
      this.db
        .prepare("UPDATE payables SET status = 'cancelado' WHERE booking_item_id = ? AND status IN ('pendente', 'atrasado')")
        .run(itemId);
    } else {
      this.db
        .prepare("UPDATE payables SET status = 'pendente' WHERE booking_item_id = ? AND status = 'cancelado'")
        .run(itemId);
    }
    this.db
      .prepare(
        `UPDATE bookings SET updated_at = ?, total_cost_cents = (
           SELECT COALESCE(SUM(i.cost_brl_cents), 0) FROM booking_items i
           WHERE i.booking_id = bookings.id AND (i.status <> 'cancelado' OR EXISTS (
             SELECT 1 FROM payables p WHERE p.booking_item_id = i.id AND p.status = 'pago'))
         ) WHERE id = ?`,
      )
      .run(nowIso(), bookingId);
    this.refreshOpenCommission(bookingId);
  }

  /**
   * Resultado da reserva antes da comissão: receita menos devoluções, fornecedores e taxas de pagamento.
   * Na cancelada só conta o que aconteceu: entrou o que o cliente pagou, fica a multa retida e o custo é o repasse já pago.
   */
  resultBeforeCommission(bookingId: number) {
    const row = this.db
      .prepare(
        `SELECT b.*,
           (SELECT COALESCE(SUM(amount_cents), 0) FROM payables
             WHERE booking_id = b.id AND status = 'pago') AS supplier_paid_cents,
           (SELECT COALESCE(SUM(CASE WHEN status = 'cancelado' THEN settled_fee_cents ELSE fee_cents END), 0)
             FROM receivables WHERE booking_id = b.id) AS payment_fees_cents
         FROM bookings b WHERE b.id = ?`,
      )
      .get(bookingId);
    if (!row) throw new NotFoundError('Reserva', bookingId);
    const cancelled = row.status === BookingStatuses.CANCELADA;
    const paid = Number(row.total_paid_cents);
    const returned = Number(row.refund_amount_cents) + Number(row.credit_issued_cents);
    const retained = Math.max(0, Math.min(paid - returned, Number(row.cancellation_penalty_cents)));
    const grossRevenue = cancelled ? paid : Number(row.total_sell_cents);
    const refunds = cancelled ? paid - retained : returned;
    const supplierCost = Number(cancelled ? row.supplier_paid_cents : row.total_cost_cents);
    const paymentFees = Number(row.payment_fees_cents);
    return { grossRevenue, refunds, supplierCost, paymentFees, result: grossRevenue - refunds - supplierCost - paymentFees };
  }

  /** Comissão ainda não paga acompanha a margem quando muda a taxa, o custo ou uma devolução. */
  refreshOpenCommission(bookingId: number): void {
    const open = this.db
      .prepare("SELECT id, rate_pct FROM commissions WHERE booking_id = ? AND status IN ('prevista', 'liberada')")
      .get(bookingId);
    if (!open) return;
    const base = this.resultBeforeCommission(bookingId).result;
    this.db
      .prepare('UPDATE commissions SET base_margin_cents = ?, commission_cents = ? WHERE id = ?')
      .run(base, pctOfCents(Math.max(0, base), Number(open.rate_pct)), Number(open.id));
  }

  checkPreDepartureReadiness(bookingId: number, asOfDate = todayIso()) {
    const refDate = assertIsoDate(asOfDate, 'as_of_date');
    const booking = this.getBookingById(bookingId);
    const items = booking.items as Record<string, unknown>[];
    const travelers = booking.travelers as Record<string, unknown>[];
    const receivables = booking.receivables as Record<string, unknown>[];

    const blockers: string[] = [];
    const warnings: string[] = [];
    const travelerChecks: Record<string, unknown>[] = [];

    if (booking.status === BookingStatuses.CANCELADA) {
      blockers.push('Reserva está cancelada');
    }

    if (travelers.length === 0) {
      blockers.push('Nenhum passageiro vinculado à reserva');
    }

    const activeItems = items.filter((it) => it.status !== BookingItemStatuses.CANCELADO);
    for (const it of activeItems) {
      if (!it.pnr_code) {
        blockers.push(`Item '${it.description}' sem código localizador (PNR)`);
      }
      if (it.status === BookingItemStatuses.SOLICITADO) {
        blockers.push(`Item '${it.description}' ainda em status 'solicitado'`);
      }
    }

    const isInternational = Number(booking.is_international) === 1;
    if (isInternational) {
      const insurancePolicy = this.db
        .prepare(
          `SELECT id FROM booking_insurances
           WHERE booking_id = ? AND status = 'ativa' AND coverage_start <= ? AND coverage_end >= ?
           LIMIT 1`,
        )
        .get(bookingId, String(booking.departure_date), String(booking.return_date));
      const hasInsurance =
        activeItems.some((it) => it.service_type === ServiceTypes.SEGURO) ||
        Boolean(insurancePolicy);
      if (!hasInsurance) {
        warnings.push('Viagem internacional sem seguro viagem que cubra todo o período da reserva');
      }
    }

    const requiredPassportExpiry = addMonthsIso(String(booking.return_date), 6);

    for (const tr of travelers) {
      const docs = this.db
        .prepare('SELECT * FROM travel_documents WHERE traveler_id = ?')
        .all(Number(tr.traveler_id)) as Record<string, unknown>[];

      const issues: string[] = [];
      if (isInternational) {
        const passports = docs.filter((d) => d.doc_type === DocumentTypes.PASSAPORTE);
        if (passports.length === 0) {
          issues.push('Passaporte não cadastrado');
        } else {
          const validPassport = passports.find(
            (p) => p.expiry_date && String(p.expiry_date) >= requiredPassportExpiry,
          );
          if (!validPassport) {
            issues.push(
              `Passaporte expira antes do mínimo exigido (${requiredPassportExpiry} — 6 meses após retorno)`,
            );
          }
        }
        const expiredVisas = docs.filter(
          (d) =>
            d.doc_type === DocumentTypes.VISTO &&
            d.expiry_date &&
            String(d.expiry_date) < String(booking.return_date),
        );
        if (expiredVisas.length > 0) {
          issues.push('Visto vencido antes da data de retorno da viagem');
        }
      }

      if (issues.length > 0) {
        blockers.push(`Passageiro '${tr.full_name}': ${issues.join('; ')}`);
      }
      travelerChecks.push({
        traveler_id: tr.traveler_id,
        full_name: tr.full_name,
        documents_count: docs.length,
        ok: issues.length === 0,
        issues,
      });
    }

    const overdueCount = receivables.filter(
      (r) =>
        r.status === 'atrasado' ||
        ((r.status === 'pendente' || r.status === 'parcial') && String(r.due_date) < refDate),
    ).length;
    if (overdueCount > 0) {
      blockers.push(`Há ${overdueCount} parcela(s) financeira(s) em atraso`);
    }

    if (receivables.length === 0 && Number(booking.total_sell_cents) > 0) {
      warnings.push('Reserva ainda não possui plano de contas a receber gerado');
    }

    return {
      booking_id: bookingId,
      booking_code: booking.code,
      as_of_date: refDate,
      is_international: isInternational,
      required_passport_min_expiry: isInternational ? requiredPassportExpiry : null,
      ready: blockers.length === 0,
      blockers,
      warnings,
      traveler_checks: travelerChecks,
    };
  }

  generateVoucher(ctx: RequestContext, bookingId: number): Record<string, unknown> {
    assertRole(ctx.user, [Roles.ADMIN, Roles.GERENTE, Roles.CONSULTOR, Roles.OPERACIONAL]);
    const booking = this.getBookingById(bookingId);
    if (!VOUCHER_STATUSES.has(String(booking.status))) {
      throw new ConflictError(
        `Voucher só pode ser emitido a partir de reserva 'confirmada' (atual: '${booking.status}')`,
      );
    }

    const customer = this.crm.getCustomerById(Number(booking.customer_id));
    const rooming = this.getRoomingList(bookingId);
    const readiness = this.checkPreDepartureReadiness(bookingId);

    const voucherNumber = `VCH-${String(booking.code)}-${booking.id}`;
    recordAudit(this.db, {
      actorId: ctx.user.id,
      action: 'VOUCHER_GENERATE',
      entityType: 'booking',
      entityId: bookingId,
      after: { voucher_number: voucherNumber },
    });

    return {
      voucher_number: voucherNumber,
      generated_at: nowIso(),
      agency: getAgencyBranding(this.db),
      booking: {
        id: booking.id,
        code: booking.code,
        title: booking.title,
        destination: booking.destination,
        country: booking.country,
        departure_date: booking.departure_date,
        return_date: booking.return_date,
        status: booking.status,
      },
      customer: {
        id: customer.id,
        name: customer.name,
        document: customer.document,
        email: customer.email,
        phone: customer.phone,
      },
      services: (booking.items as Record<string, unknown>[]).filter(
        (it) => it.status !== BookingItemStatuses.CANCELADO,
      ),
      rooming,
      itinerary: booking.itinerary,
      insurances: this.listBookingInsurances(bookingId).filter((ins) => ins.status === 'ativa'),
      readiness,
    };
  }

  createShareLink(
    ctx: RequestContext,
    bookingId: number,
    expiresInDays = 14,
    forceNew = false,
  ): ShareLinkRecord {
    assertRole(ctx.user, [Roles.ADMIN, Roles.GERENTE, Roles.CONSULTOR, Roles.OPERACIONAL]);
    const booking = this.getBookingById(bookingId);
    if (!VOUCHER_STATUSES.has(String(booking.status))) {
      throw new ConflictError('O link do voucher exige uma reserva confirmada e não cancelada.');
    }
    return createOrReuseShareLink(this.db, ctx, 'booking', bookingId, expiresInDays, forceNew);
  }

  getPublicVoucherByToken(token: string): Record<string, unknown> {
    const link = resolveShareLink(this.db, token, 'booking');
    const bookingId = link.entity_id;
    const booking = this.getBookingById(bookingId);
    if (!VOUCHER_STATUSES.has(String(booking.status))) {
      throw new ConflictError(
        `Voucher público disponível somente após confirmação da reserva (atual: '${booking.status}')`,
      );
    }

    const customer = this.crm.getCustomerById(Number(booking.customer_id));
    const roomingRaw = this.getRoomingList(bookingId);
    const sanitizeTraveler = (tr: Record<string, unknown>) => ({
      full_name: String(tr.full_name),
      category: String(tr.category),
      room_label: (tr.room_label as string | null) ?? null,
      room_type: (tr.room_type as string | null) ?? null,
    });

    const rawRooms = roomingRaw.rooms as Array<{
      room_label: string;
      room_type: string | null;
      travelers: Record<string, unknown>[];
    }>;
    const rawUnassigned = roomingRaw.unassigned_travelers as Record<string, unknown>[];
    const rawServices = (booking.items as Record<string, unknown>[]).filter(
      (it) => it.status !== BookingItemStatuses.CANCELADO,
    );
    const rawItinerary = booking.itinerary as Record<string, unknown>[];

    return {
      share_token: link.token,
      expires_at: link.expires_at,
      voucher_number: `VCH-${String(booking.code)}-${bookingId}`,
      generated_at: nowIso(),
      agency: getAgencyBranding(this.db),
      booking: {
        code: String(booking.code),
        title: String(booking.title),
        destination: String(booking.destination),
        country: String(booking.country),
        is_international: Boolean(booking.is_international),
        departure_date: String(booking.departure_date),
        return_date: String(booking.return_date),
        status: String(booking.status),
      },
      customer: {
        name: String(customer.name),
      },
      services: rawServices.map((s) => ({
        service_type: String(s.service_type),
        supplier_name: String(s.supplier_name),
        description: String(s.description),
        quantity: Number(s.quantity),
        pnr_code: (s.pnr_code as string | null) ?? null,
        ticket_number: (s.ticket_number as string | null) ?? null,
        status: String(s.status),
      })),
      rooming: {
        rooms: rawRooms.map((r) => ({
          room_label: r.room_label,
          room_type: r.room_type,
          travelers: r.travelers.map(sanitizeTraveler),
        })),
        unassigned_travelers: rawUnassigned.map(sanitizeTraveler),
      },
      itinerary: rawItinerary.map((d) => ({
        day_number: Number(d.day_number),
        day_date: (d.day_date as string | null) ?? null,
        title: String(d.title),
        description: String(d.description),
        location: (d.location as string | null) ?? null,
      })),
      insurances: this.listBookingInsurances(bookingId)
        .filter((ins) => ins.status === 'ativa')
        .map((ins) => ({
          insurer_name: String(ins.insurer_name),
          plan_name: String(ins.plan_name),
          policy_number: String(ins.policy_number),
          coverage_start: String(ins.coverage_start),
          coverage_end: String(ins.coverage_end),
          medical_coverage_usd: ins.medical_coverage_usd !== null ? Number(ins.medical_coverage_usd) : null,
          emergency_phone: (ins.emergency_phone as string | null) ?? null,
        })),
      notes: this.listBookingNotes(bookingId, 'cliente').map((n) => ({
        author_name: String(n.author_name),
        content: String(n.content),
        created_at: String(n.created_at),
      })),
    };
  }

  addBookingInsurance(
    ctx: RequestContext,
    bookingId: number,
    input: BookingInsuranceInput,
  ): Record<string, unknown> {
    assertRole(ctx.user, [Roles.ADMIN, Roles.GERENTE, Roles.CONSULTOR, Roles.OPERACIONAL]);
    const booking = this.getBookingById(bookingId);
    if (booking.status === BookingStatuses.CANCELADA) {
      throw new ConflictError('Reserva cancelada não pode receber apólice de seguro');
    }
    const fields = this.insuranceFields(input);

    const res = this.db
      .prepare(
        `INSERT INTO booking_insurances
         (booking_id, insurer_name, plan_name, policy_number, coverage_start, coverage_end, medical_coverage_usd, emergency_phone, status, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'ativa', ?)`,
      )
      .run(bookingId, ...fields, nowIso());

    const createdId = Number(res.lastInsertRowid);
    recordAudit(this.db, {
      actorId: ctx.user.id,
      action: 'BOOKING_INSURANCE_ADD',
      entityType: 'booking_insurance',
      entityId: createdId,
      after: { booking_id: bookingId, insurer_name: fields[0], policy_number: fields[2] },
    });

    return this.db
      .prepare('SELECT * FROM booking_insurances WHERE id = ?')
      .get(createdId) as Record<string, unknown>;
  }

  private insuranceFields(input: BookingInsuranceInput) {
    const start = assertIsoDate(input.coverage_start, 'coverage_start');
    const end = assertIsoDate(input.coverage_end, 'coverage_end');
    if (end < start) throw new ValidationError('coverage_end deve ser >= coverage_start');
    return [
      assertNonEmpty(input.insurer_name, 'insurer_name'),
      assertNonEmpty(input.plan_name, 'plan_name'),
      assertNonEmpty(input.policy_number, 'policy_number'),
      start,
      end,
      input.medical_coverage_usd == null ? null : assertNonNegativeInt(input.medical_coverage_usd, 'medical_coverage_usd'),
      input.emergency_phone?.trim() || null,
    ] as const;
  }

  private getBookingInsurance(bookingId: number, insuranceId: number) {
    const row = this.db
      .prepare('SELECT * FROM booking_insurances WHERE id = ? AND booking_id = ?')
      .get(insuranceId, bookingId) as (BookingInsuranceInput & { id: number; status: string }) | undefined;
    if (!row) throw new NotFoundError('Apólice da reserva', insuranceId);
    return row;
  }

  updateBookingInsurance(
    ctx: RequestContext,
    bookingId: number,
    insuranceId: number,
    input: Partial<BookingInsuranceInput>,
  ) {
    assertRole(ctx.user, [Roles.ADMIN, Roles.GERENTE, Roles.CONSULTOR, Roles.OPERACIONAL]);
    return runInImmediateTransaction(this.db, () => {
      if (this.getBookingById(bookingId).status === BookingStatuses.CANCELADA) {
        throw new ConflictError('Reserva cancelada não aceita editar apólices.');
      }
      const before = this.getBookingInsurance(bookingId, insuranceId);
      if (before.status !== 'ativa') throw new ConflictError('Apólice cancelada não pode ser editada.');
      const fields = this.insuranceFields({ ...before, ...input });
      this.db
        .prepare(
          `UPDATE booking_insurances SET insurer_name = ?, plan_name = ?, policy_number = ?,
             coverage_start = ?, coverage_end = ?, medical_coverage_usd = ?, emergency_phone = ?
           WHERE id = ? AND booking_id = ?`,
        )
        .run(...fields, insuranceId, bookingId);
      const after = this.getBookingInsurance(bookingId, insuranceId);
      recordAudit(this.db, {
        actorId: ctx.user.id,
        action: 'BOOKING_INSURANCE_UPDATE',
        entityType: 'booking_insurance',
        entityId: insuranceId,
        before,
        after,
      });
      return after;
    });
  }

  cancelBookingInsurance(ctx: RequestContext, bookingId: number, insuranceId: number) {
    assertRole(ctx.user, [Roles.ADMIN, Roles.GERENTE, Roles.CONSULTOR, Roles.OPERACIONAL]);
    return runInImmediateTransaction(this.db, () => {
      const before = this.getBookingInsurance(bookingId, insuranceId);
      if (before.status === 'cancelada') return before;
      this.db
        .prepare("UPDATE booking_insurances SET status = 'cancelada' WHERE id = ? AND booking_id = ?")
        .run(insuranceId, bookingId);
      const after = this.getBookingInsurance(bookingId, insuranceId);
      recordAudit(this.db, {
        actorId: ctx.user.id,
        action: 'BOOKING_INSURANCE_CANCEL',
        entityType: 'booking_insurance',
        entityId: insuranceId,
        before,
        after,
      });
      return after;
    });
  }

  listBookingInsurances(bookingId: number): Record<string, unknown>[] {
    this.getBookingById(bookingId);
    return this.db
      .prepare('SELECT * FROM booking_insurances WHERE booking_id = ? ORDER BY id DESC')
      .all(bookingId) as Record<string, unknown>[];
  }

  addBookingNote(
    ctx: RequestContext,
    bookingId: number,
    input: { visibility?: 'interna' | 'cliente'; content: string },
  ): Record<string, unknown> {
    assertRole(ctx.user, [
      Roles.ADMIN,
      Roles.GERENTE,
      Roles.CONSULTOR,
      Roles.FINANCEIRO,
      Roles.OPERACIONAL,
    ]);
    this.getBookingById(bookingId);
    const visibility = input.visibility ?? 'interna';
    if (visibility !== 'interna' && visibility !== 'cliente') {
      throw new ValidationError("visibility deve ser 'interna' ou 'cliente'");
    }
    const content = assertNonEmpty(input.content, 'content');

    const res = this.db
      .prepare(
        `INSERT INTO booking_notes (booking_id, author_id, visibility, content, created_at)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run(bookingId, ctx.user.id, visibility, content, nowIso());

    const createdId = Number(res.lastInsertRowid);
    recordAudit(this.db, {
      actorId: ctx.user.id,
      action: 'BOOKING_NOTE_ADD',
      entityType: 'booking_note',
      entityId: createdId,
      after: { booking_id: bookingId, visibility },
    });

    return this.db
      .prepare(
        `SELECT bn.*, u.name AS author_name
         FROM booking_notes bn
         JOIN users u ON u.id = bn.author_id
         WHERE bn.id = ?`,
      )
      .get(createdId) as Record<string, unknown>;
  }

  listBookingNotes(bookingId: number, visibility?: string): Record<string, unknown>[] {
    this.getBookingById(bookingId);
    if (visibility) {
      return this.db
        .prepare(
          `SELECT bn.*, u.name AS author_name
           FROM booking_notes bn
           JOIN users u ON u.id = bn.author_id
           WHERE bn.booking_id = ? AND bn.visibility = ?
           ORDER BY bn.id DESC`,
        )
        .all(bookingId, visibility) as Record<string, unknown>[];
    }
    return this.db
      .prepare(
        `SELECT bn.*, u.name AS author_name
         FROM booking_notes bn
         JOIN users u ON u.id = bn.author_id
         WHERE bn.booking_id = ?
         ORDER BY bn.id DESC`,
      )
      .all(bookingId) as Record<string, unknown>[];
  }

  private sanitizePublicBookingView(bookingId: number): {
    agency: ReturnType<typeof getAgencyBranding>;
    booking: Record<string, unknown>;
    customer: { name: string };
    services: Array<Record<string, unknown>>;
    itinerary: Array<Record<string, unknown>>;
    insurances: Array<Record<string, unknown>>;
    notes: Array<Record<string, unknown>>;
  } {
    const booking = this.getBookingById(bookingId);
    const customer = this.crm.getCustomerById(Number(booking.customer_id));
    const rawServices = (booking.items as Record<string, unknown>[]).filter(
      (it) => it.status !== BookingItemStatuses.CANCELADO,
    );
    const rawItinerary = booking.itinerary as Record<string, unknown>[];

    return {
      agency: getAgencyBranding(this.db),
      booking: {
        id: Number(booking.id),
        code: String(booking.code),
        title: String(booking.title),
        destination: String(booking.destination),
        country: String(booking.country),
        is_international: Boolean(booking.is_international),
        departure_date: String(booking.departure_date),
        return_date: String(booking.return_date),
        status: String(booking.status),
      },
      customer: {
        name: String(customer.name),
      },
      services: rawServices.map((s) => ({
        service_type: String(s.service_type),
        supplier_name: String(s.supplier_name),
        description: String(s.description),
        quantity: Number(s.quantity),
        pnr_code: (s.pnr_code as string | null) ?? null,
        ticket_number: (s.ticket_number as string | null) ?? null,
        status: String(s.status),
      })),
      itinerary: rawItinerary.map((d) => ({
        day_number: Number(d.day_number),
        day_date: (d.day_date as string | null) ?? null,
        title: String(d.title),
        description: String(d.description),
        location: (d.location as string | null) ?? null,
      })),
      insurances: this.listBookingInsurances(bookingId)
        .filter((ins) => ins.status === 'ativa')
        .map((ins) => ({
          insurer_name: String(ins.insurer_name),
          plan_name: String(ins.plan_name),
          policy_number: String(ins.policy_number),
          coverage_start: String(ins.coverage_start),
          coverage_end: String(ins.coverage_end),
          medical_coverage_usd:
            ins.medical_coverage_usd !== null ? Number(ins.medical_coverage_usd) : null,
          emergency_phone: (ins.emergency_phone as string | null) ?? null,
        })),
      notes: this.listBookingNotes(bookingId, 'cliente').map((n) => ({
        author_name: String(n.author_name),
        content: String(n.content),
        created_at: String(n.created_at),
      })),
    };
  }

  trackBookingPublic(input: {
    booking_code: string;
    verification?: string;
    email?: string;
    document_last4?: string;
  }): Record<string, unknown> {
    const code = typeof input.booking_code === 'string' ? input.booking_code.trim().toUpperCase() : '';
    const rawVerify = input.verification ?? input.email ?? input.document_last4 ?? '';
    const verification = typeof rawVerify === 'string' ? rawVerify.trim() : '';
    const invalidCredentials = () => new AuthError('Código da reserva ou dados de verificação inválidos');
    if (!code || !verification || code.length > 64 || verification.length > 254) throw invalidCredentials();

    const row = this.db
      .prepare(
        `SELECT b.id AS booking_id, c.email AS customer_email, c.document AS customer_document
         FROM bookings b
         JOIN customers c ON c.id = b.customer_id
         WHERE UPPER(b.code) = ? AND c.anonymized_at IS NULL`,
      )
      .get(code) as
      | { booking_id: number; customer_email: string; customer_document: string }
      | undefined;

    if (!row) {
      throw invalidCredentials();
    }

    const emailMatch = verification.trim().toLowerCase() === row.customer_email.trim().toLowerCase();
    const digitsInput = onlyDigits(verification);
    const docDigits = onlyDigits(row.customer_document);
    const hasDocument = /^(?:\d{11}|\d{14})$/.test(row.customer_document);
    const last4Match = hasDocument && /^\d{4}$/.test(verification) && digitsInput === docDigits.slice(-4);

    if (!emailMatch && !last4Match) {
      throw invalidCredentials();
    }

    const view = this.sanitizePublicBookingView(row.booking_id);
    const readiness = this.checkPreDepartureReadiness(row.booking_id);
    const activeLink = VOUCHER_STATUSES.has(String(view.booking.status))
      ? getActiveShareLink(this.db, 'booking', row.booking_id) : null;
    const { id: _internalId, ...publicBooking } = view.booking;

    return {
      agency: view.agency,
      booking: publicBooking,
      customer: view.customer,
      checklist: {
        ready: readiness.ready,
        pending_count: readiness.blockers.length,
        warning_count: readiness.warnings.length,
      },
      voucher_share_token: activeLink?.token ?? null,
      services: view.services,
      itinerary: view.itinerary,
      insurances: view.insurances,
      notes: view.notes,
    };
  }

  private buildIcalForBookingId(bookingId: number): { filename: string; ics: string } {
    const view = this.sanitizePublicBookingView(bookingId);
    const agencyName = String(view.agency.trade_name ?? 'Minha Agência');
    const booking = view.booking as {
      id: number;
      code: string;
      title: string;
      destination: string;
      country: string;
      departure_date: string;
      return_date: string;
      status: string;
    };
    const ics = buildBookingIcal({
      agencyName,
      booking,
      services: view.services as Array<{
        service_type: string;
        supplier_name: string;
        description: string;
        pnr_code?: string | null;
        ticket_number?: string | null;
      }>,
      itinerary: view.itinerary as Array<{
        day_number: number;
        day_date?: string | null;
        title: string;
        description: string;
        location?: string | null;
      }>,
      insurances: view.insurances as Array<{
        insurer_name: string;
        plan_name: string;
        policy_number: string;
        emergency_phone?: string | null;
      }>,
    });
    return {
      filename: `${booking.code.toLowerCase()}.ics`,
      ics,
    };
  }

  exportBookingIcal(ctx: RequestContext, bookingId: number): { filename: string; ics: string } {
    assertRole(ctx.user, [
      Roles.ADMIN,
      Roles.GERENTE,
      Roles.CONSULTOR,
      Roles.OPERACIONAL,
      Roles.FINANCEIRO,
    ]);
    return this.buildIcalForBookingId(bookingId);
  }

  exportPublicVoucherIcal(token: string): { filename: string; ics: string } {
    const link = resolveShareLink(this.db, token, 'booking');
    const booking = this.getBookingById(link.entity_id);
    if (!VOUCHER_STATUSES.has(String(booking.status))) {
      throw new ConflictError(
        `Calendário público disponível somente após confirmação da reserva (atual: '${booking.status}')`,
      );
    }
    return this.buildIcalForBookingId(link.entity_id);
  }
}
