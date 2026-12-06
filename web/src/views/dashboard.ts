import { apiDownload, apiRequest } from '../api.js';
import type { HashRouter } from '../router.js';
import { hasAnyRole } from '../state.js';
import { escapeHtml, formatDate, formatMoney, showToast, statusBadge } from '../ui.js';

interface ExecutiveKpis {
  workflow: { customers: number; catalog: number; received: number };
  quotes: {
    total: number;
    converted: number;
    expired: number;
    rejected: number;
    conversion_rate_pct: number;
  };
  bookings: {
    total: number;
    active_or_done: number;
    cancelled: number;
    gross_revenue_cents: number;
    total_cost_cents: number;
    gross_margin_cents: number;
    average_margin_pct: number;
    penalty_revenue_cents: number;
  };
  top_destinations: Array<{
    destination: string;
    bookings_count: number;
    revenue_cents: number;
  }>;
  consultant_ranking: Array<{
    consultant_id: number;
    name: string;
    bookings_count: number;
    revenue_cents: number;
    gross_margin_cents: number;
  }>;
  nps: {
    total_responses: number;
    nps_score: number;
    average_score: number;
  };
}

interface AlertRow {
  id: number;
  booking_id: number | null;
  quote_id: number | null;
  traveler_id: number | null;
  alert_type: string;
  severity: string;
  message: string;
  due_date: string | null;
  status: string;
  created_at: string;
}

function renderSvgBarChart(
  items: Array<{ label: string; valueCents: number; meta: string }>,
  color: string,
): string {
  if (items.length === 0) {
    return '<div class="empty-state">Sem dados suficientes para exibir o gráfico.</div>';
  }
  const maxVal = Math.max(...items.map((i) => i.valueCents), 1);
  const rowHeight = 36;
  const width = 460;
  const barMax = 210;
  const height = items.length * rowHeight + 8;

  const rowsSvg = items
    .map((item, idx) => {
      const y = idx * rowHeight + 8;
      const barW = Math.max(4, Math.round((item.valueCents / maxVal) * barMax));
      return `
        <g transform="translate(0, ${y})">
          <text x="0" y="16" font-size="12" fill="#0f172a" font-weight="600">${escapeHtml(item.label.slice(0, 18))}</text>
          <rect x="145" y="4" width="${barMax}" height="16" rx="4" fill="#f1f5f9"></rect>
          <rect x="145" y="4" width="${barW}" height="16" rx="4" fill="${color}"></rect>
          <text x="364" y="16" font-size="11.5" fill="#475569">${escapeHtml(item.meta)}</text>
        </g>
      `;
    })
    .join('');

  return `<svg viewBox="0 0 ${width} ${height}" style="width:100%;height:auto;display:block">${rowsSvg}</svg>`;
}

export async function renderDashboardPage(
  container: HTMLElement,
  router: HashRouter,
): Promise<void> {
  let alertStatusFilter = 'aberto';
  let alertTypeFilter = '';
  const canAttendOrders = hasAnyRole(['admin', 'gerente', 'consultor']);

  const renderAll = async (): Promise<void> => {
    const [health, kpis, alerts, storefrontOrders] = await Promise.all([
      apiRequest<{ status: string; service: string }>('GET', '/api/health'),
      apiRequest<ExecutiveKpis>('GET', '/api/reports/kpis'),
      apiRequest<AlertRow[]>(
        'GET',
        alertStatusFilter
          ? `/api/operations/alerts?status=${encodeURIComponent(alertStatusFilter)}`
          : '/api/operations/alerts',
      ),
      canAttendOrders ? apiRequest<{ id: number }[]>('GET', '/api/package-orders?status=novo') : Promise.resolve([]),
    ]);

    const filteredAlerts = alertTypeFilter
      ? alerts.filter((a) => a.alert_type === alertTypeFilter)
      : alerts;

    const canScan = hasAnyRole(['admin', 'gerente', 'operacional', 'consultor']);
    const canResolve = hasAnyRole(['admin', 'gerente', 'operacional', 'consultor', 'financeiro']);
    const steps = [
      { title: 'Cadastrar clientes', count: kpis.workflow.customers, path: '/crm', allowed: true },
      { title: 'Preparar catálogo', count: kpis.workflow.catalog, path: '/catalog', allowed: true },
      { title: 'Montar cotações', count: kpis.quotes.total, path: '/quotes', allowed: canScan },
      { title: 'Organizar reservas', count: kpis.bookings.total, path: '/bookings', allowed: true },
      { title: 'Registrar recebimentos', count: kpis.workflow.received, path: '/finance', allowed: hasAnyRole(['admin','gerente','financeiro']) },
    ];
    const suggested = steps.find((step) => !step.count && step.allowed);

    container.innerHTML = `
      ${storefrontOrders.length ? `<section class="card">
        <div class="card-header"><h2 class="card-title">Pedidos da Vitrine</h2>
          <a class="btn btn-primary" href="#/catalog/orders">Ver pedidos</a></div>
        <p>${escapeHtml(storefrontOrders.length)} ${storefrontOrders.length === 1 ? 'pedido novo aguarda' : 'pedidos novos aguardam'} atendimento.</p>
      </section>` : ''}
      <section class="card">
        <h2 class="card-title">Guia rápido da agência</h2>
        <ol class="workflow-steps">${steps.map((step) => `<li><div><strong>${step.title}</strong>
          <span class="muted">${step.count ? 'Pronto · ' + step.count + ' ' + (step.count === 1 ? 'registro' : 'registros') : 'Pendente'}</span></div>
          ${step.allowed ? `<a class="btn btn-sm ${step === suggested ? 'btn-primary' : ''}" href="#${step.path}">Abrir</a>` : ''}</li>`).join('')}</ol>
      </section>
      <div class="kpi-grid">
        <div class="kpi-card">
          <div class="kpi-label">Receita Bruta (Reservas Ativas)</div>
          <div class="kpi-value">${formatMoney(kpis.bookings.gross_revenue_cents)}</div>
          <div class="kpi-sub">${kpis.bookings.active_or_done} ${kpis.bookings.active_or_done === 1 ? 'reserva ativa ou concluída' : 'reservas ativas ou concluídas'} · ${kpis.bookings.cancelled} canceladas</div>
        </div>
        <div class="kpi-card">
          <div class="kpi-label">Margem Bruta Consolidada</div>
          <div class="kpi-value text-success">${formatMoney(kpis.bookings.gross_margin_cents)}</div>
          <div class="kpi-sub">Margem média: ${kpis.bookings.average_margin_pct}%</div>
        </div>
        <div class="kpi-card">
          <div class="kpi-label">Conversão de Cotações</div>
          <div class="kpi-value">${kpis.quotes.conversion_rate_pct}%</div>
          <div class="kpi-sub">${kpis.quotes.converted}/${kpis.quotes.total} convertidas | ${kpis.quotes.expired} expiradas</div>
        </div>
        <div class="kpi-card">
          <div class="kpi-label">NPS & Saúde do Sistema</div>
          <div class="kpi-value">${kpis.nps.total_responses > 0 ? kpis.nps.nps_score : 'N/A'}</div>
          <div class="kpi-sub">${kpis.nps.total_responses} avaliações | API: <span class="badge badge-success">${escapeHtml(health.status)}</span></div>
        </div>
      </div>

      <div class="grid-2">
        <div class="card">
          <div class="card-header">
            <h2 class="card-title">Top Destinos por Receita</h2>
          </div>
          ${renderSvgBarChart(
            kpis.top_destinations.map((d) => ({
              label: d.destination,
              valueCents: d.revenue_cents,
              meta: `${formatMoney(d.revenue_cents)} (${d.bookings_count})`,
            })),
            '#0f4c81',
          )}
        </div>

        <div class="card">
          <div class="card-header">
            <h2 class="card-title">Ranking de Consultores (Receita & Margem)</h2>
          </div>
          ${renderSvgBarChart(
            kpis.consultant_ranking.map((c) => ({
              label: c.name,
              valueCents: c.revenue_cents,
              meta: `${formatMoney(c.revenue_cents)} (${c.bookings_count})`,
            })),
            '#0284c7',
          )}
        </div>
      </div>

      <div class="card">
        <div class="card-header">
          <h2 class="card-title">Central de Alertas Operacionais (${filteredAlerts.length})</h2>
          <div class="btn-group">
            ${canScan ? '<button type="button" class="btn btn-primary" id="btn-scan-alerts">Executar Varredura</button>' : ''}
          </div>
        </div>
        <div class="toolbar">
          <div class="toolbar-filters">
            <select id="al-status" class="input" style="width:150px">
              <option value="aberto" ${alertStatusFilter === 'aberto' ? 'selected' : ''}>Abertos</option>
              <option value="resolvido" ${alertStatusFilter === 'resolvido' ? 'selected' : ''}>Resolvidos</option>
              <option value="ignorado" ${alertStatusFilter === 'ignorado' ? 'selected' : ''}>Ignorados</option>
              <option value="" ${alertStatusFilter === '' ? 'selected' : ''}>Todos</option>
            </select>
            <select id="al-type" class="input" style="width:220px">
              <option value="">Todos os tipos</option>
              ${['PASSAPORTE_VENCENDO', 'PNR_PENDENTE', 'CHECKIN_JANELA', 'INADIMPLENCIA', 'COTACAO_EXPIRANDO']
                .map((t) => `<option value="${t}" ${alertTypeFilter === t ? 'selected' : ''}>${t}</option>`)
                .join('')}
            </select>
          </div>
        </div>
        <div class="table-wrap">
          <table class="data-table">
            <thead>
              <tr>
                <th>Severidade</th>
                <th>Tipo</th>
                <th>Mensagem</th>
                <th>Prazo</th>
                <th>Status</th>
                <th>Ações</th>
              </tr>
            </thead>
            <tbody>
              ${
                filteredAlerts.length === 0
                  ? '<tr><td colspan="6" class="empty-state">Nenhum alerta para os filtros selecionados.</td></tr>'
                  : filteredAlerts
                      .map(
                        (a) => `
                  <tr>
                    <td>${statusBadge(a.severity)}</td>
                    <td class="mono">${escapeHtml(a.alert_type)}</td>
                    <td>${escapeHtml(a.message)}</td>
                    <td class="mono">${formatDate(a.due_date)}</td>
                    <td>${statusBadge(a.status)}</td>
                    <td>
                      <div class="btn-group">
                        ${a.booking_id ? `<button type="button" class="btn btn-sm" data-open-booking="${a.booking_id}">Reserva</button>` : ''}
                        ${a.quote_id ? `<button type="button" class="btn btn-sm" data-open-quote="${a.quote_id}">Cotação</button>` : ''}
                        ${
                          a.status === 'aberto' && canResolve
                            ? `<button type="button" class="btn btn-sm btn-primary" data-resolve-alert="${a.id}" data-res-status="resolvido">Resolver</button>
                               <button type="button" class="btn btn-sm" data-resolve-alert="${a.id}" data-res-status="ignorado">Dispensar</button>`
                            : ''
                        }
                      </div>
                    </td>
                  </tr>`,
                      )
                      .join('')
              }
            </tbody>
          </table>
        </div>
      </div>

      ${hasAnyRole(['admin', 'gerente', 'financeiro']) ? `<div class="card">
        <div class="card-header">
          <h2 class="card-title">Exportação de Relatórios (CSV / JSON)</h2>
        </div>
        <div class="toolbar-filters">
          <select id="exp-type" class="input" style="width:190px">
            <option value="bookings">Reservas (bookings)</option>
            <option value="receivables">Contas a Receber (receivables)</option>
            <option value="payables">Contas a Pagar (payables)</option>
          </select>
          <select id="exp-format" class="input" style="width:130px">
            <option value="csv">CSV</option>
            <option value="json">JSON</option>
          </select>
          <button type="button" class="btn btn-primary" id="btn-export">Baixar Relatório</button>
        </div>
      </div>
      ` : ''}
    `;

    container.querySelector('#al-status')?.addEventListener('change', (ev) => {
      alertStatusFilter = (ev.target as HTMLSelectElement).value;
      void renderAll();
    });
    container.querySelector('#al-type')?.addEventListener('change', (ev) => {
      alertTypeFilter = (ev.target as HTMLSelectElement).value;
      void renderAll();
    });

    container.querySelector('#btn-scan-alerts')?.addEventListener('click', async () => {
      try {
        const res = await apiRequest<{ new_alerts_created: number }>(
          'POST',
          '/api/operations/alerts/scan',
          {},
        );
        showToast(`Varredura concluída: ${res.new_alerts_created} novo(s) alerta(s)`, 'success');
        await renderAll();
      } catch (err) {
        showToast(err instanceof Error ? err.message : 'Erro na varredura', 'error');
      }
    });

    container.querySelectorAll('[data-resolve-alert]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const el = btn as HTMLElement;
        const id = Number(el.dataset.resolveAlert);
        const status = el.dataset.resStatus as 'resolvido' | 'ignorado';
        try {
          await apiRequest('PATCH', `/api/operations/alerts/${id}/resolve`, { status });
          showToast(`Alerta #${id} marcado como ${status}`, 'success');
          await renderAll();
        } catch (err) {
          showToast(err instanceof Error ? err.message : 'Erro ao atualizar alerta', 'error');
        }
      });
    });

    container.querySelectorAll('[data-open-booking]').forEach((btn) => {
      btn.addEventListener('click', () => {
        router.navigate(`/bookings/${(btn as HTMLElement).dataset.openBooking}`);
      });
    });

    container.querySelectorAll('[data-open-quote]').forEach((btn) => {
      btn.addEventListener('click', () => {
        router.navigate(`/quotes/${(btn as HTMLElement).dataset.openQuote}`);
      });
    });

    container.querySelector('#btn-export')?.addEventListener('click', async () => {
      const type = (container.querySelector('#exp-type') as HTMLSelectElement).value;
      const format = (container.querySelector('#exp-format') as HTMLSelectElement).value;
      try {
        await apiDownload(
          `/api/reports/export?type=${encodeURIComponent(type)}&format=${encodeURIComponent(format)}`,
          `voyagecore-${type}.${format}`,
        );
        showToast(`Exportação ${type}.${format} concluída`, 'success');
      } catch (err) {
        showToast(err instanceof Error ? err.message : 'Erro ao exportar', 'error');
      }
    });
  };

  await renderAll();
}
