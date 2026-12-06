import { apiDownload, apiRequest } from '../api.js';
import { hasAnyRole } from '../state.js';
import {
  closeOverlay,
  escapeHtml,
  formatDate,
  formatDateTime,
  formatDocument,
  formatMoney,
  openModal,
  parseMoneyToCents,
  showToast,
  statusBadge,
} from '../ui.js';

interface CustomerRow {
  id: number;
  anonymized_at?: string | null;
  type: 'PF' | 'PJ';
  name: string;
  document: string;
  email: string;
  phone: string;
  vip_tier: string;
  credit_limit_cents: number;
  wallet_credit_cents: number;
  acquisition_channel: string;
  notes: string | null;
}

interface TravelerRow {
  id: number;
  customer_id: number | null;
  full_name: string;
  birth_date: string;
  category: 'ADT' | 'CHD' | 'INF';
  cpf: string | null;
  seat_preference: string | null;
  meal_preference: string | null;
  loyalty_programs: string | null;
  emergency_contact: string | null;
}

interface DocumentRow {
  id: number;
  traveler_id: number;
  doc_type: string;
  doc_number?: string;
  doc_number_masked: string;
  issuing_country: string;
  issue_date: string | null;
  expiry_date: string | null;
  verified: number;
  notes: string | null;
}

interface LoyaltyRow {
  id: number;
  traveler_id: number;
  program_name: string;
  member_number?: string;
  member_number_masked: string;
  tier_status: string | null;
  notes: string | null;
  created_at: string;
}

interface CustomerQuoteSummary {
  id: number;
  code: string;
  version: number;
  title: string;
  destination: string;
  status: string;
  total_sell_cents: number;
}

interface CustomerBookingSummary {
  id: number;
  code: string;
  title: string;
  departure_date: string;
  return_date: string;
  status: string;
  total_sell_cents: number;
}

interface CrmInteractionRow {
  id: number;
  customer_id: number;
  user_id: number;
  user_name: string;
  channel: string;
  summary: string;
  next_followup_at: string | null;
  status: string;
  created_at: string;
}

interface CustomerOverview {
  customer: CustomerRow;
  kpis: {
    total_quotes: number;
    converted_quotes: number;
    quote_conversion_rate_pct: number;
    total_bookings: number;
    cancelled_bookings: number;
    ltv_cents: number;
    average_ticket_cents: number;
    total_paid_cents: number;
    open_receivables_cents: number;
    overdue_cents: number;
    wallet_credit_cents: number;
    travelers_count: number;
  };
  travelers: TravelerRow[];
}

function expiryStatusBadge(expiryDate: string | null): string {
  if (!expiryDate) return '<span class="badge badge-neutral">Sem validade</span>';
  const today = new Date().toISOString().slice(0, 10);
  if (expiryDate < today) {
    return '<span class="badge badge-danger">Vencido</span>';
  }
  const sixMonths = new Date();
  sixMonths.setUTCMonth(sixMonths.getUTCMonth() + 6);
  const sixStr = sixMonths.toISOString().slice(0, 10);
  if (expiryDate < sixStr) {
    return '<span class="badge badge-warning">Vence &lt; 6 meses</span>';
  }
  return '<span class="badge badge-success">Válido</span>';
}

function openDocumentsModal(traveler: TravelerRow, onDone?: () => void): void {
  const canEdit = hasAnyRole(['admin', 'gerente', 'consultor', 'operacional']);

  const loadDocs = async (box: HTMLElement): Promise<void> => {
    const docs = await apiRequest<DocumentRow[]>(
      'GET',
      `/api/travelers/${traveler.id}/documents`,
    );
    const listEl = box.querySelector('#docs-list') as HTMLElement;
    listEl.innerHTML =
      docs.length === 0
        ? '<div class="empty-state">Adicione um documento para acompanhar sua validade. <button type="button" class="btn btn-primary btn-sm" data-empty-action="#form-add-doc">Cadastrar documento</button></div>'
        : `<div class="table-wrap"><table class="data-table">
            <thead><tr><th>Tipo</th><th>Número</th><th>País</th><th>Validade</th><th>Status</th>${canEdit ? '<th>Ação</th>' : ''}</tr></thead>
            <tbody>
              ${docs
                .map(
                  (d) => `<tr>
                    <td>${escapeHtml(d.doc_type)}</td>
                    <td class="mono" data-doc-val="${d.id}">${escapeHtml(d.doc_number ?? d.doc_number_masked ?? '***')}</td>
                    <td>${escapeHtml(d.issuing_country)}</td>
                    <td class="mono">${formatDate(d.expiry_date)}</td>
                    <td>${expiryStatusBadge(d.expiry_date)} ${d.verified ? '<span class="badge badge-info">Verificado</span>' : ''}</td>
                    ${canEdit ? `<td><div class="btn-group"><button class="btn btn-sm" data-unmask-doc="${d.id}">Revelar</button><button class="btn btn-sm" data-verify-doc="${d.id}" data-next="${d.verified ? '0' : '1'}">${d.verified ? 'Desmarcar' : 'Verificar'}</button></div></td>` : ''}
                  </tr>`,
                )
                .join('')}
            </tbody>
          </table></div>`;

    listEl.querySelectorAll('[data-unmask-doc]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const docId = Number((btn as HTMLElement).dataset.unmaskDoc);
        try {
          const full = await apiRequest<DocumentRow>(
            'GET',
            `/api/travelers/${traveler.id}/documents/${docId}`,
          );
          const cell = listEl.querySelector(`[data-doc-val="${docId}"]`);
          if (cell) {
            cell.textContent = full.doc_number ?? full.doc_number_masked;
          }
          (btn as HTMLElement).remove();
        } catch (err) {
          showToast(err instanceof Error ? err.message : 'Sem permissão para revelar', 'error');
        }
      });
    });

    listEl.querySelectorAll('[data-verify-doc]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const el = btn as HTMLElement;
        const docId = Number(el.dataset.verifyDoc);
        const verified = el.dataset.next === '1';
        try {
          await apiRequest('PATCH', `/api/travelers/${traveler.id}/documents/${docId}/verify`, { verified });
          showToast(verified ? 'Documento verificado' : 'Verificação removida', 'success');
          await loadDocs(box);
          onDone?.();
        } catch (err) {
          showToast(err instanceof Error ? err.message : 'Erro ao verificar documento', 'error');
        }
      });
    });
  };

  openModal({
    title: `Documentos de Viagem — ${traveler.full_name}`,
    bodyHtml: `
      <div id="docs-list" style="margin-bottom:16px">Carregando...</div>
      ${
        canEdit
          ? `<form id="form-add-doc" class="form-grid" style="border-top:1px solid var(--border-color);padding-top:14px">
              <div class="field"><label>Tipo</label>
                <select class="input" name="doc_type">
                  <option value="passaporte">passaporte</option>
                  <option value="visto">visto</option>
                  <option value="vacina">vacina</option>
                  <option value="rg">rg</option>
                  <option value="cnh">cnh</option>
                </select>
              </div>
              <div class="field"><label>Número</label><input class="input" name="doc_number" required /></div>
              <div class="field"><label>País Emissor</label><input class="input" name="issuing_country" value="BRA" maxlength="3" /></div>
              <div class="field"><label>Emissão</label><input class="input" name="issue_date" type="date" /></div>
              <div class="field"><label>Validade</label><input class="input" name="expiry_date" type="date" /></div>
              <div class="field"><label>Verificado?</label>
                <select class="input" name="verified"><option value="1">Sim</option><option value="0">Não</option></select>
              </div>
              <div class="field" style="grid-column:1/-1">
                <button class="btn btn-primary" type="submit">+ Adicionar Documento</button>
              </div>
            </form>`
          : ''
      }
    `,
    onMount(box) {
      void loadDocs(box);
      box.querySelector('#form-add-doc')?.addEventListener('submit', async (ev) => {
        ev.preventDefault();
        const fd = new FormData(ev.currentTarget as HTMLFormElement);
        try {
          await apiRequest('POST', `/api/travelers/${traveler.id}/documents`, {
            doc_type: String(fd.get('doc_type')),
            doc_number: String(fd.get('doc_number')),
            issuing_country: String(fd.get('issuing_country')),
            issue_date: String(fd.get('issue_date')) || undefined,
            expiry_date: String(fd.get('expiry_date')) || undefined,
            verified: fd.get('verified') === '1',
          });
          showToast('Documento adicionado', 'success');
          (ev.currentTarget as HTMLFormElement).reset();
          await loadDocs(box);
          onDone?.();
        } catch (err) {
          showToast(err instanceof Error ? err.message : 'Erro ao salvar documento', 'error');
        }
      });
    },
  });
}

function openLoyaltyModal(traveler: TravelerRow): void {
  const canEdit = hasAnyRole(['admin', 'gerente', 'consultor', 'operacional']);
  let showPlain = false;

  const loadList = async (box: HTMLElement): Promise<void> => {
    const items = await apiRequest<LoyaltyRow[]>(
      'GET',
      `/api/travelers/${traveler.id}/loyalty${showPlain ? '?unmask=true' : ''}`,
    );
    const listEl = box.querySelector('#loyalty-list') as HTMLElement;
    listEl.innerHTML =
      items.length === 0
        ? '<div class="empty-state">Registre as milhas e os programas de fidelidade do passageiro. <button type="button" class="btn btn-primary btn-sm" data-empty-action="#form-add-loyalty">Adicionar programa</button></div>'
        : `<div class="table-wrap"><table class="data-table">
            <thead><tr><th>Programa</th><th>Número</th><th>Categoria / Tier</th><th>Notas</th>${canEdit ? '<th>Ação</th>' : ''}</tr></thead>
            <tbody>
              ${items
                .map(
                  (item) => `<tr>
                    <td><strong>${escapeHtml(item.program_name)}</strong></td>
                    <td class="mono">${escapeHtml(item.member_number ?? item.member_number_masked)}</td>
                    <td>${escapeHtml(item.tier_status ?? '-')}</td>
                    <td>${escapeHtml(item.notes ?? '-')}</td>
                    ${canEdit ? `<td><button class="btn btn-sm btn-danger" data-del-loy="${item.id}">Remover</button></td>` : ''}
                  </tr>`,
                )
                .join('')}
            </tbody>
          </table></div>`;

    listEl.querySelectorAll('[data-del-loy]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const lid = Number((btn as HTMLElement).dataset.delLoy);
        try {
          await apiRequest('DELETE', `/api/travelers/${traveler.id}/loyalty/${lid}`);
          showToast('Programa removido', 'info');
          await loadList(box);
        } catch (err) {
          showToast(err instanceof Error ? err.message : 'Erro ao remover', 'error');
        }
      });
    });
  };

  openModal({
    title: `Fidelidade & Milhas — ${traveler.full_name}`,
    bodyHtml: `
      ${canEdit ? '<div class="toolbar" style="margin-bottom:10px"><span class="muted" style="font-size:12px">Cartões armazenados com criptografia AES-256-GCM</span><button type="button" class="btn btn-sm" id="btn-loy-unmask">Revelar Números</button></div>' : ''}
      <div id="loyalty-list" style="margin-bottom:16px">Carregando...</div>
      ${
        canEdit
          ? `<form id="form-add-loyalty" class="form-grid" style="border-top:1px solid var(--border-color);padding-top:14px">
              <div class="field"><label>Programa / Cia</label><input class="input" name="program_name" placeholder="LATAM Pass / Smiles" required /></div>
              <div class="field"><label>Número de Membro</label><input class="input" name="member_number" required /></div>
              <div class="field"><label>Tier / Status</label><input class="input" name="tier_status" placeholder="Gold / Black" /></div>
              <div class="field"><label>Observações</label><input class="input" name="notes" /></div>
              <div class="field" style="grid-column:1/-1"><button class="btn btn-primary" type="submit">+ Adicionar Programa</button></div>
            </form>`
          : ''
      }
    `,
    onMount(box) {
      void loadList(box);
      box.querySelector('#btn-loy-unmask')?.addEventListener('click', () => {
        showPlain = !showPlain;
        const btn = box.querySelector('#btn-loy-unmask');
        if (btn) btn.textContent = showPlain ? 'Ocultar Números' : 'Revelar Números';
        void loadList(box);
      });
      box.querySelector('#form-add-loyalty')?.addEventListener('submit', async (ev) => {
        ev.preventDefault();
        const fd = new FormData(ev.currentTarget as HTMLFormElement);
        try {
          await apiRequest('POST', `/api/travelers/${traveler.id}/loyalty`, {
            program_name: String(fd.get('program_name')),
            member_number: String(fd.get('member_number')),
            tier_status: String(fd.get('tier_status') ?? '') || undefined,
            notes: String(fd.get('notes') ?? '') || undefined,
          });
          showToast('Programa de fidelidade salvo', 'success');
          (ev.currentTarget as HTMLFormElement).reset();
          await loadList(box);
        } catch (err) {
          showToast(err instanceof Error ? err.message : 'Erro ao salvar programa', 'error');
        }
      });
    },
  });
}

function openTravelerModal(
  customerId: number | null,
  onSaved: () => void,
  existing: TravelerRow | null = null,
): void {
  const isEdit = existing !== null;
  openModal({
    title: isEdit ? `Editar Passageiro — ${existing.full_name}` : 'Novo Passageiro / Viajante',
    bodyHtml: `
      <form id="form-new-traveler" class="form-grid">
        <div class="field"><label>Nome Completo</label><input class="input" name="full_name" required value="${escapeHtml(existing?.full_name ?? '')}" /></div>
        <div class="field"><label>Nascimento</label><input class="input" name="birth_date" type="date" required value="${escapeHtml(existing?.birth_date ?? '')}" /></div>
        <div class="field"><label>Categoria</label>
          <select class="input" name="category">
            <option value="ADT" ${(existing?.category ?? 'ADT') === 'ADT' ? 'selected' : ''}>ADT (Adulto)</option>
            <option value="CHD" ${existing?.category === 'CHD' ? 'selected' : ''}>CHD (Criança)</option>
            <option value="INF" ${existing?.category === 'INF' ? 'selected' : ''}>INF (Bebê)</option>
          </select>
        </div>
        <div class="field"><label>CPF (opcional)</label><input class="input" name="cpf" placeholder="Somente dígitos" value="${escapeHtml(existing?.cpf ?? '')}" /></div>
        <div class="field"><label>Preferência Assento</label><input class="input" name="seat_preference" placeholder="janela / corredor" value="${escapeHtml(existing?.seat_preference ?? '')}" /></div>
        <div class="field"><label>Restrição Alimentar</label><input class="input" name="meal_preference" value="${escapeHtml(existing?.meal_preference ?? '')}" /></div>
        <div class="field"><label>Programas de Milhagem</label><input class="input" name="loyalty_programs" value="${escapeHtml(existing?.loyalty_programs ?? '')}" /></div>
        <div class="field"><label>Contato Emergência</label><input class="input" name="emergency_contact" value="${escapeHtml(existing?.emergency_contact ?? '')}" /></div>
      </form>
    `,
    footerHtml: `
      <button class="btn" type="button" id="m-cancel">Cancelar</button>
      <button class="btn btn-primary" type="submit" form="form-new-traveler">${isEdit ? 'Salvar Alterações' : 'Salvar Passageiro'}</button>
    `,
    onMount(box) {
      box.querySelector('#m-cancel')?.addEventListener('click', closeOverlay);
      box.querySelector('#form-new-traveler')?.addEventListener('submit', async (ev) => {
        ev.preventDefault();
        const fd = new FormData(ev.currentTarget as HTMLFormElement);
        try {
          const payload = {
            customer_id: isEdit ? existing.customer_id : customerId,
            full_name: String(fd.get('full_name')),
            birth_date: String(fd.get('birth_date')),
            category: String(fd.get('category')),
            cpf: String(fd.get('cpf')).trim() || (isEdit ? '' : undefined),
            seat_preference: String(fd.get('seat_preference')).trim() || (isEdit ? '' : undefined),
            meal_preference: String(fd.get('meal_preference')).trim() || (isEdit ? '' : undefined),
            loyalty_programs: String(fd.get('loyalty_programs')).trim() || (isEdit ? '' : undefined),
            emergency_contact: String(fd.get('emergency_contact')).trim() || (isEdit ? '' : undefined),
          };
          if (isEdit) {
            await apiRequest('PUT', `/api/travelers/${existing.id}`, payload);
            showToast('Passageiro atualizado', 'success');
          } else {
            await apiRequest('POST', '/api/travelers', payload);
            showToast('Passageiro cadastrado', 'success');
          }
          closeOverlay();
          onSaved();
        } catch (err) {
          showToast(err instanceof Error ? err.message : 'Erro ao salvar passageiro', 'error');
        }
      });
    },
  });
}

function openAnonymizeCustomer(customer: CustomerRow, onChanged: () => void): void {
  openModal({
    title: `Anonimizar titular — ${customer.name}`,
    bodyHtml: `<form id="lgpd-anonymize" class="form-grid">
      <p>Esta ação é irreversível. Os dados de identificação e documentos vinculados serão removidos e os links públicos serão revogados. Reservas e registros financeiros serão preservados.</p>
      <label><input type="checkbox" name="confirm" required /> Entendo que os dados removidos não poderão ser recuperados pelo sistema.</label>
      <label>Digite ANONIMIZAR para confirmar
        <input class="input" name="confirmation" required autocomplete="off" /></label>
      <label>Motivo da solicitação, sem dados pessoais
        <textarea class="input" name="reason" minlength="5" maxlength="500" required></textarea></label>
      <p role="alert" data-lgpd-error></p>
    </form>`,
    footerHtml: '<button class="btn btn-danger" type="submit" form="lgpd-anonymize">Anonimizar titular</button>',
    onMount(box) {
      const form = box.querySelector<HTMLFormElement>('#lgpd-anonymize')!;
      const submit = box.querySelector<HTMLButtonElement>('button[form="lgpd-anonymize"]')!;
      const feedback = box.querySelector<HTMLElement>('[data-lgpd-error]')!;
      form.addEventListener('submit', async (event) => {
        event.preventDefault();
        const values = new FormData(form);
        if (values.get('confirm') !== 'on' || String(values.get('confirmation')).trim() !== 'ANONIMIZAR') {
          feedback.textContent = 'Marque a confirmação e digite ANONIMIZAR.';
          return;
        }
        submit.disabled = true;
        try {
          await apiRequest('POST', `/api/customers/${customer.id}/lgpd-anonymize`, {
            confirm: true, reason: String(values.get('reason')).trim(),
          });
          closeOverlay();
          showToast('Titular anonimizado.', 'success');
          onChanged();
        } catch (error) {
          feedback.textContent = error instanceof Error ? error.message : 'Não foi possível anonimizar o titular.';
        } finally {
          submit.disabled = false;
        }
      });
    },
  });
}

async function openCustomerOverviewDrawer(customerId: number, onChanged: () => void): Promise<void> {
  const [ov, quotes, bookings, interactions] = await Promise.all([
    apiRequest<CustomerOverview>('GET', `/api/customers/${customerId}/overview`),
    apiRequest<CustomerQuoteSummary[]>('GET', `/api/quotes?customer_id=${customerId}`),
    apiRequest<CustomerBookingSummary[]>('GET', `/api/bookings?customer_id=${customerId}`),
    apiRequest<CrmInteractionRow[]>('GET', `/api/customers/${customerId}/interactions`),
  ]);
  const canEdit = hasAnyRole(['admin', 'gerente', 'consultor', 'operacional']);
  const canExport = hasAnyRole(['admin', 'gerente']);
  const canAnonymize = hasAnyRole(['admin']) && !ov.customer.anonymized_at;

  openModal({
    title: `Visão 360º — ${ov.customer.name}`,
    drawer: true,
    bodyHtml: `
      <div style="margin-bottom:14px">
        <span class="badge badge-info">${escapeHtml(ov.customer.type)}</span>
        ${statusBadge(ov.customer.vip_tier)}
        <span class="mono muted" style="margin-left:8px">${escapeHtml(formatDocument(ov.customer.document))}</span>
      </div>
      ${canExport ? `<div class="btn-group" style="margin-bottom:14px">
        <button class="btn btn-sm" type="button" id="btn-lgpd-export">Exportar Dados (LGPD)</button>
        ${canAnonymize ? '<button class="btn btn-sm" type="button" id="btn-lgpd-anonymize">Anonimizar Titular (LGPD)</button>' : ''}
      </div>` : ''}
      <div class="kpi-grid" style="grid-template-columns:repeat(2,minmax(0,1fr))">
        <div class="kpi-card">
          <div class="kpi-label">LTV (Total Vendido)</div>
          <div class="kpi-value">${formatMoney(ov.kpis.ltv_cents)}</div>
          <div class="kpi-sub">Ticket médio: ${formatMoney(ov.kpis.average_ticket_cents)}</div>
        </div>
        <div class="kpi-card">
          <div class="kpi-label">Crédito em Carteira</div>
          <div class="kpi-value text-success">${formatMoney(ov.kpis.wallet_credit_cents)}</div>
          <div class="kpi-sub">Limite: ${formatMoney(ov.customer.credit_limit_cents)}</div>
        </div>
        <div class="kpi-card">
          <div class="kpi-label">Cotações & Conversão</div>
          <div class="kpi-value">${ov.kpis.quote_conversion_rate_pct}%</div>
          <div class="kpi-sub">${ov.kpis.converted_quotes}/${ov.kpis.total_quotes} convertidas</div>
        </div>
        <div class="kpi-card">
          <div class="kpi-label">A Receber / Inadimplência</div>
          <div class="kpi-value ${ov.kpis.overdue_cents > 0 ? 'text-danger' : ''}">${formatMoney(ov.kpis.open_receivables_cents)}</div>
          <div class="kpi-sub">Vencido: ${formatMoney(ov.kpis.overdue_cents)}</div>
        </div>
      </div>

      <div class="card-header" style="margin-top:16px">
        <h4 class="card-title">Passageiros Vinculados (${ov.travelers.length})</h4>
        ${canEdit ? '<button class="btn btn-sm btn-primary" id="btn-ov-new-tr">+ Passageiro</button>' : ''}
      </div>
      ${
        ov.travelers.length === 0
          ? '<div class="empty-state">Cadastre os passageiros que viajarão com este cliente. <button type="button" class="btn btn-primary btn-sm" data-empty-action="#btn-ov-new-tr">Cadastrar passageiro</button></div>'
          : `<div class="table-wrap"><table class="data-table">
              <thead><tr><th>Nome</th><th>Cat.</th><th>Nascimento</th><th>Preferências</th><th>Ações</th></tr></thead>
              <tbody>
                ${ov.travelers
                  .map(
                    (t) => `<tr>
                      <td><strong>${escapeHtml(t.full_name)}</strong></td>
                      <td><span class="badge badge-neutral">${escapeHtml(t.category)}</span></td>
                      <td class="mono">${formatDate(t.birth_date)}</td>
                      <td>${escapeHtml(t.seat_preference ?? '-')} / ${escapeHtml(t.meal_preference ?? '-')}</td>
                      <td>
                        <div class="btn-group">
                          <button class="btn btn-sm" data-docs-tr="${t.id}">Docs</button>
                          ${canEdit ? `<button class="btn btn-sm" data-edit-ov-tr="${t.id}">Editar</button>` : ''}
                        </div>
                      </td>
                    </tr>`,
                  )
                  .join('')}
              </tbody>
            </table></div>`
      }

      <div class="card-header" style="margin-top:16px">
        <h4 class="card-title">Cotações Recentes (${quotes.length})</h4>
      </div>
      ${
        quotes.length === 0
          ? '<div class="empty-state">Monte uma proposta com os serviços da viagem. <a class="btn btn-primary btn-sm" href="#/quotes">Abrir cotações</a></div>'
          : `<div class="table-wrap"><table class="data-table">
              <thead><tr><th>Código</th><th>Destino</th><th>Status</th><th class="text-right">Total</th><th></th></tr></thead>
              <tbody>
                ${quotes
                  .slice(0, 6)
                  .map(
                    (q) => `<tr>
                      <td class="mono">${escapeHtml(q.code)} <span class="badge badge-neutral">v${q.version}</span></td>
                      <td>${escapeHtml(q.destination)}</td>
                      <td>${statusBadge(q.status)}</td>
                      <td class="text-right mono">${formatMoney(q.total_sell_cents)}</td>
                      <td><button class="btn btn-sm" data-nav-hash="#/quotes/${q.id}">Abrir</button></td>
                    </tr>`,
                  )
                  .join('')}
              </tbody>
            </table></div>`
      }

      <div class="card-header" style="margin-top:16px">
        <h4 class="card-title">Reservas (${bookings.length})</h4>
      </div>
      ${
        bookings.length === 0
          ? '<div class="empty-state">As viagens reservadas para este cliente aparecem aqui. <a class="btn btn-primary btn-sm" href="#/bookings">Ver reservas</a></div>'
          : `<div class="table-wrap"><table class="data-table">
              <thead><tr><th>Código</th><th>Título</th><th>Período</th><th>Status</th><th class="text-right">Total</th><th></th></tr></thead>
              <tbody>
                ${bookings
                  .slice(0, 6)
                  .map(
                    (b) => `<tr>
                      <td class="mono">${escapeHtml(b.code)}</td>
                      <td>${escapeHtml(b.title)}</td>
                      <td class="mono">${formatDate(b.departure_date)} → ${formatDate(b.return_date)}</td>
                      <td>${statusBadge(b.status)}</td>
                      <td class="text-right mono">${formatMoney(b.total_sell_cents)}</td>
                      <td><button class="btn btn-sm" data-nav-hash="#/bookings/${b.id}">Abrir</button></td>
                    </tr>`,
                  )
                  .join('')}
              </tbody>
            </table></div>`
      }

      <div class="card-header" style="margin-top:16px">
        <h4 class="card-title">Timeline CRM & Follow-ups (${interactions.length})</h4>
      </div>
      <form id="form-crm-int" class="form-grid" style="margin-bottom:12px">
        <div class="field"><label>Canal</label>
          <select class="input" name="channel">
            <option value="whatsapp">whatsapp</option>
            <option value="ligacao">ligacao</option>
            <option value="email">email</option>
            <option value="reuniao">reuniao</option>
            <option value="nota">nota</option>
          </select>
        </div>
        <div class="field"><label>Próx. Retorno (opcional)</label><input class="input" name="next_followup_at" type="date" /></div>
        <div class="field" style="grid-column:1/-1"><label>Resumo do Contato</label><input class="input" name="summary" placeholder="Ex: Enviado orçamento Disney, aguardar retorno" required /></div>
        <div class="field" style="grid-column:1/-1"><button class="btn btn-sm btn-primary" type="submit">+ Registrar Interação</button></div>
      </form>
      ${
        interactions.length === 0
          ? '<div class="empty-state">Registre uma conversa para lembrar o combinado. <button type="button" class="btn btn-primary btn-sm" data-empty-action="[name=summary]">Registrar conversa</button></div>'
          : interactions
              .map(
                (i) => `<div style="border:1px solid var(--border-color);border-radius:6px;padding:8px 10px;margin-bottom:6px">
                  <div style="display:flex;justify-content:space-between;align-items:center;gap:8px">
                    <span><span class="badge badge-info">${escapeHtml(i.channel)}</span> <strong>${escapeHtml(i.user_name)}</strong> <span class="mono muted" style="font-size:12px">${formatDateTime(i.created_at)}</span></span>
                    <span class="btn-group">
                      ${statusBadge(i.status)}
                      ${i.status === 'pendente' ? `<button type="button" class="btn btn-sm" data-done-int="${i.id}">Concluir</button>` : ''}
                    </span>
                  </div>
                  <div style="margin-top:4px">${escapeHtml(i.summary)}</div>
                  ${i.next_followup_at ? `<div class="muted" style="font-size:12px">Follow-up: <span class="mono">${formatDate(i.next_followup_at)}</span></div>` : ''}
                </div>`,
              )
              .join('')
      }
    `,
    onMount(box) {
      box.querySelector('#btn-lgpd-export')?.addEventListener('click', async () => {
        try {
          await apiDownload(`/api/customers/${customerId}/lgpd-export`, `titular-${customerId}-lgpd.json`);
        } catch (error) {
          showToast(error instanceof Error ? error.message : 'Não foi possível exportar os dados.', 'error');
        }
      });
      box.querySelector('#btn-lgpd-anonymize')?.addEventListener('click', () => openAnonymizeCustomer(ov.customer, onChanged));
      box.querySelector('#btn-ov-new-tr')?.addEventListener('click', () => {
        openTravelerModal(customerId, () => {
          void openCustomerOverviewDrawer(customerId, onChanged);
          onChanged();
        });
      });
      box.querySelectorAll('[data-docs-tr]').forEach((btn) => {
        btn.addEventListener('click', () => {
          const tid = Number((btn as HTMLElement).dataset.docsTr);
          const tr = ov.travelers.find((x) => x.id === tid);
          if (tr) openDocumentsModal(tr);
        });
      });
      box.querySelectorAll('[data-edit-ov-tr]').forEach((btn) => {
        btn.addEventListener('click', () => {
          const tid = Number((btn as HTMLElement).dataset.editOvTr);
          const tr = ov.travelers.find((x) => x.id === tid);
          if (tr) {
            openTravelerModal(
              customerId,
              () => {
                void openCustomerOverviewDrawer(customerId, onChanged);
                onChanged();
              },
              tr,
            );
          }
        });
      });
      box.querySelectorAll('[data-nav-hash]').forEach((btn) => {
        btn.addEventListener('click', () => {
          const hash = (btn as HTMLElement).dataset.navHash;
          if (hash) {
            closeOverlay();
            window.location.hash = hash;
          }
        });
      });
      box.querySelector('#form-crm-int')?.addEventListener('submit', async (ev) => {
        ev.preventDefault();
        const fd = new FormData(ev.currentTarget as HTMLFormElement);
        try {
          await apiRequest('POST', `/api/customers/${customerId}/interactions`, {
            channel: String(fd.get('channel')),
            summary: String(fd.get('summary')),
            next_followup_at: String(fd.get('next_followup_at') ?? '').trim() || undefined,
          });
          showToast('Interação registrada', 'success');
          void openCustomerOverviewDrawer(customerId, onChanged);
        } catch (err) {
          showToast(err instanceof Error ? err.message : 'Erro ao registrar interação', 'error');
        }
      });
      box.querySelectorAll('[data-done-int]').forEach((btn) => {
        btn.addEventListener('click', async () => {
          const iid = Number((btn as HTMLElement).dataset.doneInt);
          try {
            await apiRequest('PATCH', `/api/interactions/${iid}/complete`, {});
            showToast('Follow-up concluído', 'success');
            void openCustomerOverviewDrawer(customerId, onChanged);
          } catch (err) {
            showToast(err instanceof Error ? err.message : 'Erro ao concluir follow-up', 'error');
          }
        });
      });
    },
  });
}

function openCustomerFormModal(existing: CustomerRow | null, onSaved: () => void): void {
  const isEdit = existing !== null;
  openModal({
    title: isEdit ? `Editar Cliente — ${existing.name}` : 'Novo Cliente (PF / PJ)',
    bodyHtml: `
      <form id="form-customer" class="form-grid">
        ${
          !isEdit
            ? `<div class="field"><label>Tipo</label>
                <select class="input" name="type">
                  <option value="PF">PF (Pessoa Física - CPF)</option>
                  <option value="PJ">PJ (Empresa - CNPJ)</option>
                </select>
              </div>
              <div class="field"><label>CPF / CNPJ</label><input class="input" name="document" required placeholder="Validado por dígito verificador" /></div>`
            : `<div class="field"><label>Documento</label><input class="input" value="${escapeHtml(formatDocument(existing.document))}" disabled /></div>`
        }
        <div class="field"><label>Nome / Razão Social</label><input class="input" name="name" required value="${escapeHtml(existing?.name ?? '')}" /></div>
        <div class="field"><label>E-mail</label><input class="input" name="email" type="email" required value="${escapeHtml(existing?.email ?? '')}" /></div>
        <div class="field"><label>Telefone</label><input class="input" name="phone" required value="${escapeHtml(existing?.phone ?? '')}" /></div>
        <div class="field"><label>Segmento VIP</label>
          <select class="input" name="vip_tier">
            ${(['standard', 'gold', 'platinum', 'corporate'] as const)
              .map(
                (v) =>
                  `<option value="${v}" ${(existing?.vip_tier ?? 'standard') === v ? 'selected' : ''}>${v}</option>`,
              )
              .join('')}
          </select>
        </div>
        <div class="field"><label>Limite de Crédito (R$)</label><input class="input" name="credit_limit_brl" value="${((existing?.credit_limit_cents ?? 0) / 100).toFixed(2)}" /></div>
        <div class="field"><label>Canal de Origem</label><input class="input" name="acquisition_channel" value="${escapeHtml(existing?.acquisition_channel ?? 'direto')}" /></div>
        <div class="field" style="grid-column:1/-1"><label>Observações</label><textarea class="input" name="notes" rows="2">${escapeHtml(existing?.notes ?? '')}</textarea></div>
      </form>
    `,
    footerHtml: `
      <button class="btn" type="button" id="m-cancel">Cancelar</button>
      <button class="btn btn-primary" type="submit" form="form-customer">${isEdit ? 'Salvar Alterações' : 'Criar Cliente'}</button>
    `,
    onMount(box) {
      box.querySelector('#m-cancel')?.addEventListener('click', closeOverlay);
      box.querySelector('#form-customer')?.addEventListener('submit', async (ev) => {
        ev.preventDefault();
        const fd = new FormData(ev.currentTarget as HTMLFormElement);
        try {
          const payload = {
            name: String(fd.get('name')),
            email: String(fd.get('email')),
            phone: String(fd.get('phone')),
            vip_tier: String(fd.get('vip_tier')),
            credit_limit_cents: parseMoneyToCents(String(fd.get('credit_limit_brl') ?? '0')),
            acquisition_channel: String(fd.get('acquisition_channel')),
            notes: String(fd.get('notes')),
          };
          if (isEdit && existing) {
            await apiRequest('PUT', `/api/customers/${existing.id}`, payload);
            showToast('Cliente atualizado', 'success');
          } else {
            await apiRequest('POST', '/api/customers', {
              ...payload,
              type: String(fd.get('type')),
              document: String(fd.get('document')),
            });
            showToast('Cliente cadastrado', 'success');
          }
          closeOverlay();
          onSaved();
        } catch (err) {
          showToast(err instanceof Error ? err.message : 'Erro ao salvar cliente', 'error');
        }
      });
    },
  });
}

export async function renderCrmPage(container: HTMLElement): Promise<void> {
  const hashQuery = window.location.hash.split('?')[1] ?? '';
  const urlParams = new URLSearchParams(hashQuery);
  const initialTab = urlParams.get('tab') === 'travelers' ? 'travelers' : 'customers';
  const initialCustomerId = urlParams.get('customer_id') ? Number(urlParams.get('customer_id')) : null;

  let tab: 'customers' | 'travelers' = initialTab;
  let q = '';
  let typeFilter = '';
  let vipFilter = '';
  let page = 1;
  const limit = 10;

  const canWriteCustomer = hasAnyRole(['admin', 'gerente', 'consultor', 'financeiro']);
  const canWriteTraveler = hasAnyRole(['admin', 'gerente', 'consultor', 'operacional']);

  const draw = async (): Promise<void> => {
    if (tab === 'customers') {
      const qs = new URLSearchParams({ page: String(page), limit: String(limit) });
      if (q) qs.set('q', q);
      if (typeFilter) qs.set('type', typeFilter);
      if (vipFilter) qs.set('vip_tier', vipFilter);

      const res = await apiRequest<{
        items: CustomerRow[];
        total: number;
        page: number;
        limit: number;
      }>('GET', `/api/customers?${qs.toString()}`);

      const totalPages = Math.max(1, Math.ceil(res.total / res.limit));

      container.innerHTML = `
        <div class="tabs">
          <button class="tab-btn active" data-tab="customers">Clientes PF / PJ</button>
          <button class="tab-btn" data-tab="travelers">Passageiros & Documentos</button>
        </div>
        <div class="card">
          <div class="card-header">
            <h2 class="card-title">Carteira de Clientes (${res.total})</h2>
            ${canWriteCustomer ? '<button class="btn btn-primary" id="btn-new-cust">+ Novo Cliente</button>' : ''}
          </div>
          <div class="toolbar">
            <div class="toolbar-filters">
              <input id="crm-q" class="input" style="width:240px" placeholder="Nome, CPF/CNPJ, e-mail..." value="${escapeHtml(q)}" />
              <select id="crm-type" class="input" style="width:120px">
                <option value="">Tipo</option>
                <option value="PF" ${typeFilter === 'PF' ? 'selected' : ''}>PF</option>
                <option value="PJ" ${typeFilter === 'PJ' ? 'selected' : ''}>PJ</option>
              </select>
              <select id="crm-vip" class="input" style="width:140px">
                <option value="">Segmento</option>
                ${['standard', 'gold', 'platinum', 'corporate']
                  .map((v) => `<option value="${v}" ${vipFilter === v ? 'selected' : ''}>${v}</option>`)
                  .join('')}
              </select>
              <button id="crm-search" class="btn btn-primary">Buscar</button>
            </div>
            <div class="btn-group">
              <button class="btn btn-sm" id="pg-prev" ${page <= 1 ? 'disabled' : ''}>Anterior</button>
              <span class="muted">Pág. ${res.page}/${totalPages}</span>
              <button class="btn btn-sm" id="pg-next" ${page >= totalPages ? 'disabled' : ''}>Próxima</button>
            </div>
          </div>
          <div class="table-wrap">
            <table class="data-table">
              <thead>
                <tr>
                  <th>Cliente</th>
                  <th>Tipo</th>
                  <th>Documento</th>
                  <th>Contato</th>
                  <th>Segmento</th>
                  <th class="text-right">Crédito Carteira</th>
                  <th>Ações</th>
                </tr>
              </thead>
              <tbody>
                ${
                  res.items.length === 0
                    ? `<tr><td colspan="7" class="empty-state">${res.total ? 'Ajuste a busca para encontrar um cliente.' : 'Cadastre um cliente para preparar a primeira viagem.'} <button type="button" class="btn btn-primary btn-sm" data-empty-action="#btn-new-cust">Cadastrar cliente</button></td></tr>`
                    : res.items
                        .map(
                          (c) => `
                    <tr>
                      <td><strong>${escapeHtml(c.name)}</strong><div class="muted" style="font-size:11.5px">${escapeHtml(c.acquisition_channel)}</div></td>
                      <td><span class="badge badge-neutral">${escapeHtml(c.type)}</span></td>
                      <td class="mono">${escapeHtml(formatDocument(c.document))}</td>
                      <td>${escapeHtml(c.email)}<div class="muted">${escapeHtml(c.phone)}</div></td>
                      <td>${statusBadge(c.vip_tier)}</td>
                      <td class="text-right mono">${formatMoney(c.wallet_credit_cents)}</td>
                      <td>
                        <div class="btn-group">
                          <button class="btn btn-sm btn-primary" data-ov-id="${c.id}">Visão 360º</button>
                          ${canWriteCustomer ? `<button class="btn btn-sm" data-edit-id="${c.id}">Editar</button>` : ''}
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
      `;

      container.querySelector('#crm-search')?.addEventListener('click', () => {
        q = (container.querySelector('#crm-q') as HTMLInputElement).value.trim();
        typeFilter = (container.querySelector('#crm-type') as HTMLSelectElement).value;
        vipFilter = (container.querySelector('#crm-vip') as HTMLSelectElement).value;
        page = 1;
        void draw();
      });
      container.querySelector('#pg-prev')?.addEventListener('click', () => {
        if (page > 1) {
          page--;
          void draw();
        }
      });
      container.querySelector('#pg-next')?.addEventListener('click', () => {
        if (page < totalPages) {
          page++;
          void draw();
        }
      });
      container.querySelector('#btn-new-cust')?.addEventListener('click', () => {
        openCustomerFormModal(null, () => void draw());
      });
      container.querySelectorAll('[data-edit-id]').forEach((btn) => {
        btn.addEventListener('click', () => {
          const cid = Number((btn as HTMLElement).dataset.editId);
          const cust = res.items.find((x) => x.id === cid) ?? null;
          if (cust) openCustomerFormModal(cust, () => void draw());
        });
      });
      container.querySelectorAll('[data-ov-id]').forEach((btn) => {
        btn.addEventListener('click', () => {
          const cid = Number((btn as HTMLElement).dataset.ovId);
          void openCustomerOverviewDrawer(cid, () => void draw());
        });
      });
    } else {
      const travelers = await apiRequest<TravelerRow[]>('GET', '/api/travelers');
      container.innerHTML = `
        <div class="tabs">
          <button class="tab-btn" data-tab="customers">Clientes PF / PJ</button>
          <button class="tab-btn active" data-tab="travelers">Passageiros & Documentos</button>
        </div>
        <div class="card">
          <div class="card-header">
            <h2 class="card-title">Cadastro de Viajantes (${travelers.length})</h2>
            ${canWriteTraveler ? '<button class="btn btn-primary" id="btn-new-tr">+ Novo Passageiro Avulso</button>' : ''}
          </div>
          <div class="table-wrap">
            <table class="data-table">
              <thead>
                <tr>
                  <th>ID</th>
                  <th>Nome</th>
                  <th>Categoria</th>
                  <th>Nascimento</th>
                  <th>CPF</th>
                  <th>Preferências</th>
                  <th>Ações</th>
                </tr>
              </thead>
              <tbody>
                ${
                  travelers.length === 0
                    ? '<tr><td colspan="7" class="empty-state">Cadastre o primeiro passageiro para preparar a viagem. <button type="button" class="btn btn-primary btn-sm" data-empty-action="#btn-new-tr">Cadastrar passageiro</button></td></tr>'
                    : travelers
                        .map(
                          (t) => `
                    <tr>
                      <td class="mono">#${t.id}</td>
                      <td><strong>${escapeHtml(t.full_name)}</strong></td>
                      <td><span class="badge badge-neutral">${escapeHtml(t.category)}</span></td>
                      <td class="mono">${formatDate(t.birth_date)}</td>
                      <td class="mono">${t.cpf ? escapeHtml(formatDocument(t.cpf)) : '-'}</td>
                      <td>${escapeHtml(t.seat_preference ?? '-')} / ${escapeHtml(t.meal_preference ?? '-')}</td>
                      <td>
                        <div class="btn-group">
                          <button class="btn btn-sm btn-primary" data-doc-tr="${t.id}">Documentos</button>
                          <button class="btn btn-sm" data-loy-tr="${t.id}">Milhas</button>
                          ${canWriteTraveler ? `<button class="btn btn-sm" data-edit-tr="${t.id}">Editar</button>` : ''}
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
      `;

      container.querySelector('#btn-new-tr')?.addEventListener('click', () => {
        openTravelerModal(null, () => void draw());
      });
      container.querySelectorAll('[data-doc-tr]').forEach((btn) => {
        btn.addEventListener('click', () => {
          const tid = Number((btn as HTMLElement).dataset.docTr);
          const tr = travelers.find((x) => x.id === tid);
          if (tr) openDocumentsModal(tr);
        });
      });
      container.querySelectorAll('[data-loy-tr]').forEach((btn) => {
        btn.addEventListener('click', () => {
          const tid = Number((btn as HTMLElement).dataset.loyTr);
          const tr = travelers.find((x) => x.id === tid);
          if (tr) openLoyaltyModal(tr);
        });
      });
      container.querySelectorAll('[data-edit-tr]').forEach((btn) => {
        btn.addEventListener('click', () => {
          const tid = Number((btn as HTMLElement).dataset.editTr);
          const tr = travelers.find((x) => x.id === tid);
          if (tr) openTravelerModal(tr.customer_id, () => void draw(), tr);
        });
      });
    }

    container.querySelectorAll('[data-tab]').forEach((btn) => {
      btn.addEventListener('click', () => {
        tab = (btn as HTMLElement).dataset.tab as 'customers' | 'travelers';
        void draw();
      });
    });
  };

  await draw();
  if (initialCustomerId && Number.isInteger(initialCustomerId) && initialCustomerId > 0) {
    void openCustomerOverviewDrawer(initialCustomerId, () => void draw());
  }
}
