import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { PaymentMethods, type BookingItemStatus, type PaymentMethod } from '../src/types.ts';
import { createScenario } from './helpers/scenario.ts';

interface Trip {
  id: number;
  sell: number;
  services: Array<{ id: number; payableId: number; cost: number; active: boolean; paid: boolean }>;
  installments: Array<{ id: number; open: number; method: PaymentMethod; plannedFee: number }>;
  requests: Array<{ id: number; cents: number; mode: 'reembolso' | 'credito' }>;
  paid: number;
  fees: number;
  returned: number;
  penalty: number;
  cancelled: boolean;
  commission: { id: number; paidCents: number | null } | null;
}

/** Sorteio com semente: a mesma sequência em toda execução. */
function dice(seed: number) {
  let state = seed;
  const next = () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
  const int = (min: number, max: number) => min + Math.floor(next() * (max - min + 1));
  return { int, chance: (p: number) => next() < p, pick: <T>(list: T[]): T | undefined => list[int(0, list.length - 1)] };
}

/** Parte de um total com inteiros exatos, meio centavo para cima: a régua independente das contas do sistema. */
const share = (total: number, part: number, whole: number) =>
  Number((2n * BigInt(total) * BigInt(part) + BigInt(whole)) / (2n * BigInt(whole)));
const defaultFee = (method: PaymentMethod, cents: number) => method === PaymentMethods.CARTAO_CREDITO ? share(cents, 32, 1000) : 0;
const sum = <T>(list: T[], cents: (entry: T) => number) => list.reduce((total, entry) => total + cents(entry), 0);

/**
 * Meses de agência em sequência sorteada, com um livro-caixa paralelo feito à mão.
 * Depois de cada passo o caixa, o fiscal, a carteira, o DRE e a ficha do cliente têm de bater com o livro.
 */
export function playLedger(t: Pick<TestContext, 'after'>, seed: number, steps: number): Record<string, number> {
  const s = createScenario(t);
  const { app, finance, consultant, admin, customerId, today } = s;
  const { int, chance, pick } = dice(seed);
  const trips: Trip[] = [];
  const vouchers: Array<{ code: string; left: number }> = [];
  const book = { received: 0, walletUsed: 0, fees: 0, refunded: 0, suppliers: 0, commissions: 0, wallet: 0 };
  const played: Record<string, number> = {};

  const live = () => trips.filter((trip) => !trip.cancelled);
  const pending = (trip: Trip) => sum(trip.requests, (request) => request.cents);
  const refundable = (trip: Trip) => Math.max(0, trip.paid - trip.penalty - trip.returned);
  const giveBack = (trip: Trip, cents: number, mode: 'reembolso' | 'credito') => {
    trip.returned += cents;
    if (mode === 'credito') book.wallet += cents;
    else book.refunded += cents;
  };
  /** Resultado antes da comissão: na ativa vale o contratado; na cancelada, só o dinheiro que de fato andou. */
  const result = (trip: Trip) => {
    const kept = Math.max(0, Math.min(trip.paid - trip.returned, trip.penalty));
    const revenue = trip.cancelled ? trip.paid : trip.sell;
    const refunds = trip.cancelled ? trip.paid - kept : trip.returned;
    const cost = sum(trip.services.filter((service) => service.paid || (service.active && !trip.cancelled)), (service) => service.cost);
    const fees = trip.fees + (trip.cancelled ? 0 : sum(trip.installments, (installment) => installment.plannedFee));
    return { kept, revenue, refunds, cost, fees, before: revenue - refunds - cost - fees };
  };
  const commission = (trip: Trip) => trip.commission === null ? 0
    : trip.commission.paidCents ?? (trip.cancelled ? 0 : share(Math.max(0, result(trip).before), 10, 100));

  const moves: Record<string, () => boolean> = {
    vender() {
      const quoteId = s.quote(consultant);
      for (let i = int(1, 3); i > 0; i--) s.addItem(consultant, quoteId, int(1_001, 499_999), { markup_pct: int(0, 60) / 2, fixed_fee_cents: int(0, 5_000) });
      const gross = Number(app.quotes.getQuoteById(quoteId).total_sell_cents);
      const booking = s.convert(consultant, quoteId, int(0, Math.floor(gross / 25)));
      const id = Number(booking.id);
      const payables = app.finance.listPayables({ booking_id: id });
      const method = pick([PaymentMethods.PIX, PaymentMethods.CARTAO_CREDITO, PaymentMethods.BOLETO])!;
      s.installments(id, int(1, 7), method);
      trips.push({
        id, sell: Number(booking.total_sell_cents),
        services: (booking.items as Record<string, unknown>[]).map((item) => ({
          id: Number(item.id), cost: Number(item.cost_brl_cents), active: true, paid: false,
          payableId: Number(payables.find((payable) => payable.booking_item_id === item.id)?.id),
        })),
        installments: app.finance.listReceivables({ booking_id: id }).map((row) => ({
          id: Number(row.id), open: Number(row.amount_cents), method, plannedFee: defaultFee(method, Number(row.amount_cents)),
        })),
        requests: [], paid: 0, fees: 0, returned: 0, penalty: 0, cancelled: false, commission: null,
      });
      return true;
    },
    receber() {
      const trip = pick(live().filter((entry) => entry.installments.length > 0));
      const installment = trip && pick(trip.installments);
      if (!trip || !installment) return false;
      const voucher = chance(0.15) ? pick(vouchers.filter((entry) => entry.left > 0)) : undefined;
      const method = voucher ? PaymentMethods.CREDITO_CARTEIRA
        : pick([installment.method, PaymentMethods.PIX, PaymentMethods.CARTAO_CREDITO, PaymentMethods.CREDITO_CARTEIRA])!;
      const limit = Math.min(installment.open, voucher?.left ?? (method === PaymentMethods.CREDITO_CARTEIRA ? book.wallet : Infinity));
      if (limit < 1) return false;
      const cents = chance(0.6) ? limit : int(1, limit);
      const same = method === installment.method;
      const expected = same ? share(installment.plannedFee, cents, installment.open) : defaultFee(method, cents);
      const fee = !voucher && chance(0.2) ? int(0, Math.min(cents, 5_000)) : undefined;
      if (voucher) {
        app.finance.redeemGiftVoucherOnReceivable(finance, installment.id, { voucher_code: voucher.code, amount_cents: cents });
        voucher.left -= cents;
      } else {
        app.finance.payReceivable(finance, installment.id, { amount_cents: cents, method, fee_cents: fee });
      }
      if (!voucher && method === PaymentMethods.CREDITO_CARTEIRA) {
        book.wallet -= cents;
        book.walletUsed += cents;
      } else book.received += cents;
      trip.paid += cents;
      trip.fees += fee ?? expected;
      book.fees += fee ?? expected;
      installment.plannedFee = same ? installment.plannedFee - expected : defaultFee(method, installment.open - cents);
      installment.method = method;
      installment.open -= cents;
      if (installment.open === 0) trip.installments.splice(trip.installments.indexOf(installment), 1);
      return true;
    },
    pagar_fornecedor() {
      const service = pick(live().flatMap((trip) => trip.services).filter((entry) => entry.active && !entry.paid));
      if (!service) return false;
      app.finance.payPayable(finance, service.payableId);
      service.paid = true;
      book.suppliers += service.cost;
      return true;
    },
    trocar_servico() {
      const trip = pick(live());
      const service = trip && pick(trip.services);
      if (!trip || !service) return false;
      service.active = !service.active;
      app.bookings.updateItemPnr(admin, trip.id, service.id, { status: (service.active ? 'confirmado' : 'cancelado') as BookingItemStatus });
      return true;
    },
    comissionar() {
      const trip = pick(live().filter((entry) => entry.commission?.paidCents == null));
      if (!trip) return false;
      const row = app.finance.calculateCommission(finance, trip.id);
      trip.commission = { id: Number(row.id), paidCents: null };
      const cents = commission(trip);
      assert.partialDeepStrictEqual(row, { commission_cents: cents, status: trip.paid >= trip.sell ? 'liberada' : 'prevista' });
      if (row.status !== 'liberada' || chance(0.5)) return true;
      app.finance.payCommission(finance, trip.commission.id);
      trip.commission.paidCents = cents;
      book.commissions += cents;
      return true;
    },
    pedir_reembolso() {
      const trip = pick(trips.filter((entry) => refundable(entry) > pending(entry)));
      if (!trip) return false;
      const cents = int(1, refundable(trip) - pending(trip));
      const mode = chance(0.5) ? 'credito' : 'reembolso';
      const row = app.finance.requestRefund(finance, trip.id, { amount_cents: cents, refund_mode: mode, reason: 'Pedido do cliente' });
      trip.requests.push({ id: Number(row.id), cents, mode });
      return true;
    },
    resolver_reembolso() {
      const trip = pick(trips.filter((entry) => entry.requests.length > 0));
      const request = trip && pick(trip.requests);
      if (!trip || !request) return false;
      const approve = request.cents <= refundable(trip) && chance(0.8);
      app.finance.updateRefundRequest(finance, request.id, { status: approve ? 'processado' : 'rejeitado' });
      trip.requests.splice(trip.requests.indexOf(request), 1);
      if (approve) giveBack(trip, request.cents, request.mode);
      return true;
    },
    cancelar() {
      const trip = pick(live());
      if (!trip) return false;
      const override = chance(0.4) ? int(0, trip.sell) : undefined;
      const mode = chance(0.5) ? 'credito' : 'reembolso';
      const penalty = override ?? share(trip.sell, 10, 100);
      const kept = Math.max(0, Math.min(trip.paid - trip.returned, penalty));
      const back = Math.max(0, trip.paid - kept - trip.returned - pending(trip));
      app.finance.cancelBooking(finance, trip.id, {
        reason: 'Cliente desistiu', refund_mode: mode, override_penalty_cents: override, expected_refundable_cents: back,
      });
      trip.penalty = penalty;
      trip.cancelled = true;
      giveBack(trip, back, mode);
      return true;
    },
    vender_vale() {
      const cents = int(1_000, 90_000);
      const row = app.finance.createGiftVoucher(finance, { initial_amount_cents: cents });
      vouchers.push({ code: String(row.code), left: cents });
      return true;
    },
  };

  const verify = () => {
    const open = sum(live().flatMap((trip) => trip.installments), (installment) => installment.open);
    assert.partialDeepStrictEqual(app.finance.getCashflowSummary(), {
      receivables: {
        total_received_cents: book.received, credit_used_cents: book.walletUsed, total_payment_fees_cents: book.fees, to_receive_cents: open,
      },
      payables: {
        total_paid_suppliers_cents: book.suppliers,
        to_pay_suppliers_cents: sum(live().flatMap((trip) => trip.services).filter((service) => service.active && !service.paid), (service) => service.cost),
      },
      commissions: { commissions_paid_cents: book.commissions },
      refunds_paid_cents: book.refunded,
      net_cash_position_cents: book.received - book.refunded - book.fees - book.suppliers - book.commissions,
    });
    assert.partialDeepStrictEqual(app.finance.getFiscalSummary(finance, today.slice(0, 7)), {
      gross_revenue_cents: book.received, refunds_cents: book.refunded, supplier_transfers_cents: book.suppliers,
      intermediation_base_cents: book.received - book.refunded - book.suppliers,
    });
    assert.partialDeepStrictEqual(app.crm.getCustomerOverview(customerId).kpis, {
      wallet_credit_cents: book.wallet, total_paid_cents: book.received, open_receivables_cents: open,
      ltv_cents: sum(live(), (trip) => trip.sell),
    });
    assert.partialDeepStrictEqual(app.operations.getExecutiveKpis().bookings, {
      gross_revenue_cents: sum(live(), (trip) => trip.sell),
      penalty_revenue_cents: sum(trips.filter((trip) => trip.cancelled), (trip) => result(trip).kept),
    });
    for (const trip of trips) {
      const { revenue, refunds, cost, fees, before } = result(trip);
      assert.partialDeepStrictEqual(app.finance.getBookingDre(trip.id), {
        gross_revenue_cents: revenue, refunds_cents: refunds, supplier_cost_cents: cost, payment_fees_cents: fees,
        commission_cents: commission(trip), net_profit_cents: before - commission(trip), client_paid_cents: trip.paid,
      });
    }
    for (const row of app.finance.listGiftVouchers()) {
      assert.equal(row.remaining_amount_cents, vouchers.find((voucher) => voucher.code === row.code)?.left);
    }
  };

  // Receber é o passo mais comum; os demais entram com o mesmo peso.
  const deck = ['receber', 'receber', 'receber', ...Object.keys(moves)];
  for (let step = 1; step <= steps; step++) {
    const move = pick(deck)!;
    try {
      if (!moves[move]!()) continue;
      verify();
    } catch (error) {
      throw new Error(`semente ${seed}, passo ${step} (${move})`, { cause: error });
    }
    played[move] = (played[move] ?? 0) + 1;
  }
  return played;
}

test('caixa, fiscal, carteira, DRE e ficha do cliente batem com um livro-caixa paralelo em sequências sorteadas', (t) => {
  for (const seed of [7, 42, 2026]) {
    const played = playLedger(t, seed, 160);
    assert.equal(Object.keys(played).length, 9, `a semente ${seed} deve passar por todos os tipos de movimento: ${JSON.stringify(played)}`);
  }
});
