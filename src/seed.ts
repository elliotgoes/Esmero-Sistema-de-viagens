import type { VoyageApp } from './app.ts';
import { ensureDefaultAdmin } from './database.ts';
import { verifyPassword } from './security.ts';
import { openServerApp } from './startup.ts';
import {
  BookingItemStatuses,
  BookingStatuses,
  CustomerTypes,
  DocumentTypes,
  PaymentMethods,
  Roles,
  RoomTypes,
  ServiceTypes,
  TravelerCategories,
  VipTiers,
} from './types.ts';
import { addDaysIso, todayIso } from './validators.ts';

export function initializeServerApp(dbPath: string): { app: VoyageApp; seeded: boolean } {
  const app = openServerApp(dbPath);
  try {
    if (process.env.VOYAGE_ALLOW_DEMO_SEED !== 'true' || process.env.VOYAGE_DESKTOP_MODE === '1' ||
        process.env.VOYAGE_BOOTSTRAP_ADMIN_EMAIL || process.env.VOYAGE_BOOTSTRAP_ADMIN_PASSWORD ||
        process.env.VOYAGE_BOOTSTRAP_ADMIN_NAME) {
      return { app, seeded: false };
    }
    ensureDefaultAdmin(app.db);
    return { app, seeded: seedIfEmpty(app) };
  } catch (error) {
    app.close();
    throw error;
  }
}

export function seedIfEmpty(app: VoyageApp): boolean {
  const userCount = app.db.prepare('SELECT COUNT(*) AS cnt FROM users').get() as { cnt: number };
  const custCount = app.db.prepare('SELECT COUNT(*) AS cnt FROM customers').get() as {
    cnt: number;
  };
  if (userCount.cnt > 1 || custCount.cnt > 0) {
    return false;
  }

  const admin = app.db.prepare(
    "SELECT password_hash FROM users WHERE email = 'admin@voyagecore.local' AND role = 'admin' AND active = 1",
  ).get();
  if (!admin || !verifyPassword('Admin@123', String(admin.password_hash))) return false;
  const adminCtx = { user: app.auth.login('admin@voyagecore.local', 'Admin@123').user };

  const gerente = app.auth.createUser(adminCtx, {
    name: 'Marina Costa (Gerente)',
    email: 'gerente@voyagecore.local',
    password: 'Voyage@123',
    role: Roles.GERENTE,
    max_discount_pct: 30,
    commission_rate_pct: 5,
  });
  const consultor = app.auth.createUser(adminCtx, {
    name: 'Lucas Ribeiro (Consultor)',
    email: 'consultor@voyagecore.local',
    password: 'Voyage@123',
    role: Roles.CONSULTOR,
    max_discount_pct: 5,
    commission_rate_pct: 15,
  });
  const financeiro = app.auth.createUser(adminCtx, {
    name: 'Carla Mendes (Financeiro)',
    email: 'financeiro@voyagecore.local',
    password: 'Voyage@123',
    role: Roles.FINANCEIRO,
    max_discount_pct: 10,
    commission_rate_pct: 0,
  });
  const operacional = app.auth.createUser(adminCtx, {
    name: 'Rafael Dias (Operacional)',
    email: 'operacional@voyagecore.local',
    password: 'Voyage@123',
    role: Roles.OPERACIONAL,
    max_discount_pct: 0,
    commission_rate_pct: 0,
  });

  const mgrCtx = { user: gerente };
  const consCtx = { user: consultor };
  const finCtx = { user: financeiro };
  const opCtx = { user: operacional };

  const today = todayIso();
  const depIntl = addDaysIso(today, 45);
  const retIntl = addDaysIso(today, 52);
  const depGroup = addDaysIso(today, 60);
  const retGroup = addDaysIso(today, 65);

  // Clientes PF e PJ
  const pf1 = app.crm.createCustomer(consCtx, {
    type: CustomerTypes.PF,
    name: 'Camila Andrade',
    document: '52998224725',
    email: 'camila.andrade@exemplo.com',
    phone: '71999990001',
    vip_tier: VipTiers.GOLD,
    acquisition_channel: 'indicacao',
  });
  const pf2 = app.crm.createCustomer(consCtx, {
    type: CustomerTypes.PF,
    name: 'Eduardo Nogueira',
    document: '11144477735',
    email: 'eduardo.nogueira@exemplo.com',
    phone: '71999990002',
    vip_tier: VipTiers.STANDARD,
    acquisition_channel: 'instagram',
  });
  const pj1 = app.crm.createCustomer(consCtx, {
    type: CustomerTypes.PJ,
    name: 'Bahia Tech Engenharia Ltda',
    document: '11222333000181',
    email: 'viagens@bahiatech.com.br',
    phone: '7133339000',
    vip_tier: VipTiers.CORPORATE,
    credit_limit_cents: 8_000_000,
    acquisition_channel: 'b2b',
  });

  app.operations.upsertCorporatePolicy(mgrCtx, {
    customer_id: Number(pj1.id),
    cost_center_code: 'CC-ENG',
    cost_center_name: 'Projetos & Engenharia',
    max_total_booking_cents: 1_500_000,
    max_flight_cents: 800_000,
    max_daily_hotel_cents: 120_000,
    requires_manager_approval: false,
  });

  // Passageiros + Documentos
  const tr1 = app.crm.createTraveler(consCtx, {
    customer_id: Number(pf1.id),
    full_name: 'Camila Andrade',
    birth_date: '1991-06-12',
    category: TravelerCategories.ADT,
    cpf: '52998224725',
    seat_preference: 'janela',
    meal_preference: 'sem restricao',
    emergency_contact: '71988881111',
  });
  app.crm.addTravelDocument(opCtx, Number(tr1.id), {
    doc_type: DocumentTypes.PASSAPORTE,
    doc_number: 'BR884422',
    issuing_country: 'BRA',
    issue_date: '2023-03-01',
    expiry_date: '2033-03-01',
    verified: true,
  });

  app.crm.createTraveler(consCtx, {
    customer_id: Number(pf2.id),
    full_name: 'Eduardo Nogueira',
    birth_date: '1987-11-20',
    category: TravelerCategories.ADT,
    cpf: '11144477735',
  });

  // Fornecedores e Câmbio
  const airSup = app.catalog.createSupplier(mgrCtx, {
    name: 'TAP Air Portugal',
    category: ServiceTypes.AEREO,
    default_currency: 'EUR',
    payment_term_days: 7,
    sla_hours: 12,
    contact_email: 'grupos@tap.example',
  });
  const hotelSup = app.catalog.createSupplier(mgrCtx, {
    name: 'Accor / Mercure Europe',
    category: ServiceTypes.HOSPEDAGEM,
    default_currency: 'EUR',
    payment_term_days: 15,
    sla_hours: 24,
  });
  const insSup = app.catalog.createSupplier(mgrCtx, {
    name: 'Assist Card Seguros',
    category: ServiceTypes.SEGURO,
    default_currency: 'BRL',
    payment_term_days: 10,
    sla_hours: 4,
  });

  app.catalog.setFxRate(finCtx, {
    currency_code: 'USD',
    rate_to_brl: 5.55,
    spread_pct: 2,
    iof_pct: 3.5,
  });
  app.catalog.setFxRate(finCtx, {
    currency_code: 'EUR',
    rate_to_brl: 6.05,
    spread_pct: 2,
    iof_pct: 3.5,
  });

  // Produtos & Pacote em Grupo
  app.catalog.createProduct(mgrCtx, {
    supplier_id: Number(airSup.id),
    service_type: ServiceTypes.AEREO,
    title: 'Voo SSA-LIS Direto Ida/Volta',
    destination: 'Lisboa',
    country: 'Portugal',
    is_international: true,
    base_currency: 'EUR',
    default_cost_cents: 82_000,
    default_markup_pct: 15,
  });
  app.catalog.createProduct(mgrCtx, {
    supplier_id: Number(hotelSup.id),
    service_type: ServiceTypes.HOSPEDAGEM,
    title: 'Mercure Lisboa 7 Noites c/ Café',
    destination: 'Lisboa',
    country: 'Portugal',
    is_international: true,
    base_currency: 'EUR',
    default_cost_cents: 70_000,
    default_markup_pct: 20,
  });
  app.catalog.createProduct(mgrCtx, {
    supplier_id: Number(insSup.id),
    service_type: ServiceTypes.SEGURO,
    title: 'Seguro Schengen 60k EUR',
    destination: 'Europa',
    country: 'Portugal',
    is_international: true,
    base_currency: 'BRL',
    default_cost_cents: 24_000,
    default_markup_pct: 25,
  });

  app.catalog.createPackageTemplate(mgrCtx, {
    supplier_id: Number(hotelSup.id),
    title: 'Grupo Chapada Diamantina Premium',
    destination: 'Lençóis',
    country: 'Brasil',
    is_international: false,
    departure_date: depGroup,
    return_date: retGroup,
    capacity_total: 8,
    price_adt_cents: 320_000,
    price_chd_cents: 240_000,
    cost_per_pax_cents: 230_000,
  });

  // Cotação 1 convertida em Reserva operacional
  const q1 = app.quotes.createQuote(consCtx, {
    customer_id: Number(pf1.id),
    title: 'Lisboa & Porto 7 Noites',
    destination: 'Lisboa',
    country: 'Portugal',
    is_international: true,
    departure_date: depIntl,
    return_date: retIntl,
    travelers_count: 1,
    valid_until: addDaysIso(today, 15),
  });
  app.quotes.addQuoteItem(consCtx, Number(q1.id), {
    supplier_id: Number(airSup.id),
    service_type: ServiceTypes.AEREO,
    description: 'Voo SSA-LIS Ida e Volta',
    currency_code: 'EUR',
    unit_cost_orig_cents: 80_000,
    markup_pct: 15,
  });
  app.quotes.addQuoteItem(consCtx, Number(q1.id), {
    supplier_id: Number(insSup.id),
    service_type: ServiceTypes.SEGURO,
    description: 'Seguro Viagem Schengen 60k',
    currency_code: 'BRL',
    unit_cost_orig_cents: 24_000,
    markup_pct: 25,
  });
  app.quotes.setItineraryDays(consCtx, Number(q1.id), [
    { day_number: 1, title: 'Embarque SSA -> LIS', description: 'Apresentação 3h antes no aeroporto' },
    { day_number: 2, title: 'Chegada e Alfama', description: 'Check-in e walking tour centro histórico' },
  ]);
  app.quotes.submitQuote(consCtx, Number(q1.id));
  app.quotes.approveQuoteByClient(consCtx, Number(q1.id));
  const b1 = app.quotes.convertToBooking(consCtx, Number(q1.id), { as_of_date: today });

  app.bookings.assignTraveler(opCtx, Number(b1.id), {
    traveler_id: Number(tr1.id),
    room_label: 'Quarto 201',
    room_type: RoomTypes.SINGLE,
  });
  for (const item of b1.items as Record<string, unknown>[]) {
    app.bookings.updateItemPnr(opCtx, Number(b1.id), Number(item.id), {
      pnr_code: `TAP${item.id}PT`,
      ticket_number: `047-99000${item.id}`,
      status: BookingItemStatuses.EMITIDO,
    });
  }
  app.bookings.updateBookingStatus(opCtx, Number(b1.id), BookingStatuses.EMITIDA);

  const recs = app.finance.createReceivablesPlan(finCtx, Number(b1.id), {
    num_installments: 2,
    method: PaymentMethods.PIX,
    first_due_date: addDaysIso(today, 2),
  });
  if (recs[0]) {
    app.finance.payReceivable(finCtx, Number(recs[0].id), {});
  }
  app.finance.calculateCommission(finCtx, Number(b1.id));

  // Cotação 2 em rascunho/enviada para demo imediata
  const q2 = app.quotes.createQuote(consCtx, {
    customer_id: Number(pf2.id),
    title: 'Escapada Lisboa Express',
    destination: 'Lisboa',
    country: 'Portugal',
    is_international: true,
    departure_date: addDaysIso(today, 30),
    return_date: addDaysIso(today, 35),
    travelers_count: 1,
    valid_until: addDaysIso(today, 2),
  });
  app.quotes.addQuoteItem(consCtx, Number(q2.id), {
    supplier_id: Number(hotelSup.id),
    service_type: ServiceTypes.HOSPEDAGEM,
    description: 'Mercure Lisboa 5 Noites',
    currency_code: 'EUR',
    unit_cost_orig_cents: 50_000,
    markup_pct: 18,
  });
  app.quotes.submitQuote(consCtx, Number(q2.id));

  app.operations.scanOperationalAlerts(opCtx, today);
  return true;
}
