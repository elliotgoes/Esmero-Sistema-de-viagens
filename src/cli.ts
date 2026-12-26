import { randomBytes } from 'node:crypto';
import { createApp } from './app.ts';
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
} from './types.ts';

function runDemo(): void {
  const app = createApp();
  try {
    const password = 'Demo1-' + randomBytes(24).toString('base64url');
    const { user } = app.auth.setupFirstAdmin({
      name: 'Administrador Geral',
      email: 'admin@agencia.local',
      password,
    });
    const adminCtx = { user };

    const manager = app.auth.createUser(adminCtx, {
      name: 'Marina Gerente',
      email: 'marina@agencia.local',
      password,
      role: Roles.GERENTE,
    });
    const consultant = app.auth.createUser(adminCtx, {
      name: 'Lucas Consultor',
      email: 'lucas@agencia.local',
      password,
      role: Roles.CONSULTOR,
      commission_rate_pct: 15,
    });

    const mgrCtx = { user: manager };
    const consCtx = { user: consultant };

    const customer = app.crm.createCustomer(consCtx, {
      type: CustomerTypes.PF,
      name: 'Camila Andrade',
      document: '52998224725',
      email: 'camila@exemplo.com',
      phone: '71999990000',
    });

    const traveler = app.crm.createTraveler(consCtx, {
      customer_id: Number(customer.id),
      full_name: 'Camila Andrade',
      birth_date: '1992-05-14',
      category: TravelerCategories.ADT,
      cpf: '52998224725',
      seat_preference: 'janela',
    });

    app.crm.addTravelDocument(consCtx, Number(traveler.id), {
      doc_type: DocumentTypes.PASSAPORTE,
      doc_number: 'BR998877',
      issue_date: '2023-01-10',
      expiry_date: '2030-01-10',
      verified: true,
    });

    const airline = app.catalog.createSupplier(mgrCtx, {
      name: 'TAP Air Portugal',
      category: ServiceTypes.AEREO,
      default_currency: 'EUR',
      payment_term_days: 7,
    });
    const insurer = app.catalog.createSupplier(mgrCtx, {
      name: 'Assist Card',
      category: ServiceTypes.SEGURO,
      default_currency: 'BRL',
      payment_term_days: 15,
    });

    app.catalog.setFxRate(mgrCtx, {
      currency_code: 'EUR',
      rate_to_brl: 6.1,
      spread_pct: 2,
      iof_pct: 3.5,
    });

    const quote = app.quotes.createQuote(consCtx, {
      customer_id: Number(customer.id),
      title: 'Lisboa Cultural 7 Noites',
      destination: 'Lisboa',
      country: 'Portugal',
      is_international: true,
      departure_date: '2027-03-10',
      return_date: '2027-03-17',
      travelers_count: 1,
      valid_until: '2027-01-15',
    });

    app.quotes.addQuoteItem(consCtx, Number(quote.id), {
      supplier_id: Number(airline.id),
      service_type: ServiceTypes.AEREO,
      description: 'Voo SSA-LIS Ida e Volta',
      currency_code: 'EUR',
      unit_cost_orig_cents: 85_000,
      markup_pct: 15,
    });
    app.quotes.addQuoteItem(consCtx, Number(quote.id), {
      supplier_id: Number(insurer.id),
      service_type: ServiceTypes.SEGURO,
      description: 'Seguro Schengen 60k EUR',
      currency_code: 'BRL',
      unit_cost_orig_cents: 22_000,
      markup_pct: 25,
    });

    app.quotes.setItineraryDays(consCtx, Number(quote.id), [
      { day_number: 1, title: 'Embarque para Lisboa', description: 'Check-in Salvador -> Lisboa' },
      { day_number: 2, title: 'Chegada e Alfama', description: 'Transfer privado e passeio histórico' },
    ]);

    app.quotes.submitQuote(consCtx, Number(quote.id));
    app.quotes.approveQuoteByClient(consCtx, Number(quote.id));
    const booking = app.quotes.convertToBooking(consCtx, Number(quote.id), {
      as_of_date: '2026-12-05',
    });

    app.bookings.assignTraveler(consCtx, Number(booking.id), {
      traveler_id: Number(traveler.id),
      room_label: 'Suite 101',
      room_type: RoomTypes.SINGLE,
    });

    const items = booking.items as Record<string, unknown>[];
    for (const item of items) {
      app.bookings.updateItemPnr(mgrCtx, Number(booking.id), Number(item.id), {
        pnr_code: `PNR${item.id}XYZ`,
        status: BookingItemStatuses.EMITIDO,
      });
    }

    const plan = app.finance.createReceivablesPlan(mgrCtx, Number(booking.id), {
      num_installments: 2,
      method: PaymentMethods.PIX,
      first_due_date: '2026-12-10',
    });
    for (const rec of plan) {
      app.finance.payReceivable(mgrCtx, Number(rec.id), {});
    }

    const commission = app.finance.calculateCommission(mgrCtx, Number(booking.id));
    app.bookings.updateBookingStatus(mgrCtx, Number(booking.id), BookingStatuses.EMITIDA);
    const readiness = app.bookings.checkPreDepartureReadiness(Number(booking.id), '2027-03-08');
    const voucher = app.bookings.generateVoucher(consCtx, Number(booking.id));
    const dre = app.finance.getBookingDre(Number(booking.id));
    const kpis = app.operations.getExecutiveKpis();

    console.log('=== Esmero — Agências de Viagens | Demonstração de uma reserva ===');
    console.log('Reserva:', booking.code, '| Status:', voucher.booking);
    console.log('Pronta para embarque:', readiness.ready, '| Bloqueios:', readiness.blockers);
    console.log('Comissão:', commission);
    console.log('DRE:', dre);
    console.log('KPIs:', kpis.bookings);
  } finally {
    app.close();
  }
}

runDemo();
