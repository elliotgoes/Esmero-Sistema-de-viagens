import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import { nowIso } from './validators.ts';

let txCounter = 0;
const activeTransactions = new WeakMap<DatabaseSync, number>();

export function createDatabase(dbPath = ':memory:'): DatabaseSync {
  if (dbPath !== ':memory:') {
    const dir = path.dirname(dbPath);
    fs.mkdirSync(dir, { recursive: true });
  }
  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA foreign_keys = ON;');
  db.exec('PRAGMA busy_timeout = 5000;');
  if (dbPath !== ':memory:') {
    db.exec('PRAGMA journal_mode = WAL;');
  }
  initializeSchema(db);
  return db;
}

export function runInTransaction<T>(db: DatabaseSync, fn: () => T): T {
  const spName = `sp_${++txCounter}`;
  const depth = activeTransactions.get(db) ?? 0;
  db.exec(`SAVEPOINT ${spName}`);
  activeTransactions.set(db, depth + 1);
  try {
    const result = fn();
    db.exec(`RELEASE SAVEPOINT ${spName}`);
    return result;
  } catch (err) {
    db.exec(`ROLLBACK TO SAVEPOINT ${spName}`);
    db.exec(`RELEASE SAVEPOINT ${spName}`);
    throw err;
  } finally {
    if (depth === 0) activeTransactions.delete(db);
    else activeTransactions.set(db, depth);
  }
}

export function runInImmediateTransaction<T>(db: DatabaseSync, fn: () => T): T {
  if ((activeTransactions.get(db) ?? 0) > 0) {
    return runInTransaction(db, fn);
  }
  db.exec('BEGIN IMMEDIATE');
  activeTransactions.set(db, 1);
  try {
    const value = fn();
    db.exec('COMMIT');
    return value;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  } finally {
    activeTransactions.delete(db);
  }
}

const PACKAGE_WAITLIST_COLUMNS = `
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  package_id INTEGER NOT NULL REFERENCES package_templates(id) ON DELETE CASCADE,
  customer_id INTEGER REFERENCES customers(id) ON DELETE CASCADE,
  package_order_id INTEGER UNIQUE REFERENCES package_orders(id) ON DELETE CASCADE,
  seats_requested INTEGER NOT NULL CHECK(seats_requested > 0),
  status TEXT NOT NULL DEFAULT 'aguardando' CHECK(status IN ('aguardando', 'promovido', 'cancelado')),
  notes TEXT,
  created_at TEXT NOT NULL,
  CHECK(customer_id IS NOT NULL OR package_order_id IS NOT NULL)
`;

export function initializeSchema(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      email TEXT NOT NULL UNIQUE,
      password_hash TEXT NOT NULL,
      role TEXT NOT NULL CHECK(role IN ('admin', 'gerente', 'consultor', 'financeiro', 'operacional')),
      max_discount_pct REAL NOT NULL DEFAULT 5,
      commission_rate_pct REAL NOT NULL DEFAULT 10,
      active INTEGER NOT NULL DEFAULT 1,
      must_change_password INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS audit_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      actor_id INTEGER REFERENCES users(id),
      action TEXT NOT NULL,
      entity_type TEXT NOT NULL,
      entity_id TEXT NOT NULL,
      before_json TEXT,
      after_json TEXT,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS customers (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      type TEXT NOT NULL CHECK(type IN ('PF', 'PJ')),
      name TEXT NOT NULL,
      document TEXT NOT NULL UNIQUE,
      email TEXT NOT NULL,
      phone TEXT NOT NULL,
      vip_tier TEXT NOT NULL DEFAULT 'standard' CHECK(vip_tier IN ('standard', 'gold', 'platinum', 'corporate')),
      credit_limit_cents INTEGER NOT NULL DEFAULT 0,
      wallet_credit_cents INTEGER NOT NULL DEFAULT 0,
      acquisition_channel TEXT NOT NULL DEFAULT 'direto',
      notes TEXT,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS travelers (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      customer_id INTEGER REFERENCES customers(id) ON DELETE SET NULL,
      full_name TEXT NOT NULL,
      birth_date TEXT NOT NULL,
      category TEXT NOT NULL CHECK(category IN ('ADT', 'CHD', 'INF')),
      cpf TEXT,
      seat_preference TEXT,
      meal_preference TEXT,
      loyalty_programs TEXT,
      emergency_contact TEXT,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS travel_documents (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      traveler_id INTEGER NOT NULL REFERENCES travelers(id) ON DELETE CASCADE,
      doc_type TEXT NOT NULL CHECK(doc_type IN ('passaporte', 'visto', 'vacina', 'rg', 'cnh')),
      doc_number TEXT NOT NULL,
      issuing_country TEXT NOT NULL DEFAULT 'BRA',
      issue_date TEXT,
      expiry_date TEXT,
      verified INTEGER NOT NULL DEFAULT 0,
      notes TEXT,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS suppliers (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      category TEXT NOT NULL CHECK(category IN ('aereo', 'hospedagem', 'transporte', 'passeio', 'seguro', 'cruzeiro', 'visto', 'pacote')),
      document TEXT,
      default_currency TEXT NOT NULL DEFAULT 'BRL',
      payment_term_days INTEGER NOT NULL DEFAULT 15,
      sla_hours INTEGER NOT NULL DEFAULT 24,
      contact_email TEXT,
      active INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS fx_rates (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      currency_code TEXT NOT NULL,
      rate_to_brl REAL NOT NULL CHECK(rate_to_brl > 0),
      spread_pct REAL NOT NULL DEFAULT 0,
      iof_pct REAL NOT NULL DEFAULT 0,
      effective_at TEXT NOT NULL,
      created_by INTEGER REFERENCES users(id)
    );

    CREATE TABLE IF NOT EXISTS catalog_products (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      supplier_id INTEGER NOT NULL REFERENCES suppliers(id),
      service_type TEXT NOT NULL CHECK(service_type IN ('aereo', 'hospedagem', 'transporte', 'passeio', 'seguro', 'cruzeiro', 'visto', 'pacote')),
      title TEXT NOT NULL,
      destination TEXT NOT NULL,
      country TEXT NOT NULL DEFAULT 'Brasil',
      is_international INTEGER NOT NULL DEFAULT 0,
      base_currency TEXT NOT NULL DEFAULT 'BRL',
      default_cost_cents INTEGER NOT NULL CHECK(default_cost_cents >= 0),
      default_markup_pct REAL NOT NULL DEFAULT 12,
      cancellation_policy_json TEXT,
      active INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS package_templates (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      supplier_id INTEGER REFERENCES suppliers(id),
      title TEXT NOT NULL,
      destination TEXT NOT NULL,
      country TEXT NOT NULL DEFAULT 'Brasil',
      is_international INTEGER NOT NULL DEFAULT 0,
      departure_date TEXT NOT NULL,
      return_date TEXT NOT NULL,
      capacity_total INTEGER NOT NULL CHECK(capacity_total > 0),
      capacity_reserved INTEGER NOT NULL DEFAULT 0 CHECK(capacity_reserved >= 0),
      price_adt_cents INTEGER NOT NULL CHECK(price_adt_cents > 0),
      price_chd_cents INTEGER NOT NULL CHECK(price_chd_cents >= 0),
      cost_per_pax_cents INTEGER NOT NULL CHECK(cost_per_pax_cents >= 0),
      overbooking_buffer INTEGER NOT NULL DEFAULT 0 CHECK(overbooking_buffer >= 0),
      inclusions_json TEXT,
      exclusions_json TEXT,
      discount_tiers_json TEXT,
      status TEXT NOT NULL DEFAULT 'aberto' CHECK(status IN ('aberto', 'overbooking', 'lotado', 'encerrado', 'cancelado')),
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS package_orders (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      order_code TEXT UNIQUE NOT NULL,
      package_id INTEGER NOT NULL REFERENCES package_templates(id),
      customer_id INTEGER REFERENCES customers(id),
      booking_id INTEGER UNIQUE REFERENCES bookings(id),
      buyer_name TEXT NOT NULL,
      buyer_email TEXT NOT NULL,
      buyer_phone TEXT NOT NULL,
      buyer_cpf TEXT,
      seats_requested INTEGER NOT NULL CHECK(seats_requested > 0),
      unit_price_cents INTEGER NOT NULL CHECK(unit_price_cents > 0),
      discount_pct REAL NOT NULL DEFAULT 0,
      total_cents INTEGER NOT NULL CHECK(total_cents > 0),
      status TEXT NOT NULL DEFAULT 'novo' CHECK(status IN ('novo', 'em_atendimento', 'lista_espera', 'cancelado', 'convertido')),
      holds_seats INTEGER NOT NULL DEFAULT 0 CHECK(holds_seats IN (0, 1)),
      request_key TEXT,
      notes TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE(package_id, request_key)
    );
    CREATE TABLE IF NOT EXISTS package_waitlist (${PACKAGE_WAITLIST_COLUMNS});
    CREATE INDEX IF NOT EXISTS idx_package_orders_queue ON package_orders(package_id, holds_seats, status);

    CREATE TABLE IF NOT EXISTS corporate_policies (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      customer_id INTEGER NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
      cost_center_code TEXT NOT NULL,
      cost_center_name TEXT NOT NULL,
      max_total_booking_cents INTEGER NOT NULL CHECK(max_total_booking_cents > 0),
      max_flight_cents INTEGER,
      max_daily_hotel_cents INTEGER,
      requires_manager_approval INTEGER NOT NULL DEFAULT 0,
      active INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL,
      UNIQUE(customer_id, cost_center_code)
    );

    CREATE TABLE IF NOT EXISTS quotes (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      code TEXT NOT NULL UNIQUE,
      version INTEGER NOT NULL DEFAULT 1,
      parent_quote_id INTEGER REFERENCES quotes(id),
      customer_id INTEGER NOT NULL REFERENCES customers(id),
      consultant_id INTEGER NOT NULL REFERENCES users(id),
      package_id INTEGER REFERENCES package_templates(id),
      cost_center_code TEXT,
      title TEXT NOT NULL,
      destination TEXT NOT NULL,
      country TEXT NOT NULL DEFAULT 'Brasil',
      is_international INTEGER NOT NULL DEFAULT 0,
      departure_date TEXT NOT NULL,
      return_date TEXT NOT NULL,
      travelers_count INTEGER NOT NULL DEFAULT 1 CHECK(travelers_count > 0),
      valid_until TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'rascunho' CHECK(status IN ('rascunho', 'aguardando_aprovacao', 'enviada', 'aprovada', 'rejeitada', 'expirada', 'substituida', 'convertida')),
      subtotal_cost_cents INTEGER NOT NULL DEFAULT 0,
      subtotal_sell_cents INTEGER NOT NULL DEFAULT 0,
      discount_cents INTEGER NOT NULL DEFAULT 0,
      discount_pct REAL NOT NULL DEFAULT 0,
      promo_code TEXT,
      promo_discount_cents INTEGER NOT NULL DEFAULT 0,
      manual_discount_cents INTEGER NOT NULL DEFAULT 0,
      total_sell_cents INTEGER NOT NULL DEFAULT 0,
      estimated_margin_cents INTEGER NOT NULL DEFAULT 0,
      discount_approved_by INTEGER REFERENCES users(id),
      rejection_reason TEXT,
      notes TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS quote_items (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      quote_id INTEGER NOT NULL REFERENCES quotes(id) ON DELETE CASCADE,
      product_id INTEGER REFERENCES catalog_products(id),
      supplier_id INTEGER NOT NULL REFERENCES suppliers(id),
      service_type TEXT NOT NULL CHECK(service_type IN ('aereo', 'hospedagem', 'transporte', 'passeio', 'seguro', 'cruzeiro', 'visto', 'pacote')),
      description TEXT NOT NULL,
      quantity INTEGER NOT NULL DEFAULT 1 CHECK(quantity > 0),
      currency_code TEXT NOT NULL DEFAULT 'BRL',
      unit_cost_orig_cents INTEGER NOT NULL CHECK(unit_cost_orig_cents >= 0),
      fx_rate_used REAL NOT NULL DEFAULT 1,
      iof_pct REAL NOT NULL DEFAULT 0,
      cost_brl_cents INTEGER NOT NULL DEFAULT 0,
      markup_pct REAL NOT NULL DEFAULT 0,
      fixed_fee_cents INTEGER NOT NULL DEFAULT 0,
      discount_cents INTEGER NOT NULL DEFAULT 0,
      sell_brl_cents INTEGER NOT NULL DEFAULT 0,
      margin_brl_cents INTEGER NOT NULL DEFAULT 0
    );

    CREATE TABLE IF NOT EXISTS bookings (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      code TEXT NOT NULL UNIQUE,
      quote_id INTEGER REFERENCES quotes(id),
      customer_id INTEGER NOT NULL REFERENCES customers(id),
      consultant_id INTEGER NOT NULL REFERENCES users(id),
      package_id INTEGER REFERENCES package_templates(id),
      cost_center_code TEXT,
      title TEXT NOT NULL,
      destination TEXT NOT NULL,
      country TEXT NOT NULL DEFAULT 'Brasil',
      is_international INTEGER NOT NULL DEFAULT 0,
      departure_date TEXT NOT NULL,
      return_date TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pendente' CHECK(status IN ('pendente', 'confirmada', 'emitida', 'em_viagem', 'concluida', 'cancelada')),
      total_cost_cents INTEGER NOT NULL DEFAULT 0,
      total_sell_cents INTEGER NOT NULL DEFAULT 0,
      discount_cents INTEGER NOT NULL DEFAULT 0,
      total_paid_cents INTEGER NOT NULL DEFAULT 0,
      cancellation_penalty_cents INTEGER NOT NULL DEFAULT 0,
      refund_amount_cents INTEGER NOT NULL DEFAULT 0,
      credit_issued_cents INTEGER NOT NULL DEFAULT 0,
      cancellation_reason TEXT,
      cancelled_at TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS booking_items (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      booking_id INTEGER NOT NULL REFERENCES bookings(id) ON DELETE CASCADE,
      supplier_id INTEGER NOT NULL REFERENCES suppliers(id),
      service_type TEXT NOT NULL CHECK(service_type IN ('aereo', 'hospedagem', 'transporte', 'passeio', 'seguro', 'cruzeiro', 'visto', 'pacote')),
      description TEXT NOT NULL,
      quantity INTEGER NOT NULL DEFAULT 1 CHECK(quantity > 0),
      currency_code TEXT NOT NULL DEFAULT 'BRL',
      cost_brl_cents INTEGER NOT NULL,
      sell_brl_cents INTEGER NOT NULL,
      margin_brl_cents INTEGER NOT NULL,
      pnr_code TEXT,
      ticket_number TEXT,
      status TEXT NOT NULL DEFAULT 'solicitado' CHECK(status IN ('solicitado', 'confirmado', 'emitido', 'cancelado')),
      supplier_deadline TEXT,
      notes TEXT
    );

    CREATE TABLE IF NOT EXISTS itinerary_days (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      quote_id INTEGER REFERENCES quotes(id) ON DELETE CASCADE,
      booking_id INTEGER REFERENCES bookings(id) ON DELETE CASCADE,
      day_number INTEGER NOT NULL CHECK(day_number > 0),
      day_date TEXT,
      title TEXT NOT NULL,
      description TEXT NOT NULL,
      location TEXT,
      notes TEXT
    );

    CREATE TABLE IF NOT EXISTS booking_travelers (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      booking_id INTEGER NOT NULL REFERENCES bookings(id) ON DELETE CASCADE,
      traveler_id INTEGER NOT NULL REFERENCES travelers(id) ON DELETE CASCADE,
      room_label TEXT,
      room_type TEXT CHECK(room_type IN ('single', 'duplo', 'triplo', 'familia')),
      special_notes TEXT,
      UNIQUE(booking_id, traveler_id)
    );

    CREATE TABLE IF NOT EXISTS receivables (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      booking_id INTEGER NOT NULL REFERENCES bookings(id) ON DELETE CASCADE,
      customer_id INTEGER NOT NULL REFERENCES customers(id),
      installment_no INTEGER NOT NULL CHECK(installment_no > 0),
      method TEXT NOT NULL CHECK(method IN ('pix', 'cartao_credito', 'boleto', 'transferencia', 'faturado_pj', 'credito_carteira')),
      due_date TEXT NOT NULL,
      amount_cents INTEGER NOT NULL CHECK(amount_cents > 0),
      paid_cents INTEGER NOT NULL DEFAULT 0 CHECK(paid_cents >= 0),
      fee_cents INTEGER NOT NULL DEFAULT 0 CHECK(fee_cents >= 0),
      settled_fee_cents INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'pendente' CHECK(status IN ('pendente', 'parcial', 'pago', 'atrasado', 'cancelado')),
      paid_at TEXT,
      notes TEXT
    );

    CREATE TABLE IF NOT EXISTS payables (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      booking_id INTEGER NOT NULL REFERENCES bookings(id) ON DELETE CASCADE,
      booking_item_id INTEGER REFERENCES booking_items(id) ON DELETE SET NULL,
      supplier_id INTEGER NOT NULL REFERENCES suppliers(id),
      description TEXT NOT NULL,
      due_date TEXT NOT NULL,
      amount_cents INTEGER NOT NULL CHECK(amount_cents >= 0),
      status TEXT NOT NULL DEFAULT 'pendente' CHECK(status IN ('pendente', 'pago', 'atrasado', 'cancelado')),
      paid_at TEXT
    );

    CREATE TABLE IF NOT EXISTS commissions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      booking_id INTEGER NOT NULL UNIQUE REFERENCES bookings(id) ON DELETE CASCADE,
      consultant_id INTEGER NOT NULL REFERENCES users(id),
      base_margin_cents INTEGER NOT NULL,
      rate_pct REAL NOT NULL,
      commission_cents INTEGER NOT NULL,
      status TEXT NOT NULL DEFAULT 'prevista' CHECK(status IN ('prevista', 'liberada', 'paga', 'cancelada')),
      released_at TEXT,
      paid_at TEXT
    );

    CREATE TABLE IF NOT EXISTS operational_alerts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      booking_id INTEGER REFERENCES bookings(id) ON DELETE CASCADE,
      quote_id INTEGER REFERENCES quotes(id) ON DELETE CASCADE,
      traveler_id INTEGER REFERENCES travelers(id) ON DELETE CASCADE,
      alert_type TEXT NOT NULL,
      severity TEXT NOT NULL CHECK(severity IN ('baixa', 'media', 'alta', 'critica')),
      message TEXT NOT NULL,
      due_date TEXT,
      status TEXT NOT NULL DEFAULT 'aberto' CHECK(status IN ('aberto', 'resolvido', 'ignorado')),
      resolved_by INTEGER REFERENCES users(id),
      resolved_at TEXT,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS incidents (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      booking_id INTEGER NOT NULL REFERENCES bookings(id) ON DELETE CASCADE,
      reported_by INTEGER NOT NULL REFERENCES users(id),
      category TEXT NOT NULL,
      severity TEXT NOT NULL CHECK(severity IN ('baixa', 'media', 'alta', 'critica')),
      description TEXT NOT NULL,
      resolution_notes TEXT,
      compensation_cents INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'aberta' CHECK(status IN ('aberta', 'em_atendimento', 'resolvida')),
      created_at TEXT NOT NULL,
      resolved_at TEXT
    );

    CREATE TABLE IF NOT EXISTS nps_feedback (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      booking_id INTEGER NOT NULL UNIQUE REFERENCES bookings(id) ON DELETE CASCADE,
      customer_id INTEGER NOT NULL REFERENCES customers(id),
      score INTEGER NOT NULL CHECK(score BETWEEN 0 AND 10),
      comment TEXT,
      would_recommend INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS revoked_tokens (
      jti TEXT PRIMARY KEY,
      expires_at INTEGER NOT NULL,
      revoked_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_revoked_tokens_expiry ON revoked_tokens(expires_at);

    CREATE TABLE IF NOT EXISTS share_links (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      token TEXT UNIQUE NOT NULL,
      entity_type TEXT NOT NULL CHECK(entity_type IN ('quote', 'booking')),
      entity_id INTEGER NOT NULL,
      expires_at TEXT NOT NULL,
      created_by INTEGER NOT NULL REFERENCES users(id),
      revoked_at TEXT,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS quote_client_feedback (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      quote_id INTEGER NOT NULL REFERENCES quotes(id) ON DELETE CASCADE,
      action TEXT NOT NULL CHECK(action IN ('aprovar', 'solicitar_ajuste')),
      client_name TEXT,
      comment TEXT,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS agency_settings (
      id INTEGER PRIMARY KEY CHECK(id = 1),
      trade_name TEXT NOT NULL,
      legal_name TEXT,
      cnpj TEXT,
      cadastur TEXT,
      email TEXT,
      phone TEXT,
      whatsapp TEXT,
      address TEXT,
      brand_color TEXT NOT NULL DEFAULT '#ff9900',
      footer_note TEXT,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS bank_accounts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      bank_code TEXT,
      agency_number TEXT,
      account_number TEXT,
      initial_balance_cents INTEGER NOT NULL DEFAULT 0,
      active INTEGER NOT NULL DEFAULT 1 CHECK(active IN (0, 1)),
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS bank_transactions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      bank_account_id INTEGER NOT NULL REFERENCES bank_accounts(id),
      fitid TEXT NOT NULL,
      posted_at TEXT NOT NULL,
      amount_cents INTEGER NOT NULL CHECK(amount_cents <> 0),
      direction TEXT NOT NULL CHECK(direction IN ('entrada', 'saida')),
      description TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pendente' CHECK(status IN ('pendente', 'conciliado', 'ignorado')),
      matched_entity_type TEXT,
      matched_entity_id INTEGER,
      reconciled_at TEXT,
      created_at TEXT NOT NULL,
      UNIQUE(bank_account_id, fitid)
    );
    CREATE INDEX IF NOT EXISTS idx_bank_reconciliation ON bank_transactions(bank_account_id, status, posted_at);

    CREATE TABLE IF NOT EXISTS crm_interactions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      customer_id INTEGER NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
      user_id INTEGER NOT NULL REFERENCES users(id),
      channel TEXT NOT NULL CHECK(channel IN ('ligacao', 'whatsapp', 'email', 'reuniao', 'nota')),
      summary TEXT NOT NULL,
      next_followup_at TEXT,
      status TEXT NOT NULL DEFAULT 'concluida' CHECK(status IN ('pendente', 'concluida')),
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS webhooks (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      url TEXT NOT NULL,
      secret TEXT NOT NULL,
      events_json TEXT NOT NULL,
      active INTEGER NOT NULL DEFAULT 1,
      created_by INTEGER NOT NULL REFERENCES users(id),
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS webhook_deliveries (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      webhook_id INTEGER NOT NULL REFERENCES webhooks(id) ON DELETE CASCADE,
      event_type TEXT NOT NULL,
      payload_json TEXT NOT NULL,
      signature TEXT NOT NULL,
      status TEXT NOT NULL CHECK(status IN ('sucesso', 'falha')),
      http_status INTEGER,
      response_snippet TEXT,
      created_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_customers_doc ON customers(document);
    CREATE INDEX IF NOT EXISTS idx_quotes_customer ON quotes(customer_id);
    CREATE INDEX IF NOT EXISTS idx_quotes_status ON quotes(status);
    CREATE INDEX IF NOT EXISTS idx_bookings_customer ON bookings(customer_id);
    CREATE INDEX IF NOT EXISTS idx_bookings_status ON bookings(status);
    CREATE INDEX IF NOT EXISTS idx_receivables_booking ON receivables(booking_id);
    CREATE INDEX IF NOT EXISTS idx_payables_booking ON payables(booking_id);
    CREATE INDEX IF NOT EXISTS idx_audit_entity ON audit_logs(entity_type, entity_id);
    CREATE INDEX IF NOT EXISTS idx_share_links_token ON share_links(token);
    CREATE INDEX IF NOT EXISTS idx_quote_feedback_quote ON quote_client_feedback(quote_id);
    CREATE INDEX IF NOT EXISTS idx_crm_interactions_cust ON crm_interactions(customer_id);
    CREATE INDEX IF NOT EXISTS idx_crm_interactions_followup ON crm_interactions(next_followup_at, status);
    CREATE TABLE IF NOT EXISTS promo_codes (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      code TEXT NOT NULL UNIQUE,
      description TEXT,
      discount_type TEXT NOT NULL CHECK(discount_type IN ('percent', 'fixed')),
      discount_value INTEGER NOT NULL CHECK(discount_value > 0),
      min_total_cents INTEGER NOT NULL DEFAULT 0 CHECK(min_total_cents >= 0),
      max_uses INTEGER CHECK(max_uses IS NULL OR max_uses > 0),
      used_count INTEGER NOT NULL DEFAULT 0 CHECK(used_count >= 0),
      valid_from TEXT,
      valid_until TEXT,
      active INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS gift_vouchers (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      code TEXT NOT NULL UNIQUE,
      customer_id INTEGER REFERENCES customers(id),
      initial_amount_cents INTEGER NOT NULL CHECK(initial_amount_cents > 0),
      remaining_amount_cents INTEGER NOT NULL CHECK(remaining_amount_cents >= 0),
      expires_at TEXT,
      status TEXT NOT NULL DEFAULT 'ativo' CHECK(status IN ('ativo', 'esgotado', 'expirado', 'cancelado')),
      notes TEXT,
      created_by INTEGER REFERENCES users(id),
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS refund_requests (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      booking_id INTEGER NOT NULL REFERENCES bookings(id) ON DELETE CASCADE,
      customer_id INTEGER NOT NULL REFERENCES customers(id),
      requested_by INTEGER NOT NULL REFERENCES users(id),
      amount_cents INTEGER NOT NULL CHECK(amount_cents > 0),
      refund_mode TEXT NOT NULL CHECK(refund_mode IN ('reembolso', 'credito')),
      reason TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'solicitado' CHECK(status IN ('solicitado', 'em_analise', 'aprovado', 'processado', 'rejeitado')),
      approved_by INTEGER REFERENCES users(id),
      resolution_notes TEXT,
      processed_at TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS traveler_loyalty_programs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      traveler_id INTEGER NOT NULL REFERENCES travelers(id) ON DELETE CASCADE,
      program_name TEXT NOT NULL,
      member_number_enc TEXT NOT NULL,
      tier_status TEXT,
      notes TEXT,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS booking_insurances (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      booking_id INTEGER NOT NULL REFERENCES bookings(id) ON DELETE CASCADE,
      insurer_name TEXT NOT NULL,
      plan_name TEXT NOT NULL,
      policy_number TEXT NOT NULL,
      coverage_start TEXT NOT NULL,
      coverage_end TEXT NOT NULL,
      medical_coverage_usd INTEGER,
      emergency_phone TEXT,
      status TEXT NOT NULL DEFAULT 'ativa' CHECK(status IN ('ativa', 'cancelada')),
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS booking_notes (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      booking_id INTEGER NOT NULL REFERENCES bookings(id) ON DELETE CASCADE,
      author_id INTEGER NOT NULL REFERENCES users(id),
      visibility TEXT NOT NULL DEFAULT 'interna' CHECK(visibility IN ('interna', 'cliente')),
      content TEXT NOT NULL,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS access_groups (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL UNIQUE,
      description TEXT,
      active INTEGER NOT NULL DEFAULT 1 CHECK(active IN (0, 1)),
      created_by INTEGER REFERENCES users(id),
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS access_group_members (
      group_id INTEGER NOT NULL REFERENCES access_groups(id) ON DELETE CASCADE,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      added_at TEXT NOT NULL,
      PRIMARY KEY (group_id, user_id)
    );

    CREATE TABLE IF NOT EXISTS chat_conversations (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      kind TEXT NOT NULL CHECK(kind IN ('direct', 'group', 'community', 'booking', 'quote')),
      title TEXT NOT NULL,
      description TEXT,
      booking_id INTEGER REFERENCES bookings(id) ON DELETE SET NULL,
      quote_id INTEGER REFERENCES quotes(id) ON DELETE SET NULL,
      customer_id INTEGER REFERENCES customers(id) ON DELETE SET NULL,
      access_group_id INTEGER REFERENCES access_groups(id) ON DELETE SET NULL,
      created_by INTEGER NOT NULL REFERENCES users(id),
      archived INTEGER NOT NULL DEFAULT 0 CHECK(archived IN (0, 1)),
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      last_message_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS chat_participants (
      conversation_id INTEGER NOT NULL REFERENCES chat_conversations(id) ON DELETE CASCADE,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      role TEXT NOT NULL DEFAULT 'member' CHECK(role IN ('owner', 'member')),
      inbox_status TEXT NOT NULL DEFAULT 'aberta' CHECK(inbox_status IN ('aberta', 'em_andamento', 'aguardando', 'resolvida')),
      inbox_priority TEXT NOT NULL DEFAULT 'normal' CHECK(inbox_priority IN ('baixa', 'normal', 'alta', 'urgente')),
      is_favorite INTEGER NOT NULL DEFAULT 0 CHECK(is_favorite IN (0, 1)),
      muted INTEGER NOT NULL DEFAULT 0 CHECK(muted IN (0, 1)),
      last_read_message_id INTEGER NOT NULL DEFAULT 0,
      last_read_at TEXT,
      joined_at TEXT NOT NULL,
      PRIMARY KEY (conversation_id, user_id)
    );

    CREATE TABLE IF NOT EXISTS chat_messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      conversation_id INTEGER NOT NULL REFERENCES chat_conversations(id) ON DELETE CASCADE,
      sender_id INTEGER NOT NULL REFERENCES users(id),
      message_type TEXT NOT NULL DEFAULT 'text' CHECK(message_type IN ('text', 'pdf', 'contact', 'poll', 'system')),
      body TEXT NOT NULL DEFAULT '',
      reply_to_id INTEGER REFERENCES chat_messages(id) ON DELETE SET NULL,
      contact_json TEXT,
      deleted_at TEXT,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS chat_attachments (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      message_id INTEGER NOT NULL UNIQUE REFERENCES chat_messages(id) ON DELETE CASCADE,
      conversation_id INTEGER NOT NULL REFERENCES chat_conversations(id) ON DELETE CASCADE,
      uploaded_by INTEGER NOT NULL REFERENCES users(id),
      file_name TEXT NOT NULL,
      mime_type TEXT NOT NULL DEFAULT 'application/pdf',
      size_bytes INTEGER NOT NULL CHECK(size_bytes > 0),
      sha256 TEXT NOT NULL,
      content_blob BLOB NOT NULL,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS chat_polls (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      message_id INTEGER NOT NULL UNIQUE REFERENCES chat_messages(id) ON DELETE CASCADE,
      conversation_id INTEGER NOT NULL REFERENCES chat_conversations(id) ON DELETE CASCADE,
      question TEXT NOT NULL,
      allow_multiple INTEGER NOT NULL DEFAULT 0 CHECK(allow_multiple IN (0, 1)),
      closed_at TEXT,
      closed_by INTEGER REFERENCES users(id),
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS chat_poll_options (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      poll_id INTEGER NOT NULL REFERENCES chat_polls(id) ON DELETE CASCADE,
      option_text TEXT NOT NULL,
      position INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS chat_poll_votes (
      poll_id INTEGER NOT NULL REFERENCES chat_polls(id) ON DELETE CASCADE,
      option_id INTEGER NOT NULL REFERENCES chat_poll_options(id) ON DELETE CASCADE,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      voted_at TEXT NOT NULL,
      PRIMARY KEY (poll_id, option_id, user_id)
    );

    CREATE TABLE IF NOT EXISTS chat_message_reads (
      message_id INTEGER NOT NULL REFERENCES chat_messages(id) ON DELETE CASCADE,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      read_at TEXT NOT NULL,
      PRIMARY KEY (message_id, user_id)
    );

    CREATE TABLE IF NOT EXISTS user_notifications (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      kind TEXT NOT NULL,
      title TEXT NOT NULL,
      body TEXT NOT NULL,
      link_hash TEXT,
      read_at TEXT,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS push_subscriptions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      endpoint TEXT NOT NULL UNIQUE,
      p256dh TEXT,
      auth TEXT,
      user_agent TEXT,
      created_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_webhook_deliveries_hook ON webhook_deliveries(webhook_id);
    CREATE INDEX IF NOT EXISTS idx_promo_codes_code ON promo_codes(code);
    CREATE INDEX IF NOT EXISTS idx_gift_vouchers_code ON gift_vouchers(code);
    CREATE INDEX IF NOT EXISTS idx_refund_requests_booking ON refund_requests(booking_id, status);
    CREATE INDEX IF NOT EXISTS idx_traveler_loyalty_traveler ON traveler_loyalty_programs(traveler_id);
    CREATE INDEX IF NOT EXISTS idx_booking_insurances_booking ON booking_insurances(booking_id);
    CREATE INDEX IF NOT EXISTS idx_booking_notes_booking ON booking_notes(booking_id);
    CREATE INDEX IF NOT EXISTS idx_chat_participants_user ON chat_participants(user_id, inbox_status, is_favorite);
    CREATE INDEX IF NOT EXISTS idx_chat_messages_conv ON chat_messages(conversation_id, id);
    CREATE INDEX IF NOT EXISTS idx_chat_reads_msg ON chat_message_reads(message_id);
    CREATE INDEX IF NOT EXISTS idx_user_notifications_user ON user_notifications(user_id, read_at, id);
  `);

  ensureColumn(db, 'users', 'must_change_password', 'INTEGER NOT NULL DEFAULT 0');
  ensureColumn(db, 'customers', 'anonymized_at', 'TEXT');
  ensureColumn(db, 'agency_settings', 'pix_key', 'TEXT');
  ensureColumn(db, 'agency_settings', 'pix_merchant_name', 'TEXT');
  ensureColumn(db, 'agency_settings', 'pix_city', 'TEXT');
  ensureColumn(db, 'webhook_deliveries', 'attempt_count', 'INTEGER NOT NULL DEFAULT 1');
  ensureColumn(db, 'webhook_deliveries', 'max_attempts', 'INTEGER NOT NULL DEFAULT 3');
  ensureColumn(db, 'webhook_deliveries', 'next_retry_at', 'TEXT');
  db.exec('CREATE INDEX IF NOT EXISTS idx_webhook_retry ON webhook_deliveries(next_retry_at)');
  ensureColumn(db, 'package_templates', 'overbooking_buffer', 'INTEGER NOT NULL DEFAULT 0');
  ensureColumn(db, 'package_templates', 'inclusions_json', 'TEXT');
  ensureColumn(db, 'package_templates', 'exclusions_json', 'TEXT');
  ensureColumn(db, 'package_templates', 'discount_tiers_json', 'TEXT');
  ensureColumn(db, 'quotes', 'promo_code', 'TEXT');
  ensureColumn(db, 'quotes', 'promo_discount_cents', 'INTEGER NOT NULL DEFAULT 0');
  if (ensureColumn(db, 'quotes', 'manual_discount_cents', 'INTEGER NOT NULL DEFAULT 0')) {
    // Antes o desconto extra só existia somado ao total: o que não é de item, cupom ou faixa do pacote era extra.
    db.exec(`
      UPDATE quotes SET manual_discount_cents = MAX(0, discount_cents - promo_discount_cents
        - COALESCE((SELECT SUM(discount_cents) FROM quote_items WHERE quote_id = quotes.id), 0)
        - CAST(ROUND(
            COALESCE((SELECT SUM(sell_brl_cents) FROM quote_items WHERE quote_id = quotes.id), 0)
            * COALESCE((SELECT MAX(json_extract(tier.value, '$.discount_pct'))
                FROM package_templates p, json_each(IIF(json_valid(p.discount_tiers_json), p.discount_tiers_json, '[]')) tier
                WHERE p.id = quotes.package_id AND json_extract(tier.value, '$.min_pax') <= quotes.travelers_count), 0)
            / 100.0) AS INTEGER))
      WHERE discount_cents > 0;
    `);
  }
  if (ensureColumn(db, 'receivables', 'settled_fee_cents', 'INTEGER NOT NULL DEFAULT 0')) {
    // A taxa prevista já se realizou na mesma proporção em que a parcela foi paga.
    db.exec('UPDATE receivables SET settled_fee_cents = CAST(ROUND(1.0 * fee_cents * paid_cents / amount_cents) AS INTEGER) WHERE paid_cents > 0');
  }
  ensureColumn(db, 'package_orders', 'children_count', 'INTEGER NOT NULL DEFAULT 0 CHECK(children_count BETWEEN 0 AND seats_requested)');
  ensureColumn(db, 'package_orders', 'child_unit_price_cents', 'INTEGER NOT NULL DEFAULT 0 CHECK(child_unit_price_cents >= 0)');
  ensureColumn(db, 'package_orders', 'installments_count', 'INTEGER NOT NULL DEFAULT 1 CHECK(installments_count >= 1)');
  ensureColumn(db, 'package_orders', 'expires_at', 'TEXT');
  migratePackageTemplatesOverbookingCheck(db);
  ensureColumn(db, 'package_templates', 'published', 'INTEGER NOT NULL DEFAULT 1 CHECK(published IN (0, 1))');
  ensureColumn(db, 'package_templates', 'summary', 'TEXT');
  ensureColumn(db, 'package_templates', 'highlights_json', 'TEXT');
  ensureColumn(db, 'package_templates', 'installments_max', 'INTEGER NOT NULL DEFAULT 1 CHECK(installments_max >= 1)');
  ensureColumn(db, 'operational_alerts', 'package_order_id', 'INTEGER REFERENCES package_orders(id) ON DELETE SET NULL');
  db.exec('CREATE INDEX IF NOT EXISTS idx_alert_order ON operational_alerts(package_order_id)');
  migratePackageWaitlist(db);
  ensureColumn(db, 'bookings', 'reserved_seats', 'INTEGER CHECK(reserved_seats >= 0)');
  ensureColumn(db, 'bookings', 'waitlist_entry_id', 'INTEGER REFERENCES package_waitlist(id) ON DELETE SET NULL');
  db.exec(`
    UPDATE package_orders SET expires_at = strftime('%Y-%m-%dT%H:%M:%fZ', created_at, '+48 hours')
      WHERE expires_at IS NULL AND status IN ('novo', 'em_atendimento', 'lista_espera');
    CREATE INDEX IF NOT EXISTS idx_package_orders_expiry ON package_orders(expires_at)
      WHERE status IN ('novo', 'em_atendimento', 'lista_espera');
    UPDATE bookings SET reserved_seats = COALESCE(
      (SELECT seats_requested FROM package_orders WHERE booking_id = bookings.id),
      (SELECT travelers_count FROM quotes WHERE id = bookings.quote_id),
      (SELECT quantity FROM booking_items WHERE booking_id = bookings.id AND service_type = 'pacote' ORDER BY id LIMIT 1),
      (SELECT COUNT(*) FROM booking_travelers WHERE booking_id = bookings.id)
    ) WHERE package_id IS NOT NULL AND reserved_seats IS NULL;
    CREATE UNIQUE INDEX IF NOT EXISTS idx_booking_waitlist_entry ON bookings(waitlist_entry_id)
      WHERE waitlist_entry_id IS NOT NULL;
  `);

  refreshPromoUsage(db);
  db.prepare(
    `INSERT OR IGNORE INTO agency_settings
     (id, trade_name, updated_at) VALUES (1, 'Minha Agência', ?)`,
  ).run(nowIso());
}

/** Cria a coluna que faltar e avisa se criou, para quem precisa preencher o histórico uma única vez. */
export function ensureColumn(
  db: DatabaseSync,
  table: string,
  column: string,
  ddl: string,
): boolean {
  const cols = db.prepare(`PRAGMA table_info("${table}")`).all() as Array<{ name: string }>;
  if (cols.some((c) => c.name === column)) return false;
  db.exec(`ALTER TABLE "${table}" ADD COLUMN ${column} ${ddl}`);
  return true;
}

/** Usos de um cupom (ou de todos): cotações vivas ou vendidas; rejeitada, expirada e substituída devolvem o uso. */
export function refreshPromoUsage(db: DatabaseSync, code: string | null = null): void {
  db.prepare(
    `UPDATE promo_codes SET used_count = (
       SELECT COUNT(*) FROM quotes
       WHERE promo_code = promo_codes.code AND status NOT IN ('rejeitada', 'expirada', 'substituida')
     ) WHERE :code IS NULL OR code = :code`,
  ).run({ code });
}

function migratePackageWaitlist(db: DatabaseSync): void {
  const columns = db.prepare('PRAGMA table_info(package_waitlist)').all();
  if (!columns.some((column) => column.name === 'package_order_id')) {
    runInTransaction(db, () => {
      db.exec(`
        CREATE TABLE package_waitlist_migrated (${PACKAGE_WAITLIST_COLUMNS});
        INSERT INTO package_waitlist_migrated (id, package_id, customer_id, seats_requested, status, notes, created_at)
          SELECT id, package_id, customer_id, seats_requested, status, notes, created_at FROM package_waitlist;
        DROP TABLE package_waitlist;
        ALTER TABLE package_waitlist_migrated RENAME TO package_waitlist;
      `);
    });
  }
  db.exec('CREATE INDEX IF NOT EXISTS idx_package_waitlist_queue ON package_waitlist(package_id, status, id)');
}

function migratePackageTemplatesOverbookingCheck(db: DatabaseSync): void {
  const row = db
    .prepare(`SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'package_templates'`)
    .get() as { sql?: string } | undefined;
  if (!row?.sql || row.sql.includes("'overbooking'")) {
    return;
  }
  db.exec('PRAGMA foreign_keys = OFF;');
  try {
    db.exec(`
      BEGIN IMMEDIATE;
      CREATE TABLE package_templates_migrated (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        supplier_id INTEGER REFERENCES suppliers(id),
        title TEXT NOT NULL,
        destination TEXT NOT NULL,
        country TEXT NOT NULL DEFAULT 'Brasil',
        is_international INTEGER NOT NULL DEFAULT 0,
        departure_date TEXT NOT NULL,
        return_date TEXT NOT NULL,
        capacity_total INTEGER NOT NULL CHECK(capacity_total > 0),
        capacity_reserved INTEGER NOT NULL DEFAULT 0 CHECK(capacity_reserved >= 0),
        price_adt_cents INTEGER NOT NULL CHECK(price_adt_cents > 0),
        price_chd_cents INTEGER NOT NULL CHECK(price_chd_cents >= 0),
        cost_per_pax_cents INTEGER NOT NULL CHECK(cost_per_pax_cents >= 0),
        overbooking_buffer INTEGER NOT NULL DEFAULT 0 CHECK(overbooking_buffer >= 0),
        inclusions_json TEXT,
        exclusions_json TEXT,
        discount_tiers_json TEXT,
        status TEXT NOT NULL DEFAULT 'aberto' CHECK(status IN ('aberto', 'overbooking', 'lotado', 'encerrado', 'cancelado')),
        created_at TEXT NOT NULL
      );
      INSERT INTO package_templates_migrated
        (id, supplier_id, title, destination, country, is_international, departure_date, return_date,
         capacity_total, capacity_reserved, price_adt_cents, price_chd_cents, cost_per_pax_cents,
         overbooking_buffer, inclusions_json, exclusions_json, discount_tiers_json, status, created_at)
      SELECT id, supplier_id, title, destination, country, is_international, departure_date, return_date,
             capacity_total, capacity_reserved, price_adt_cents, price_chd_cents, cost_per_pax_cents,
             COALESCE(overbooking_buffer, 0), inclusions_json, exclusions_json, discount_tiers_json, status, created_at
      FROM package_templates;
      DROP TABLE package_templates;
      ALTER TABLE package_templates_migrated RENAME TO package_templates;
      COMMIT;
    `);
  } catch (err) {
    try {
      db.exec('ROLLBACK;');
    } catch {
      // noop
    }
    throw err;
  } finally {
    db.exec('PRAGMA foreign_keys = ON;');
  }
}
