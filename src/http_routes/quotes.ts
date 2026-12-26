import type { AgencyApp } from '../app.ts';
import { resolveShareLink, revokeShareLink } from '../share_links.ts';
import { parseIntParam, publicPackageTerms, requireCtx, type AddRoute } from './shared.ts';

export function registerQuoteRoutes(app: AgencyApp, add: AddRoute): void {
  add('POST', '/api/quotes', (req) =>
    app.quotes.createQuote(requireCtx(req), req.body as never),
  );
  add('GET', '/api/quotes', (req) => {
    requireCtx(req);
    const cid = req.query.get('customer_id');
    return app.quotes.listQuotes({
      status: req.query.get('status') ?? undefined,
      customer_id: cid ? parseIntParam(cid, 'customer_id') : undefined,
    });
  });
  add('POST', '/api/quotes/expire-overdue', (req) =>
    app.quotes.expireOverdueQuotes(
      requireCtx(req),
      typeof req.body.as_of_date === 'string' ? req.body.as_of_date : undefined,
    ),
  );
  add('GET', '/api/quotes/:id', (req, p) => {
    requireCtx(req);
    return app.quotes.getQuoteById(parseIntParam(p.id, 'id'));
  });
  add('POST', '/api/quotes/:id/suppliers', (req, p) =>
    app.quotes.createQuoteSupplier(requireCtx(req), parseIntParam(p.id, 'id'), req.body as never),
  );
  add('POST', '/api/quotes/:id/items', (req, p) =>
    app.quotes.addQuoteItem(requireCtx(req), parseIntParam(p.id, 'id'), req.body as never),
  );
  add('DELETE', '/api/quotes/:id/items/:itemId', (req, p) =>
    app.quotes.removeQuoteItem(
      requireCtx(req),
      parseIntParam(p.id, 'id'),
      parseIntParam(p.itemId, 'itemId'),
    ),
  );
  add('POST', '/api/quotes/:id/itinerary', (req, p) =>
    app.quotes.setItineraryDays(
      requireCtx(req),
      parseIntParam(p.id, 'id'),
      (req.body.days as never) ?? [],
    ),
  );
  add('POST', '/api/quotes/:id/submit', (req, p) =>
    app.quotes.submitQuote(
      requireCtx(req),
      parseIntParam(p.id, 'id'),
      typeof req.body.extra_discount_cents === 'number'
        ? req.body.extra_discount_cents
        : undefined,
    ),
  );
  add('POST', '/api/quotes/:id/approve-discount', (req, p) =>
    app.quotes.approveQuoteDiscount(requireCtx(req), parseIntParam(p.id, 'id')),
  );
  add('POST', '/api/quotes/:id/approve', (req, p) =>
    app.quotes.approveQuoteByClient(requireCtx(req), parseIntParam(p.id, 'id')),
  );
  add('POST', '/api/quotes/:id/reject', (req, p) =>
    app.quotes.rejectQuote(
      requireCtx(req),
      parseIntParam(p.id, 'id'),
      String(req.body.reason ?? ''),
    ),
  );
  add('POST', '/api/quotes/:id/revise', (req, p) =>
    app.quotes.reviseQuote(requireCtx(req), parseIntParam(p.id, 'id')),
  );
  add('POST', '/api/quotes/:id/duplicate', (req, p) =>
    app.quotes.duplicateQuote(requireCtx(req), parseIntParam(p.id, 'id'), req.body as never),
  );
  add('POST', '/api/quotes/:id/apply-promo', (req, p) =>
    app.quotes.applyPromoCode(
      requireCtx(req),
      parseIntParam(p.id, 'id'),
      String(req.body.code ?? ''),
    ),
  );
  add('POST', '/api/quotes/:id/convert', (req, p) =>
    app.quotes.convertToBooking(requireCtx(req), parseIntParam(p.id, 'id'), {
      as_of_date: typeof req.body.as_of_date === 'string' ? req.body.as_of_date : undefined,
      override_corporate_policy: Boolean(req.body.override_corporate_policy),
    }),
  );
  add('POST', '/api/quotes/:id/share-link', (req, p) =>
    app.quotes.createShareLink(
      requireCtx(req),
      parseIntParam(p.id, 'id'),
      typeof req.body.expires_in_days === 'number' ? req.body.expires_in_days : undefined,
      Boolean(req.body.force_new),
    ),
  );
  add('DELETE', '/api/share-links/:token', (req, p) =>
    revokeShareLink(app.db, requireCtx(req), String(p.token ?? '')),
  );
  add(
    'GET',
    '/api/public/proposals/:token',
    (_req, p) => {
      const token = String(p.token ?? '');
      const proposal = app.quotes.getPublicProposalByToken(token);
      const quoteId = resolveShareLink(app.db, token, 'quote').entity_id;
      const booking = app.db.prepare('SELECT id FROM bookings WHERE quote_id = ?').get(quoteId);
      const quote = app.db.prepare('SELECT package_id FROM quotes WHERE id = ?').get(quoteId);
      return { ...proposal, ...publicPackageTerms(app, quote?.package_id),
        pix: booking ? app.finance.getPublicBookingPix(Number(booking.id)) : null };
    },
    true,
  );
  add(
    'POST',
    '/api/public/proposals/:token/respond',
    (req, p) => app.quotes.respondPublicProposal(String(p.token ?? ''), req.body as never),
    true,
  );
}
