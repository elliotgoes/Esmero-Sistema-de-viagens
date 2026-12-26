import type { AgencyApp } from '../app.ts';
import { assertRole } from '../security.ts';
import { Roles, type IncidentStatus } from '../types.ts';
import { parseIntParam, requireCtx, type AddRoute } from './shared.ts';

const MANAGEMENT_ROLES = [Roles.ADMIN, Roles.GERENTE] as const;

export function registerOperationsRoutes(app: AgencyApp, add: AddRoute): void {
  add('POST', '/api/operations/alerts/scan', (req) =>
    app.operations.scanOperationalAlerts(
      requireCtx(req),
      typeof req.body.as_of_date === 'string' ? req.body.as_of_date : undefined,
    ),
  );
  add('GET', '/api/operations/alerts', (req) => {
    requireCtx(req);
    return app.operations.listAlerts(req.query.get('status') ?? undefined);
  });
  add('PATCH', '/api/operations/alerts/:id/resolve', (req, p) =>
    app.operations.resolveAlert(
      requireCtx(req),
      parseIntParam(p.id, 'id'),
      (req.body.status as 'resolvido' | 'ignorado') ?? 'resolvido',
    ),
  );
  add('POST', '/api/bookings/:id/incidents', (req, p) =>
    app.operations.createIncident(requireCtx(req), parseIntParam(p.id, 'id'), req.body as never),
  );
  add('GET', '/api/incidents', (req) => {
    requireCtx(req);
    return app.operations.listIncidents(req.query.get('status') ?? undefined);
  });
  add('PATCH', '/api/incidents/:id', (req, p) =>
    app.operations.updateIncident(
      requireCtx(req),
      parseIntParam(p.id, 'id'),
      req.body as {
        status?: IncidentStatus;
        resolution_notes?: string;
        compensation_cents?: number;
      },
    ),
  );
  add('POST', '/api/bookings/:id/nps', (req, p) =>
    app.operations.submitNps(requireCtx(req), parseIntParam(p.id, 'id'), req.body as never),
  );
  add('GET', '/api/reports/nps', (req) => {
    requireCtx(req);
    return app.operations.getNpsReport();
  });
  add('GET', '/api/reports/kpis', (req) => {
    requireCtx(req);
    return app.operations.getExecutiveKpis();
  });
  add('GET', '/api/search', (req) =>
    app.operations.globalSearch(requireCtx(req), req.query.get('q') ?? ''),
  );
  add('GET', '/api/operations/calendar', (req) =>
    app.operations.getOperationalCalendar(
      requireCtx(req),
      req.query.get('from') ?? undefined,
      req.query.get('to') ?? undefined,
    ),
  );
  add('GET', '/api/settings/agency', (req) => {
    assertRole(requireCtx(req).user, MANAGEMENT_ROLES);
    return app.operations.getAgencySettings(true);
  });
  add('PUT', '/api/settings/agency', (req) =>
    app.operations.updateAgencySettings(requireCtx(req), req.body as never),
  );
  add('GET', '/api/webhooks', (req) => app.webhooks.listWebhooks(requireCtx(req)));
  add('POST', '/api/webhooks/process-retries', (req) => app.webhooks.processRetries(requireCtx(req)));
  add('POST', '/api/webhooks', (req) => app.webhooks.createWebhook(requireCtx(req), req.body as never));
  add('PATCH', '/api/webhooks/:id', (req, p) =>
    app.webhooks.updateWebhook(requireCtx(req), parseIntParam(p.id, 'id'), req.body as never),
  );
  add('DELETE', '/api/webhooks/:id', (req, p) =>
    app.webhooks.deleteWebhook(requireCtx(req), parseIntParam(p.id, 'id')),
  );
  add('GET', '/api/webhooks/:id/deliveries', (req, p) =>
    app.webhooks.listDeliveries(requireCtx(req), parseIntParam(p.id, 'id')),
  );
  add('POST', '/api/webhooks/:id/test', (req, p) =>
    app.webhooks.testWebhook(requireCtx(req), parseIntParam(p.id, 'id')),
  );
}
