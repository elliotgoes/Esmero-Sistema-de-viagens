import type { TestContext } from 'node:test';
import type { AddQuoteItemInput, CreateQuoteInput } from '../../src/modules/quotes.service.ts';
import {
  CustomerTypes, PaymentMethods, Roles, ServiceTypes, type PaymentMethod, type RequestContext, type Role,
} from '../../src/types.ts';
import { addDaysIso, todayIso } from '../../src/validators.ts';
import { createTestApp, TEST_DEMO_PASSWORD } from './demo.ts';

/** Agência pronta para provar contas: equipe, cliente, fornecedor e atalhos de cotação, reserva e parcelas. */
export function createScenario(t: Pick<TestContext, 'after'>) {
  const app = createTestApp();
  t.after(() => app.close());
  const admin: RequestContext = { user: app.auth.login('admin@agencia.local', TEST_DEMO_PASSWORD).user };
  const member = (role: Role, commissionRate = 0): RequestContext => ({
    user: app.auth.createUser(admin, {
      name: role, email: `${role}@agencia.local`, password: TEST_DEMO_PASSWORD, role, commission_rate_pct: commissionRate,
    }),
  });
  const consultant = member(Roles.CONSULTOR, 10);
  const finance = member(Roles.FINANCEIRO);
  const customerId = Number(app.crm.createCustomer(admin, {
    type: CustomerTypes.PF, name: 'Cliente da prova', document: '52998224725', email: 'cliente@example.test', phone: '71990009999',
  }).id);
  const supplierId = Number(app.catalog.createSupplier(admin, {
    name: 'Hotel da prova', category: ServiceTypes.HOSPEDAGEM, payment_term_days: 5,
  }).id);
  const today = todayIso();
  const departure = addDaysIso(today, 60);
  const returning = addDaysIso(today, 65);

  const quote = (ctx: RequestContext, input: Partial<CreateQuoteInput> = {}): number =>
    Number(app.quotes.createQuote(ctx, {
      customer_id: customerId, title: 'Viagem da prova', destination: 'Recife',
      departure_date: departure, return_date: returning, valid_until: addDaysIso(today, 20), ...input,
    }).id);

  const addItem = (ctx: RequestContext, quoteId: number, costCents: number, input: Partial<AddQuoteItemInput> = {}) =>
    app.quotes.addQuoteItem(ctx, quoteId, {
      supplier_id: supplierId, service_type: ServiceTypes.HOSPEDAGEM, description: 'Serviço',
      unit_cost_orig_cents: costCents, markup_pct: 0, ...input,
    });

  const convert = (ctx: RequestContext, quoteId: number, extraDiscountCents?: number) => {
    app.quotes.submitQuote(ctx, quoteId, extraDiscountCents);
    app.quotes.approveQuoteByClient(ctx, quoteId);
    return app.quotes.convertToBooking(ctx, quoteId);
  };

  /** Reserva com um serviço por custo informado e 25% de markup: custos 80.000 vendem por 100.000. */
  const sell = (ctx: RequestContext, ...costs: number[]): number => {
    const quoteId = quote(ctx);
    for (const cost of costs) addItem(ctx, quoteId, cost, { markup_pct: 25 });
    return Number(convert(ctx, quoteId).id);
  };

  const installments = (bookingId: number, count: number, method: PaymentMethod = PaymentMethods.PIX, firstDueDate = today): number[] =>
    app.finance.createReceivablesPlan(finance, bookingId, {
      num_installments: count, method, first_due_date: firstDueDate,
    }).map((row) => Number(row.id));

  return {
    app, admin, consultant, finance, customerId, supplierId, today, departure, returning,
    quote, addItem, convert, sell, installments,
  };
}
