import type { VoyageApp } from '../app.ts';
import { RawHttpResponse } from '../http_transport.ts';
import { assertRole } from '../security.ts';
import { Roles } from '../types.ts';
import { parseIntParam, requireCtx, type AddRoute } from './shared.ts';

export function registerCrmRoutes(app: VoyageApp, add: AddRoute): void {
  add('POST', '/api/customers', (req) =>
    app.crm.createCustomer(requireCtx(req), req.body as never),
  );
  add('GET', '/api/customers', (req) => {
    requireCtx(req);
    return app.crm.searchCustomers({
      q: req.query.get('q') ?? undefined,
      type: req.query.get('type') ?? undefined,
      vip_tier: req.query.get('vip_tier') ?? undefined,
      page: req.query.get('page') ? Number(req.query.get('page')) : undefined,
      limit: req.query.get('limit') ? Number(req.query.get('limit')) : undefined,
    });
  });
  add('GET', '/api/customers/:id', (req, p) => {
    requireCtx(req);
    return app.crm.getCustomerById(parseIntParam(p.id, 'id'));
  });
  add('PUT', '/api/customers/:id', (req, p) =>
    app.crm.updateCustomer(requireCtx(req), parseIntParam(p.id, 'id'), req.body as never),
  );
  add('GET', '/api/customers/:id/overview', (req, p) => {
    requireCtx(req);
    return app.crm.getCustomerOverview(parseIntParam(p.id, 'id'));
  });
  add('GET', '/api/customers/:id/lgpd-export', (req, p) => {
    const id = parseIntParam(p.id, 'id');
    const data = app.crm.exportCustomerData(requireCtx(req), id);
    return new RawHttpResponse(JSON.stringify(data, null, 2), 'application/json; charset=utf-8', 200, {
      'Content-Disposition': `attachment; filename="titular-${id}-lgpd.json"`,
    });
  });
  add('POST', '/api/customers/:id/lgpd-anonymize', (req, p) =>
    app.crm.anonymizeCustomer(requireCtx(req), parseIntParam(p.id, 'id'), req.body),
  );
  add('POST', '/api/customers/:id/interactions', (req, p) =>
    app.crm.createInteraction(requireCtx(req), parseIntParam(p.id, 'id'), req.body as never),
  );
  add('GET', '/api/customers/:id/interactions', (req, p) => {
    requireCtx(req);
    return app.crm.listInteractions(parseIntParam(p.id, 'id'));
  });
  add('PATCH', '/api/interactions/:id/complete', (req, p) =>
    app.crm.completeInteraction(requireCtx(req), parseIntParam(p.id, 'id')),
  );

  add('POST', '/api/travelers', (req) =>
    app.crm.createTraveler(requireCtx(req), req.body as never),
  );
  add('GET', '/api/travelers', (req) => {
    requireCtx(req);
    const cid = req.query.get('customer_id');
    return app.crm.listTravelers(cid ? parseIntParam(cid, 'customer_id') : undefined);
  });
  add('PUT', '/api/travelers/:id', (req, p) =>
    app.crm.updateTraveler(requireCtx(req), parseIntParam(p.id, 'id'), req.body as never),
  );
  add('POST', '/api/travelers/:id/documents', (req, p) =>
    app.crm.addTravelDocument(requireCtx(req), parseIntParam(p.id, 'id'), req.body as never),
  );
  add('GET', '/api/travelers/:id/documents', (req, p) => {
    const ctx = requireCtx(req);
    const unmask = req.query.get('unmask') === 'true';
    if (unmask) {
      assertRole(ctx.user, [Roles.ADMIN, Roles.GERENTE, Roles.CONSULTOR, Roles.OPERACIONAL]);
    }
    return app.crm.listTravelDocuments(parseIntParam(p.id, 'id'), unmask);
  });
  add('GET', '/api/travelers/:id/documents/:docId', (req, p) =>
    app.crm.getTravelDocumentById(
      requireCtx(req),
      parseIntParam(p.id, 'id'),
      parseIntParam(p.docId, 'docId'),
    ),
  );
  add('PATCH', '/api/travelers/:id/documents/:docId/verify', (req, p) =>
    app.crm.verifyTravelDocument(
      requireCtx(req),
      parseIntParam(p.id, 'id'),
      parseIntParam(p.docId, 'docId'),
      req.body.verified === undefined ? true : Boolean(req.body.verified),
    ),
  );
  add('POST', '/api/travelers/:id/loyalty', (req, p) =>
    app.crm.addTravelerLoyalty(requireCtx(req), parseIntParam(p.id, 'id'), req.body as never),
  );
  add('GET', '/api/travelers/:id/loyalty', (req, p) => {
    const ctx = requireCtx(req);
    const unmask = req.query.get('unmask') === 'true';
    if (unmask) {
      assertRole(ctx.user, [Roles.ADMIN, Roles.GERENTE, Roles.CONSULTOR, Roles.OPERACIONAL]);
    }
    return app.crm.listTravelerLoyalty(parseIntParam(p.id, 'id'), unmask);
  });
  add('DELETE', '/api/travelers/:id/loyalty/:loyaltyId', (req, p) =>
    app.crm.deleteTravelerLoyalty(
      requireCtx(req),
      parseIntParam(p.id, 'id'),
      parseIntParam(p.loyaltyId, 'loyaltyId'),
    ),
  );
}
