import type { DatabaseSync } from 'node:sqlite';
import { recordAudit } from '../audit.ts';
import { runInTransaction } from '../database.ts';
import { ConflictError, NotFoundError, ValidationError } from '../errors.ts';
import { PAYMENTS_SQL } from '../payments.ts';
import { assertRole, decryptSensitive, encryptSensitive, maskDocumentNumber } from '../security.ts';
import type {
  CustomerType,
  DocumentType,
  RequestContext,
  TravelerCategory,
  VipTier,
} from '../types.ts';
import {
  CustomerTypes,
  DocumentTypes,
  Roles,
  TravelerCategories,
  VipTiers,
} from '../types.ts';
import {
  assertEmail,
  assertIsoDate,
  assertNonEmpty,
  assertNonNegativeInt,
  isValidCnpj,
  isValidCpf,
  nowIso,
  onlyDigits,
  todayIso,
} from '../validators.ts';

const VALID_VIP = new Set<string>(Object.values(VipTiers));
const VALID_TRAVELER_CATS = new Set<string>(Object.values(TravelerCategories));
const VALID_DOC_TYPES = new Set<string>(Object.values(DocumentTypes));
const VALID_INTERACTION_CHANNELS = new Set<string>([
  'ligacao',
  'whatsapp',
  'email',
  'reuniao',
  'nota',
]);

export interface CreateCustomerInput {
  type: CustomerType;
  name: string;
  document: string;
  email: string;
  phone: string;
  vip_tier?: VipTier;
  credit_limit_cents?: number;
  acquisition_channel?: string;
  notes?: string;
}

export interface CreateTravelerInput {
  customer_id?: number | null;
  full_name: string;
  birth_date: string;
  category: TravelerCategory;
  cpf?: string;
  seat_preference?: string;
  meal_preference?: string;
  loyalty_programs?: string;
  emergency_contact?: string;
}

export interface AddDocumentInput {
  doc_type: DocumentType;
  doc_number: string;
  issuing_country?: string;
  issue_date?: string;
  expiry_date?: string;
  verified?: boolean;
  notes?: string;
}

export class CrmService {
  private readonly db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.db = db;
  }

  createCustomer(ctx: RequestContext, input: CreateCustomerInput): Record<string, unknown> {
    assertRole(ctx.user, [Roles.ADMIN, Roles.GERENTE, Roles.CONSULTOR, Roles.FINANCEIRO]);

    if (input.type !== CustomerTypes.PF && input.type !== CustomerTypes.PJ) {
      throw new ValidationError("Tipo de cliente deve ser 'PF' ou 'PJ'");
    }
    const name = assertNonEmpty(input.name, 'name');
    const docDigits = onlyDigits(assertNonEmpty(input.document, 'document'));
    if (input.type === CustomerTypes.PF && !isValidCpf(docDigits)) {
      throw new ValidationError('CPF inválido');
    }
    if (input.type === CustomerTypes.PJ && !isValidCnpj(docDigits)) {
      throw new ValidationError('CNPJ inválido');
    }

    const email = assertEmail(input.email, 'email');
    const phone = assertNonEmpty(input.phone, 'phone');
    const vipTier = input.vip_tier ?? (input.type === CustomerTypes.PJ ? VipTiers.CORPORATE : VipTiers.STANDARD);
    if (!VALID_VIP.has(vipTier)) {
      throw new ValidationError(`Nível VIP inválido: ${vipTier}`);
    }
    const creditLimit =
      input.credit_limit_cents !== undefined
        ? assertNonNegativeInt(input.credit_limit_cents, 'credit_limit_cents')
        : 0;

    const existing = this.db.prepare('SELECT id FROM customers WHERE document = ?').get(docDigits);
    if (existing) {
      throw new ConflictError(`Documento '${docDigits}' já cadastrado`);
    }

    const res = this.db
      .prepare(
        `INSERT INTO customers (type, name, document, email, phone, vip_tier, credit_limit_cents, wallet_credit_cents, acquisition_channel, notes, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?)`,
      )
      .run(
        input.type,
        name,
        docDigits,
        email,
        phone,
        vipTier,
        creditLimit,
        input.acquisition_channel?.trim() || 'direto',
        input.notes?.trim() || null,
        nowIso(),
      );

    const created = this.getCustomerById(Number(res.lastInsertRowid));
    recordAudit(this.db, {
      actorId: ctx.user.id,
      action: 'CUSTOMER_CREATE',
      entityType: 'customer',
      entityId: Number(created.id),
      after: created,
    });
    return created;
  }

  getCustomerById(id: number): Record<string, unknown> {
    const row = this.db.prepare('SELECT * FROM customers WHERE id = ?').get(id) as
      | Record<string, unknown>
      | undefined;
    if (!row) {
      throw new NotFoundError('Cliente', id);
    }
    return row;
  }

  resolvePackageBuyer(ctx: RequestContext, buyer: {
    name: string; email: string; phone: string; cpf: string | null; orderCode: string;
  }): number {
    assertRole(ctx.user, [Roles.ADMIN, Roles.GERENTE, Roles.CONSULTOR]);
    if (buyer.cpf) {
      const existing = this.db.prepare('SELECT id, email, phone FROM customers WHERE document = ?').get(buyer.cpf);
      if (existing) {
        if (String(existing.email).toLowerCase() !== buyer.email && onlyDigits(String(existing.phone)) !== buyer.phone) {
          throw new ConflictError('Confira os dados do titular no CRM antes de converter o pedido.');
        }
        return Number(existing.id);
      }
      return Number(this.createCustomer(ctx, {
        type: 'PF', name: buyer.name, email: buyer.email, document: buyer.cpf, phone: buyer.phone,
        acquisition_channel: 'vitrine',
      }).id);
    }
    const candidates = this.db.prepare(
      "SELECT id, phone FROM customers WHERE LOWER(email) = ? AND type = 'PF' AND anonymized_at IS NULL",
    ).all(buyer.email).filter((customer) => onlyDigits(String(customer.phone)) === buyer.phone);
    if (candidates.length === 1) return Number(candidates[0]!.id);
    if (candidates.length > 1) throw new ConflictError('Há mais de um titular com esse contato no CRM.');

    // Titular sem CPF informado no checkout. O marcador é interno e não funciona como documento de verificação.
    const inserted = this.db.prepare(
      `INSERT INTO customers (type, name, document, email, phone, acquisition_channel, created_at)
       VALUES ('PF', ?, ?, ?, ?, 'vitrine', ?)`,
    ).run(buyer.name, 'vitrine:' + buyer.orderCode, buyer.email, buyer.phone, nowIso());
    const id = Number(inserted.lastInsertRowid);
    recordAudit(this.db, { actorId: ctx.user.id, action: 'CUSTOMER_CREATE', entityType: 'customer', entityId: id });
    return id;
  }

  exportCustomerData(ctx: RequestContext, id: number): Record<string, unknown> {
    assertRole(ctx.user, [Roles.ADMIN, Roles.GERENTE]);
    return runInTransaction(this.db, () => {
      const exportedAt = nowIso();
      recordAudit(this.db, {
        actorId: ctx.user.id, action: 'LGPD_EXPORT', entityType: 'customer', entityId: id,
      });
      const customer = this.getCustomerById(id);
      const travelers = this.db.prepare('SELECT * FROM travelers WHERE customer_id = ? ORDER BY id').all(id)
        .map((row) => ({
          ...row,
          documents: this.listTravelDocuments(Number(row.id)),
          loyalty: this.listTravelerLoyalty(Number(row.id)),
        }));
      const quotes = this.db.prepare(
        `SELECT id, code, version, title, destination, country, departure_date, return_date, travelers_count,
                status, total_sell_cents, notes, created_at, updated_at FROM quotes WHERE customer_id = ? ORDER BY id`,
      ).all(id).map((quote) => ({
        ...quote,
        feedback: this.db.prepare(
          'SELECT action, client_name, comment, created_at FROM quote_client_feedback WHERE quote_id = ? ORDER BY id',
        ).all(Number(quote.id)),
      }));
      const bookings = this.db.prepare(
        `SELECT id, code, quote_id, title, destination, country, departure_date, return_date, status,
                total_sell_cents, total_paid_cents, cancellation_reason, created_at, updated_at
         FROM bookings WHERE customer_id = ? ORDER BY id`,
      ).all(id).map((booking) => ({
        ...booking,
        notes: this.db.prepare("SELECT content, created_at FROM booking_notes WHERE booking_id = ? AND visibility = 'cliente' ORDER BY id")
          .all(Number(booking.id)),
      }));
      const interactions = this.db.prepare(
        'SELECT id, channel, summary, next_followup_at, status, created_at FROM crm_interactions WHERE customer_id = ? ORDER BY id',
      ).all(id);
      const packageOrders = this.db.prepare(
        `SELECT order_code, package_id, booking_id, buyer_name, buyer_email, buyer_phone, buyer_cpf,
           seats_requested, total_cents, status, notes, created_at FROM package_orders WHERE customer_id = ? ORDER BY id`,
      ).all(id);
      return { exported_at: exportedAt, customer, travelers, interactions, quotes, bookings, package_orders: packageOrders };
    });
  }

  anonymizeCustomer(ctx: RequestContext, id: number, input: { confirm?: unknown; reason?: unknown }): Record<string, unknown> {
    assertRole(ctx.user, [Roles.ADMIN]);
    const reason = typeof input.reason === 'string' ? input.reason.trim() : '';
    if (input.confirm !== true || reason.length < 5 || reason.length > 500) {
      throw new ValidationError('Confirme a anonimização e informe um motivo de 5 a 500 caracteres.');
    }
    return runInTransaction(this.db, () => {
      const anonymizedAt = nowIso();
      const updated = this.db.prepare(
        `UPDATE customers SET name = ?, document = ?, email = '', phone = '', notes = NULL, anonymized_at = ?
         WHERE id = ? AND anonymized_at IS NULL`,
      ).run(`Titular Anonimizado #${id}`, `anonimizado:${id}`, anonymizedAt, id);
      if (updated.changes === 0) {
        this.getCustomerById(id);
        throw new ConflictError('O titular já foi anonimizado.');
      }
      const subjectTravelers = 'SELECT id FROM travelers WHERE customer_id = :customer';
      const subjectQuotes = 'SELECT id FROM quotes WHERE customer_id = :customer';
      const subjectBookings = 'SELECT id FROM bookings WHERE customer_id = :customer';
      const auditEntities = [
        ['customer', 'SELECT :customer AS id'],
        ['traveler', subjectTravelers],
        ['travel_document', `SELECT id FROM travel_documents WHERE traveler_id IN (${subjectTravelers})`],
        ['traveler_loyalty', `SELECT id FROM traveler_loyalty_programs WHERE traveler_id IN (${subjectTravelers})`],
        ['crm_interaction', 'SELECT id FROM crm_interactions WHERE customer_id = :customer'],
        ['quote', subjectQuotes],
        ['booking', subjectBookings],
        ['booking_item', `SELECT id FROM booking_items WHERE booking_id IN (${subjectBookings})`],
        ['booking_note', `SELECT id FROM booking_notes WHERE booking_id IN (${subjectBookings})`],
        ['booking_insurance', `SELECT id FROM booking_insurances WHERE booking_id IN (${subjectBookings})`],
        ['refund_request', 'SELECT id FROM refund_requests WHERE customer_id = :customer'],
        ['incident', `SELECT id FROM incidents WHERE booking_id IN (${subjectBookings})`],
      ] as const;
      for (const [type, select] of auditEntities) {
        this.db.prepare(
          `UPDATE audit_logs SET before_json = NULL, after_json = NULL
           WHERE entity_type = :type AND entity_id IN (SELECT CAST(id AS TEXT) FROM (${select}))`,
        ).run({ type, customer: id });
      }

      const statements = [
        `DELETE FROM travel_documents WHERE traveler_id IN (${subjectTravelers})`,
        `DELETE FROM traveler_loyalty_programs WHERE traveler_id IN (${subjectTravelers})`,
        `UPDATE travelers SET full_name = 'Viajante Anonimizado #' || id, birth_date = '1900-01-01', cpf = NULL,
           seat_preference = NULL, meal_preference = NULL, loyalty_programs = NULL, emergency_contact = NULL
         WHERE customer_id = :customer`,
        `UPDATE booking_travelers SET special_notes = NULL
         WHERE traveler_id IN (${subjectTravelers}) OR booking_id IN (${subjectBookings})`,
        'DELETE FROM crm_interactions WHERE customer_id = :customer',
        'UPDATE quotes SET notes = NULL, rejection_reason = NULL WHERE customer_id = :customer',
        `UPDATE quote_client_feedback SET client_name = NULL, comment = NULL WHERE quote_id IN (${subjectQuotes})`,
        'UPDATE bookings SET cancellation_reason = NULL WHERE customer_id = :customer',
        `UPDATE booking_items SET notes = NULL WHERE booking_id IN (${subjectBookings})`,
        `UPDATE itinerary_days SET notes = NULL WHERE quote_id IN (${subjectQuotes}) OR booking_id IN (${subjectBookings})`,
        `UPDATE booking_notes SET content = 'Conteúdo removido na anonimização' WHERE booking_id IN (${subjectBookings})`,
        'UPDATE nps_feedback SET comment = NULL WHERE customer_id = :customer',
        `UPDATE package_orders SET buyer_name = 'Titular Anonimizado #' || :customer,
           buyer_email = '', buyer_phone = '', buyer_cpf = NULL, notes = NULL
           WHERE customer_id = :customer`,
      ];
      for (const statement of statements) this.db.prepare(statement).run({ customer: id });
      this.db.prepare(
        `UPDATE share_links SET revoked_at = :now WHERE revoked_at IS NULL
         AND ((entity_type = 'quote' AND entity_id IN (${subjectQuotes}))
           OR (entity_type = 'booking' AND entity_id IN (${subjectBookings})))`,
      ).run({ now: anonymizedAt, customer: id });
      recordAudit(this.db, {
        actorId: ctx.user.id, action: 'LGPD_ANONYMIZE', entityType: 'customer', entityId: id,
        after: { reason, anonymized_at: anonymizedAt },
      });
      return { customer_id: id, anonymized_at: anonymizedAt };
    });
  }

  updateCustomer(
    ctx: RequestContext,
    id: number,
    updates: Partial<Omit<CreateCustomerInput, 'type' | 'document'>>,
  ): Record<string, unknown> {
    assertRole(ctx.user, [Roles.ADMIN, Roles.GERENTE, Roles.CONSULTOR, Roles.FINANCEIRO]);
    const before = this.getCustomerById(id);

    const name = updates.name !== undefined ? assertNonEmpty(updates.name, 'name') : String(before.name);
    const email = updates.email !== undefined ? assertEmail(updates.email, 'email') : String(before.email);
    const phone = updates.phone !== undefined ? assertNonEmpty(updates.phone, 'phone') : String(before.phone);
    const vipTier = updates.vip_tier ?? (String(before.vip_tier) as VipTier);
    if (!VALID_VIP.has(vipTier)) {
      throw new ValidationError(`Nível VIP inválido: ${vipTier}`);
    }
    const creditLimit =
      updates.credit_limit_cents !== undefined
        ? assertNonNegativeInt(updates.credit_limit_cents, 'credit_limit_cents')
        : Number(before.credit_limit_cents);

    const updated = this.db
      .prepare(
        `UPDATE customers SET name = ?, email = ?, phone = ?, vip_tier = ?, credit_limit_cents = ?, acquisition_channel = ?, notes = ?
         WHERE id = ? AND anonymized_at IS NULL`,
      )
      .run(
        name,
        email,
        phone,
        vipTier,
        creditLimit,
        updates.acquisition_channel?.trim() ?? String(before.acquisition_channel),
        updates.notes !== undefined ? updates.notes.trim() || null : (before.notes as string | null),
        id,
      );
    if (updated.changes === 0) throw new ConflictError('O titular já foi anonimizado.');

    const after = this.getCustomerById(id);
    recordAudit(this.db, {
      actorId: ctx.user.id,
      action: 'CUSTOMER_UPDATE',
      entityType: 'customer',
      entityId: id,
      before,
      after,
    });
    return after;
  }

  searchCustomers(filter: {
    q?: string;
    type?: string;
    vip_tier?: string;
    page?: number;
    limit?: number;
  }): { items: Record<string, unknown>[]; total: number; page: number; limit: number } {
    const clauses: string[] = [];
    const params: Array<string | number> = [];

    if (filter.q && filter.q.trim()) {
      const like = `%${filter.q.trim()}%`;
      clauses.push('(name LIKE ? OR document LIKE ? OR email LIKE ? OR phone LIKE ?)');
      params.push(like, like, like, like);
    }
    if (filter.type) {
      clauses.push('type = ?');
      params.push(filter.type);
    }
    if (filter.vip_tier) {
      clauses.push('vip_tier = ?');
      params.push(filter.vip_tier);
    }

    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const page = Math.max(filter.page ?? 1, 1);
    const limit = Math.min(Math.max(filter.limit ?? 20, 1), 100);
    const offset = (page - 1) * limit;

    const totalRow = this.db
      .prepare(`SELECT COUNT(*) AS cnt FROM customers ${where}`)
      .get(...params) as { cnt: number };

    const items = this.db
      .prepare(`SELECT * FROM customers ${where} ORDER BY id DESC LIMIT ? OFFSET ?`)
      .all(...params, limit, offset) as Record<string, unknown>[];

    return { items, total: totalRow.cnt, page, limit };
  }

  createTraveler(ctx: RequestContext, input: CreateTravelerInput): Record<string, unknown> {
    assertRole(ctx.user, [Roles.ADMIN, Roles.GERENTE, Roles.CONSULTOR, Roles.OPERACIONAL]);
    if (input.customer_id !== undefined && input.customer_id !== null) {
      this.getCustomerById(input.customer_id);
    }
    const fullName = assertNonEmpty(input.full_name, 'full_name');
    const birthDate = assertIsoDate(input.birth_date, 'birth_date');
    if (!VALID_TRAVELER_CATS.has(input.category)) {
      throw new ValidationError(`Categoria de passageiro inválida: ${input.category}`);
    }

    let cpfDigits: string | null = null;
    if (input.cpf && input.cpf.trim()) {
      cpfDigits = onlyDigits(input.cpf);
      if (!isValidCpf(cpfDigits)) {
        throw new ValidationError('CPF do passageiro inválido');
      }
    }

    const res = this.db
      .prepare(
        `INSERT INTO travelers (customer_id, full_name, birth_date, category, cpf, seat_preference, meal_preference, loyalty_programs, emergency_contact, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.customer_id ?? null,
        fullName,
        birthDate,
        input.category,
        cpfDigits,
        input.seat_preference?.trim() || null,
        input.meal_preference?.trim() || null,
        input.loyalty_programs?.trim() || null,
        input.emergency_contact?.trim() || null,
        nowIso(),
      );

    return this.getTravelerById(Number(res.lastInsertRowid));
  }

  updateTraveler(
    ctx: RequestContext,
    travelerId: number,
    input: Partial<CreateTravelerInput>,
  ): Record<string, unknown> {
    assertRole(ctx.user, [Roles.ADMIN, Roles.GERENTE, Roles.CONSULTOR, Roles.OPERACIONAL]);
    const current = this.getTravelerById(travelerId);

    if (input.customer_id !== undefined && input.customer_id !== null) {
      this.getCustomerById(input.customer_id);
    }
    const fullName =
      input.full_name !== undefined
        ? assertNonEmpty(input.full_name, 'full_name')
        : String(current.full_name);
    const birthDate =
      input.birth_date !== undefined
        ? assertIsoDate(input.birth_date, 'birth_date')
        : String(current.birth_date);
    const category =
      input.category !== undefined ? input.category : (String(current.category) as TravelerCategory);
    if (!VALID_TRAVELER_CATS.has(category)) {
      throw new ValidationError(`Categoria de passageiro inválida: ${category}`);
    }

    let cpfDigits = (current.cpf as string | null) ?? null;
    if (input.cpf !== undefined) {
      if (input.cpf && input.cpf.trim()) {
        const clean = onlyDigits(input.cpf);
        if (!isValidCpf(clean)) {
          throw new ValidationError('CPF do passageiro inválido');
        }
        cpfDigits = clean;
      } else {
        cpfDigits = null;
      }
    }

    this.db
      .prepare(
        `UPDATE travelers
         SET customer_id = ?, full_name = ?, birth_date = ?, category = ?, cpf = ?,
             seat_preference = ?, meal_preference = ?, loyalty_programs = ?, emergency_contact = ?
         WHERE id = ?`,
      )
      .run(
        input.customer_id === undefined ? (current.customer_id as number | null) : input.customer_id,
        fullName,
        birthDate,
        category,
        cpfDigits,
        input.seat_preference === undefined
          ? (current.seat_preference as string | null)
          : input.seat_preference?.trim() || null,
        input.meal_preference === undefined
          ? (current.meal_preference as string | null)
          : input.meal_preference?.trim() || null,
        input.loyalty_programs === undefined
          ? (current.loyalty_programs as string | null)
          : input.loyalty_programs?.trim() || null,
        input.emergency_contact === undefined
          ? (current.emergency_contact as string | null)
          : input.emergency_contact?.trim() || null,
        travelerId,
      );

    const updated = this.getTravelerById(travelerId);
    recordAudit(this.db, {
      actorId: ctx.user.id,
      action: 'TRAVELER_UPDATE',
      entityType: 'traveler',
      entityId: travelerId,
      before: current,
      after: updated,
    });
    return updated;
  }

  getTravelerById(id: number): Record<string, unknown> {
    const row = this.db.prepare('SELECT * FROM travelers WHERE id = ?').get(id) as
      | Record<string, unknown>
      | undefined;
    if (!row) {
      throw new NotFoundError('Passageiro', id);
    }
    return row;
  }

  listTravelers(customerId?: number): Record<string, unknown>[] {
    if (customerId !== undefined) {
      return this.db
        .prepare('SELECT * FROM travelers WHERE customer_id = ? ORDER BY id DESC')
        .all(customerId) as Record<string, unknown>[];
    }
    return this.db.prepare('SELECT * FROM travelers ORDER BY id DESC').all() as Record<string, unknown>[];
  }

  addTravelDocument(
    ctx: RequestContext,
    travelerId: number,
    input: AddDocumentInput,
  ): Record<string, unknown> {
    assertRole(ctx.user, [Roles.ADMIN, Roles.GERENTE, Roles.CONSULTOR, Roles.OPERACIONAL]);
    this.getTravelerById(travelerId);

    if (!VALID_DOC_TYPES.has(input.doc_type)) {
      throw new ValidationError(`Tipo de documento inválido: ${input.doc_type}`);
    }
    const docNumber = assertNonEmpty(input.doc_number, 'doc_number');
    const issueDate = input.issue_date ? assertIsoDate(input.issue_date, 'issue_date') : null;
    const expiryDate = input.expiry_date ? assertIsoDate(input.expiry_date, 'expiry_date') : null;

    if (
      (input.doc_type === DocumentTypes.PASSAPORTE || input.doc_type === DocumentTypes.VISTO) &&
      !expiryDate
    ) {
      throw new ValidationError(`Documento '${input.doc_type}' exige 'expiry_date'`);
    }
    if (issueDate && expiryDate && expiryDate <= issueDate) {
      throw new ValidationError('Data de validade deve ser posterior à data de emissão');
    }

    const encryptedDocNumber = encryptSensitive(docNumber);
    const maskedDocNumber = maskDocumentNumber(docNumber);

    const res = this.db
      .prepare(
        `INSERT INTO travel_documents (traveler_id, doc_type, doc_number, issuing_country, issue_date, expiry_date, verified, notes, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        travelerId,
        input.doc_type,
        encryptedDocNumber,
        input.issuing_country?.trim().toUpperCase() || 'BRA',
        issueDate,
        expiryDate,
        input.verified ? 1 : 0,
        input.notes?.trim() || null,
        nowIso(),
      );

    const created = this.db
      .prepare('SELECT * FROM travel_documents WHERE id = ?')
      .get(Number(res.lastInsertRowid)) as Record<string, unknown>;
    const formatted = this.formatDocumentRow(created, false);

    recordAudit(this.db, {
      actorId: ctx.user.id,
      action: 'DOCUMENT_ADD',
      entityType: 'travel_document',
      entityId: Number(created.id),
      after: { id: created.id, traveler_id: travelerId, doc_type: input.doc_type, doc_number_masked: maskedDocNumber },
    });
    return formatted;
  }

  private formatDocumentRow(row: Record<string, unknown>, unmask: boolean): Record<string, unknown> {
    const raw = String(row.doc_number ?? '');
    const masked = maskDocumentNumber(raw);
    let resolved = masked;
    if (unmask) {
      try {
        resolved = decryptSensitive(raw);
      } catch {
        resolved = masked;
      }
    }
    return {
      ...row,
      doc_number: resolved,
      doc_number_masked: masked,
    };
  }

  getTravelDocumentById(
    ctx: RequestContext,
    travelerId: number,
    docId: number,
  ): Record<string, unknown> {
    assertRole(ctx.user, [Roles.ADMIN, Roles.GERENTE, Roles.CONSULTOR, Roles.OPERACIONAL]);
    this.getTravelerById(travelerId);
    const doc = this.db
      .prepare('SELECT * FROM travel_documents WHERE id = ? AND traveler_id = ?')
      .get(docId, travelerId) as Record<string, unknown> | undefined;
    if (!doc) {
      throw new NotFoundError('Documento de viagem', docId);
    }
    return this.formatDocumentRow(doc, true);
  }

  listTravelDocuments(travelerId: number, unmask = false): Record<string, unknown>[] {
    this.getTravelerById(travelerId);
    const rows = this.db
      .prepare('SELECT * FROM travel_documents WHERE traveler_id = ? ORDER BY id DESC')
      .all(travelerId) as Record<string, unknown>[];
    return rows.map((r) => this.formatDocumentRow(r, unmask));
  }

  verifyTravelDocument(
    ctx: RequestContext,
    travelerId: number,
    docId: number,
    verified = true,
  ): Record<string, unknown> {
    assertRole(ctx.user, [Roles.ADMIN, Roles.GERENTE, Roles.CONSULTOR, Roles.OPERACIONAL]);
    this.getTravelerById(travelerId);

    const doc = this.db
      .prepare('SELECT * FROM travel_documents WHERE id = ? AND traveler_id = ?')
      .get(docId, travelerId) as Record<string, unknown> | undefined;
    if (!doc) {
      throw new NotFoundError('Documento de viagem', docId);
    }

    const nextVerified = verified ? 1 : 0;
    this.db
      .prepare('UPDATE travel_documents SET verified = ? WHERE id = ?')
      .run(nextVerified, docId);

    const updated = this.db
      .prepare('SELECT * FROM travel_documents WHERE id = ?')
      .get(docId) as Record<string, unknown>;

    recordAudit(this.db, {
      actorId: ctx.user.id,
      action: 'DOCUMENT_VERIFY',
      entityType: 'travel_document',
      entityId: docId,
      before: { verified: doc.verified },
      after: { verified: updated.verified },
    });
    return this.formatDocumentRow(updated, false);
  }

  getCustomerOverview(customerId: number): Record<string, unknown> {
    const customer = this.getCustomerById(customerId);
    const quoteStats = this.db
      .prepare(
        `SELECT
           COUNT(*) AS total_quotes,
           SUM(CASE WHEN status = 'convertida' THEN 1 ELSE 0 END) AS converted_quotes
         FROM quotes
         WHERE customer_id = ? AND status != 'substituida'`,
      )
      .get(customerId) as { total_quotes: number; converted_quotes: number | null };

    const bookingStats = this.db
      .prepare(
        `SELECT
           COUNT(*) AS total_bookings,
           SUM(CASE WHEN status != 'cancelada' THEN total_sell_cents ELSE 0 END) AS ltv_cents,
           SUM(CASE WHEN status != 'cancelada' THEN 1 ELSE 0 END) AS active_or_done_bookings,
           SUM(CASE WHEN status = 'cancelada' THEN 1 ELSE 0 END) AS cancelled_bookings
         FROM bookings
         WHERE customer_id = ?`,
      )
      .get(customerId) as {
      total_bookings: number;
      ltv_cents: number | null;
      active_or_done_bookings: number | null;
      cancelled_bookings: number | null;
    };

    const receivableStats = this.db
      .prepare(
        `SELECT
           (SELECT COALESCE(SUM(amount_cents), 0) FROM (${PAYMENTS_SQL})
             WHERE customer_id = :customer AND NOT from_wallet) AS total_paid_cents,
           COALESCE(SUM(amount_cents - paid_cents), 0) AS open_receivables_cents,
           COALESCE(SUM(CASE WHEN status = 'atrasado' OR due_date < :today THEN amount_cents - paid_cents ELSE 0 END), 0) AS overdue_cents
         FROM receivables
         WHERE customer_id = :customer AND status IN ('pendente', 'parcial', 'atrasado')`,
      )
      .get({ customer: customerId, today: todayIso() }) as {
      total_paid_cents: number;
      open_receivables_cents: number;
      overdue_cents: number;
    };

    const travelers = this.listTravelers(customerId);
    const activeCount = bookingStats.active_or_done_bookings ?? 0;
    const ltv = bookingStats.ltv_cents ?? 0;

    return {
      customer,
      kpis: {
        total_quotes: quoteStats.total_quotes,
        converted_quotes: quoteStats.converted_quotes ?? 0,
        quote_conversion_rate_pct:
          quoteStats.total_quotes > 0
            ? Number((((quoteStats.converted_quotes ?? 0) / quoteStats.total_quotes) * 100).toFixed(2))
            : 0,
        total_bookings: bookingStats.total_bookings,
        cancelled_bookings: bookingStats.cancelled_bookings ?? 0,
        ltv_cents: ltv,
        average_ticket_cents: activeCount > 0 ? Math.round(ltv / activeCount) : 0,
        total_paid_cents: receivableStats.total_paid_cents,
        open_receivables_cents: receivableStats.open_receivables_cents,
        overdue_cents: receivableStats.overdue_cents,
        wallet_credit_cents: Number(customer.wallet_credit_cents),
        travelers_count: travelers.length,
      },
      travelers,
    };
  }

  createInteraction(
    ctx: RequestContext,
    customerId: number,
    input: { channel: string; summary: string; next_followup_at?: string },
  ): Record<string, unknown> {
    assertRole(ctx.user, [
      Roles.ADMIN,
      Roles.GERENTE,
      Roles.CONSULTOR,
      Roles.OPERACIONAL,
      Roles.FINANCEIRO,
    ]);
    this.getCustomerById(customerId);
    const channel = assertNonEmpty(input.channel, 'channel').toLowerCase();
    if (!VALID_INTERACTION_CHANNELS.has(channel)) {
      throw new ValidationError(`Canal de interação inválido: ${channel}`);
    }
    const summary = assertNonEmpty(input.summary, 'summary');
    const nextFollowup = input.next_followup_at?.trim()
      ? assertIsoDate(input.next_followup_at, 'next_followup_at')
      : null;
    const status = nextFollowup ? 'pendente' : 'concluida';

    const res = this.db
      .prepare(
        `INSERT INTO crm_interactions (customer_id, user_id, channel, summary, next_followup_at, status, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(customerId, ctx.user.id, channel, summary, nextFollowup, status, nowIso());

    const created = this.db
      .prepare(
        `SELECT ci.*, u.name AS user_name
         FROM crm_interactions ci
         JOIN users u ON u.id = ci.user_id
         WHERE ci.id = ?`,
      )
      .get(Number(res.lastInsertRowid)) as Record<string, unknown>;

    recordAudit(this.db, {
      actorId: ctx.user.id,
      action: 'CRM_INTERACTION_ADD',
      entityType: 'crm_interaction',
      entityId: Number(created.id),
      after: { customer_id: customerId, channel, next_followup_at: nextFollowup, status },
    });
    return created;
  }

  listInteractions(customerId: number): Record<string, unknown>[] {
    this.getCustomerById(customerId);
    return this.db
      .prepare(
        `SELECT ci.*, u.name AS user_name
         FROM crm_interactions ci
         JOIN users u ON u.id = ci.user_id
         WHERE ci.customer_id = ?
         ORDER BY ci.id DESC`,
      )
      .all(customerId) as Record<string, unknown>[];
  }

  completeInteraction(ctx: RequestContext, interactionId: number): Record<string, unknown> {
    assertRole(ctx.user, [
      Roles.ADMIN,
      Roles.GERENTE,
      Roles.CONSULTOR,
      Roles.OPERACIONAL,
      Roles.FINANCEIRO,
    ]);
    const row = this.db
      .prepare('SELECT * FROM crm_interactions WHERE id = ?')
      .get(interactionId) as Record<string, unknown> | undefined;
    if (!row) {
      throw new NotFoundError('Interação CRM', interactionId);
    }

    this.db
      .prepare("UPDATE crm_interactions SET status = 'concluida' WHERE id = ?")
      .run(interactionId);

    recordAudit(this.db, {
      actorId: ctx.user.id,
      action: 'CRM_INTERACTION_COMPLETE',
      entityType: 'crm_interaction',
      entityId: interactionId,
    });

    return this.db
      .prepare(
        `SELECT ci.*, u.name AS user_name
         FROM crm_interactions ci
         JOIN users u ON u.id = ci.user_id
         WHERE ci.id = ?`,
      )
      .get(interactionId) as Record<string, unknown>;
  }

  private formatLoyaltyRow(row: Record<string, unknown>, unmask: boolean): Record<string, unknown> {
    const plain = decryptSensitive(String(row.member_number_enc));
    const out: Record<string, unknown> = {
      id: row.id,
      traveler_id: row.traveler_id,
      program_name: row.program_name,
      member_number_masked: maskDocumentNumber(plain),
      tier_status: row.tier_status ?? null,
      notes: row.notes ?? null,
      created_at: row.created_at,
    };
    if (unmask) {
      out.member_number = plain;
    }
    return out;
  }

  addTravelerLoyalty(
    ctx: RequestContext,
    travelerId: number,
    input: { program_name: string; member_number: string; tier_status?: string; notes?: string },
  ): Record<string, unknown> {
    assertRole(ctx.user, [Roles.ADMIN, Roles.GERENTE, Roles.CONSULTOR, Roles.OPERACIONAL]);
    this.getTravelerById(travelerId);
    const programName = assertNonEmpty(input.program_name, 'program_name');
    const memberNumber = assertNonEmpty(input.member_number, 'member_number');
    const encrypted = encryptSensitive(memberNumber);
    const masked = maskDocumentNumber(memberNumber);

    const res = this.db
      .prepare(
        `INSERT INTO traveler_loyalty_programs
         (traveler_id, program_name, member_number_enc, tier_status, notes, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(
        travelerId,
        programName,
        encrypted,
        input.tier_status?.trim() || null,
        input.notes?.trim() || null,
        nowIso(),
      );

    const insertedId = Number(res.lastInsertRowid);
    const row = this.db
      .prepare('SELECT * FROM traveler_loyalty_programs WHERE id = ?')
      .get(insertedId) as Record<string, unknown>;

    recordAudit(this.db, {
      actorId: ctx.user.id,
      action: 'TRAVELER_LOYALTY_ADD',
      entityType: 'traveler_loyalty',
      entityId: insertedId,
      after: { traveler_id: travelerId, program_name: programName, member_number_masked: masked },
    });

    return this.formatLoyaltyRow(row, false);
  }

  listTravelerLoyalty(travelerId: number, unmask = false): Record<string, unknown>[] {
    this.getTravelerById(travelerId);
    const rows = this.db
      .prepare('SELECT * FROM traveler_loyalty_programs WHERE traveler_id = ? ORDER BY id DESC')
      .all(travelerId) as Record<string, unknown>[];
    return rows.map((r) => this.formatLoyaltyRow(r, unmask));
  }

  deleteTravelerLoyalty(ctx: RequestContext, travelerId: number, loyaltyId: number): Record<string, unknown> {
    assertRole(ctx.user, [Roles.ADMIN, Roles.GERENTE, Roles.CONSULTOR, Roles.OPERACIONAL]);
    this.getTravelerById(travelerId);
    const row = this.db
      .prepare('SELECT * FROM traveler_loyalty_programs WHERE id = ? AND traveler_id = ?')
      .get(loyaltyId, travelerId) as Record<string, unknown> | undefined;
    if (!row) {
      throw new NotFoundError('Programa de fidelidade', loyaltyId);
    }

    this.db.prepare('DELETE FROM traveler_loyalty_programs WHERE id = ?').run(loyaltyId);

    recordAudit(this.db, {
      actorId: ctx.user.id,
      action: 'TRAVELER_LOYALTY_DELETE',
      entityType: 'traveler_loyalty',
      entityId: loyaltyId,
      before: { traveler_id: travelerId, program_name: row.program_name },
    });

    return { deleted: true, id: loyaltyId };
  }
}
