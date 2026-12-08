import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import type { HashRouter } from '../web/src/router.ts';

test('um voucher atrasado não sobrescreve a aba de conformidade', { timeout: 3000 }, async (t) => {
  const viewUrl = new URL('../public/dist/views/bookings.js', import.meta.url);
  const { renderBookingDetailPage } = await import(viewUrl.href) as typeof import('../web/src/views/bookings.ts');
  const storage = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: { getItem: () => null } });
  t.after(() => {
    if (storage) Object.defineProperty(globalThis, 'localStorage', storage);
    else Reflect.deleteProperty(globalThis, 'localStorage');
  });

  const booking = {
    id: 17, code: 'R-17', status: 'confirmada', destination: 'Recife', country: 'BR',
    travelers: [], items: [], itinerary: [],
  };
  const rooming = { rooms: [], unassigned_travelers: [] };
  const data = new Map<string, unknown>([
    ['/api/bookings/17', booking],
    ['/api/bookings/17/rooms', rooming],
    ['/api/bookings/17/readiness', {
      ready: false, blockers: ['Conferir bagagem'], warnings: [], traveler_checks: [],
    }],
    ['/api/travelers', []],
  ]);
  const voucherRequested = Promise.withResolvers<void>();
  const voucherResponse = Promise.withResolvers<Response>();
  const requests: string[] = [];
  t.mock.method(globalThis, 'fetch', async (route: string) => {
    requests.push(route);
    if (route === '/api/bookings/17/voucher') {
      voucherRequested.resolve();
      return voucherResponse.promise;
    }
    assert.ok(data.has(route), route);
    return Response.json({ ok: true, data: data.get(route) });
  });

  const tabClicks = new Map<string, () => void>();
  const readinessRendered = Promise.withResolvers<void>();
  let html = '';
  const container = {
    set innerHTML(value: string) {
      html = value;
      if (html.includes('Conferir bagagem')) readinessRendered.resolve();
    },
    querySelector: () => null,
    querySelectorAll: (selector: string) => selector === '[data-bk-tab]' ? ['voucher', 'readiness'].map((tab) => ({
      dataset: { bkTab: tab },
      addEventListener: (_: string, callback: () => void) => tabClicks.set(tab, callback),
    })) : [],
  };
  await renderBookingDetailPage(container as unknown as HTMLElement, 17, {} as HashRouter);
  requests.length = 0;
  tabClicks.get('voucher')!();
  await voucherRequested.promise;
  assert.deepEqual(requests.splice(0).sort(), [
    '/api/bookings/17', '/api/bookings/17/readiness', '/api/bookings/17/voucher',
  ]);
  tabClicks.get('readiness')!();
  await readinessRendered.promise;
  assert.deepEqual(requests.sort(), ['/api/bookings/17', '/api/bookings/17/readiness']);
  voucherResponse.resolve(Response.json({ ok: true, data: {
    voucher_number: 'VOUCHER-17',
    agency: { brand: 'Agência Exemplo' },
    booking,
    customer: { name: 'Cliente Teste', phone: '' },
    rooming,
    itinerary: [],
    services: [],
  } }));
  await setImmediate();
  assert.match(html, /tab-btn active" data-bk-tab="readiness"/);
  assert.doesNotMatch(html, /VOUCHER-17/);
  assert.match(html, /Conferir bagagem/);
});
