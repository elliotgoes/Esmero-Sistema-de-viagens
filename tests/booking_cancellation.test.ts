import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { ConflictError } from '../src/errors.ts';
import { createTestApp, TEST_DEMO_PASSWORD } from './helpers/demo.ts';

function setup(t: TestContext) {
  const app = createTestApp();
  t.after(() => app.close());
  const ctx = { user: app.auth.login('admin@agencia.local', TEST_DEMO_PASSWORD).user };
  const customer = app.crm.createCustomer(ctx, {
    type: 'PF', name: 'Titular do pacote', document: '52998224725',
    email: 'titular@example.test', phone: '71990009999',
  });
  const pkg = app.catalog.createPackageTemplate(ctx, {
    title: 'Fim de semana', destination: 'Salvador', departure_date: '2030-09-15', return_date: '2030-09-18',
    capacity_total: 2, price_adt_cents: 100_000, cost_per_pax_cents: 40_000,
  });
  const customerId = Number(customer.id);
  const packageId = Number(pkg.id);
  const reserve = () => app.bookings.createStandaloneBooking(ctx, {
    customer_id: customerId, package_id: packageId, seats: 1, total_sell_cents: 100_000,
  });
  const traveler = (name: string) => Number(app.crm.createTraveler(ctx, {
    customer_id: customerId, full_name: name, birth_date: '1990-01-01', category: 'ADT',
  }).id);
  const booking = reserve();
  return { app, ctx, customerId, packageId, reserve, traveler, id: Number(booking.id), code: String(booking.code) };
}

const cancellation = { reason: 'Alteração de planos', refund_mode: 'credito', as_of_date: '2030-08-01' } as const;

test('a reserva de pacote permite trocar o passageiro sem ocupar uma vaga extra', (t) => {
  const { app, ctx, packageId, traveler, id } = setup(t);
  const first = traveler('Primeiro passageiro');
  const second = traveler('Segundo passageiro');
  app.bookings.assignTraveler(ctx, id, { traveler_id: first });
  assert.throws(() => app.bookings.assignTraveler(ctx, id, { traveler_id: second }), ConflictError);
  app.bookings.removeTraveler(ctx, id, first);
  app.bookings.assignTraveler(ctx, id, { traveler_id: second });
  assert.equal(app.catalog.getPackageById(packageId).capacity_reserved, 1);
});

test('cancelar uma reserva antiga com passageiros excedentes preserva a vaga da outra reserva', (t) => {
  const { app, ctx, packageId, reserve, traveler, id } = setup(t);
  const other = reserve();
  // Simula dados gravados antes do limite por reserva.
  const insert = app.db.prepare('INSERT INTO booking_travelers (booking_id, traveler_id) VALUES (?, ?)');
  insert.run(id, traveler('Primeiro passageiro'));
  insert.run(id, traveler('Segundo passageiro'));
  app.finance.cancelBooking(ctx, id, cancellation);
  assert.equal(app.catalog.getPackageById(packageId).capacity_reserved, 1);
  reserve();
  assert.throws(reserve, ConflictError);
  app.finance.cancelBooking(ctx, Number(other.id), cancellation);
  assert.equal(app.catalog.getPackageById(packageId).capacity_reserved, 1);
});

test('o rastreio deixa de oferecer o voucher e o calendário quando a reserva é cancelada', (t) => {
  const { app, ctx, id, code } = setup(t);
  const track = () => app.bookings.trackBookingPublic({ booking_code: code, email: 'titular@example.test' });
  assert.throws(() => app.bookings.createShareLink(ctx, id), ConflictError);
  assert.equal(track().voucher_share_token, null);
  app.bookings.updateBookingStatus(ctx, id, 'confirmada');
  const link = app.bookings.createShareLink(ctx, id);
  assert.equal(track().voucher_share_token, link.token);
  app.finance.cancelBooking(ctx, id, cancellation);
  assert.equal(track().voucher_share_token, null);
  assert.throws(() => app.bookings.getPublicVoucherByToken(link.token), ConflictError);
  assert.throws(() => app.bookings.exportPublicVoucherIcal(link.token), ConflictError);
});

test('um pedido de reembolso entre prévia e confirmação exige revisar o crédito antes de cancelar', (t) => {
  const { app, ctx, id, customerId, packageId } = setup(t);
  const [installment] = app.finance.createReceivablesPlan(ctx, id, {});
  app.finance.payReceivable(ctx, Number(installment?.id), {});
  const preview = app.finance.previewCancellation(ctx, id, cancellation.as_of_date);
  const confirmation = {
    ...cancellation, expected_paid_cents: preview.total_paid_cents,
    expected_penalty_cents: preview.penalty_cents, expected_refundable_cents: preview.refundable_cents,
  };
  assert.equal(preview.refundable_cents, 90_000);
  const request = app.finance.requestRefund(ctx, id, { amount_cents: 30_000, reason: 'Serviço indisponível' });
  assert.throws(() => app.finance.cancelBooking(ctx, id, confirmation), ConflictError);
  assert.equal(app.bookings.getBookingById(id).status, 'pendente');
  assert.equal(app.catalog.getPackageById(packageId).capacity_reserved, 1);
  assert.equal(app.crm.getCustomerById(customerId).wallet_credit_cents, 0);

  const updated = app.finance.previewCancellation(ctx, id, cancellation.as_of_date);
  assert.equal(updated.refundable_cents, 60_000);
  app.finance.cancelBooking(ctx, id, { ...confirmation, expected_refundable_cents: updated.refundable_cents });
  assert.equal(app.crm.getCustomerById(customerId).wallet_credit_cents, 60_000);
  app.finance.updateRefundRequest(ctx, Number(request.id), { status: 'processado' });
  assert.equal(app.bookings.getBookingById(id).refund_amount_cents, 30_000);
});

test('a multa só retém o que restou do pagamento após uma devolução já processada', (t) => {
  const { app, ctx, id } = setup(t);
  const [installment] = app.finance.createReceivablesPlan(ctx, id, {});
  app.finance.payReceivable(ctx, Number(installment?.id), {});
  const request = app.finance.requestRefund(ctx, id, { amount_cents: 95_000, reason: 'Devolução parcial' });
  const before = app.finance.previewCancellation(ctx, id, cancellation.as_of_date);
  assert.equal(before.refundable_cents, 0);
  app.finance.updateRefundRequest(ctx, Number(request.id), { status: 'processado' });
  const after = app.finance.previewCancellation(ctx, id, cancellation.as_of_date);
  assert.equal(after.penalty_cents, 10_000);
  assert.equal(after.retained_from_paid_cents, 5_000);
  assert.equal(after.refundable_cents, 0);
  const stale = { ...cancellation, expected_retained_cents: before.retained_from_paid_cents };
  assert.throws(() => app.finance.cancelBooking(ctx, id, stale), ConflictError);
  const cancelled = app.finance.cancelBooking(ctx, id, { ...cancellation, expected_retained_cents: 5_000 });
  assert.equal(cancelled.credit_issued_cents, 0);
  assert.equal(cancelled.refund_amount_cents, 95_000);
});

test('uma comissão lançada após a prévia exige nova conferência do cancelamento', (t) => {
  const { app, ctx, id } = setup(t);
  const preview = app.finance.previewCancellation(ctx, id, cancellation.as_of_date);
  app.auth.updateUserRole(ctx, ctx.user.id, { commission_rate_pct: 10 });
  app.finance.calculateCommission(ctx, id);
  const stale = { ...cancellation, expected_commission_cancelled_cents: preview.commission_cancelled_cents };
  assert.throws(() => app.finance.cancelBooking(ctx, id, stale), ConflictError);
  assert.equal(app.finance.previewCancellation(ctx, id, cancellation.as_of_date).commission_cancelled_cents, 6_000);
});
