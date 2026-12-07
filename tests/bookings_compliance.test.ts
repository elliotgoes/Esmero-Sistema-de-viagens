import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createTestApp, TEST_DEMO_PASSWORD } from './helpers/demo.ts';
import { ConflictError, PolicyViolationError, ValidationError } from '../src/errors.ts';
import {
  BookingItemStatuses,
  BookingStatuses,
  CustomerTypes,
  DocumentTypes,
  RoomTypes,
  ServiceTypes,
  TravelerCategories,
} from '../src/types.ts';

describe('Reservas, PNR, Rooming List, Conformidade Pré-Embarque e Voucher (F19–F23)', () => {
  it('valida máquina de estados, lotação de quartos, PNR, passaporte 6 meses e emissão de voucher', () => {
    const app = createTestApp(':memory:');
    try {
      const admin = app.auth.login('admin@voyagecore.local', TEST_DEMO_PASSWORD);
      const ctx = { user: admin.user };

      const customer = app.crm.createCustomer(ctx, {
        type: CustomerTypes.PF,
        name: 'Família Souza',
        document: '52998224725',
        email: 'souza@exemplo.com',
        phone: '71990009999',
      });
      const t1 = app.crm.createTraveler(ctx, {
        customer_id: Number(customer.id),
        full_name: 'Carlos Souza',
        birth_date: '1985-08-20',
        category: TravelerCategories.ADT,
      });
      const t2 = app.crm.createTraveler(ctx, {
        customer_id: Number(customer.id),
        full_name: 'Julia Souza',
        birth_date: '1988-09-10',
        category: TravelerCategories.ADT,
      });

      // Passaporte de Carlos vence em 2027-07-01 (menor que 6 meses após retorno 2027-03-17 -> exige >= 2027-09-17)
      app.crm.addTravelDocument(ctx, Number(t1.id), {
        doc_type: DocumentTypes.PASSAPORTE,
        doc_number: 'P-CARLOS-OLD',
        expiry_date: '2027-07-01',
      });
      app.crm.addTravelDocument(ctx, Number(t2.id), {
        doc_type: DocumentTypes.PASSAPORTE,
        doc_number: 'P-JULIA-OK',
        expiry_date: '2031-05-01',
      });

      const airline = app.catalog.createSupplier(ctx, {
        name: 'Air France',
        category: ServiceTypes.AEREO,
      });
      const q = app.quotes.createQuote(ctx, {
        customer_id: Number(customer.id),
        title: 'Paris Primavera',
        destination: 'Paris',
        country: 'França',
        is_international: true,
        departure_date: '2027-03-10',
        return_date: '2027-03-17',
        travelers_count: 2,
        valid_until: '2027-02-01',
      });
      app.quotes.addQuoteItem(ctx, Number(q.id), {
        supplier_id: Number(airline.id),
        service_type: ServiceTypes.AEREO,
        description: 'Voo SSA-CDG',
        quantity: 2,
        unit_cost_orig_cents: 400_000,
        markup_pct: 10,
      });
      app.quotes.submitQuote(ctx, Number(q.id));
      app.quotes.approveQuoteByClient(ctx, Number(q.id));
      const booking = app.quotes.convertToBooking(ctx, Number(q.id), { as_of_date: '2026-12-05' });

      // Transição inválida pendente -> concluida
      assert.throws(
        () => app.bookings.updateBookingStatus(ctx, Number(booking.id), BookingStatuses.CONCLUIDA),
        ConflictError,
      );
      assert.throws(
        () => app.bookings.updateBookingStatus(ctx, Number(booking.id), BookingStatuses.CANCELADA),
        ValidationError,
      );

      // Voucher bloqueado enquanto pendente
      assert.throws(() => app.bookings.generateVoucher(ctx, Number(booking.id)), ConflictError);

      // Rooming: quarto single não aceita 2 passageiros
      app.bookings.assignTraveler(ctx, Number(booking.id), {
        traveler_id: Number(t1.id),
        room_label: 'Quarto 101',
        room_type: RoomTypes.SINGLE,
      });
      assert.throws(
        () =>
          app.bookings.assignTraveler(ctx, Number(booking.id), {
            traveler_id: Number(t2.id),
            room_label: 'Quarto 101',
            room_type: RoomTypes.SINGLE,
          }),
        PolicyViolationError,
      );

      // Quarto duplo aceita t2 em outro room_label
      app.bookings.assignTraveler(ctx, Number(booking.id), {
        traveler_id: Number(t2.id),
        room_label: 'Quarto 102',
        room_type: RoomTypes.DUPLO,
      });
      const rooming = app.bookings.getRoomingList(Number(booking.id));
      assert.equal((rooming.rooms as unknown[]).length, 2);

      // PNR no item auto-promove para confirmada
      const items = booking.items as Record<string, unknown>[];
      const updatedBooking = app.bookings.updateItemPnr(ctx, Number(booking.id), Number(items[0]?.id), {
        pnr_code: 'AF9988',
        ticket_number: '057-1234567890',
        status: BookingItemStatuses.EMITIDO,
      });
      assert.equal(updatedBooking.status, BookingStatuses.CONFIRMADA);

      // Readiness detecta passaporte vencendo < 6 meses após retorno + warning de falta de seguro
      const readinessFail = app.bookings.checkPreDepartureReadiness(Number(booking.id), '2027-03-01');
      assert.equal(readinessFail.ready, false);
      assert.ok((readinessFail.blockers as string[]).some((b) => b.includes('Carlos Souza')));
      assert.ok((readinessFail.warnings as string[]).some((w) => w.includes('seguro')));

      // Atualiza passaporte de Carlos -> passa
      app.crm.addTravelDocument(ctx, Number(t1.id), {
        doc_type: DocumentTypes.PASSAPORTE,
        doc_number: 'P-CARLOS-NEW',
        expiry_date: '2032-01-01',
      });
      const readinessOk = app.bookings.checkPreDepartureReadiness(Number(booking.id), '2027-03-01');
      assert.equal(readinessOk.ready, true);

      const voucher = app.bookings.generateVoucher(ctx, Number(booking.id));
      assert.ok(String(voucher.voucher_number).startsWith('VCH-'));
      assert.equal((voucher.services as unknown[]).length, 1);
    } finally {
      app.close();
    }
  });
});
