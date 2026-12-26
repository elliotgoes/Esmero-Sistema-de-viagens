import { apiRequest } from '../api.js';
import type { HashRouter } from '../router.js';
import { escapeHtml, formatDate, statusBadge } from '../ui.js';

interface CalendarEventRow {
  date: string;
  event_type: string;
  entity_type: string;
  entity_id: number;
  code: string | null;
  title: string;
  subtitle: string;
  status: string;
}

interface CalendarResponse {
  from: string;
  to: string;
  count: number;
  events: CalendarEventRow[];
}

const EVENT_LABELS: Record<string, string> = {
  embarque: 'Embarque',
  retorno: 'Retorno',
  deadline_pnr: 'Deadline PNR',
  recebivel: 'Recebível',
  pagavel: 'Repasse',
  expiracao_cotacao: 'Validade Cotação',
  followup_crm: 'Follow-up CRM',
};

function addDaysLocal(iso: string, days: number): string {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

export async function renderCalendarPage(
  container: HTMLElement,
  router: HashRouter,
): Promise<void> {
  const today = new Date().toISOString().slice(0, 10);
  let fromDate = today;
  let toDate = addDaysLocal(today, 30);
  let activeType = '';

  const draw = async (): Promise<void> => {
    const res = await apiRequest<CalendarResponse>(
      'GET',
      `/api/operations/calendar?from=${encodeURIComponent(fromDate)}&to=${encodeURIComponent(toDate)}`,
    );

    const filtered = activeType
      ? res.events.filter((e) => e.event_type === activeType)
      : res.events;

    container.innerHTML = `
      <div class="card">
        <div class="card-header">
          <h2 class="card-title">Agenda Operacional & Financeira (${filtered.length})</h2>
          <div class="btn-group">
            <button type="button" class="btn btn-sm" id="cal-7d">Próx. 7 dias</button>
            <button type="button" class="btn btn-sm" id="cal-30d">Próx. 30 dias</button>
            <button type="button" class="btn btn-sm" id="cal-month">Mês Atual</button>
          </div>
        </div>
        <div class="toolbar">
          <div class="toolbar-filters">
            <label style="font-size:12px;font-weight:600">De</label>
            <input id="cal-from" class="input" type="date" style="width:150px" value="${escapeHtml(fromDate)}" />
            <label style="font-size:12px;font-weight:600">Até</label>
            <input id="cal-to" class="input" type="date" style="width:150px" value="${escapeHtml(toDate)}" />
            <button id="cal-apply" class="btn btn-primary">Aplicar</button>
          </div>
          <div class="btn-group">
            <button type="button" class="btn btn-sm ${activeType === '' ? 'btn-primary' : ''}" data-ev-type="">Todos (${res.events.length})</button>
            ${Object.entries(EVENT_LABELS)
              .map(([key, label]) => {
                const cnt = res.events.filter((e) => e.event_type === key).length;
                return `<button type="button" class="btn btn-sm ${activeType === key ? 'btn-primary' : ''}" data-ev-type="${key}">${label} (${cnt})</button>`;
              })
              .join('')}
          </div>
        </div>
        <div class="table-wrap">
          <table class="data-table">
            <thead>
              <tr>
                <th>Data</th>
                <th>Tipo</th>
                <th>Evento</th>
                <th>Detalhe</th>
                <th>Status</th>
                <th>Ação</th>
              </tr>
            </thead>
            <tbody>
              ${
                filtered.length === 0
                  ? '<tr><td colspan="6" class="empty-state">Nenhum compromisso ou vencimento neste período. <a class="btn btn-primary btn-sm" href="#/bookings">Ver reservas</a></td></tr>'
                  : filtered
                      .map(
                        (e) => `<tr>
                          <td class="mono"><strong>${formatDate(e.date)}</strong></td>
                          <td><span class="badge badge-info">${escapeHtml(EVENT_LABELS[e.event_type] ?? e.event_type)}</span></td>
                          <td><strong>${escapeHtml(e.title)}</strong></td>
                          <td class="muted">${escapeHtml(e.subtitle)}</td>
                          <td>${statusBadge(e.status)}</td>
                          <td>
                            <button type="button" class="btn btn-sm" data-open-ent="${e.entity_type}:${e.entity_id}">
                              Abrir
                            </button>
                          </td>
                        </tr>`,
                      )
                      .join('')
              }
            </tbody>
          </table>
        </div>
      </div>
    `;

    container.querySelector('#cal-7d')?.addEventListener('click', () => {
      fromDate = today;
      toDate = addDaysLocal(today, 7);
      void draw();
    });
    container.querySelector('#cal-30d')?.addEventListener('click', () => {
      fromDate = today;
      toDate = addDaysLocal(today, 30);
      void draw();
    });
    container.querySelector('#cal-month')?.addEventListener('click', () => {
      const now = new Date();
      const y = now.getUTCFullYear();
      const m = now.getUTCMonth();
      fromDate = new Date(Date.UTC(y, m, 1)).toISOString().slice(0, 10);
      toDate = new Date(Date.UTC(y, m + 1, 0)).toISOString().slice(0, 10);
      void draw();
    });
    container.querySelector('#cal-apply')?.addEventListener('click', () => {
      fromDate = (container.querySelector('#cal-from') as HTMLInputElement).value || fromDate;
      toDate = (container.querySelector('#cal-to') as HTMLInputElement).value || toDate;
      void draw();
    });
    container.querySelectorAll('[data-ev-type]').forEach((btn) => {
      btn.addEventListener('click', () => {
        activeType = (btn as HTMLElement).dataset.evType ?? '';
        void draw();
      });
    });
    container.querySelectorAll('[data-open-ent]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const raw = (btn as HTMLElement).dataset.openEnt ?? '';
        const [entType, entId] = raw.split(':');
        if (entType === 'quote') router.navigate(`/quotes/${entId}`);
        else if (entType === 'booking') router.navigate(`/bookings/${entId}`);
        else if (entType === 'customer') router.navigate(`/crm?customer_id=${entId}`);
      });
    });
  };

  await draw();
}
