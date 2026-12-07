import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createTestApp, TEST_DEMO_PASSWORD } from './helpers/demo.ts';
import { ConflictError, ValidationError } from '../src/errors.ts';
import {
  CommissionStatuses,
  CustomerTypes,
  PaymentMethods,
  Roles,
  ServiceTypes,
} from '../src/types.ts';

describe('Financeiro Duplo, Comissões, Inadimplência, Cancelamento e Crédito Futuro (F24–F29)', () => {
  it('controla parcelamento, pagamento parcial, liberação de comissão, cancelamento com crédito e uso em nova viagem', () => {
    const app = createTestApp(':memory:');
    try {
      const admin = app.auth.login('admin@voyagecore.local', TEST_DEMO_PASSWORD);
      const adminCtx = { user: admin.user };

      const consultant = app.auth.createUser(adminCtx, {
        name: 'Vendedor Top',
        email: 'vendedor@voyagecore.local',
        password: TEST_DEMO_PASSWORD,
        role: Roles.CONSULTOR,
        commission_rate_pct: 20,
      });
      const fin = app.auth.createUser(adminCtx, {
        name: 'Financeiro',
        email: 'fin@voyagecore.local',
        password: TEST_DEMO_PASSWORD,
        role: Roles.FINANCEIRO,
      });

      const consCtx = { user: consultant };
      const finCtx = { user: fin };

      const customer = app.crm.createCustomer(consCtx, {
        type: CustomerTypes.PF,
        name: 'Roberto Costa',
        document: '52998224725',
        email: 'roberto@exemplo.com',
        phone: '71997776666',
      });
      const hotel = app.catalog.createSupplier(adminCtx, {
        name: 'Resort Praia Forte',
        category: ServiceTypes.HOSPEDAGEM,
        payment_term_days: 5,
      });
      const pkg = app.catalog.createPackageTemplate(adminCtx, {
        supplier_id: Number(hotel.id),
        title: 'Feriado Praia do Forte',
        destination: 'Praia do Forte',
        departure_date: '2027-02-20',
        return_date: '2027-02-24',
        capacity_total: 10,
        price_adt_cents: 100_000,
        cost_per_pax_cents: 80_000,
      });

      // Cotação 1 -> Reserva 1 (venda 100.000, custo 80.000)
      const q1 = app.quotes.createQuote(consCtx, {
        customer_id: Number(customer.id),
        package_id: Number(pkg.id),
        title: 'Praia do Forte',
        destination: 'Praia do Forte',
        departure_date: '2027-02-20',
        return_date: '2027-02-24',
        travelers_count: 1,
        valid_until: '2027-02-01',
      });
      app.quotes.addQuoteItem(consCtx, Number(q1.id), {
        supplier_id: Number(hotel.id),
        service_type: ServiceTypes.HOSPEDAGEM,
        description: '4 diárias all inclusive',
        unit_cost_orig_cents: 80_000,
        markup_pct: 25, // 100.000
      });
      app.quotes.submitQuote(consCtx, Number(q1.id));
      app.quotes.approveQuoteByClient(consCtx, Number(q1.id));
      const b1 = app.quotes.convertToBooking(consCtx, Number(q1.id), { as_of_date: '2026-12-05' });

      // Plano errado (soma != 100.000) falha
      assert.throws(
        () =>
          app.finance.createReceivablesPlan(finCtx, Number(b1.id), {
            installments: [
              { method: PaymentMethods.PIX, due_date: '2026-12-10', amount_cents: 40_000 },
            ],
          }),
        ValidationError,
      );

      // Plano válido em 2x no cartão (taxa 3.2% = 1.600 por parcela -> 3.200 total)
      const recs = app.finance.createReceivablesPlan(finCtx, Number(b1.id), {
        num_installments: 2,
        method: PaymentMethods.CARTAO_CREDITO,
        first_due_date: '2026-12-10',
      });
      assert.equal(recs.length, 2);

      // Calcula comissão antes de quitar -> status 'prevista'
      // margem = 100.000 - 80.000 - 3.200 = 16.800 -> 20% = 3.360
      const commBefore = app.finance.calculateCommission(finCtx, Number(b1.id));
      assert.equal(commBefore.commission_cents, 3_360);
      assert.equal(commBefore.status, CommissionStatuses.PREVISTA);
      assert.throws(() => app.finance.payCommission(finCtx, Number(commBefore.id)), ConflictError);

      // Pagamento parcial na parcela 1 e quitação total -> libera comissão automaticamente
      app.finance.payReceivable(finCtx, Number(recs[0]?.id), { amount_cents: 20_000 });
      app.finance.payReceivable(finCtx, Number(recs[0]?.id), {});
      app.finance.payReceivable(finCtx, Number(recs[1]?.id), {});

      const commAfter = app.finance.listCommissions(consultant.id)[0];
      assert.equal(commAfter?.status, CommissionStatuses.LIBERADA);

      // Cancela com 40 dias de antecedência -> multa 10% (10.000), retém 10.000 e gera 90.000 de crédito!
      const cancelled = app.finance.cancelBooking(finCtx, Number(b1.id), {
        reason: 'Mudança de planos do cliente',
        refund_mode: 'credito',
        as_of_date: '2027-01-11',
      });
      assert.equal(cancelled.status, 'cancelada');
      assert.equal(cancelled.cancellation_penalty_cents, 10_000);
      assert.equal(cancelled.credit_issued_cents, 90_000);
      // Vaga do pacote liberada e comissão cancelada
      assert.equal(app.catalog.getPackageById(Number(pkg.id)).capacity_reserved, 0);
      assert.equal(app.finance.listCommissions(consultant.id)[0]?.status, CommissionStatuses.CANCELADA);

      // Nova reserva paga usando crédito da carteira
      const q2 = app.quotes.createQuote(consCtx, {
        customer_id: Number(customer.id),
        title: 'Nova Viagem com Crédito',
        destination: 'Salvador',
        departure_date: '2027-04-10',
        return_date: '2027-04-12',
        valid_until: '2027-03-01',
      });
      app.quotes.addQuoteItem(consCtx, Number(q2.id), {
        supplier_id: Number(hotel.id),
        service_type: ServiceTypes.HOSPEDAGEM,
        description: '2 diárias',
        unit_cost_orig_cents: 40_000,
        markup_pct: 25, // 50.000
      });
      app.quotes.submitQuote(consCtx, Number(q2.id));
      app.quotes.approveQuoteByClient(consCtx, Number(q2.id));
      const b2 = app.quotes.convertToBooking(consCtx, Number(q2.id), { as_of_date: '2027-01-15' });

      const rec2 = app.finance.createReceivablesPlan(finCtx, Number(b2.id), {
        num_installments: 1,
        method: PaymentMethods.CREDITO_CARTEIRA,
        first_due_date: '2027-01-20',
      });
      app.finance.payReceivable(finCtx, Number(rec2[0]?.id), {
        method: PaymentMethods.CREDITO_CARTEIRA,
      });

      const custAfter = app.crm.getCustomerById(Number(customer.id));
      assert.equal(custAfter.wallet_credit_cents, 40_000); // 90.000 - 50.000

      // DRE e Fluxo de Caixa
      const payables2 = app.finance.listPayables({ booking_id: Number(b2.id) });
      app.finance.payPayable(finCtx, Number(payables2[0]?.id));
      const comm2 = app.finance.calculateCommission(finCtx, Number(b2.id));
      app.finance.payCommission(finCtx, Number(comm2.id));

      const dre2 = app.finance.getBookingDre(Number(b2.id));
      assert.equal(dre2.gross_revenue_cents, 50_000);
      assert.equal(dre2.supplier_cost_cents, 40_000);
      assert.equal(dre2.commission_cents, 2_000);
      assert.equal(dre2.net_profit_cents, 8_000);

      const cashflow = app.finance.getCashflowSummary();
      assert.ok(Number(cashflow.net_cash_position_cents) > 0);
    } finally {
      app.close();
    }
  });

  it('detecta inadimplência e sinaliza risco diante de deadline do fornecedor', () => {
    const app = createTestApp(':memory:');
    try {
      const admin = app.auth.login('admin@voyagecore.local', TEST_DEMO_PASSWORD);
      const ctx = { user: admin.user };
      const customer = app.crm.createCustomer(ctx, {
        type: CustomerTypes.PF,
        name: 'Cliente Atrasado',
        document: '52998224725',
        email: 'atraso@exemplo.com',
        phone: '71999990001',
      });
      const sup = app.catalog.createSupplier(ctx, {
        name: 'Cia Aérea',
        category: ServiceTypes.AEREO,
        payment_term_days: 5,
      });
      const q = app.quotes.createQuote(ctx, {
        customer_id: Number(customer.id),
        title: 'Recife',
        destination: 'Recife',
        departure_date: '2027-01-20',
        return_date: '2027-01-22',
        valid_until: '2027-01-10',
      });
      app.quotes.addQuoteItem(ctx, Number(q.id), {
        supplier_id: Number(sup.id),
        service_type: ServiceTypes.AEREO,
        description: 'Voo SSA-REC',
        unit_cost_orig_cents: 50_000,
        markup_pct: 10,
      });
      app.quotes.submitQuote(ctx, Number(q.id));
      app.quotes.approveQuoteByClient(ctx, Number(q.id));
      const b = app.quotes.convertToBooking(ctx, Number(q.id), { as_of_date: '2027-01-01' });

      app.finance.createReceivablesPlan(ctx, Number(b.id), {
        num_installments: 1,
        method: PaymentMethods.BOLETO,
        first_due_date: '2027-01-03',
      });

      const risk = app.finance.markOverdueAndCheckRisk(ctx, '2027-01-07');
      assert.equal(risk.overdue_receivables_marked, 1);
      assert.equal(risk.overdue_payables_marked, 1);
      assert.equal(risk.at_risk_bookings.length, 1);
    } finally {
      app.close();
    }
  });
});
