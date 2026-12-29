import type { DatabaseSync } from 'node:sqlite';
import { recordAudit } from '../audit.ts';
import { runInTransaction } from '../database.ts';
import { ConflictError, NotFoundError, ValidationError } from '../errors.ts';
import { convertCents, pctOfCents } from '../money.ts';
import { assertRole } from '../security.ts';
import type { RequestContext, ServiceType } from '../types.ts';
import { Roles, ServiceTypes } from '../types.ts';
import {
  assertIsoDate,
  assertNonEmpty,
  assertNonNegativeInt,
  assertNumberInRange,
  assertPositiveInt,
  nowIso,
  todayIso,
} from '../validators.ts';

const VALID_SERVICE_TYPES = new Set<string>(Object.values(ServiceTypes));

export interface CreateSupplierInput {
  name: string;
  category: ServiceType;
  document?: string;
  default_currency?: string;
  payment_term_days?: number;
  sla_hours?: number;
  contact_email?: string;
}

export interface CreateFxRateInput {
  currency_code: string;
  rate_to_brl: number;
  spread_pct?: number;
  iof_pct?: number;
}

export interface CreateProductInput {
  supplier_id: number;
  service_type: ServiceType;
  title: string;
  destination: string;
  country?: string;
  is_international?: boolean;
  base_currency?: string;
  default_cost_cents: number;
  default_markup_pct?: number;
  cancellation_policy_json?: unknown;
}

export interface PackageDiscountTier {
  min_pax: number;
  discount_pct: number;
}

interface StorefrontFields {
  published?: boolean;
  summary?: string | null;
  highlights?: string[];
  installments_max?: number;
}

export interface CreatePackageInput extends StorefrontFields {
  supplier_id?: number;
  title: string;
  destination: string;
  country?: string;
  is_international?: boolean;
  departure_date: string;
  return_date: string;
  capacity_total: number;
  overbooking_buffer?: number;
  price_adt_cents: number;
  price_chd_cents?: number;
  cost_per_pax_cents: number;
  inclusions?: string[];
  exclusions?: string[];
  discount_tiers?: PackageDiscountTier[];
}

export interface UpdatePackageInput extends StorefrontFields {
  title?: string;
  destination?: string;
  country?: string;
  is_international?: boolean;
  departure_date?: string;
  return_date?: string;
  capacity_total?: number;
  overbooking_buffer?: number;
  price_adt_cents?: number;
  price_chd_cents?: number;
  cost_per_pax_cents?: number;
  inclusions?: string[];
  exclusions?: string[];
  discount_tiers?: PackageDiscountTier[];
  status?: 'aberto' | 'overbooking' | 'lotado' | 'encerrado' | 'cancelado';
}

const PACKAGE_STOREFRONT_SELECT = `SELECT p.*,
  COALESCE((SELECT SUM(o.seats_requested) FROM package_orders o
    WHERE o.package_id = p.id AND o.holds_seats = 1 AND o.status IN ('novo', 'em_atendimento')), 0) AS seats_held
  FROM package_templates p`;

export interface CreatePromoCodeInput {
  code: string;
  description?: string;
  discount_type: 'percent' | 'fixed';
  discount_value: number;
  min_total_cents?: number;
  max_uses?: number;
  valid_from?: string;
  valid_until?: string;
  active?: boolean;
}

export class CatalogService {
  private readonly db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.db = db;
  }

  createSupplier(ctx: RequestContext, input: CreateSupplierInput): Record<string, unknown> {
    assertRole(ctx.user, [Roles.ADMIN, Roles.GERENTE, Roles.OPERACIONAL]);
    return this.insertSupplier(ctx, input);
  }

  createBasicSupplier(
    ctx: RequestContext,
    input: Pick<CreateSupplierInput, 'name' | 'category'>,
  ): Record<string, unknown> {
    assertRole(ctx.user, [Roles.ADMIN, Roles.GERENTE, Roles.CONSULTOR]);
    return this.insertSupplier(ctx, { name: input.name, category: input.category });
  }

  private insertSupplier(ctx: RequestContext, input: CreateSupplierInput): Record<string, unknown> {
    const name = assertNonEmpty(input.name, 'name');
    if (!VALID_SERVICE_TYPES.has(input.category)) {
      throw new ValidationError(`Categoria de fornecedor inválida: ${input.category}`);
    }
    const currency = (input.default_currency ?? 'BRL').trim().toUpperCase();
    const paymentTermDays =
      input.payment_term_days !== undefined
        ? assertNonNegativeInt(input.payment_term_days, 'payment_term_days')
        : 15;
    const slaHours =
      input.sla_hours !== undefined ? assertPositiveInt(input.sla_hours, 'sla_hours') : 24;

    const res = this.db
      .prepare(
        `INSERT INTO suppliers (name, category, document, default_currency, payment_term_days, sla_hours, contact_email, active, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?)`,
      )
      .run(
        name,
        input.category,
        input.document?.trim() || null,
        currency,
        paymentTermDays,
        slaHours,
        input.contact_email?.trim() || null,
        nowIso(),
      );

    const created = this.getSupplierById(Number(res.lastInsertRowid));
    recordAudit(this.db, {
      actorId: ctx.user.id,
      action: 'SUPPLIER_CREATE',
      entityType: 'supplier',
      entityId: Number(created.id),
      after: created,
    });
    return created;
  }

  getSupplierById(id: number): Record<string, unknown> {
    const row = this.db.prepare('SELECT * FROM suppliers WHERE id = ?').get(id) as
      | Record<string, unknown>
      | undefined;
    if (!row) throw new NotFoundError('Fornecedor', id);
    return row;
  }

  listSuppliers(activeOnly = false): Record<string, unknown>[] {
    const sql = activeOnly
      ? 'SELECT * FROM suppliers WHERE active = 1 ORDER BY id DESC'
      : 'SELECT * FROM suppliers ORDER BY id DESC';
    return this.db.prepare(sql).all() as Record<string, unknown>[];
  }

  updateSupplier(
    ctx: RequestContext,
    id: number,
    updates: Partial<CreateSupplierInput> & { active?: boolean },
  ): Record<string, unknown> {
    assertRole(ctx.user, [Roles.ADMIN, Roles.GERENTE, Roles.OPERACIONAL]);
    const before = this.getSupplierById(id);

    const name = updates.name !== undefined ? assertNonEmpty(updates.name, 'name') : String(before.name);
    const category = updates.category ?? (String(before.category) as ServiceType);
    if (!VALID_SERVICE_TYPES.has(category)) {
      throw new ValidationError(`Categoria inválida: ${category}`);
    }
    const paymentTerm =
      updates.payment_term_days !== undefined
        ? assertNonNegativeInt(updates.payment_term_days, 'payment_term_days')
        : Number(before.payment_term_days);
    const slaHours =
      updates.sla_hours !== undefined
        ? assertPositiveInt(updates.sla_hours, 'sla_hours')
        : Number(before.sla_hours);
    const active = updates.active !== undefined ? (updates.active ? 1 : 0) : Number(before.active);

    this.db
      .prepare(
        `UPDATE suppliers SET name = ?, category = ?, default_currency = ?, payment_term_days = ?, sla_hours = ?, contact_email = ?, active = ? WHERE id = ?`,
      )
      .run(
        name,
        category,
        (updates.default_currency ?? String(before.default_currency)).trim().toUpperCase(),
        paymentTerm,
        slaHours,
        updates.contact_email !== undefined
          ? updates.contact_email.trim() || null
          : (before.contact_email as string | null),
        active,
        id,
      );

    return this.getSupplierById(id);
  }

  setFxRate(ctx: RequestContext, input: CreateFxRateInput): Record<string, unknown> {
    assertRole(ctx.user, [Roles.ADMIN, Roles.GERENTE, Roles.FINANCEIRO]);
    const code = assertNonEmpty(input.currency_code, 'currency_code').toUpperCase();
    if (code.length !== 3) {
      throw new ValidationError('Código da moeda deve ter 3 letras (ex: USD, EUR)');
    }
    if (typeof input.rate_to_brl !== 'number' || input.rate_to_brl <= 0) {
      throw new ValidationError('Taxa de câmbio deve ser > 0');
    }
    const spreadPct =
      input.spread_pct !== undefined
        ? assertNumberInRange(input.spread_pct, 0, 30, 'spread_pct')
        : 0;
    const iofPct =
      input.iof_pct !== undefined ? assertNumberInRange(input.iof_pct, 0, 25, 'iof_pct') : 0;

    const res = this.db
      .prepare(
        `INSERT INTO fx_rates (currency_code, rate_to_brl, spread_pct, iof_pct, effective_at, created_by)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(code, input.rate_to_brl, spreadPct, iofPct, nowIso(), ctx.user.id);

    const created = this.db
      .prepare('SELECT * FROM fx_rates WHERE id = ?')
      .get(Number(res.lastInsertRowid)) as Record<string, unknown>;
    recordAudit(this.db, {
      actorId: ctx.user.id,
      action: 'FX_RATE_SET',
      entityType: 'fx_rate',
      entityId: Number(created.id),
      after: created,
    });
    return created;
  }

  getLatestFxRate(currencyCode: string): {
    currency_code: string;
    rate_to_brl: number;
    spread_pct: number;
    iof_pct: number;
    effective_rate: number;
  } {
    const code = currencyCode.trim().toUpperCase();
    if (code === 'BRL') {
      return {
        currency_code: 'BRL',
        rate_to_brl: 1,
        spread_pct: 0,
        iof_pct: 0,
        effective_rate: 1,
      };
    }

    const row = this.db
      .prepare('SELECT * FROM fx_rates WHERE currency_code = ? ORDER BY id DESC LIMIT 1')
      .get(code) as Record<string, unknown> | undefined;

    if (!row) {
      throw new NotFoundError(`Taxa de câmbio para moeda ${code}`);
    }
    const baseRate = Number(row.rate_to_brl);
    const spreadPct = Number(row.spread_pct);
    const iofPct = Number(row.iof_pct);
    const effectiveRate = Number((baseRate * (1 + spreadPct / 100)).toFixed(6));

    return {
      currency_code: code,
      rate_to_brl: baseRate,
      spread_pct: spreadPct,
      iof_pct: iofPct,
      effective_rate: effectiveRate,
    };
  }

  listFxRates(): Record<string, unknown>[] {
    return this.db.prepare('SELECT * FROM fx_rates ORDER BY id DESC').all() as Record<string, unknown>[];
  }

  convertToBrl(
    currencyCode: string,
    amountOrigCents: number,
  ): {
    currency_code: string;
    amount_orig_cents: number;
    effective_rate: number;
    iof_pct: number;
    base_brl_cents: number;
    iof_cents: number;
    total_brl_cents: number;
  } {
    const cents = assertNonNegativeInt(amountOrigCents, 'amount_orig_cents');
    const fx = this.getLatestFxRate(currencyCode);
    const baseBrlCents = convertCents(cents, fx.effective_rate);
    const iofCents = pctOfCents(baseBrlCents, fx.iof_pct);
    return {
      currency_code: fx.currency_code,
      amount_orig_cents: cents,
      effective_rate: fx.effective_rate,
      iof_pct: fx.iof_pct,
      base_brl_cents: baseBrlCents,
      iof_cents: iofCents,
      total_brl_cents: baseBrlCents + iofCents,
    };
  }

  createProduct(ctx: RequestContext, input: CreateProductInput): Record<string, unknown> {
    assertRole(ctx.user, [Roles.ADMIN, Roles.GERENTE, Roles.OPERACIONAL, Roles.CONSULTOR]);
    this.getSupplierById(input.supplier_id);
    if (!VALID_SERVICE_TYPES.has(input.service_type)) {
      throw new ValidationError(`Tipo de serviço inválido: ${input.service_type}`);
    }
    const title = assertNonEmpty(input.title, 'title');
    const destination = assertNonEmpty(input.destination, 'destination');
    const defaultCost = assertNonNegativeInt(input.default_cost_cents, 'default_cost_cents');
    const markupPct =
      input.default_markup_pct !== undefined
        ? assertNumberInRange(input.default_markup_pct, 0, 500, 'default_markup_pct')
        : 12;

    const res = this.db
      .prepare(
        `INSERT INTO catalog_products
         (supplier_id, service_type, title, destination, country, is_international, base_currency, default_cost_cents, default_markup_pct, cancellation_policy_json, active, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?)`,
      )
      .run(
        input.supplier_id,
        input.service_type,
        title,
        destination,
        input.country?.trim() || 'Brasil',
        input.is_international ? 1 : 0,
        (input.base_currency ?? 'BRL').trim().toUpperCase(),
        defaultCost,
        markupPct,
        input.cancellation_policy_json !== undefined
          ? JSON.stringify(input.cancellation_policy_json)
          : null,
        nowIso(),
      );

    return this.getProductById(Number(res.lastInsertRowid));
  }

  getProductById(id: number): Record<string, unknown> {
    const row = this.db.prepare('SELECT * FROM catalog_products WHERE id = ?').get(id) as
      | Record<string, unknown>
      | undefined;
    if (!row) throw new NotFoundError('Produto do catálogo', id);
    return row;
  }

  listProducts(filter?: { service_type?: string; destination?: string }): Record<string, unknown>[] {
    const clauses: string[] = ['active = 1'];
    const params: string[] = [];
    if (filter?.service_type) {
      clauses.push('service_type = ?');
      params.push(filter.service_type);
    }
    if (filter?.destination) {
      clauses.push('destination LIKE ?');
      params.push(`%${filter.destination.trim()}%`);
    }
    return this.db
      .prepare(`SELECT * FROM catalog_products WHERE ${clauses.join(' AND ')} ORDER BY id DESC`)
      .all(...params) as Record<string, unknown>[];
  }

  private sanitizeStringList(value: unknown, field: string): string[] {
    if (!Array.isArray(value)) {
      throw new ValidationError(`Campo '${field}' deve ser uma lista de textos`);
    }
    return value.map((item, idx) => assertNonEmpty(item, `${field}[${idx}]`));
  }

  private sanitizeDiscountTiers(value: unknown): PackageDiscountTier[] {
    if (!Array.isArray(value)) {
      throw new ValidationError("Campo 'discount_tiers' deve ser uma lista");
    }
    const tiers = value.map((tier, idx) => {
      if (!tier || typeof tier !== 'object') {
        throw new ValidationError(`Tier inválido em discount_tiers[${idx}]`);
      }
      const rec = tier as Record<string, unknown>;
      return {
        min_pax: assertPositiveInt(rec.min_pax, `discount_tiers[${idx}].min_pax`),
        discount_pct: assertNumberInRange(
          rec.discount_pct,
          0,
          100,
          `discount_tiers[${idx}].discount_pct`,
        ),
      };
    });
    return tiers.sort((a, b) => a.min_pax - b.min_pax);
  }

  private parseJsonArray<T>(raw: unknown): T[] {
    if (typeof raw !== 'string' || raw.trim().length === 0) return [];
    try {
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? (parsed as T[]) : [];
    } catch {
      return [];
    }
  }

  private formatPackageRow(row: Record<string, unknown>): Record<string, unknown> {
    const capTotal = Number(row.capacity_total);
    const buffer = Number(row.overbooking_buffer ?? 0);
    const reserved = Number(row.capacity_reserved);
    const held = Number(row.seats_held ?? 0);
    const storefrontSeats = Math.max(0, capTotal - reserved - held);
    return {
      ...row,
      overbooking_buffer: buffer,
      // Mesma regra da reserva: com pedido da vitrine segurando vaga, o overbooking não pode ser usado.
      capacity_available: held > 0 ? storefrontSeats : Math.max(0, capTotal + buffer - reserved),
      inclusions: this.parseJsonArray<string>(row.inclusions_json),
      exclusions: this.parseJsonArray<string>(row.exclusions_json),
      discount_tiers: this.parseJsonArray<PackageDiscountTier>(row.discount_tiers_json),
      highlights: this.parseJsonArray<string>(row.highlights_json),
      storefront_seats_available: storefrontSeats,
    };
  }

  private readStorefrontFields(input: StorefrontFields, before?: Record<string, unknown>) {
    if (input.published !== undefined && typeof input.published !== 'boolean') {
      throw new ValidationError('published deve ser verdadeiro ou falso.');
    }
    if (input.summary != null && (typeof input.summary !== 'string' || input.summary.length > 1_600)) {
      throw new ValidationError('O resumo comercial aceita até 1.600 caracteres.');
    }
    const installments = input.installments_max === undefined
      ? Number(before?.installments_max ?? 1) : assertPositiveInt(input.installments_max, 'installments_max');
    if (installments > 24) throw new ValidationError('Informe de 1 a 24 parcelas.');
    return {
      published: input.published === undefined ? Number(before?.published ?? 1) : Number(input.published),
      summary: input.summary === undefined ? (before?.summary as string | null) ?? null : input.summary?.trim() || null,
      highlights: input.highlights === undefined ? (before?.highlights_json as string | null) ?? null
        : JSON.stringify(this.sanitizeStringList(input.highlights, 'highlights')),
      installments,
    };
  }

  private publicPackage(row: Record<string, unknown>) {
    const pkg = this.formatPackageRow(row);
    const closed = row.status === 'encerrado' || row.status === 'cancelado' || String(row.departure_date) < todayIso();
    const seats = closed ? 0 : Number(pkg.storefront_seats_available);
    return {
      id: Number(row.id),
      name: String(row.title),
      destination: String(row.destination),
      departure_date: String(row.departure_date),
      return_date: String(row.return_date),
      price_cents: Number(row.price_adt_cents),
      child_price_cents: Number(row.price_chd_cents) || null,
      installments_max: Number(row.installments_max),
      seats_available: seats,
      status: closed ? 'encerrado' as const : seats > 0 ? 'aberto' as const : 'lotado' as const,
      summary: row.summary as string | null,
      highlights: pkg.highlights as string[],
      inclusions: pkg.inclusions as string[],
      exclusions: pkg.exclusions as string[],
      discount_tiers: pkg.discount_tiers as PackageDiscountTier[],
    };
  }

  listPublicPackages() {
    this.expirePackageOrders();
    return this.db.prepare(PACKAGE_STOREFRONT_SELECT + ' WHERE p.published = 1 ORDER BY p.departure_date, p.id')
      .all().map((row) => this.publicPackage(row));
  }

  getPublicPackage(id: number) {
    this.expirePackageOrders();
    const row = this.db.prepare(PACKAGE_STOREFRONT_SELECT + ' WHERE p.published = 1 AND p.id = ?').get(id);
    if (!row) throw new NotFoundError('Pacote');
    return this.publicPackage(row);
  }

  private computePackageStatus(capTotal: number, buffer: number, reserved: number): string {
    if (reserved >= capTotal + buffer) return 'lotado';
    if (buffer > 0 && reserved >= capTotal) return 'overbooking';
    return 'aberto';
  }

  createPackageTemplate(ctx: RequestContext, input: CreatePackageInput): Record<string, unknown> {
    assertRole(ctx.user, [Roles.ADMIN, Roles.GERENTE, Roles.OPERACIONAL]);
    if (input.supplier_id !== undefined) {
      this.getSupplierById(input.supplier_id);
    }
    const title = assertNonEmpty(input.title, 'title');
    const destination = assertNonEmpty(input.destination, 'destination');
    const departureDate = assertIsoDate(input.departure_date, 'departure_date');
    const returnDate = assertIsoDate(input.return_date, 'return_date');
    if (returnDate < departureDate) {
      throw new ValidationError('Data de retorno não pode ser anterior à data de partida');
    }
    const cap = assertPositiveInt(input.capacity_total, 'capacity_total');
    const overbookingBuffer =
      input.overbooking_buffer !== undefined
        ? assertNonNegativeInt(input.overbooking_buffer, 'overbooking_buffer')
        : 0;
    const priceAdt = assertPositiveInt(input.price_adt_cents, 'price_adt_cents');
    const priceChd =
      input.price_chd_cents !== undefined
        ? assertNonNegativeInt(input.price_chd_cents, 'price_chd_cents')
        : Math.round(priceAdt * 0.75);
    const costPerPax = assertNonNegativeInt(input.cost_per_pax_cents, 'cost_per_pax_cents');
    const inclusions =
      input.inclusions !== undefined ? this.sanitizeStringList(input.inclusions, 'inclusions') : [];
    const exclusions =
      input.exclusions !== undefined ? this.sanitizeStringList(input.exclusions, 'exclusions') : [];
    const discountTiers =
      input.discount_tiers !== undefined ? this.sanitizeDiscountTiers(input.discount_tiers) : [];
    const storefront = this.readStorefrontFields(input);

    const res = this.db
      .prepare(
        `INSERT INTO package_templates
         (supplier_id, title, destination, country, is_international, departure_date, return_date, capacity_total, capacity_reserved, price_adt_cents, price_chd_cents, cost_per_pax_cents, overbooking_buffer, inclusions_json, exclusions_json, discount_tiers_json, published, summary, highlights_json, installments_max, status, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'aberto', ?)`,
      )
      .run(
        input.supplier_id ?? null,
        title,
        destination,
        input.country?.trim() || 'Brasil',
        input.is_international ? 1 : 0,
        departureDate,
        returnDate,
        cap,
        priceAdt,
        priceChd,
        costPerPax,
        overbookingBuffer,
        JSON.stringify(inclusions),
        JSON.stringify(exclusions),
        JSON.stringify(discountTiers),
        storefront.published,
        storefront.summary,
        storefront.highlights,
        storefront.installments,
        nowIso(),
      );

    return this.getPackageById(Number(res.lastInsertRowid));
  }

  updatePackageTemplate(
    ctx: RequestContext,
    packageId: number,
    input: UpdatePackageInput,
  ): Record<string, unknown> {
    assertRole(ctx.user, [Roles.ADMIN, Roles.GERENTE, Roles.OPERACIONAL]);
    const existing = this.getPackageById(packageId);
    const storefront = this.readStorefrontFields(input, existing);

    const title = input.title !== undefined ? assertNonEmpty(input.title, 'title') : String(existing.title);
    const destination =
      input.destination !== undefined
        ? assertNonEmpty(input.destination, 'destination')
        : String(existing.destination);
    const country =
      input.country !== undefined ? assertNonEmpty(input.country, 'country') : String(existing.country);
    const isInternational =
      input.is_international !== undefined
        ? input.is_international
          ? 1
          : 0
        : Number(existing.is_international);
    const departureDate =
      input.departure_date !== undefined
        ? assertIsoDate(input.departure_date, 'departure_date')
        : String(existing.departure_date);
    const returnDate =
      input.return_date !== undefined
        ? assertIsoDate(input.return_date, 'return_date')
        : String(existing.return_date);
    if (returnDate < departureDate) {
      throw new ValidationError('Data de retorno não pode ser anterior à data de partida');
    }

    const cap =
      input.capacity_total !== undefined
        ? assertPositiveInt(input.capacity_total, 'capacity_total')
        : Number(existing.capacity_total);
    const buffer =
      input.overbooking_buffer !== undefined
        ? assertNonNegativeInt(input.overbooking_buffer, 'overbooking_buffer')
        : Number(existing.overbooking_buffer ?? 0);
    const reserved = Number(existing.capacity_reserved);
    if (cap + buffer < reserved) {
      throw new ValidationError(
        `Capacidade total + overbooking (${cap + buffer}) não pode ser menor que vagas já reservadas (${reserved})`,
      );
    }

    const priceAdt =
      input.price_adt_cents !== undefined
        ? assertPositiveInt(input.price_adt_cents, 'price_adt_cents')
        : Number(existing.price_adt_cents);
    const priceChd =
      input.price_chd_cents !== undefined
        ? assertNonNegativeInt(input.price_chd_cents, 'price_chd_cents')
        : Number(existing.price_chd_cents);
    const costPerPax =
      input.cost_per_pax_cents !== undefined
        ? assertNonNegativeInt(input.cost_per_pax_cents, 'cost_per_pax_cents')
        : Number(existing.cost_per_pax_cents);

    const inclusionsJson =
      input.inclusions !== undefined
        ? JSON.stringify(this.sanitizeStringList(input.inclusions, 'inclusions'))
        : (existing.inclusions_json as string | null);
    const exclusionsJson =
      input.exclusions !== undefined
        ? JSON.stringify(this.sanitizeStringList(input.exclusions, 'exclusions'))
        : (existing.exclusions_json as string | null);
    const discountTiersJson =
      input.discount_tiers !== undefined
        ? JSON.stringify(this.sanitizeDiscountTiers(input.discount_tiers))
        : (existing.discount_tiers_json as string | null);

    let nextStatus = String(existing.status);
    if (input.status !== undefined) {
      if (!['aberto', 'overbooking', 'lotado', 'encerrado', 'cancelado'].includes(input.status)) {
        throw new ValidationError(`Status de pacote inválido: ${input.status}`);
      }
      nextStatus = input.status;
    } else if (nextStatus !== 'encerrado' && nextStatus !== 'cancelado') {
      nextStatus = this.computePackageStatus(cap, buffer, reserved);
    }

    const updated = this.db
      .prepare(
        `UPDATE package_templates
         SET title = ?, destination = ?, country = ?, is_international = ?, departure_date = ?, return_date = ?,
             capacity_total = ?, overbooking_buffer = ?, price_adt_cents = ?, price_chd_cents = ?, cost_per_pax_cents = ?,
             inclusions_json = ?, exclusions_json = ?, discount_tiers_json = ?, published = ?, summary = ?,
             highlights_json = ?, installments_max = ?, status = ?
         WHERE id = ? AND capacity_reserved = ?
           AND COALESCE((
             SELECT SUM(seats_requested) FROM package_orders WHERE package_id = package_templates.id
               AND holds_seats = 1 AND status IN ('novo', 'em_atendimento')
           ), 0) <= MAX(0, ? - capacity_reserved)`,
      )
      .run(
        title,
        destination,
        country,
        isInternational,
        departureDate,
        returnDate,
        cap,
        buffer,
        priceAdt,
        priceChd,
        costPerPax,
        inclusionsJson,
        exclusionsJson,
        discountTiersJson,
        storefront.published,
        storefront.summary,
        storefront.highlights,
        storefront.installments,
        nextStatus,
        packageId,
        reserved,
        cap,
      );
    if (updated.changes === 0) throw new ConflictError('As vagas disponíveis mudaram ou existem pedidos que já comprometem a capacidade.');

    recordAudit(this.db, {
      actorId: ctx.user.id,
      action: 'PACKAGE_UPDATE',
      entityType: 'package_template',
      entityId: packageId,
      after: { capacity_total: cap, overbooking_buffer: buffer, status: nextStatus },
    });

    return this.getPackageById(packageId);
  }

  getPackageById(id: number): Record<string, unknown> {
    this.expirePackageOrders();
    const row = this.db.prepare(PACKAGE_STOREFRONT_SELECT + ' WHERE p.id = ?').get(id) as
      | Record<string, unknown>
      | undefined;
    if (!row) throw new NotFoundError('Pacote em grupo', id);
    return this.formatPackageRow(row);
  }

  listPackages(): Record<string, unknown>[] {
    this.expirePackageOrders();
    const rows = this.db
      .prepare(PACKAGE_STOREFRONT_SELECT + ' ORDER BY p.departure_date ASC, p.id DESC')
      .all() as Record<string, unknown>[];
    return rows.map((row) => this.formatPackageRow(row));
  }

  reservePackageSeats(packageId: number, seats: number, storefrontOrderId?: number): Record<string, unknown> {
    this.expirePackageOrders();
    const qty = assertPositiveInt(seats, 'seats');
    const updated = this.db.prepare(
      `WITH pending AS (
         SELECT COALESCE(SUM(seats_requested), 0) AS seats FROM package_orders
         WHERE package_id = :id AND holds_seats = 1 AND status IN ('novo', 'em_atendimento')
           AND (:order_id IS NULL OR id <> :order_id)
       )
       UPDATE package_templates SET capacity_reserved = capacity_reserved + :qty,
         status = CASE
           WHEN capacity_reserved + :qty >= capacity_total + overbooking_buffer THEN 'lotado'
           WHEN capacity_reserved + :qty >= capacity_total THEN 'overbooking'
           ELSE 'aberto' END
       WHERE id = :id AND status NOT IN ('encerrado', 'cancelado')
         AND :qty <= capacity_total - capacity_reserved - (SELECT seats FROM pending)
           + CASE WHEN :order_id IS NULL AND (SELECT seats FROM pending) = 0 THEN overbooking_buffer ELSE 0 END`,
    ).run({ qty, id: packageId, order_id: storefrontOrderId ?? null });
    if (updated.changes === 0) {
      const pkg = this.getPackageById(packageId);
      if (pkg.status === 'encerrado' || pkg.status === 'cancelado') {
        throw new ConflictError(`Pacote ${packageId} está '${pkg.status}'`);
      }
      const available = storefrontOrderId != null ? pkg.storefront_seats_available : pkg.capacity_available;
      throw new ConflictError(`Vagas insuficientes no pacote '${pkg.title}': disponíveis=${available}, solicitadas=${qty}`);
    }
    return this.getPackageById(packageId);
  }

  expirePackageOrders(): void {
    const now = nowIso();
    const expired = `SELECT id FROM package_orders WHERE expires_at <= ?
      AND status IN ('novo', 'em_atendimento', 'lista_espera')`;
    if (!this.db.prepare(expired + ' LIMIT 1').get(now)) return;
    runInTransaction(this.db, () => {
      this.db.prepare(`UPDATE package_waitlist SET status = 'cancelado'
        WHERE status = 'aguardando' AND package_order_id IN (${expired})`).run(now);
      this.db.prepare(`UPDATE operational_alerts SET status = 'resolvido', resolved_at = ?
        WHERE status = 'aberto' AND package_order_id IN (${expired})`).run(now, now);
      this.db.prepare(`UPDATE package_orders SET status = 'cancelado', holds_seats = 0, updated_at = ?
        WHERE id IN (${expired})`).run(now, now);
    });
  }

  releasePackageSeats(packageId: number, seats: number): Record<string, unknown> {
    const qty = assertPositiveInt(seats, 'seats');
    this.db.prepare(
      `UPDATE package_templates SET capacity_reserved = MAX(0, capacity_reserved - :qty),
         status = CASE
           WHEN status IN ('encerrado', 'cancelado') THEN status
           WHEN MAX(0, capacity_reserved - :qty) >= capacity_total + overbooking_buffer THEN 'lotado'
           WHEN MAX(0, capacity_reserved - :qty) >= capacity_total THEN 'overbooking'
           ELSE 'aberto' END
       WHERE id = :id`,
    ).run({ qty, id: packageId });
    return this.getPackageById(packageId);
  }

  createPromoCode(ctx: RequestContext, input: CreatePromoCodeInput): Record<string, unknown> {
    assertRole(ctx.user, [Roles.ADMIN, Roles.GERENTE]);
    const code = assertNonEmpty(input.code, 'code').toUpperCase();
    if (!/^[A-Z0-9_-]{3,32}$/.test(code)) {
      throw new ValidationError('Código promocional deve ter 3-32 caracteres alfanuméricos, _ ou -');
    }
    const dup = this.db.prepare('SELECT id FROM promo_codes WHERE code = ?').get(code);
    if (dup) {
      throw new ConflictError(`Promo code '${code}' já existe`);
    }
    if (input.discount_type !== 'percent' && input.discount_type !== 'fixed') {
      throw new ValidationError("discount_type deve ser 'percent' ou 'fixed'");
    }
    const discountValue = assertPositiveInt(input.discount_value, 'discount_value');
    if (input.discount_type === 'percent' && discountValue > 100) {
      throw new ValidationError('Percentual do promo code não pode exceder 100%');
    }
    const minTotalCents =
      input.min_total_cents !== undefined
        ? assertNonNegativeInt(input.min_total_cents, 'min_total_cents')
        : 0;
    const maxUses =
      input.max_uses !== undefined ? assertPositiveInt(input.max_uses, 'max_uses') : null;
    const validFrom = input.valid_from ? assertIsoDate(input.valid_from, 'valid_from') : null;
    const validUntil = input.valid_until ? assertIsoDate(input.valid_until, 'valid_until') : null;
    if (validFrom && validUntil && validUntil < validFrom) {
      throw new ValidationError('valid_until deve ser >= valid_from');
    }

    const res = this.db
      .prepare(
        `INSERT INTO promo_codes
         (code, description, discount_type, discount_value, min_total_cents, max_uses, used_count, valid_from, valid_until, active, created_at)
         VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?)`,
      )
      .run(
        code,
        input.description?.trim() || null,
        input.discount_type,
        discountValue,
        minTotalCents,
        maxUses,
        validFrom,
        validUntil,
        input.active === false ? 0 : 1,
        nowIso(),
      );

    const created = this.db
      .prepare('SELECT * FROM promo_codes WHERE id = ?')
      .get(Number(res.lastInsertRowid)) as Record<string, unknown>;

    recordAudit(this.db, {
      actorId: ctx.user.id,
      action: 'PROMO_CODE_CREATE',
      entityType: 'promo_code',
      entityId: Number(res.lastInsertRowid),
      after: { code, discount_type: input.discount_type, discount_value: discountValue },
    });

    return created;
  }

  listPromoCodes(activeOnly = false): Record<string, unknown>[] {
    const where = activeOnly ? 'WHERE active = 1' : '';
    return this.db
      .prepare(`SELECT * FROM promo_codes ${where} ORDER BY id DESC`)
      .all() as Record<string, unknown>[];
  }
}
