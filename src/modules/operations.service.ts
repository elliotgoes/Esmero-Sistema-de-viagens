import type { DatabaseSync } from 'node:sqlite';
import { getAgencyBranding, getPixSettings, type AgencyBranding } from '../agency.ts';
import { canIssuePix, validatePixSettings, type PixSettings } from '../pix.ts';
import { recordAudit } from '../audit.ts';
import { runInTransaction } from '../database.ts';
import {
  ConflictError,
  NotFoundError,
  PolicyViolationError,
  ValidationError,
} from '../errors.ts';
import { formatBrl } from '../money.ts';
import { assertRole } from '../security.ts';
import { csvSafeCell } from '../csv.ts';
import type { IncidentStatus, RequestContext } from '../types.ts';
import {
  BookingItemStatuses,
  BookingStatuses,
  CustomerTypes,
  DocumentTypes,
  IncidentStatuses,
  Roles,
} from '../types.ts';
import {
  addDaysIso,
  addMonthsIso,
  assertEmail,
  assertIsoDate,
  assertNonEmpty,
  assertNonNegativeInt,
  assertNumberInRange,
  assertPositiveInt,
  diffDaysIso,
  isValidCnpj,
  nowIso,
  onlyDigits,
  todayIso,
} from '../validators.ts';
import { BookingsService } from './bookings.service.ts';
import { CatalogService } from './catalog.service.ts';
import { CrmService } from './crm.service.ts';

const VALID_INCIDENT_STATUSES = new Set<string>(Object.values(IncidentStatuses));

export class OperationsService {
  private readonly db: DatabaseSync;
  private readonly bookings: BookingsService;
  private readonly crm: CrmService;
  private readonly catalog: CatalogService;

  constructor(db: DatabaseSync) {
    this.db = db;
    this.bookings = new BookingsService(db);
    this.crm = new CrmService(db);
    this.catalog = new CatalogService(db);
  }

  private insertAlertIfMissing(input: {
    bookingId?: number | null;
    quoteId?: number | null;
    travelerId?: number | null;
    alertType: string;
    severity: 'baixa' | 'media' | 'alta' | 'critica';
    message: string;
    dueDate?: string | null;
  }): boolean {
    const existing = this.db
      .prepare(
        `SELECT id FROM operational_alerts
         WHERE status = 'aberto'
           AND alert_type = ?
           AND COALESCE(booking_id, -1) = COALESCE(?, -1)
           AND COALESCE(quote_id, -1) = COALESCE(?, -1)
           AND COALESCE(traveler_id, -1) = COALESCE(?, -1)`,
      )
      .get(
        input.alertType,
        input.bookingId ?? null,
        input.quoteId ?? null,
        input.travelerId ?? null,
      );
    if (existing) {
      // O alerta segue o mesmo, mas os dias e as quantidades do texto mudam a cada varredura.
      this.db
        .prepare('UPDATE operational_alerts SET message = ?, due_date = ? WHERE id = ?')
        .run(input.message, input.dueDate ?? null, Number(existing.id));
      return false;
    }

    this.db
      .prepare(
        `INSERT INTO operational_alerts (booking_id, quote_id, traveler_id, alert_type, severity, message, due_date, status, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'aberto', ?)`,
      )
      .run(
        input.bookingId ?? null,
        input.quoteId ?? null,
        input.travelerId ?? null,
        input.alertType,
        input.severity,
        input.message,
        input.dueDate ?? null,
        nowIso(),
      );
    return true;
  }

  scanOperationalAlerts(ctx: RequestContext, asOfDate = todayIso()): Record<string, unknown> {
    assertRole(ctx.user, [Roles.ADMIN, Roles.GERENTE, Roles.OPERACIONAL, Roles.CONSULTOR]);
    const refDate = assertIsoDate(asOfDate, 'as_of_date');
    let createdCount = 0;

    runInTransaction(this.db, () => {
      const activeBookings = this.db
        .prepare(
          `SELECT * FROM bookings WHERE status NOT IN ('concluida', 'cancelada')`,
        )
        .all() as Record<string, unknown>[];

      for (const b of activeBookings) {
        const bookingId = Number(b.id);
        const daysToDep = diffDaysIso(refDate, String(b.departure_date));

        // 1) Check-in janela 48h
        if (daysToDep >= 0 && daysToDep <= 2) {
          if (
            this.insertAlertIfMissing({
              bookingId,
              alertType: 'CHECKIN_JANELA',
              severity: 'alta',
              message: `Check-in da reserva ${b.code} (${b.destination}) aberto: embarque em ${daysToDep} dia(s)`,
              dueDate: String(b.departure_date),
            })
          ) {
            createdCount++;
          }
        }

        // 2) PNR pendente <= 7 dias
        if (daysToDep <= 7) {
          const pendingItems = this.db
            .prepare(
              `SELECT COUNT(*) AS cnt FROM booking_items
               WHERE booking_id = ? AND status != ? AND (pnr_code IS NULL OR status = ?)`,
            )
            .get(bookingId, BookingItemStatuses.CANCELADO, BookingItemStatuses.SOLICITADO) as {
            cnt: number;
          };
          if (pendingItems.cnt > 0) {
            if (
              this.insertAlertIfMissing({
                bookingId,
                alertType: 'PNR_PENDENTE',
                severity: 'critica',
                message: `Reserva ${b.code} ${daysToDep < 0 ? `embarcou há ${-daysToDep}` : `embarca em ${daysToDep}`} dia(s) com ${pendingItems.cnt} item(ns) sem PNR/emissão`,
                dueDate: String(b.departure_date),
              })
            ) {
              createdCount++;
            }
          }
        }

        // 3) Passaporte vencendo / ausente em viagem internacional
        if (Number(b.is_international) === 1) {
          const reqExpiry = addMonthsIso(String(b.return_date), 6);
          const travelers = this.db
            .prepare(
              `SELECT t.id, t.full_name FROM booking_travelers bt
               JOIN travelers t ON t.id = bt.traveler_id WHERE bt.booking_id = ?`,
            )
            .all(bookingId) as { id: number; full_name: string }[];
          for (const tr of travelers) {
            const okDoc = this.db
              .prepare(
                `SELECT id FROM travel_documents
                 WHERE traveler_id = ? AND doc_type = ? AND expiry_date >= ?`,
              )
              .get(tr.id, DocumentTypes.PASSAPORTE, reqExpiry);
            if (!okDoc) {
              if (
                this.insertAlertIfMissing({
                  bookingId,
                  travelerId: tr.id,
                  alertType: 'PASSAPORTE_VENCENDO',
                  severity: 'critica',
                  message: `Viajante '${tr.full_name}' na reserva ${b.code} sem passaporte válido até ${reqExpiry}`,
                  dueDate: String(b.departure_date),
                })
              ) {
                createdCount++;
              }
            }
          }
        }

        // 4) Inadimplência
        const overdue = this.db
          .prepare(
            `SELECT COUNT(*) AS cnt FROM receivables
             WHERE booking_id = ? AND (status = 'atrasado' OR (status IN ('pendente', 'parcial') AND due_date < ?))`,
          )
          .get(bookingId, refDate) as { cnt: number };
        if (overdue.cnt > 0) {
          if (
            this.insertAlertIfMissing({
              bookingId,
              alertType: 'INADIMPLENCIA',
              severity: 'alta',
              message: `Reserva ${b.code} possui ${overdue.cnt} parcela(s) vencida(s)`,
              dueDate: refDate,
            })
          ) {
            createdCount++;
          }
        }
      }

      // 5) Cotações expirando em <= 2 dias
      const activeQuotes = this.db
        .prepare(
          `SELECT id, code, valid_until FROM quotes WHERE status IN ('rascunho', 'aguardando_aprovacao', 'enviada')`,
        )
        .all() as { id: number; code: string; valid_until: string }[];
      for (const q of activeQuotes) {
        const diff = diffDaysIso(refDate, q.valid_until);
        if (diff >= 0 && diff <= 2) {
          if (
            this.insertAlertIfMissing({
              quoteId: q.id,
              alertType: 'COTACAO_EXPIRANDO',
              severity: 'media',
              message: `Cotação ${q.code} vence em ${diff} dia(s) (${q.valid_until})`,
              dueDate: q.valid_until,
            })
          ) {
            createdCount++;
          }
        }
      }
    });

    return {
      as_of_date: refDate,
      new_alerts_created: createdCount,
      open_alerts: this.listAlerts('aberto'),
    };
  }

  listAlerts(status?: string): Record<string, unknown>[] {
    if (status) {
      return this.db
        .prepare('SELECT * FROM operational_alerts WHERE status = ? ORDER BY id DESC')
        .all(status) as Record<string, unknown>[];
    }
    return this.db.prepare('SELECT * FROM operational_alerts ORDER BY id DESC').all() as Record<
      string,
      unknown
    >[];
  }

  resolveAlert(
    ctx: RequestContext,
    alertId: number,
    resolutionStatus: 'resolvido' | 'ignorado' = 'resolvido',
  ): Record<string, unknown> {
    assertRole(ctx.user, [Roles.ADMIN, Roles.GERENTE, Roles.OPERACIONAL, Roles.CONSULTOR, Roles.FINANCEIRO]);
    const alert = this.db
      .prepare('SELECT * FROM operational_alerts WHERE id = ?')
      .get(alertId) as Record<string, unknown> | undefined;
    if (!alert) throw new NotFoundError('Alerta operacional', alertId);

    this.db
      .prepare('UPDATE operational_alerts SET status = ?, resolved_by = ?, resolved_at = ? WHERE id = ?')
      .run(resolutionStatus, ctx.user.id, nowIso(), alertId);

    return this.db
      .prepare('SELECT * FROM operational_alerts WHERE id = ?')
      .get(alertId) as Record<string, unknown>;
  }

  createIncident(
    ctx: RequestContext,
    bookingId: number,
    input: {
      category: string;
      severity: 'baixa' | 'media' | 'alta' | 'critica';
      description: string;
    },
  ): Record<string, unknown> {
    assertRole(ctx.user, [Roles.ADMIN, Roles.GERENTE, Roles.OPERACIONAL, Roles.CONSULTOR]);
    this.bookings.getBookingById(bookingId);
    const category = assertNonEmpty(input.category, 'category');
    const description = assertNonEmpty(input.description, 'description');

    const res = this.db
      .prepare(
        `INSERT INTO incidents (booking_id, reported_by, category, severity, description, status, created_at)
         VALUES (?, ?, ?, ?, ?, 'aberta', ?)`,
      )
      .run(bookingId, ctx.user.id, category, input.severity, description, nowIso());

    const created = this.db
      .prepare('SELECT * FROM incidents WHERE id = ?')
      .get(Number(res.lastInsertRowid)) as Record<string, unknown>;

    recordAudit(this.db, {
      actorId: ctx.user.id,
      action: 'INCIDENT_CREATE',
      entityType: 'incident',
      entityId: Number(created.id),
      after: created,
    });
    return created;
  }

  updateIncident(
    ctx: RequestContext,
    incidentId: number,
    input: {
      status?: IncidentStatus;
      resolution_notes?: string;
      compensation_cents?: number;
    },
  ): Record<string, unknown> {
    assertRole(ctx.user, [Roles.ADMIN, Roles.GERENTE, Roles.OPERACIONAL]);
    const inc = this.db.prepare('SELECT * FROM incidents WHERE id = ?').get(incidentId) as
      | Record<string, unknown>
      | undefined;
    if (!inc) throw new NotFoundError('Ocorrência', incidentId);

    const nextStatus = input.status ?? (String(inc.status) as IncidentStatus);
    if (!VALID_INCIDENT_STATUSES.has(nextStatus)) {
      throw new ValidationError(`Status de ocorrência inválido: ${nextStatus}`);
    }
    const compensation =
      input.compensation_cents !== undefined
        ? assertNonNegativeInt(input.compensation_cents, 'compensation_cents')
        : Number(inc.compensation_cents);

    const resolvedAt =
      nextStatus === IncidentStatuses.RESOLVIDA ? nowIso() : (inc.resolved_at as string | null);

    this.db
      .prepare(
        `UPDATE incidents SET status = ?, resolution_notes = ?, compensation_cents = ?, resolved_at = ? WHERE id = ?`,
      )
      .run(
        nextStatus,
        input.resolution_notes !== undefined
          ? input.resolution_notes.trim() || null
          : (inc.resolution_notes as string | null),
        compensation,
        resolvedAt,
        incidentId,
      );

    return this.db.prepare('SELECT * FROM incidents WHERE id = ?').get(incidentId) as Record<
      string,
      unknown
    >;
  }

  listIncidents(status?: string): Record<string, unknown>[] {
    if (status) {
      return this.db
        .prepare('SELECT * FROM incidents WHERE status = ? ORDER BY id DESC')
        .all(status) as Record<string, unknown>[];
    }
    return this.db.prepare('SELECT * FROM incidents ORDER BY id DESC').all() as Record<
      string,
      unknown
    >[];
  }

  submitNps(
    ctx: RequestContext,
    bookingId: number,
    input: { score: number; comment?: string; would_recommend?: boolean },
  ): Record<string, unknown> {
    assertRole(ctx.user, [Roles.ADMIN, Roles.GERENTE, Roles.CONSULTOR, Roles.OPERACIONAL]);
    const booking = this.bookings.getBookingById(bookingId);
    if (
      booking.status !== BookingStatuses.CONCLUIDA &&
      booking.status !== BookingStatuses.EM_VIAGEM
    ) {
      throw new ConflictError(
        `Avaliação NPS só permitida para viagem 'em_viagem' ou 'concluida' (atual: '${booking.status}')`,
      );
    }
    const existing = this.db
      .prepare('SELECT id FROM nps_feedback WHERE booking_id = ?')
      .get(bookingId);
    if (existing) {
      throw new ConflictError(`Reserva ${bookingId} já possui avaliação NPS registrada`);
    }

    const score = assertNumberInRange(Math.trunc(input.score), 0, 10, 'score');
    const res = this.db
      .prepare(
        `INSERT INTO nps_feedback (booking_id, customer_id, score, comment, would_recommend, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(
        bookingId,
        Number(booking.customer_id),
        score,
        input.comment?.trim() || null,
        input.would_recommend === false ? 0 : 1,
        nowIso(),
      );

    return this.db
      .prepare('SELECT * FROM nps_feedback WHERE id = ?')
      .get(Number(res.lastInsertRowid)) as Record<string, unknown>;
  }

  getNpsReport(): Record<string, unknown> {
    const rows = this.db
      .prepare(
        `SELECT n.*, b.destination, b.code AS booking_code
         FROM nps_feedback n
         JOIN bookings b ON b.id = n.booking_id
         ORDER BY n.id DESC`,
      )
      .all() as Record<string, unknown>[];

    const total = rows.length;
    const promoters = rows.filter((r) => Number(r.score) >= 9).length;
    const passives = rows.filter((r) => Number(r.score) >= 7 && Number(r.score) <= 8).length;
    const detractors = rows.filter((r) => Number(r.score) <= 6).length;
    const nps =
      total > 0 ? Number((((promoters - detractors) / total) * 100).toFixed(2)) : 0;
    const avgScore =
      total > 0
        ? Number((rows.reduce((acc, r) => acc + Number(r.score), 0) / total).toFixed(2))
        : 0;

    return {
      total_responses: total,
      promoters,
      passives,
      detractors,
      nps_score: nps,
      average_score: avgScore,
      responses: rows,
    };
  }

  upsertCorporatePolicy(
    ctx: RequestContext,
    input: {
      customer_id: number;
      cost_center_code: string;
      cost_center_name: string;
      max_total_booking_cents: number;
      max_flight_cents?: number;
      max_daily_hotel_cents?: number;
      requires_manager_approval?: boolean;
    },
  ): Record<string, unknown> {
    assertRole(ctx.user, [Roles.ADMIN, Roles.GERENTE, Roles.FINANCEIRO]);
    const customer = this.crm.getCustomerById(input.customer_id);
    if (customer.type !== CustomerTypes.PJ) {
      throw new PolicyViolationError('Políticas corporativas aplicam-se apenas a clientes PJ');
    }
    const ccCode = assertNonEmpty(input.cost_center_code, 'cost_center_code').toUpperCase();
    const ccName = assertNonEmpty(input.cost_center_name, 'cost_center_name');
    const maxTotal = assertPositiveInt(input.max_total_booking_cents, 'max_total_booking_cents');
    const maxFlight =
      input.max_flight_cents !== undefined
        ? assertPositiveInt(input.max_flight_cents, 'max_flight_cents')
        : null;
    const maxDaily =
      input.max_daily_hotel_cents !== undefined
        ? assertPositiveInt(input.max_daily_hotel_cents, 'max_daily_hotel_cents')
        : null;

    const existing = this.db
      .prepare('SELECT id FROM corporate_policies WHERE customer_id = ? AND cost_center_code = ?')
      .get(input.customer_id, ccCode) as { id: number } | undefined;

    if (existing) {
      this.db
        .prepare(
          `UPDATE corporate_policies
           SET cost_center_name = ?, max_total_booking_cents = ?, max_flight_cents = ?, max_daily_hotel_cents = ?, requires_manager_approval = ?, active = 1
           WHERE id = ?`,
        )
        .run(
          ccName,
          maxTotal,
          maxFlight,
          maxDaily,
          input.requires_manager_approval ? 1 : 0,
          existing.id,
        );
    } else {
      this.db
        .prepare(
          `INSERT INTO corporate_policies
           (customer_id, cost_center_code, cost_center_name, max_total_booking_cents, max_flight_cents, max_daily_hotel_cents, requires_manager_approval, active, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?)`,
        )
        .run(
          input.customer_id,
          ccCode,
          ccName,
          maxTotal,
          maxFlight,
          maxDaily,
          input.requires_manager_approval ? 1 : 0,
          nowIso(),
        );
    }

    return this.db
      .prepare('SELECT * FROM corporate_policies WHERE customer_id = ? AND cost_center_code = ?')
      .get(input.customer_id, ccCode) as Record<string, unknown>;
  }

  listCorporatePolicies(customerId?: number): Record<string, unknown>[] {
    if (customerId !== undefined) {
      return this.db
        .prepare('SELECT * FROM corporate_policies WHERE customer_id = ? ORDER BY id DESC')
        .all(customerId) as Record<string, unknown>[];
    }
    return this.db.prepare('SELECT * FROM corporate_policies ORDER BY id DESC').all() as Record<
      string,
      unknown
    >[];
  }

  addToPackageWaitlist(
    ctx: RequestContext,
    packageId: number,
    input: { customer_id: number; seats_requested: number; notes?: string },
  ): Record<string, unknown> {
    assertRole(ctx.user, [Roles.ADMIN, Roles.GERENTE, Roles.CONSULTOR, Roles.OPERACIONAL]);
    const pkg = this.catalog.getPackageById(packageId);
    this.crm.getCustomerById(input.customer_id);
    const seats = assertPositiveInt(input.seats_requested, 'seats_requested');

    const available = Number(pkg.storefront_seats_available);
    if (available >= seats) {
      throw new ConflictError(
        `Pacote ainda possui ${available} vaga(s) disponíveis; não precisa de fila de espera`,
      );
    }

    const res = this.db
      .prepare(
        `INSERT INTO package_waitlist (package_id, customer_id, seats_requested, status, notes, created_at)
         VALUES (?, ?, ?, 'aguardando', ?, ?)`,
      )
      .run(packageId, input.customer_id, seats, input.notes?.trim() || null, nowIso());

    return this.db
      .prepare('SELECT * FROM package_waitlist WHERE id = ?')
      .get(Number(res.lastInsertRowid)) as Record<string, unknown>;
  }

  listWaitlist(packageId: number): Record<string, unknown>[] {
    this.catalog.getPackageById(packageId);
    return this.db
      .prepare(
        `SELECT w.*, COALESCE(c.name, o.buyer_name) AS customer_name, COALESCE(c.email, o.buyer_email) AS customer_email
         FROM package_waitlist w
         LEFT JOIN customers c ON c.id = w.customer_id
         LEFT JOIN package_orders o ON o.id = w.package_order_id
         WHERE w.package_id = ?
         ORDER BY w.id ASC`,
      )
      .all(packageId) as Record<string, unknown>[];
  }

  promoteNextWaitlist(ctx: RequestContext, packageId: number): Record<string, unknown> {
    assertRole(ctx.user, [Roles.ADMIN, Roles.GERENTE, Roles.OPERACIONAL]);
    const pkg = this.catalog.getPackageById(packageId);
    const available = Number(pkg.storefront_seats_available);
    if (available <= 0) {
      throw new ConflictError('Pacote sem vagas livres para promover fila de espera');
    }

    const candidate = this.db
      .prepare(
        `SELECT * FROM package_waitlist
         WHERE package_id = ? AND status = 'aguardando' AND seats_requested <= ?
         ORDER BY id ASC LIMIT 1`,
      )
      .get(packageId, available) as Record<string, unknown> | undefined;

    if (!candidate) {
      throw new NotFoundError('Nenhum interessado compatível na fila de espera');
    }
    if (candidate.package_order_id) {
      throw new ConflictError('O próximo pedido pode ser convertido em Pedidos da Vitrine.');
    }

    runInTransaction(this.db, () => {
      const changed = this.db
        .prepare("UPDATE package_waitlist SET status = 'promovido' WHERE id = ? AND status = 'aguardando'")
        .run(Number(candidate.id));
      if (!changed.changes) throw new ConflictError('A entrada da fila já foi atendida.');
      this.catalog.reservePackageSeats(packageId, Number(candidate.seats_requested));

      recordAudit(this.db, {
        actorId: ctx.user.id,
        action: 'WAITLIST_PROMOTE',
        entityType: 'package_waitlist',
        entityId: Number(candidate.id),
        after: { package_id: packageId, seats_reserved: candidate.seats_requested },
      });
    });

    return {
      promoted_entry: this.db
        .prepare('SELECT * FROM package_waitlist WHERE id = ?')
        .get(Number(candidate.id)),
      package: this.catalog.getPackageById(packageId),
    };
  }

  getExecutiveKpis(): Record<string, unknown> {
    const quotes = this.db
      .prepare(
        `SELECT
           COUNT(*) AS total,
           SUM(CASE WHEN status = 'convertida' THEN 1 ELSE 0 END) AS converted,
           SUM(CASE WHEN status = 'expirada' THEN 1 ELSE 0 END) AS expired,
           SUM(CASE WHEN status = 'rejeitada' THEN 1 ELSE 0 END) AS rejected
         FROM quotes WHERE status != 'substituida'`,
      )
      .get() as Record<string, number | null>;

    const bookings = this.db
      .prepare(
        `SELECT
           COUNT(*) AS total,
           SUM(CASE WHEN status != 'cancelada' THEN 1 ELSE 0 END) AS active_or_done,
           SUM(CASE WHEN status = 'cancelada' THEN 1 ELSE 0 END) AS cancelled,
           COALESCE(SUM(CASE WHEN status != 'cancelada' THEN total_sell_cents ELSE 0 END), 0) AS gross_revenue_cents,
           COALESCE(SUM(CASE WHEN status != 'cancelada' THEN total_cost_cents ELSE 0 END), 0) AS total_cost_cents,
           COALESCE(SUM(CASE WHEN status = 'cancelada' THEN MAX(0, MIN(cancellation_penalty_cents,
             total_paid_cents - refund_amount_cents - credit_issued_cents)) ELSE 0 END), 0) AS penalty_revenue_cents
         FROM bookings`,
      )
      .get() as Record<string, number | null>;

    const topDestinations = this.db
      .prepare(
        `SELECT destination, COUNT(*) AS bookings_count, SUM(total_sell_cents) AS revenue_cents
         FROM bookings
         WHERE status != 'cancelada'
         GROUP BY destination
         ORDER BY revenue_cents DESC
         LIMIT 5`,
      )
      .all() as Record<string, unknown>[];

    const consultantRanking = this.db
      .prepare(
        `SELECT u.id AS consultant_id, u.name,
                COUNT(b.id) AS bookings_count,
                COALESCE(SUM(b.total_sell_cents), 0) AS revenue_cents,
                COALESCE(SUM(b.total_sell_cents - b.total_cost_cents), 0) AS gross_margin_cents
         FROM users u
         LEFT JOIN bookings b ON b.consultant_id = u.id AND b.status != 'cancelada'
         WHERE u.role IN ('consultor', 'gerente', 'admin')
         GROUP BY u.id
         ORDER BY revenue_cents DESC`,
      )
      .all() as Record<string, unknown>[];

    const totalQuotes = quotes.total ?? 0;
    const convertedQuotes = quotes.converted ?? 0;
    const grossRevenue = bookings.gross_revenue_cents ?? 0;
    const totalCost = bookings.total_cost_cents ?? 0;
    const grossMargin = grossRevenue - totalCost;
    const workflow = this.db.prepare(`
      SELECT (SELECT COUNT(*) FROM customers) AS customers,
             (SELECT COUNT(*) FROM catalog_products) + (SELECT COUNT(*) FROM package_templates) AS catalog,
             (SELECT COUNT(*) FROM receivables WHERE paid_cents > 0 AND status <> 'cancelado') AS received
    `).get();

    return {
      workflow,
      quotes: {
        total: totalQuotes,
        converted: convertedQuotes,
        expired: quotes.expired ?? 0,
        rejected: quotes.rejected ?? 0,
        conversion_rate_pct:
          totalQuotes > 0 ? Number(((convertedQuotes / totalQuotes) * 100).toFixed(2)) : 0,
      },
      bookings: {
        total: bookings.total ?? 0,
        active_or_done: bookings.active_or_done ?? 0,
        cancelled: bookings.cancelled ?? 0,
        gross_revenue_cents: grossRevenue,
        total_cost_cents: totalCost,
        gross_margin_cents: grossMargin,
        average_margin_pct:
          grossRevenue > 0 ? Number(((grossMargin / grossRevenue) * 100).toFixed(2)) : 0,
        penalty_revenue_cents: bookings.penalty_revenue_cents ?? 0,
      },
      top_destinations: topDestinations,
      consultant_ranking: consultantRanking,
      nps: this.getNpsReport(),
    };
  }

  exportReport(
    type: 'bookings' | 'receivables' | 'payables',
    format: 'json' | 'csv' = 'json',
  ): { contentType: string; body: string } {
    let rows: Record<string, unknown>[];
    if (type === 'bookings') {
      rows = this.db.prepare('SELECT * FROM bookings ORDER BY id DESC').all() as Record<
        string,
        unknown
      >[];
    } else if (type === 'receivables') {
      rows = this.db.prepare('SELECT * FROM receivables ORDER BY id DESC').all() as Record<
        string,
        unknown
      >[];
    } else if (type === 'payables') {
      rows = this.db.prepare('SELECT * FROM payables ORDER BY id DESC').all() as Record<
        string,
        unknown
      >[];
    } else {
      throw new ValidationError(`Tipo de relatório inválido: ${String(type)}`);
    }

    if (format === 'json') {
      return {
        contentType: 'application/json; charset=utf-8',
        body: JSON.stringify(rows, null, 2),
      };
    }

    if (format !== 'csv') {
      throw new ValidationError(`Formato inválido: ${String(format)}`);
    }

    if (rows.length === 0) {
      return { contentType: 'text/csv; charset=utf-8', body: '' };
    }

    const firstRow = rows[0] ?? {};
    const headers = Object.keys(firstRow);
    const lines = [
      headers.join(','),
      ...rows.map((r) => headers.map((h) => csvSafeCell(r[h])).join(',')),
    ];
    return {
      contentType: 'text/csv; charset=utf-8',
      body: lines.join('\n'),
    };
  }

  globalSearch(ctx: RequestContext, rawQuery: string, limitPerGroup = 6): Record<string, unknown> {
    const q = rawQuery.trim();
    const limit = Math.min(Math.max(limitPerGroup, 1), 20);
    if (!q) {
      return { query: '', customers: [], travelers: [], quotes: [], bookings: [] };
    }
    const like = `%${q}%`;

    const customers = this.db
      .prepare(
        `SELECT id, type, name, document, email, vip_tier
         FROM customers
         WHERE name LIKE ? OR document LIKE ? OR email LIKE ? OR phone LIKE ?
         ORDER BY id DESC LIMIT ?`,
      )
      .all(like, like, like, like, limit) as Record<string, unknown>[];

    const travelers = this.db
      .prepare(
        `SELECT DISTINCT t.id, t.customer_id, t.full_name, t.category, t.birth_date
         FROM travelers t
         LEFT JOIN travel_documents td ON td.traveler_id = t.id
         WHERE t.full_name LIKE ? OR t.cpf LIKE ? OR td.doc_number LIKE ?
         ORDER BY t.id DESC LIMIT ?`,
      )
      .all(like, like, like, limit) as Record<string, unknown>[];

    const canSeeQuotes = ctx.user.role !== Roles.FINANCEIRO;
    const quotes = canSeeQuotes
      ? (this.db
          .prepare(
            `SELECT id, code, version, customer_id, title, destination, status, total_sell_cents
             FROM quotes
             WHERE code LIKE ? OR title LIKE ? OR destination LIKE ?
             ORDER BY id DESC LIMIT ?`,
          )
          .all(like, like, like, limit) as Record<string, unknown>[])
      : [];

    const bookings = this.db
      .prepare(
        `SELECT DISTINCT b.id, b.code, b.customer_id, b.title, b.destination, b.departure_date, b.status, b.total_sell_cents
         FROM bookings b
         LEFT JOIN booking_items bi ON bi.booking_id = b.id
         WHERE b.code LIKE ? OR b.title LIKE ? OR b.destination LIKE ? OR bi.pnr_code LIKE ?
         ORDER BY b.id DESC LIMIT ?`,
      )
      .all(like, like, like, like, limit) as Record<string, unknown>[];

    return { query: q, customers, travelers, quotes, bookings };
  }

  getOperationalCalendar(
    ctx: RequestContext,
    fromRaw?: string,
    toRaw?: string,
  ): Record<string, unknown> {
    const fromDate = fromRaw ? assertIsoDate(fromRaw, 'from') : todayIso();
    const toDate = toRaw ? assertIsoDate(toRaw, 'to') : addDaysIso(fromDate, 30);
    if (toDate < fromDate) {
      throw new ValidationError("Parâmetro 'to' deve ser maior ou igual a 'from'");
    }

    const events: Array<{
      date: string;
      event_type: string;
      entity_type: string;
      entity_id: number;
      code: string | null;
      title: string;
      subtitle: string;
      status: string;
    }> = [];

    const departures = this.db
      .prepare(
        `SELECT b.id, b.code, b.destination, b.departure_date, b.status, c.name AS customer_name
         FROM bookings b
         JOIN customers c ON c.id = b.customer_id
         WHERE b.status != 'cancelada' AND b.departure_date BETWEEN ? AND ?`,
      )
      .all(fromDate, toDate) as Record<string, unknown>[];
    for (const row of departures) {
      events.push({
        date: String(row.departure_date),
        event_type: 'embarque',
        entity_type: 'booking',
        entity_id: Number(row.id),
        code: String(row.code),
        title: `Embarque ${String(row.code)} — ${String(row.destination)}`,
        subtitle: `Cliente: ${String(row.customer_name)}`,
        status: String(row.status),
      });
    }

    const returns = this.db
      .prepare(
        `SELECT b.id, b.code, b.destination, b.return_date, b.status, c.name AS customer_name
         FROM bookings b
         JOIN customers c ON c.id = b.customer_id
         WHERE b.status != 'cancelada' AND b.return_date BETWEEN ? AND ?`,
      )
      .all(fromDate, toDate) as Record<string, unknown>[];
    for (const row of returns) {
      events.push({
        date: String(row.return_date),
        event_type: 'retorno',
        entity_type: 'booking',
        entity_id: Number(row.id),
        code: String(row.code),
        title: `Retorno ${String(row.code)} — ${String(row.destination)}`,
        subtitle: `Cliente: ${String(row.customer_name)}`,
        status: String(row.status),
      });
    }

    const deadlines = this.db
      .prepare(
        `SELECT bi.booking_id, bi.supplier_deadline, bi.description, bi.status,
                b.code AS booking_code, s.name AS supplier_name
         FROM booking_items bi
         JOIN bookings b ON b.id = bi.booking_id
         JOIN suppliers s ON s.id = bi.supplier_id
         WHERE b.status != 'cancelada'
           AND bi.status = 'solicitado'
           AND bi.supplier_deadline IS NOT NULL
           AND bi.supplier_deadline BETWEEN ? AND ?`,
      )
      .all(fromDate, toDate) as Record<string, unknown>[];
    for (const row of deadlines) {
      events.push({
        date: String(row.supplier_deadline),
        event_type: 'deadline_pnr',
        entity_type: 'booking',
        entity_id: Number(row.booking_id),
        code: String(row.booking_code),
        title: `Deadline PNR (${String(row.supplier_name)})`,
        subtitle: `${String(row.booking_code)} — ${String(row.description)}`,
        status: String(row.status),
      });
    }

    if (ctx.user.role !== Roles.OPERACIONAL) {
      const receivables = this.db
        .prepare(
          `SELECT r.booking_id, r.installment_no, r.due_date, r.amount_cents, r.paid_cents, r.status,
                  b.code AS booking_code, c.name AS customer_name
           FROM receivables r
           JOIN bookings b ON b.id = r.booking_id
           JOIN customers c ON c.id = r.customer_id
           WHERE r.status IN ('pendente', 'parcial', 'atrasado')
             AND r.due_date BETWEEN ? AND ?`,
        )
        .all(fromDate, toDate) as Record<string, unknown>[];
      for (const row of receivables) {
        const remaining = Number(row.amount_cents) - Number(row.paid_cents);
        events.push({
          date: String(row.due_date),
          event_type: 'recebivel',
          entity_type: 'booking',
          entity_id: Number(row.booking_id),
          code: String(row.booking_code),
          title: `Receber Parcela #${Number(row.installment_no)} (${String(row.booking_code)})`,
          subtitle: `${String(row.customer_name)} — ${formatBrl(remaining)}`,
          status: String(row.status),
        });
      }
    }

    if (
      ctx.user.role === Roles.ADMIN ||
      ctx.user.role === Roles.GERENTE ||
      ctx.user.role === Roles.FINANCEIRO
    ) {
      const payables = this.db
        .prepare(
          `SELECT p.booking_id, p.due_date, p.amount_cents, p.status,
                  b.code AS booking_code, s.name AS supplier_name
           FROM payables p
           JOIN bookings b ON b.id = p.booking_id
           JOIN suppliers s ON s.id = p.supplier_id
           WHERE p.status IN ('pendente', 'atrasado')
             AND p.due_date BETWEEN ? AND ?`,
        )
        .all(fromDate, toDate) as Record<string, unknown>[];
      for (const row of payables) {
        events.push({
          date: String(row.due_date),
          event_type: 'pagavel',
          entity_type: 'booking',
          entity_id: Number(row.booking_id),
          code: String(row.booking_code),
          title: `Repasse ${String(row.supplier_name)} (${String(row.booking_code)})`,
          subtitle: formatBrl(row.amount_cents),
          status: String(row.status),
        });
      }
    }

    const quoteExpirations = this.db
      .prepare(
        `SELECT q.id, q.code, q.destination, q.valid_until, q.status, c.name AS customer_name
         FROM quotes q
         JOIN customers c ON c.id = q.customer_id
         WHERE q.status IN ('rascunho', 'aguardando_aprovacao', 'enviada')
           AND q.valid_until BETWEEN ? AND ?`,
      )
      .all(fromDate, toDate) as Record<string, unknown>[];
    for (const row of quoteExpirations) {
      events.push({
        date: String(row.valid_until),
        event_type: 'expiracao_cotacao',
        entity_type: 'quote',
        entity_id: Number(row.id),
        code: String(row.code),
        title: `Validade Cotação ${String(row.code)} — ${String(row.destination)}`,
        subtitle: `Cliente: ${String(row.customer_name)}`,
        status: String(row.status),
      });
    }

    const followups = this.db
      .prepare(
        `SELECT ci.id, ci.customer_id, ci.channel, ci.summary, ci.next_followup_at, ci.status,
                c.name AS customer_name
         FROM crm_interactions ci
         JOIN customers c ON c.id = ci.customer_id
         WHERE ci.status = 'pendente'
           AND ci.next_followup_at IS NOT NULL
           AND ci.next_followup_at BETWEEN ? AND ?`,
      )
      .all(fromDate, toDate) as Record<string, unknown>[];
    for (const row of followups) {
      events.push({
        date: String(row.next_followup_at),
        event_type: 'followup_crm',
        entity_type: 'customer',
        entity_id: Number(row.customer_id),
        code: null,
        title: `Follow-up (${String(row.channel)}) — ${String(row.customer_name)}`,
        subtitle: String(row.summary),
        status: String(row.status),
      });
    }

    events.sort((a, b) =>
      a.date !== b.date
        ? a.date.localeCompare(b.date)
        : a.event_type !== b.event_type
          ? a.event_type.localeCompare(b.event_type)
          : a.entity_id - b.entity_id,
    );

    return {
      from: fromDate,
      to: toDate,
      count: events.length,
      events,
    };
  }

  getAgencySettings(includePix = false): AgencyBranding & Partial<PixSettings> {
    return { ...getAgencyBranding(this.db), ...(includePix ? getPixSettings(this.db) : {}) };
  }

  updateAgencySettings(
    ctx: RequestContext,
    input: {
      trade_name?: string;
      legal_name?: string | null;
      cnpj?: string | null;
      cadastur?: string | null;
      email?: string | null;
      phone?: string | null;
      whatsapp?: string | null;
      address?: string | null;
      brand_color?: string;
      footer_note?: string | null;
    } & Partial<PixSettings>,
  ): AgencyBranding & PixSettings {
    assertRole(ctx.user, [Roles.ADMIN, Roles.GERENTE]);
    const current = getAgencyBranding(this.db);

    const tradeName =
      input.trade_name !== undefined
        ? assertNonEmpty(input.trade_name, 'trade_name')
        : current.trade_name;

    let cnpjDigits = current.cnpj;
    if (input.cnpj !== undefined) {
      if (input.cnpj && input.cnpj.trim()) {
        const clean = onlyDigits(input.cnpj);
        if (!isValidCnpj(clean)) {
          throw new ValidationError('CNPJ da agência inválido');
        }
        cnpjDigits = clean;
      } else {
        cnpjDigits = null;
      }
    }

    let email = current.email;
    if (input.email !== undefined) {
      email = input.email && input.email.trim() ? assertEmail(input.email, 'email') : null;
    }

    const brandColor =
      input.brand_color !== undefined ? input.brand_color.trim() : current.brand_color;
    if (!/^#[0-9a-fA-F]{6}$/.test(brandColor)) {
      throw new ValidationError("Campo 'brand_color' deve ser um hexadecimal no formato #RRGGBB");
    }

    const optText = (val: string | null | undefined, fallback: string | null): string | null =>
      val === undefined ? fallback : val?.trim() || null;

    const previousPix = getPixSettings(this.db);
    for (const field of ['pix_key', 'pix_merchant_name', 'pix_city'] as const) {
      if (input[field] != null && typeof input[field] !== 'string') {
        throw new ValidationError('Os campos do Pix precisam ser preenchidos com texto.');
      }
    }
    const pix = {
      pix_key: optText(input.pix_key, previousPix.pix_key),
      pix_merchant_name: optText(input.pix_merchant_name, previousPix.pix_merchant_name),
      pix_city: optText(input.pix_city, previousPix.pix_city),
    };
    if (input.pix_key !== undefined || input.pix_merchant_name !== undefined || input.pix_city !== undefined) {
      validatePixSettings(pix);
    }

    const updatedAt = nowIso();
    this.db
      .prepare(
        `UPDATE agency_settings
         SET trade_name = ?, legal_name = ?, cnpj = ?, cadastur = ?, email = ?, phone = ?, whatsapp = ?, address = ?, brand_color = ?, footer_note = ?, updated_at = ?,
             pix_key = ?, pix_merchant_name = ?, pix_city = ?
         WHERE id = 1`,
      )
      .run(
        tradeName,
        optText(input.legal_name, current.legal_name),
        cnpjDigits,
        optText(input.cadastur, current.cadastur),
        email,
        optText(input.phone, current.phone),
        optText(input.whatsapp, current.whatsapp),
        optText(input.address, current.address),
        brandColor,
        optText(input.footer_note, current.footer_note),
        updatedAt,
        pix.pix_key,
        pix.pix_merchant_name,
        pix.pix_city,
      );

    const after = getAgencyBranding(this.db);
    recordAudit(this.db, {
      actorId: ctx.user.id,
      action: 'AGENCY_SETTINGS_UPDATE',
      entityType: 'agency_settings',
      entityId: 1,
      before: current,
      after: { ...after, pix_configured: canIssuePix(pix) },
    });
    return { ...after, ...pix };
  }
}
