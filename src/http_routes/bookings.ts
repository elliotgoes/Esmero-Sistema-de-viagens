import type { AgencyApp } from '../app.ts';
import { AuthError } from '../errors.ts';
import { RawHttpResponse } from '../http_transport.ts';
import { resolveShareLink } from '../share_links.ts';
import type { BookingItemStatus, BookingStatus, RoomType } from '../types.ts';
import { createWindowRateLimiter, parseIntParam, publicPackageTerms, requireCtx, type AddRoute } from './shared.ts';

export function registerBookingRoutes(app: AgencyApp, add: AddRoute): void {
  const trackLimiter = createWindowRateLimiter(10, 15 * 60 * 1000, 'Muitas tentativas de rastreio falhas');

  add('POST', '/api/bookings', (req) =>
    app.bookings.createStandaloneBooking(requireCtx(req), req.body as never),
  );
  add('GET', '/api/bookings', (req) => {
    requireCtx(req);
    const cid = req.query.get('customer_id');
    return app.bookings.listBookings({
      status: req.query.get('status') ?? undefined,
      customer_id: cid ? parseIntParam(cid, 'customer_id') : undefined,
      destination: req.query.get('destination') ?? undefined,
    });
  });
  add('GET', '/api/bookings/:id', (req, p) => {
    requireCtx(req);
    return app.bookings.getBookingById(parseIntParam(p.id, 'id'));
  });
  add('PATCH', '/api/bookings/:id/status', (req, p) =>
    app.bookings.updateBookingStatus(
      requireCtx(req),
      parseIntParam(p.id, 'id'),
      String(req.body.status ?? '') as BookingStatus,
      typeof req.body.override_reason === 'string' ? req.body.override_reason : undefined,
    ),
  );
  add('POST', '/api/bookings/:id/travelers', (req, p) =>
    app.bookings.assignTraveler(requireCtx(req), parseIntParam(p.id, 'id'), {
      traveler_id: Number(req.body.traveler_id),
      room_label: typeof req.body.room_label === 'string' ? req.body.room_label : undefined,
      room_type: typeof req.body.room_type === 'string' ? (req.body.room_type as RoomType) : undefined,
      special_notes:
        typeof req.body.special_notes === 'string' ? req.body.special_notes : undefined,
    }),
  );
  add('PATCH', '/api/bookings/:id/travelers/:travelerId', (req, p) =>
    app.bookings.updateTravelerRoom(
      requireCtx(req),
      parseIntParam(p.id, 'id'),
      parseIntParam(p.travelerId, 'travelerId'),
      req.body as { room_label?: string | null; room_type?: RoomType | null; special_notes?: string | null },
    ),
  );
  add('DELETE', '/api/bookings/:id/travelers/:travelerId', (req, p) =>
    app.bookings.removeTraveler(
      requireCtx(req),
      parseIntParam(p.id, 'id'),
      parseIntParam(p.travelerId, 'travelerId'),
    ),
  );
  add('GET', '/api/bookings/:id/rooms', (req, p) => {
    requireCtx(req);
    return app.bookings.getRoomingList(parseIntParam(p.id, 'id'));
  });
  add('GET', '/api/bookings/:id/rooms.csv', (req, p) => {
    requireCtx(req);
    const rooming = app.bookings.exportRoomingCsv(parseIntParam(p.id, 'id'));
    return new RawHttpResponse(rooming.csv, 'text/csv; charset=utf-8', 200, {
      'Content-Disposition': `attachment; filename="${rooming.filename}"`,
    });
  });
  add('PATCH', '/api/bookings/:id/items/:itemId/pnr', (req, p) =>
    app.bookings.updateItemPnr(
      requireCtx(req),
      parseIntParam(p.id, 'id'),
      parseIntParam(p.itemId, 'itemId'),
      req.body as {
        pnr_code?: string;
        ticket_number?: string;
        status?: BookingItemStatus;
        supplier_deadline?: string;
        notes?: string;
      },
    ),
  );
  add('GET', '/api/bookings/:id/readiness', (req, p) => {
    requireCtx(req);
    return app.bookings.checkPreDepartureReadiness(
      parseIntParam(p.id, 'id'),
      req.query.get('as_of_date') ?? undefined,
    );
  });
  add('GET', '/api/bookings/:id/voucher', (req, p) =>
    app.bookings.generateVoucher(requireCtx(req), parseIntParam(p.id, 'id')),
  );
  add('POST', '/api/bookings/:id/share-link', (req, p) =>
    app.bookings.createShareLink(
      requireCtx(req),
      parseIntParam(p.id, 'id'),
      typeof req.body.expires_in_days === 'number' ? req.body.expires_in_days : undefined,
      Boolean(req.body.force_new),
    ),
  );
  add(
    'GET',
    '/api/public/vouchers/:token',
    (_req, p) => {
      const token = String(p.token ?? '');
      const voucher = app.bookings.getPublicVoucherByToken(token);
      const bookingId = resolveShareLink(app.db, token, 'booking').entity_id;
      const booking = app.db.prepare('SELECT package_id FROM bookings WHERE id = ?').get(bookingId);
      return { ...voucher, ...publicPackageTerms(app, booking?.package_id), pix: app.finance.getPublicBookingPix(bookingId) };
    },
    true,
  );
  add(
    'GET',
    '/api/public/vouchers/:token/calendar.ics',
    (_req, p) => {
      const cal = app.bookings.exportPublicVoucherIcal(String(p.token ?? ''));
      return new RawHttpResponse(cal.ics, 'text/calendar; charset=utf-8', 200, {
        'Content-Disposition': `attachment; filename="${cal.filename}"`,
      });
    },
    true,
  );
  add('GET', '/api/bookings/:id/calendar.ics', (req, p) => {
    const cal = app.bookings.exportBookingIcal(requireCtx(req), parseIntParam(p.id, 'id'));
    return new RawHttpResponse(cal.ics, 'text/calendar; charset=utf-8', 200, {
      'Content-Disposition': `attachment; filename="${cal.filename}"`,
    });
  });
  add(
    'POST',
    '/api/public/track-booking',
    (req) => {
      trackLimiter.assertAllowed(req.ip);
      try {
        const res = app.bookings.trackBookingPublic(req.body as never);
        trackLimiter.clear(req.ip);
        return res;
      } catch (err) {
        if (err instanceof AuthError) trackLimiter.recordFailure(req.ip);
        throw err;
      }
    },
    true,
  );
  add('POST', '/api/bookings/:id/insurances', (req, p) =>
    app.bookings.addBookingInsurance(requireCtx(req), parseIntParam(p.id, 'id'), req.body as never),
  );
  add('GET', '/api/bookings/:id/insurances', (req, p) => {
    requireCtx(req);
    return app.bookings.listBookingInsurances(parseIntParam(p.id, 'id'));
  });
  add('PATCH', '/api/bookings/:id/insurances/:insuranceId', (req, p) =>
    app.bookings.updateBookingInsurance(
      requireCtx(req),
      parseIntParam(p.id, 'id'),
      parseIntParam(p.insuranceId, 'insuranceId'),
      req.body as never,
    ),
  );
  add('DELETE', '/api/bookings/:id/insurances/:insuranceId', (req, p) =>
    app.bookings.cancelBookingInsurance(
      requireCtx(req),
      parseIntParam(p.id, 'id'),
      parseIntParam(p.insuranceId, 'insuranceId'),
    ),
  );
  add('POST', '/api/bookings/:id/notes', (req, p) =>
    app.bookings.addBookingNote(requireCtx(req), parseIntParam(p.id, 'id'), req.body as never),
  );
  add('GET', '/api/bookings/:id/notes', (req, p) => {
    requireCtx(req);
    return app.bookings.listBookingNotes(
      parseIntParam(p.id, 'id'),
      req.query.get('visibility') ?? undefined,
    );
  });
}
