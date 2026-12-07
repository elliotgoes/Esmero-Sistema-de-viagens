import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createTestApp, TEST_DEMO_PASSWORD } from './helpers/demo.ts';
import { ConflictError, ValidationError } from '../src/errors.ts';
import {
  CustomerTypes,
  DocumentTypes,
  Roles,
  ServiceTypes,
  TravelerCategories,
  VipTiers,
} from '../src/types.ts';

describe('CRM 360º, Passageiros, Fornecedores, Câmbio e Pacotes (F4–F12)', () => {
  it('gerencia clientes PF/PJ, busca paginada, viajantes, documentos e visão 360', () => {
    const app = createTestApp(':memory:');
    try {
      const admin = app.auth.login('admin@voyagecore.local', TEST_DEMO_PASSWORD);
      const ctx = { user: admin.user };

      const pf = app.crm.createCustomer(ctx, {
        type: CustomerTypes.PF,
        name: 'Ana Beatriz Silva',
        document: '529.982.247-25',
        email: 'ana@exemplo.com',
        phone: '71988881111',
        vip_tier: VipTiers.GOLD,
      });
      const pj = app.crm.createCustomer(ctx, {
        type: CustomerTypes.PJ,
        name: 'Tech Bahia Ltda',
        document: '11.222.333/0001-81',
        email: 'viagens@techbahia.com',
        phone: '7133334444',
        credit_limit_cents: 5_000_000,
      });

      assert.equal(pf.document, '52998224725');
      assert.equal(pj.vip_tier, VipTiers.CORPORATE);

      assert.throws(
        () =>
          app.crm.createCustomer(ctx, {
            type: CustomerTypes.PF,
            name: 'Duplicada',
            document: '52998224725',
            email: 'dup@exemplo.com',
            phone: '71999999999',
          }),
        ConflictError,
      );

      const search = app.crm.searchCustomers({ q: 'Tech', type: 'PJ', page: 1, limit: 10 });
      assert.equal(search.total, 1);
      assert.equal(search.items[0]?.id, pj.id);

      const traveler = app.crm.createTraveler(ctx, {
        customer_id: Number(pf.id),
        full_name: 'Ana Beatriz Silva',
        birth_date: '1990-02-15',
        category: TravelerCategories.ADT,
        seat_preference: 'corredor',
      });

      assert.throws(
        () =>
          app.crm.addTravelDocument(ctx, Number(traveler.id), {
            doc_type: DocumentTypes.PASSAPORTE,
            doc_number: 'XY1234',
          }),
        ValidationError,
      );

      const doc = app.crm.addTravelDocument(ctx, Number(traveler.id), {
        doc_type: DocumentTypes.PASSAPORTE,
        doc_number: 'XY1234',
        issue_date: '2024-01-01',
        expiry_date: '2034-01-01',
        verified: true,
      });
      assert.equal(doc.verified, 1);

      const overview = app.crm.getCustomerOverview(Number(pf.id));
      assert.equal((overview.kpis as Record<string, number>).travelers_count, 1);
      assert.equal((overview.kpis as Record<string, number>).ltv_cents, 0);
    } finally {
      app.close();
    }
  });

  it('converte câmbio com spread e IOF e controla vagas de pacotes em grupo', () => {
    const app = createTestApp(':memory:');
    try {
      const admin = app.auth.login('admin@voyagecore.local', TEST_DEMO_PASSWORD);
      const ctx = { user: admin.user };

      const mgr = app.auth.createUser(ctx, {
        name: 'Gerente Operações',
        email: 'op@voyagecore.local',
        password: TEST_DEMO_PASSWORD,
        role: Roles.GERENTE,
      });
      const mgrCtx = { user: mgr };

      app.catalog.setFxRate(mgrCtx, {
        currency_code: 'USD',
        rate_to_brl: 5.5,
        spread_pct: 2,
        iof_pct: 3.5,
      });

      const usdConv = app.catalog.convertToBrl('USD', 100_00); // USD 100.00
      // effective = 5.5 * 1.02 = 5.61 -> base = 56100 cents -> iof 3.5% = 1964 -> total = 58064
      assert.equal(usdConv.effective_rate, 5.61);
      assert.equal(usdConv.base_brl_cents, 56_100);
      assert.equal(usdConv.iof_cents, 1_964);
      assert.equal(usdConv.total_brl_cents, 58_064);

      const brlConv = app.catalog.convertToBrl('BRL', 50_000);
      assert.equal(brlConv.total_brl_cents, 50_000);

      const sup = app.catalog.createSupplier(mgrCtx, {
        name: 'Operadora Atlântico',
        category: ServiceTypes.PACOTE,
        default_currency: 'USD',
      });

      const prod = app.catalog.createProduct(mgrCtx, {
        supplier_id: Number(sup.id),
        service_type: ServiceTypes.PASSEIO,
        title: 'City Tour Roma',
        destination: 'Roma',
        country: 'Itália',
        is_international: true,
        base_currency: 'USD',
        default_cost_cents: 12_000,
      });
      assert.equal(prod.destination, 'Roma');

      const pkg = app.catalog.createPackageTemplate(mgrCtx, {
        supplier_id: Number(sup.id),
        title: 'Réveillon Caraíva Grupo',
        destination: 'Caraíva',
        departure_date: '2026-12-28',
        return_date: '2027-01-02',
        capacity_total: 4,
        price_adt_cents: 450_000,
        cost_per_pax_cents: 320_000,
      });

      const reserved = app.catalog.reservePackageSeats(Number(pkg.id), 4);
      assert.equal(reserved.status, 'lotado');
      assert.throws(() => app.catalog.reservePackageSeats(Number(pkg.id), 1), ConflictError);

      const released = app.catalog.releasePackageSeats(Number(pkg.id), 2);
      assert.equal(released.status, 'aberto');
      assert.equal(released.capacity_reserved, 2);
    } finally {
      app.close();
    }
  });
});
