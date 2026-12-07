import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createTestApp, TEST_DEMO_PASSWORD } from './helpers/demo.ts';
import {
  ConflictError,
  ForbiddenError,
  PolicyViolationError,
} from '../src/errors.ts';
import {
  CustomerTypes,
  QuoteStatuses,
  Roles,
  ServiceTypes,
} from '../src/types.ts';

describe('Cotações, Alçada de Desconto, Roteiro, Expiração, Corporativo e Conversão Atômica (F13–F18, F33)', () => {
  it('gerencia versionamento, alçada de desconto gerencial e conversão atômica com pacote', () => {
    const app = createTestApp(':memory:');
    try {
      const admin = app.auth.login('admin@voyagecore.local', TEST_DEMO_PASSWORD);
      const adminCtx = { user: admin.user };

      const manager = app.auth.createUser(adminCtx, {
        name: 'Gerente',
        email: 'gerente@voyagecore.local',
        password: TEST_DEMO_PASSWORD,
        role: Roles.GERENTE,
      });
      const consultant = app.auth.createUser(adminCtx, {
        name: 'Consultor',
        email: 'consultor@voyagecore.local',
        password: TEST_DEMO_PASSWORD,
        role: Roles.CONSULTOR,
      });

      const mgrCtx = { user: manager };
      const consCtx = { user: consultant };

      const customer = app.crm.createCustomer(consCtx, {
        type: CustomerTypes.PF,
        name: 'Marcos Paulo',
        document: '52998224725',
        email: 'marcos@exemplo.com',
        phone: '71991112222',
      });

      const supplier = app.catalog.createSupplier(mgrCtx, {
        name: 'Hotel & Cia',
        category: ServiceTypes.HOSPEDAGEM,
        payment_term_days: 10,
      });
      const pkg = app.catalog.createPackageTemplate(mgrCtx, {
        supplier_id: Number(supplier.id),
        title: 'Chapada Diamantina Express',
        destination: 'Lençóis',
        departure_date: '2027-02-10',
        return_date: '2027-02-14',
        capacity_total: 6,
        price_adt_cents: 250_000,
        cost_per_pax_cents: 180_000,
      });

      const q1 = app.quotes.createQuote(consCtx, {
        customer_id: Number(customer.id),
        package_id: Number(pkg.id),
        title: 'Chapada Grupo v1',
        destination: 'Lençóis',
        departure_date: '2027-02-10',
        return_date: '2027-02-14',
        travelers_count: 2,
        valid_until: '2027-01-20',
      });

      app.quotes.addQuoteItem(consCtx, Number(q1.id), {
        supplier_id: Number(supplier.id),
        service_type: ServiceTypes.PACOTE,
        description: 'Pacote 2 passageiros',
        quantity: 2,
        unit_cost_orig_cents: 180_000, // 360.000 BRL
        markup_pct: 25, // 450.000 BRL
      });

      app.quotes.setItineraryDays(consCtx, Number(q1.id), [
        { day_number: 1, title: 'Chegada', description: 'Check-in na pousada' },
        { day_number: 2, title: 'Poço Azul', description: 'Trilha e flutuação' },
      ]);

      // Revisar gera v2 e substitui v1
      const q2 = app.quotes.reviseQuote(consCtx, Number(q1.id));
      assert.equal(q2.version, 2);
      assert.equal(app.quotes.getQuoteById(Number(q1.id)).status, QuoteStatuses.SUBSTITUIDA);
      assert.equal((q2.itinerary as unknown[]).length, 2);

      // Consultor tem teto de 5%; 10% (45.000 cents) deve parar em aguardando_aprovacao
      const submitted = app.quotes.submitQuote(consCtx, Number(q2.id), 45_000);
      assert.equal(submitted.status, QuoteStatuses.AGUARDANDO_APROVACAO);
      assert.equal(submitted.discount_pct, 10);

      // Consultor não pode auto-aprovar desconto
      assert.throws(() => app.quotes.approveQuoteDiscount(consCtx, Number(q2.id)), ForbiddenError);

      // Gerente aprova desconto -> vai para enviada -> cliente aprova -> converte em reserva
      const approvedDisc = app.quotes.approveQuoteDiscount(mgrCtx, Number(q2.id));
      assert.equal(approvedDisc.status, QuoteStatuses.ENVIADA);

      app.quotes.approveQuoteByClient(consCtx, Number(q2.id));
      const booking = app.quotes.convertToBooking(consCtx, Number(q2.id), {
        as_of_date: '2026-12-05',
      });

      assert.equal(booking.total_sell_cents, 405_000);
      assert.equal(booking.total_cost_cents, 360_000);
      assert.equal(app.catalog.getPackageById(Number(pkg.id)).capacity_reserved, 2);
      assert.equal(app.finance.listPayables({ booking_id: Number(booking.id) }).length, 1);
    } finally {
      app.close();
    }
  });

  it('expira cotações vencidas e aplica políticas corporativas de centro de custo', () => {
    const app = createTestApp(':memory:');
    try {
      const admin = app.auth.login('admin@voyagecore.local', TEST_DEMO_PASSWORD);
      const mgr = app.auth.createUser(
        { user: admin.user },
        {
          name: 'Gerente',
          email: 'mgr@voyagecore.local',
          password: TEST_DEMO_PASSWORD,
          role: Roles.GERENTE,
        },
      );
      const cons = app.auth.createUser(
        { user: admin.user },
        {
          name: 'Consultor',
          email: 'c@voyagecore.local',
          password: TEST_DEMO_PASSWORD,
          role: Roles.CONSULTOR,
        },
      );
      const mgrCtx = { user: mgr };
      const consCtx = { user: cons };

      const pj = app.crm.createCustomer(consCtx, {
        type: CustomerTypes.PJ,
        name: 'Empresa XPTO S.A.',
        document: '11222333000181',
        email: 'corp@xpto.com',
        phone: '7130001000',
      });

      app.operations.upsertCorporatePolicy(mgrCtx, {
        customer_id: Number(pj.id),
        cost_center_code: 'CC-ENG',
        cost_center_name: 'Engenharia',
        max_total_booking_cents: 200_000,
        max_flight_cents: 120_000,
      });

      const airline = app.catalog.createSupplier(mgrCtx, {
        name: 'LATAM',
        category: ServiceTypes.AEREO,
      });

      const qExpired = app.quotes.createQuote(consCtx, {
        customer_id: Number(pj.id),
        cost_center_code: 'CC-ENG',
        title: 'Viagem Vencida',
        destination: 'São Paulo',
        departure_date: '2027-01-10',
        return_date: '2027-01-12',
        valid_until: '2026-12-01',
      });
      const sweep = app.quotes.expireOverdueQuotes(consCtx, '2026-12-05');
      assert.equal(sweep.count, 1);
      assert.equal(app.quotes.getQuoteById(Number(qExpired.id)).status, QuoteStatuses.EXPIRADA);
      assert.throws(() => app.quotes.approveQuoteByClient(consCtx, Number(qExpired.id)), ConflictError);

      // Cotação corporativa estourando teto (150.000 aéreo > 120.000 max_flight)
      const qOver = app.quotes.createQuote(consCtx, {
        customer_id: Number(pj.id),
        cost_center_code: 'CC-ENG',
        title: 'Visita SP',
        destination: 'São Paulo',
        departure_date: '2027-01-15',
        return_date: '2027-01-17',
        valid_until: '2027-01-10',
      });
      app.quotes.addQuoteItem(consCtx, Number(qOver.id), {
        supplier_id: Number(airline.id),
        service_type: ServiceTypes.AEREO,
        description: 'Voo SSA-GRU Executivo',
        unit_cost_orig_cents: 130_000,
        markup_pct: 15, // 149.500
      });
      app.quotes.submitQuote(consCtx, Number(qOver.id));
      app.quotes.approveQuoteByClient(consCtx, Number(qOver.id));

      assert.throws(
        () => app.quotes.convertToBooking(consCtx, Number(qOver.id), { as_of_date: '2026-12-05' }),
        PolicyViolationError,
      );

      // Gerente pode autorizar exceção corporativa
      const bookingOverride = app.quotes.convertToBooking(mgrCtx, Number(qOver.id), {
        as_of_date: '2026-12-05',
        override_corporate_policy: true,
      });
      assert.equal(bookingOverride.cost_center_code, 'CC-ENG');
    } finally {
      app.close();
    }
  });
});
