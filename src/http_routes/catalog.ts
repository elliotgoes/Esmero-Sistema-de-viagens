import type { AgencyApp } from '../app.ts';
import { parseIntParam, requireCtx, type AddRoute } from './shared.ts';

export function registerCatalogRoutes(app: AgencyApp, add: AddRoute): void {
  add('POST', '/api/suppliers', (req) =>
    app.catalog.createSupplier(requireCtx(req), req.body as never),
  );
  add('GET', '/api/suppliers', (req) => {
    requireCtx(req);
    return app.catalog.listSuppliers(req.query.get('active_only') === 'true');
  });
  add('PATCH', '/api/suppliers/:id', (req, p) =>
    app.catalog.updateSupplier(requireCtx(req), parseIntParam(p.id, 'id'), req.body as never),
  );

  add('POST', '/api/fx-rates', (req) =>
    app.catalog.setFxRate(requireCtx(req), req.body as never),
  );
  add('GET', '/api/fx-rates', (req) => {
    requireCtx(req);
    return app.catalog.listFxRates();
  });
  add('POST', '/api/fx-rates/convert', (req) => {
    requireCtx(req);
    return app.catalog.convertToBrl(
      String(req.body.currency_code ?? ''),
      Number(req.body.amount_orig_cents),
    );
  });

  add('POST', '/api/catalog/products', (req) =>
    app.catalog.createProduct(requireCtx(req), req.body as never),
  );
  add('GET', '/api/catalog/products', (req) => {
    requireCtx(req);
    return app.catalog.listProducts({
      service_type: req.query.get('service_type') ?? undefined,
      destination: req.query.get('destination') ?? undefined,
    });
  });

  add('POST', '/api/packages', (req) =>
    app.catalog.createPackageTemplate(requireCtx(req), req.body as never),
  );
  add('GET', '/api/packages', (req) => {
    requireCtx(req);
    return app.catalog.listPackages();
  });
  add('GET', '/api/package-orders', (req) => {
    const filter = req.query.get('package_id');
    return app.packageOrders.list(requireCtx(req), {
      status: req.query.get('status') ?? undefined,
      packageId: filter === null ? undefined : parseIntParam(filter, 'package_id'),
    });
  });
  add('PATCH', '/api/package-orders/:id/status', (req, p) =>
    app.packageOrders.updateStatus(requireCtx(req), parseIntParam(p.id, 'id'), req.body.status),
  );
  add('POST', '/api/package-orders/:id/convert', (req, p) =>
    app.packageOrders.convert(requireCtx(req), parseIntParam(p.id, 'id')),
  );
  add('PATCH', '/api/packages/:id', (req, p) =>
    app.catalog.updatePackageTemplate(requireCtx(req), parseIntParam(p.id, 'id'), req.body as never),
  );
  add('POST', '/api/promo-codes', (req) =>
    app.catalog.createPromoCode(requireCtx(req), req.body as never),
  );
  add('GET', '/api/promo-codes', (req) => {
    requireCtx(req);
    return app.catalog.listPromoCodes(req.query.get('active_only') === 'true');
  });
  add('POST', '/api/packages/:id/waitlist', (req, p) =>
    app.operations.addToPackageWaitlist(
      requireCtx(req),
      parseIntParam(p.id, 'id'),
      req.body as never,
    ),
  );
  add('GET', '/api/packages/:id/waitlist', (req, p) => {
    requireCtx(req);
    return app.operations.listWaitlist(parseIntParam(p.id, 'id'));
  });
  add('POST', '/api/packages/:id/waitlist/promote', (req, p) =>
    app.operations.promoteNextWaitlist(requireCtx(req), parseIntParam(p.id, 'id')),
  );

  add('POST', '/api/corporate/policies', (req) =>
    app.operations.upsertCorporatePolicy(requireCtx(req), req.body as never),
  );
  add('GET', '/api/corporate/policies', (req) => {
    requireCtx(req);
    const cid = req.query.get('customer_id');
    return app.operations.listCorporatePolicies(cid ? parseIntParam(cid, 'customer_id') : undefined);
  });
}
