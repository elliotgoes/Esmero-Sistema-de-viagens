import assert from 'node:assert/strict';
import { test } from 'node:test';
import { initializeSchema } from '../src/database.ts';
import { ConflictError, ValidationError } from '../src/errors.ts';
import { convertCents, pctOfCents, splitCents } from '../src/money.ts';
import { PaymentMethods } from '../src/types.ts';
import { addDaysIso, addMonthsIso, diffDaysIso, todayIso } from '../src/validators.ts';
import { createScenario } from './helpers/scenario.ts';

type Row = Record<string, unknown>;
const rows = (value: unknown) => value as Row[];
const firstId = (value: unknown) => Number(rows(value)[0]?.id);
const sum = (list: Row[], field: string) => list.reduce((total, row) => total + Number(row[field]), 0);
/** Divisão com inteiros exatos, meio centavo para cima: a régua independente das contas do sistema. */
const exact = (numerator: bigint, denominator: bigint) => Number((2n * numerator + denominator) / (2n * denominator));

// Centavos

test('percentual e câmbio batem com a conta exata em inteiros', () => {
  assert.equal(pctOfCents(50, 15), 8, 'R$ 0,50 a 15% dá 7,5 centavos e sobe para 8');
  for (let cents = 1; cents <= 400_000_000; cents = Math.ceil(cents * 1.03)) {
    for (const pct of [0.01, 2.5, 3.2, 3.5, 5, 7.5, 12.5, 15, 18, 33.33, 100]) {
      assert.equal(pctOfCents(cents, pct), exact(BigInt(cents) * BigInt(Math.round(pct * 100)), 10_000n), `${pct}% de ${cents}`);
    }
    for (const rate of [0.036512, 1, 5.61, 6.123457, 7.35]) {
      assert.equal(convertCents(cents, rate), exact(BigInt(cents) * BigInt(Math.round(rate * 1e6)), 1_000_000n), `${cents} a ${rate}`);
    }
  }
});

test('rateio reparte o total inteiro, sem criar nem perder centavo', () => {
  assert.deepEqual(splitCents(100, [1, 1, 1]), [33, 34, 33]);
  assert.deepEqual(splitCents(15_000, [100_000, 50_000]), [10_000, 5_000]);
  assert.deepEqual(splitCents(500, [0, 0]), [0, 0]);
  for (let total = 1; total <= 5_000_000; total = total * 3 + 1) {
    const weights = [total % 97, 1, 12_345, 0, total % 1_009];
    const parts = splitCents(total, weights);
    assert.equal(parts.reduce((acc, part) => acc + part, 0), total);
    const whole = weights.reduce((acc, weight) => acc + weight, 0);
    parts.forEach((part, i) => assert.ok(Math.abs(part - (total * weights[i]!) / whole) <= 1));
  }
});

test('moeda estrangeira soma câmbio, spread, IOF, markup, taxa e desconto na ordem certa', (t) => {
  const { app, admin, quote, addItem } = createScenario(t);
  app.catalog.setFxRate(admin, { currency_code: 'EUR', rate_to_brl: 6, spread_pct: 2, iof_pct: 3.5 });
  const id = quote(admin);
  // EUR 1.234,57 x 3 = 370.371; a 6,12 = 2.266.671; IOF 79.333; custo 2.346.004; markup 12,5% = 293.251 (2.639.255).
  const saved = addItem(admin, id, 123_457, {
    quantity: 3, currency_code: 'EUR', markup_pct: 12.5, fixed_fee_cents: 4_590, discount_cents: 10_000,
  });
  assert.partialDeepStrictEqual(saved, {
    subtotal_cost_cents: 2_346_004, subtotal_sell_cents: 2_643_845, discount_cents: 10_000, total_sell_cents: 2_633_845,
    estimated_margin_cents: 287_841,
  });
});

// Cotações

test('meio centavo de markup sobe', (t) => {
  const { admin, quote, addItem } = createScenario(t);
  assert.partialDeepStrictEqual(addItem(admin, quote(admin), 50, { markup_pct: 15 }), { total_sell_cents: 58 });
});

test('tirar um serviço da cotação leva junto o desconto dele', (t) => {
  const { app, admin, quote, addItem } = createScenario(t);
  const id = quote(admin);
  const item = firstId(addItem(admin, id, 100_000, { discount_cents: 10_000 }).items);
  addItem(admin, id, 50_000);
  assert.partialDeepStrictEqual(app.quotes.removeQuoteItem(admin, id, item), { discount_cents: 0, total_sell_cents: 50_000 });
});

test('faixa de grupo segue os serviços, soma com o desconto extra e continua na revisão', (t) => {
  const { app, admin, departure, returning, quote, addItem } = createScenario(t);
  const packageId = Number(app.catalog.createPackageTemplate(admin, {
    title: 'Grupo', destination: 'Recife', departure_date: departure, return_date: returning,
    capacity_total: 40, price_adt_cents: 100_000, cost_per_pax_cents: 50_000,
    discount_tiers: [{ min_pax: 5, discount_pct: 5 }, { min_pax: 10, discount_pct: 10 }],
  }).id);
  const group = { package_id: packageId, travelers_count: 10 };

  const shrinking = quote(admin, group);
  const item = firstId(addItem(admin, shrinking, 1_000_000).items);
  addItem(admin, shrinking, 200_000);
  assert.partialDeepStrictEqual(app.quotes.removeQuoteItem(admin, shrinking, item), { total_sell_cents: 180_000 });

  const plain = quote(admin, group);
  addItem(admin, plain, 1_000_000);
  assert.partialDeepStrictEqual(app.quotes.submitQuote(admin, plain, 0), { total_sell_cents: 900_000 });

  const extra = quote(admin, group);
  addItem(admin, extra, 1_000_000);
  assert.partialDeepStrictEqual(app.quotes.submitQuote(admin, extra, 50_000), { total_sell_cents: 850_000, manual_discount_cents: 50_000 });
  assert.partialDeepStrictEqual(app.quotes.reviseQuote(admin, extra), { total_sell_cents: 900_000, manual_discount_cents: 0 });
});

test('cupom vale sobre o total atual, não acumula com o anterior e volta quando a cotação é recusada', (t) => {
  const { app, admin, quote, addItem } = createScenario(t);
  app.catalog.createPromoCode(admin, { code: 'VINTE', discount_type: 'percent', discount_value: 20 });
  app.catalog.createPromoCode(admin, { code: 'DEZ', discount_type: 'percent', discount_value: 10, max_uses: 1 });
  const used = () => Object.fromEntries(app.catalog.listPromoCodes().map((promo) => [promo.code, promo.used_count]));

  const id = quote(admin);
  addItem(admin, id, 100_000);
  assert.partialDeepStrictEqual(app.quotes.applyPromoCode(admin, id, 'VINTE'), { total_sell_cents: 80_000 });
  assert.partialDeepStrictEqual(app.quotes.applyPromoCode(admin, id, 'DEZ'), { total_sell_cents: 90_000 });
  assert.deepEqual(used(), { VINTE: 0, DEZ: 1 });
  assert.partialDeepStrictEqual(addItem(admin, id, 100_000), { total_sell_cents: 180_000 });

  app.quotes.submitQuote(admin, id);
  app.quotes.rejectQuote(admin, id, 'Cliente desistiu');
  assert.deepEqual(used(), { VINTE: 0, DEZ: 0 });
});

test('desconto extra guardado soma com o desconto de um serviço novo', (t) => {
  const { app, admin, consultant, quote, addItem } = createScenario(t);
  const id = quote(admin);
  addItem(admin, id, 200_000);
  app.quotes.submitQuote(consultant, id, 20_000);
  assert.partialDeepStrictEqual(addItem(consultant, id, 100_000, { discount_cents: 20_000 }), {
    subtotal_sell_cents: 300_000, discount_cents: 40_000, total_sell_cents: 260_000,
  });
});

test('alçada olha só o desconto dado à mão e vale também no aceite pelo portal público', (t) => {
  const { app, admin, consultant, quote, addItem } = createScenario(t);
  app.catalog.createPromoCode(admin, { code: 'MEIO', discount_type: 'percent', discount_value: 50 });

  const promo = quote(consultant);
  addItem(consultant, promo, 100_000, { discount_cents: 5_000 });
  app.quotes.applyPromoCode(consultant, promo, 'MEIO');
  assert.partialDeepStrictEqual(app.quotes.submitQuote(consultant, promo), {
    status: 'enviada', manual_discount_pct: 5, total_sell_cents: 47_500,
  });

  const draft = quote(consultant);
  addItem(consultant, draft, 100_000, { discount_cents: 50_000 });
  const token = String(app.quotes.createShareLink(consultant, draft).token);
  assert.throws(() => app.quotes.respondPublicProposal(token, { action: 'aprovar' }), ConflictError);
  assert.partialDeepStrictEqual(app.quotes.getQuoteById(draft), { status: 'rascunho', manual_discount_pct: 50 });
});

test('revisão de cotação vencida nasce com validade nova', (t) => {
  const { app, admin, today, quote, addItem } = createScenario(t);
  const id = quote(admin, { valid_until: addDaysIso(today, -1) });
  addItem(admin, id, 100_000);
  assert.partialDeepStrictEqual(app.quotes.reviseQuote(admin, id), { valid_until: addDaysIso(today, 7), total_sell_cents: 100_000 });
});

test('linhas da proposta e serviços da reserva fecham com o total', (t) => {
  const { app, admin, quote, addItem, convert } = createScenario(t);
  const id = quote(admin);
  addItem(admin, id, 100_000, { discount_cents: 3_333 });
  addItem(admin, id, 50_000);
  addItem(admin, id, 33_333);
  const token = String(app.quotes.createShareLink(admin, id).token);
  const booking = convert(admin, id, 15_001);

  const { proposal, items } = app.quotes.getPublicProposalByToken(token) as { proposal: Row; items: Row[] };
  assert.equal(sum(items, 'sell_brl_cents') + sum(items, 'discount_cents'), proposal.subtotal_sell_cents);
  assert.equal(Number(proposal.subtotal_sell_cents) - Number(proposal.discount_cents), proposal.total_sell_cents);
  assert.equal(proposal.total_sell_cents, 164_999);
  assert.equal(booking.total_sell_cents, 164_999);
  assert.equal(sum(rows(booking.items), 'sell_brl_cents'), 164_999);
});

// Parcelas e pagamentos

test('parcelas somam o total e vencem mês a mês, inclusive a partir do dia 31', (t) => {
  const { app, admin, finance, sell } = createScenario(t);
  for (const count of [1, 3, 7, 12, 24]) {
    const id = sell(admin, 80_001);
    const plan = app.finance.createReceivablesPlan(finance, id, { num_installments: count, first_due_date: '2027-10-31' });
    assert.equal(plan.length, count);
    assert.equal(sum(plan, 'amount_cents'), 100_001);
    assert.ok(Number(plan[0]!.amount_cents) - Number(plan.at(-1)!.amount_cents) < count);
  }
  assert.deepEqual([1, 2, 3, 4, 5].map((months) => addMonthsIso('2027-10-31', months)),
    ['2027-11-30', '2027-12-31', '2028-01-31', '2028-02-29', '2028-03-31']);
  assert.equal(diffDaysIso('2028-02-28', '2028-03-01'), 2);
});

test('taxa segue o que foi pago de verdade: meio usado, partes e valor informado', (t) => {
  const { app, admin, finance, sell, installments } = createScenario(t);
  const fees = (bookingId: number) => app.finance.getBookingDre(bookingId).payment_fees_cents;
  const card = () => {
    const id = sell(admin, 80_000);
    return { id, installment: installments(id, 1, PaymentMethods.CARTAO_CREDITO)[0]! };
  };

  const byPix = card();
  assert.equal(fees(byPix.id), 3_200, 'cartão previsto: 3,2% de R$ 1.000,00');
  app.finance.payReceivable(finance, byPix.installment, { method: PaymentMethods.PIX });
  assert.equal(fees(byPix.id), 0);

  const inParts = card();
  app.finance.payReceivable(finance, inParts.installment, { amount_cents: 50_000, fee_cents: 1_600 });
  app.finance.payReceivable(finance, inParts.installment, { fee_cents: 1_600 });
  assert.equal(fees(inParts.id), 3_200);
});

test('comissão liberada desconta a taxa que foi cobrada', (t) => {
  const { app, consultant, finance, sell, installments } = createScenario(t);
  const id = sell(consultant, 80_000);
  const [installment] = installments(id, 1);
  assert.partialDeepStrictEqual(app.finance.calculateCommission(finance, id), { commission_cents: 2_000, status: 'prevista' });
  app.finance.payReceivable(finance, installment!, { method: PaymentMethods.CARTAO_CREDITO, fee_cents: 5_000 });
  assert.partialDeepStrictEqual(app.finance.listCommissions(), [{ base_margin_cents: 15_000, commission_cents: 1_500, status: 'liberada' }]);
});

test('parcela vencida aparece no caixa sem varredura, segue vencida após pagamento parcial e tem recibo', (t) => {
  const { app, admin, finance, today, sell, installments } = createScenario(t);
  const [installment] = installments(sell(admin, 80_000), 1, PaymentMethods.PIX, addDaysIso(today, -3));
  const receivables = () => app.finance.getCashflowSummary().receivables;
  assert.partialDeepStrictEqual(receivables(), { to_receive_cents: 0, overdue_receive_cents: 100_000 });

  app.finance.payReceivable(finance, installment!, { amount_cents: 30_000 });
  app.finance.markOverdueAndCheckRisk(finance);
  assert.partialDeepStrictEqual(app.finance.getReceivableReceipt(finance, installment!), {
    payment: { paid_cents: 30_000, remaining_cents: 70_000, status: 'atrasado' },
  });
  app.finance.payReceivable(finance, installment!, { amount_cents: 10_000 });
  assert.partialDeepStrictEqual(receivables(), { total_received_cents: 40_000, overdue_receive_cents: 60_000 });
});

test('dívida em risco conta cada parcela uma vez, mesmo com vários fornecedores', (t) => {
  const { app, admin, finance, today, sell, installments } = createScenario(t);
  installments(sell(admin, 40_000, 40_000, 40_000), 1, PaymentMethods.BOLETO, addDaysIso(today, -10));
  assert.partialDeepStrictEqual(app.finance.markOverdueAndCheckRisk(finance).at_risk_bookings, [{ overdue_client_cents: 150_000 }]);
});

test('data impossível, parcelas demais e multa maior que a viagem são recusadas com mensagem em reais', (t) => {
  const { app, admin, finance, today, sell, installments } = createScenario(t);
  const id = sell(admin, 80_000);
  assert.throws(() => installments(id, 200_000), ValidationError);
  assert.throws(() => app.finance.createReceivablesPlan(finance, id, {
    installments: [{ method: PaymentMethods.PIX, due_date: today, amount_cents: 99_900 }],
  }), /R\$\s999,00.*R\$\s1\.000,00/);
  const [installment] = installments(id, 1);
  for (const paidAt of ['ontem', '2026-02-30', '2026-01-10 10:00']) {
    assert.throws(() => app.finance.payReceivable(finance, installment!, { paid_at: paidAt }), ValidationError, paidAt);
  }
  assert.throws(() => app.finance.cancelBooking(finance, id, {
    reason: 'Multa absurda', refund_mode: 'reembolso', override_penalty_cents: 100_001,
  }), ValidationError);
  assert.partialDeepStrictEqual(app.finance.getBookingDre(id), { client_paid_cents: 0, net_profit_cents: 20_000 });
});

// Cancelamento, reembolso e carteira

test('multa segue as faixas de antecedência nos dias de virada', (t) => {
  const { app, admin, finance, departure, sell } = createScenario(t);
  const id = sell(admin, 80_000);
  const tiers = [[60, 10], [30, 10], [29, 25], [15, 25], [14, 50], [7, 50], [6, 80], [0, 80]] as const;
  for (const [days, pct] of tiers) {
    assert.partialDeepStrictEqual(app.finance.previewCancellation(finance, id, addDaysIso(departure, -days)), {
      days_before_departure: days, penalty_rate_applied_pct: pct, penalty_cents: pct * 1_000,
    });
  }
});

test('reembolso sai do caixa, do fiscal e do resultado; sobra a multa', (t) => {
  const { app, admin, finance, today, sell, installments } = createScenario(t);
  const id = sell(admin, 80_000);
  app.finance.payReceivable(finance, installments(id, 1)[0]!, {});
  app.finance.cancelBooking(finance, id, { reason: 'Desistiu da viagem', refund_mode: 'reembolso' });
  assert.partialDeepStrictEqual(app.finance.getBookingDre(id), { gross_revenue_cents: 100_000, refunds_cents: 90_000, net_profit_cents: 10_000 });
  assert.partialDeepStrictEqual(app.finance.getCashflowSummary(), { refunds_paid_cents: 90_000, net_cash_position_cents: 10_000 });
  assert.partialDeepStrictEqual(app.finance.getFiscalSummary(finance, today.slice(0, 7)), {
    gross_revenue_cents: 100_000, refunds_cents: 90_000, intermediation_base_cents: 10_000,
  });
});

test('crédito de carteira usado em outra viagem não vira dinheiro novo', (t) => {
  const { app, admin, finance, customerId, today, sell, installments } = createScenario(t);
  const first = sell(admin, 80_000);
  app.finance.payReceivable(finance, installments(first, 1)[0]!, {});
  app.finance.cancelBooking(finance, first, { reason: 'Desistiu da viagem', refund_mode: 'credito' });
  const second = sell(admin, 40_000);
  app.finance.payReceivable(finance, installments(second, 1, PaymentMethods.CREDITO_CARTEIRA)[0]!, {});
  assert.partialDeepStrictEqual(app.finance.getCashflowSummary(), {
    receivables: { total_received_cents: 100_000, credit_used_cents: 50_000 }, net_cash_position_cents: 100_000,
  });
  assert.partialDeepStrictEqual(app.finance.getFiscalSummary(finance, today.slice(0, 7)), { gross_revenue_cents: 100_000 });
  assert.partialDeepStrictEqual(app.crm.getCustomerOverview(customerId).kpis, { total_paid_cents: 100_000, wallet_credit_cents: 40_000 });
});

test('entrada parcial continua no caixa depois do cancelamento e da anonimização do cliente', (t) => {
  const { app, admin, finance, customerId, sell, installments } = createScenario(t);
  const id = sell(admin, 80_000);
  app.finance.payReceivable(finance, installments(id, 2)[0]!, { amount_cents: 20_000 });
  app.finance.cancelBooking(finance, id, { reason: 'Desistiu da viagem', refund_mode: 'reembolso' });
  const cash = app.finance.getCashflowSummary();
  assert.partialDeepStrictEqual(cash, {
    receivables: { total_received_cents: 20_000 }, refunds_paid_cents: 10_000, net_cash_position_cents: 10_000,
  });
  app.crm.anonymizeCustomer(admin, customerId, { confirm: true, reason: 'Pedido do titular' });
  assert.deepEqual(app.finance.getCashflowSummary(), cash);
});

test('reembolso em viagem ativa reduz o lucro dela', (t) => {
  const { app, admin, finance, sell, installments } = createScenario(t);
  const id = sell(admin, 80_000);
  app.finance.payReceivable(finance, installments(id, 1)[0]!, {});
  const request = app.finance.requestRefund(finance, id, { amount_cents: 20_000, refund_mode: 'reembolso', reason: 'Passeio não aconteceu' });
  app.finance.updateRefundRequest(finance, Number(request.id), { status: 'processado' });
  assert.partialDeepStrictEqual(app.finance.getBookingDre(id), { refunds_cents: 20_000, net_profit_cents: 0 });
});

test('mês fiscal segue o dia de Brasília e separa o recebimento do reembolso feito depois', (t) => {
  const { app, admin, finance, today, sell, installments } = createScenario(t);
  const id = sell(admin, 80_000);
  const plan = installments(id, 2);
  app.finance.payReceivable(finance, plan[0]!, { paid_at: '2026-02-01T01:30:00.000Z' });
  app.finance.payReceivable(finance, plan[1]!, { paid_at: '2026-02-01' });
  app.finance.cancelBooking(finance, id, { reason: 'Desistiu da viagem', refund_mode: 'reembolso' });
  const month = (value: string) => app.finance.getFiscalSummary(finance, value);
  assert.partialDeepStrictEqual(month('2026-01'), { gross_revenue_cents: 50_000, refunds_cents: 0 });
  assert.partialDeepStrictEqual(month('2026-02'), { gross_revenue_cents: 50_000, refunds_cents: 0 });
  assert.partialDeepStrictEqual(month(today.slice(0, 7)), { gross_revenue_cents: 0, refunds_cents: 90_000 });
  assert.equal(todayIso(new Date('2026-02-01T02:59:59Z')), '2026-01-31');
  assert.equal(todayIso(new Date('2026-02-01T03:00:00Z')), '2026-02-01');
});

// Reservas, vagas, indicadores e alertas

test('cancelar um serviço encerra só a conta daquele fornecedor, e reativar a reabre', (t) => {
  const { app, admin, sell } = createScenario(t);
  const id = sell(admin, 40_000, 40_000);
  const item = firstId(app.bookings.getBookingById(id).items);
  const open = () => sum(app.finance.listPayables({ booking_id: id }).filter((row) => row.status !== 'cancelado'), 'amount_cents');
  app.bookings.updateItemPnr(admin, id, item, { status: 'cancelado' });
  assert.equal(open(), 40_000);
  assert.partialDeepStrictEqual(app.finance.getBookingDre(id), { supplier_cost_cents: 40_000, net_profit_cents: 60_000 });
  app.bookings.updateItemPnr(admin, id, item, { status: 'confirmado' });
  assert.equal(open(), 80_000);
});

test('vaga segurada por pedido da vitrine sai das vagas livres', (t) => {
  const { app, admin, departure, returning } = createScenario(t);
  const id = Number(app.catalog.createPackageTemplate(admin, {
    title: 'Vitrine', destination: 'Recife', departure_date: departure, return_date: returning,
    capacity_total: 10, price_adt_cents: 100_000, cost_per_pax_cents: 50_000,
  }).id);
  app.packageOrders.create(id, {
    buyer_name: 'Ana Silva', buyer_email: 'ana@example.test', buyer_phone: '71999990000', seats_requested: 4,
  });
  assert.partialDeepStrictEqual(app.catalog.getPackageById(id), { capacity_available: 6, storefront_seats_available: 6 });
});

test('conversão conta a venda uma vez e multa de quem nunca pagou não vira receita', (t) => {
  const { app, admin, finance, customerId, quote, addItem, convert, sell } = createScenario(t);
  const id = quote(admin);
  addItem(admin, id, 100_000);
  convert(admin, Number(app.quotes.reviseQuote(admin, id).id));
  assert.partialDeepStrictEqual(app.operations.getExecutiveKpis().quotes, { conversion_rate_pct: 100 });
  assert.partialDeepStrictEqual(app.crm.getCustomerOverview(customerId).kpis, { quote_conversion_rate_pct: 100 });
  app.finance.cancelBooking(finance, sell(admin, 80_000), { reason: 'Nunca pagou', refund_mode: 'reembolso' });
  assert.partialDeepStrictEqual(app.operations.getExecutiveKpis().bookings, { penalty_revenue_cents: 0 });
});

test('alerta de localizador atualiza a contagem de dias', (t) => {
  const { app, admin, departure, sell } = createScenario(t);
  sell(admin, 80_000);
  const message = (days: number) => {
    app.operations.scanOperationalAlerts(admin, addDaysIso(departure, -days));
    return String(app.operations.listAlerts().find((alert) => alert.alert_type === 'PNR_PENDENTE')?.message);
  };
  assert.match(message(5), /embarca em 5 dia/);
  assert.match(message(2), /embarca em 2 dia/);
  assert.match(message(-1), /embarcou há 1 dia/);
});

// Banco de uma versão anterior

test('banco antigo ganha as colunas novas com o histórico certo, uma única vez', (t) => {
  const { app, admin, finance, departure, returning, quote, addItem, sell, installments } = createScenario(t);
  const packageId = Number(app.catalog.createPackageTemplate(admin, {
    title: 'Grupo', destination: 'Recife', departure_date: departure, return_date: returning,
    capacity_total: 40, price_adt_cents: 100_000, cost_per_pax_cents: 50_000, discount_tiers: [{ min_pax: 10, discount_pct: 10 }],
  }).id);
  app.catalog.createPromoCode(admin, { code: 'CINCO', discount_type: 'percent', discount_value: 5 });
  const id = quote(admin, { package_id: packageId, travelers_count: 10 });
  addItem(admin, id, 1_000_000, { discount_cents: 40_000 });
  app.quotes.applyPromoCode(admin, id, 'CINCO');
  app.quotes.submitQuote(admin, id, 12_345);
  const [installment] = installments(sell(admin, 80_000), 1, PaymentMethods.CARTAO_CREDITO);
  app.finance.payReceivable(finance, installment!, { amount_cents: 25_000 });

  const stored = () => ({
    quote: app.db.prepare('SELECT manual_discount_cents, discount_cents, total_sell_cents FROM quotes WHERE id = ?').get(id),
    fee: app.db.prepare('SELECT settled_fee_cents FROM receivables WHERE id = ?').get(installment!)?.settled_fee_cents,
    promoUses: app.db.prepare("SELECT used_count FROM promo_codes WHERE code = 'CINCO'").get()?.used_count,
  });
  const before = stored();
  assert.partialDeepStrictEqual(before, { quote: { manual_discount_cents: 12_345 }, fee: 800, promoUses: 1 });

  app.db.exec(`ALTER TABLE quotes DROP COLUMN manual_discount_cents;
    ALTER TABLE receivables DROP COLUMN settled_fee_cents;
    UPDATE promo_codes SET used_count = 9;`);
  initializeSchema(app.db);
  assert.deepEqual(stored(), before);

  app.db.prepare('UPDATE receivables SET settled_fee_cents = 777 WHERE id = ?').run(installment!);
  initializeSchema(app.db);
  assert.equal(stored().fee, 777, 'reabrir o sistema não refaz o preenchimento');
});
