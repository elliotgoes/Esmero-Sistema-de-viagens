import { apiRequest } from '../api.js';
import type { HashRouter } from '../router.js';
import { hasAnyRole } from '../state.js';
import {
  closeOverlay,
  escapeHtml,
  formatDateTime,
  formatMoney,
  openModal,
  parseMoneyToCents,
  showToast,
  statusBadge,
} from '../ui.js';

interface CorporatePolicyRow {
  id: number;
  customer_id: number;
  cost_center_code: string;
  cost_center_name: string;
  max_total_booking_cents: number;
  max_flight_cents: number | null;
  max_daily_hotel_cents: number | null;
  requires_manager_approval: number;
}

interface IncidentRow {
  id: number;
  booking_id: number;
  category: string;
  severity: string;
  description: string;
  resolution_notes: string | null;
  compensation_cents: number;
  status: string;
  created_at: string;
}

interface NpsReport {
  total_responses: number;
  promoters: number;
  passives: number;
  detractors: number;
  nps_score: number;
  average_score: number;
  responses: Array<{
    booking_id: number;
    booking_code: string;
    destination: string;
    score: number;
    comment: string | null;
    created_at: string;
  }>;
}

export async function renderOperationsPage(
  container: HTMLElement,
  router: HashRouter,
): Promise<void> {
  let tab: 'corporate' | 'incidents' | 'nps' = 'corporate';
  const canCorp = hasAnyRole(['admin', 'gerente', 'financeiro']);
  const canResolveInc = hasAnyRole(['admin', 'gerente', 'operacional']);

  const draw = async (): Promise<void> => {
    const tabsHtml = `
      <div class="tabs">
        <button class="tab-btn ${tab === 'corporate' ? 'active' : ''}" data-op-tab="corporate">Políticas Corporativas (B2B)</button>
        <button class="tab-btn ${tab === 'incidents' ? 'active' : ''}" data-op-tab="incidents">Ocorrências & Pós-Venda</button>
        <button class="tab-btn ${tab === 'nps' ? 'active' : ''}" data-op-tab="nps">Qualidade & NPS</button>
      </div>
    `;

    if (tab === 'corporate') {
      const [policies, pjCustomers] = await Promise.all([
        apiRequest<CorporatePolicyRow[]>('GET', '/api/corporate/policies'),
        apiRequest<{ items: Array<{ id: number; name: string }> }>('GET', '/api/customers?type=PJ&limit=100'),
      ]);
      const pjMap = new Map(pjCustomers.items.map((c) => [c.id, c.name]));

      container.innerHTML = `
        ${tabsHtml}
        <div class="card">
          <div class="card-header">
            <h2 class="card-title">Centros de Custo & Tetos Corporativos (${policies.length})</h2>
            ${canCorp ? '<button class="btn btn-primary" id="btn-new-corp">+ Nova Política Corporativa</button>' : ''}
          </div>
          <div class="table-wrap">
            <table class="data-table">
              <thead><tr><th>Empresa PJ</th><th>Centro de Custo</th><th class="text-right">Teto Viagem</th><th class="text-right">Teto Aéreo</th><th class="text-right">Teto Diária Hotel</th></tr></thead>
              <tbody>
                ${
                  policies.length === 0
                    ? `<tr><td colspan="5" class="empty-state">${pjCustomers.items.length
                      ? `Defina os limites de viagem para o cliente corporativo. ${canCorp ? '<button type="button" class="btn btn-primary btn-sm" data-empty-action="#btn-new-corp">Criar política</button>' : ''}`
                      : 'Cadastre uma empresa para definir a política de viagem. <a class="btn btn-primary btn-sm" href="#/crm">Abrir cadastro de clientes</a>'}</td></tr>`
                    : policies
                        .map(
                          (p) => `<tr>
                            <td><strong>${escapeHtml(pjMap.get(p.customer_id) ?? `#${p.customer_id}`)}</strong></td>
                            <td class="mono">${escapeHtml(p.cost_center_code)} — ${escapeHtml(p.cost_center_name)}</td>
                            <td class="text-right mono">${formatMoney(p.max_total_booking_cents)}</td>
                            <td class="text-right mono">${p.max_flight_cents !== null ? formatMoney(p.max_flight_cents) : '-'}</td>
                            <td class="text-right mono">${p.max_daily_hotel_cents !== null ? formatMoney(p.max_daily_hotel_cents) : '-'}</td>
                          </tr>`,
                        )
                        .join('')
                }
              </tbody>
            </table>
          </div>
        </div>
      `;

      container.querySelector('#btn-new-corp')?.addEventListener('click', () => {
        if (pjCustomers.items.length === 0) {
          showToast('Cadastre primeiro um cliente PJ no CRM', 'error');
          return;
        }
        openModal({
          title: 'Cadastrar / Atualizar Política Corporativa',
          bodyHtml: `
            <form id="form-corp" class="form-grid">
              <div class="field" style="grid-column:1/-1"><label>Cliente PJ</label>
                <select class="input" name="customer_id" required>
                  ${pjCustomers.items.map((c) => `<option value="${c.id}">${escapeHtml(c.name)}</option>`).join('')}
                </select>
              </div>
              <div class="field"><label>Código Centro de Custo</label><input class="input" name="cost_center_code" placeholder="CC-MKT" required /></div>
              <div class="field"><label>Nome Centro de Custo</label><input class="input" name="cost_center_name" required /></div>
              <div class="field"><label>Teto Total Viagem (R$)</label><input class="input" name="max_total" value="5000.00" required /></div>
              <div class="field"><label>Teto Aéreo (R$)</label><input class="input" name="max_flight" placeholder="Opcional" /></div>
              <div class="field"><label>Teto Diária Hotel (R$)</label><input class="input" name="max_daily" placeholder="Opcional" /></div>
            </form>
          `,
          footerHtml: `<button class="btn" type="button" id="m-c">Cancelar</button><button class="btn btn-primary" type="submit" form="form-corp">Salvar Política</button>`,
          onMount(box) {
            box.querySelector('#m-c')?.addEventListener('click', closeOverlay);
            box.querySelector('#form-corp')?.addEventListener('submit', async (ev) => {
              ev.preventDefault();
              const fd = new FormData(ev.currentTarget as HTMLFormElement);
              const flRaw = String(fd.get('max_flight') ?? '').trim();
              const dlRaw = String(fd.get('max_daily') ?? '').trim();
              try {
                await apiRequest('POST', '/api/corporate/policies', {
                  customer_id: Number(fd.get('customer_id')),
                  cost_center_code: String(fd.get('cost_center_code')),
                  cost_center_name: String(fd.get('cost_center_name')),
                  max_total_booking_cents: parseMoneyToCents(String(fd.get('max_total'))),
                  max_flight_cents: flRaw ? parseMoneyToCents(flRaw) : undefined,
                  max_daily_hotel_cents: dlRaw ? parseMoneyToCents(dlRaw) : undefined,
                });
                closeOverlay();
                showToast('Política corporativa salva', 'success');
                await draw();
              } catch (err) {
                showToast(err instanceof Error ? err.message : 'Erro ao salvar', 'error');
              }
            });
          },
        });
      });
    } else if (tab === 'incidents') {
      const incidents = await apiRequest<IncidentRow[]>('GET', '/api/incidents');
      container.innerHTML = `
        ${tabsHtml}
        <div class="card">
          <div class="card-header"><h2 class="card-title">Ocorrências Operacionais (${incidents.length})</h2></div>
          <div class="table-wrap">
            <table class="data-table">
              <thead><tr><th>ID</th><th>Reserva</th><th>Categoria</th><th>Severidade</th><th>Descrição</th><th>Status</th><th>Ações</th></tr></thead>
              <tbody>
                ${
                  incidents.length === 0
                    ? '<tr><td colspan="7" class="empty-state">Abra uma reserva para registrar um imprevisto. <a class="btn btn-primary btn-sm" href="#/bookings">Ver reservas</a></td></tr>'
                    : incidents
                        .map(
                          (i) => `<tr>
                            <td class="mono">#${i.id}</td>
                            <td><button type="button" class="btn btn-sm" data-bk-link="${i.booking_id}">Reserva #${i.booking_id}</button></td>
                            <td><strong>${escapeHtml(i.category)}</strong></td>
                            <td>${statusBadge(i.severity)}</td>
                            <td>${escapeHtml(i.description)}</td>
                            <td>${statusBadge(i.status)}</td>
                            <td>${i.status !== 'resolvida' && canResolveInc ? `<button type="button" class="btn btn-sm btn-primary" data-resolve-inc="${i.id}">Resolver</button>` : formatMoney(i.compensation_cents)}</td>
                          </tr>`,
                        )
                        .join('')
                }
              </tbody>
            </table>
          </div>
        </div>
      `;

      container.querySelectorAll('[data-bk-link]').forEach((btn) => {
        btn.addEventListener('click', () => router.navigate(`/bookings/${(btn as HTMLElement).dataset.bkLink}`));
      });
      container.querySelectorAll('[data-resolve-inc]').forEach((btn) => {
        btn.addEventListener('click', () => {
          const incId = Number((btn as HTMLElement).dataset.resolveInc);
          openModal({
            title: `Resolver Ocorrência #${incId}`,
            bodyHtml: `<form id="f-ri" class="form-grid"><div class="field" style="grid-column:1/-1"><label>Notas</label><input class="input" name="notes" required /></div><div class="field"><label>Compensação (R$)</label><input class="input" name="comp" value="0.00" /></div></form>`,
            footerHtml: `<button class="btn" type="button" id="m-c">Cancelar</button><button class="btn btn-primary" type="submit" form="f-ri">Resolver</button>`,
            onMount(box) {
              box.querySelector('#m-c')?.addEventListener('click', closeOverlay);
              box.querySelector('#f-ri')?.addEventListener('submit', async (ev) => {
                ev.preventDefault();
                const fd = new FormData(ev.currentTarget as HTMLFormElement);
                try {
                  await apiRequest('PATCH', `/api/incidents/${incId}`, {
                    status: 'resolvida',
                    resolution_notes: String(fd.get('notes')),
                    compensation_cents: parseMoneyToCents(String(fd.get('comp'))),
                  });
                  closeOverlay();
                  showToast('Ocorrência resolvida', 'success');
                  await draw();
                } catch (err) {
                  showToast(err instanceof Error ? err.message : 'Erro', 'error');
                }
              });
            },
          });
        });
      });
    } else {
      const nps = await apiRequest<NpsReport>('GET', '/api/reports/nps');
      container.innerHTML = `
        ${tabsHtml}
        <div class="kpi-grid">
          <div class="kpi-card"><div class="kpi-label">NPS Score</div><div class="kpi-value text-success">${nps.nps_score}</div><div class="kpi-sub">Média: ${nps.average_score}/10</div></div>
          <div class="kpi-card"><div class="kpi-label">Promotores (9–10)</div><div class="kpi-value">${nps.promoters}</div></div>
          <div class="kpi-card"><div class="kpi-label">Neutros (7–8)</div><div class="kpi-value">${nps.passives}</div></div>
          <div class="kpi-card"><div class="kpi-label">Detratores (0–6)</div><div class="kpi-value text-danger">${nps.detractors}</div></div>
        </div>
        <div class="card">
          <div class="card-header"><h2 class="card-title">Respostas Pós-Viagem (${nps.total_responses})</h2></div>
          <div class="table-wrap">
            <table class="data-table">
              <thead><tr><th>Reserva</th><th>Destino</th><th>Nota</th><th>Comentário</th><th>Data</th></tr></thead>
              <tbody>
                ${
                  nps.responses.length === 0
                    ? '<tr><td colspan="5" class="empty-state">Registre a avaliação do cliente na reserva após a viagem. <a class="btn btn-primary btn-sm" href="#/bookings">Ver reservas</a></td></tr>'
                    : nps.responses
                        .map(
                          (r) => `<tr>
                            <td class="mono">${escapeHtml(r.booking_code)}</td>
                            <td>${escapeHtml(r.destination)}</td>
                            <td><span class="badge ${r.score >= 9 ? 'badge-success' : r.score >= 7 ? 'badge-warning' : 'badge-danger'}">${r.score}/10</span></td>
                            <td>${escapeHtml(r.comment ?? '-')}</td>
                            <td class="mono">${formatDateTime(r.created_at)}</td>
                          </tr>`,
                        )
                        .join('')
                }
              </tbody>
            </table>
          </div>
        </div>
      `;
    }

    container.querySelectorAll('[data-op-tab]').forEach((btn) => {
      btn.addEventListener('click', () => {
        tab = (btn as HTMLElement).dataset.opTab as typeof tab;
        void draw();
      });
    });
  };

  await draw();
}
