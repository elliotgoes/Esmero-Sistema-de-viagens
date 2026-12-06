import { apiDownload, apiRequest } from '../api.js';
import { closeOverlay, escapeHtml, formatDate, formatMoney, openModal, parseMoneyToCents, showToast, statusBadge } from '../ui.js';
function errorMessage(error) {
    return error instanceof Error ? error.message : 'Não foi possível concluir.';
}
export function bankView() {
    let accountId = 0;
    let status = 'pendente';
    let page = 1;
    let rows = [];
    let accounts = [];
    const redraw = async (root) => {
        accounts = await apiRequest('GET', '/api/finance/bank-accounts');
        if (!accounts.some((account) => account.id === accountId))
            accountId = accounts[0]?.id ?? 0;
        const result = accountId
            ? await apiRequest('GET', `/api/finance/reconciliation?bank_account_id=${accountId}&status=${status}&page=${page}`)
            : { items: [], page, has_more: false };
        rows = result.items;
        root.innerHTML = `
      <section class="card"><div class="card-header"><h2 class="card-title">Contas bancárias</h2>
        <button class="btn ${accounts.length ? '' : 'btn-primary'}" type="button" id="bank-add">Cadastrar conta</button></div>
        ${accounts.length ? `<div class="kpi-grid">${accounts.map((a) => `<div class="kpi-card"><span class="kpi-label">${escapeHtml(a.name)}</span><strong class="kpi-value money">${formatMoney(a.balance_cents)}</strong>
          <span class="kpi-sub">Saldo conciliado</span></div>`).join('')}</div>` :
            '<p class="empty-state">Cadastre uma conta para importar o primeiro extrato.</p>'}
      </section>
      ${accounts.length ? `<section class="card"><h2 class="card-title">Conciliar extrato</h2>
        <div class="form-grid">
          <div class="field"><label for="bank-account">Conta</label><select class="input" id="bank-account">${accounts.map((a) => `<option value="${a.id}" ${a.id === accountId ? 'selected' : ''}>${escapeHtml(a.name)}</option>`).join('')}</select></div>
          <div class="field"><label for="bank-status">Situação</label><select class="input" id="bank-status">${['pendente', 'conciliado', 'ignorado', 'todos'].map((value) => `<option value="${value}" ${value === status ? 'selected' : ''}>${value}</option>`).join('')}</select></div>
          <div class="field bank-drop" id="bank-drop"><label for="bank-file">Escolha ou arraste um extrato OFX ou CSV</label>
            <input type="file" class="input" id="bank-file" accept=".ofx,.csv" /></div>
        </div>
        <p role="status" id="bank-feedback"></p>
        ${rows.length ? `<div class="table-wrap"><table class="data-table"><thead><tr><th>Data</th><th>Lançamento</th><th>Valor</th><th>Situação</th><th>Ações</th></tr></thead>
          <tbody>${rows.map((entry) => `<tr><td>${formatDate(entry.posted_at)}</td><td>${escapeHtml(entry.description)}</td>
            <td class="money">${formatMoney(entry.amount_cents)}</td><td>${statusBadge(entry.status)}</td>
            <td>${entry.status === 'pendente' ? `<button type="button" class="btn btn-sm ${entry.suggestions.length ? 'btn-primary' : ''}" data-bank-match="${entry.id}">${entry.suggestions.length ? 'Ver sugestão' : 'Buscar correspondência'}</button>
              <button type="button" class="btn btn-sm" data-bank-ignore="${entry.id}">Ignorar</button>` : ''}</td></tr>`).join('')}</tbody></table></div>`
            : '<p class="empty-state">Nenhum lançamento nesta situação. Importe um extrato ou mude o filtro acima.</p>'}
        <div class="btn-group"><button type="button" class="btn btn-sm" id="bank-prev" ${page === 1 ? 'disabled' : ''}>Anterior</button>
          <button type="button" class="btn btn-sm" id="bank-next" ${result.has_more ? '' : 'disabled'}>Próxima</button></div>
      </section>` : ''}
    `;
        root.querySelector('#bank-add')?.addEventListener('click', () => {
            openModal({ title: 'Cadastrar conta bancária',
                bodyHtml: `<form id="bank-form" class="form-grid">
          <div class="field"><label for="bank-name">Nome da conta</label><input class="input" id="bank-name" name="name" required /></div>
          <div class="field"><label for="bank-code">Código do banco</label><input class="input" id="bank-code" name="bank_code" inputmode="numeric" /></div>
          <div class="field"><label for="bank-agency">Agência</label><input class="input" id="bank-agency" name="agency_number" inputmode="numeric" /></div>
          <div class="field"><label for="bank-number">Número da conta</label><input class="input" id="bank-number" name="account_number" /></div>
          <div class="field"><label for="bank-balance">Saldo inicial em reais</label><input class="input" id="bank-balance" name="balance" inputmode="decimal" value="0,00" /></div>
          <p id="bank-form-error" role="alert"></p></form>`,
                footerHtml: '<button class="btn btn-primary" type="submit" form="bank-form">Salvar conta</button>',
                onMount(box) {
                    box.querySelector('#bank-form')?.addEventListener('submit', async (event) => {
                        event.preventDefault();
                        const form = new FormData(event.currentTarget);
                        try {
                            const payload = Object.fromEntries(form);
                            const raw = String(payload.balance ?? '').trim();
                            if (raw && !/^-?(?:\d+|\d{1,3}(?:\.\d{3})+)(?:,\d{1,2})?$/.test(raw)) {
                                throw new Error('Informe um valor como 150,00.');
                            }
                            const created = await apiRequest('POST', '/api/finance/bank-accounts', {
                                name: payload.name, bank_code: payload.bank_code, agency_number: payload.agency_number,
                                account_number: payload.account_number, initial_balance_cents: raw ? parseMoneyToCents(raw) : 0,
                            });
                            accountId = created.id;
                            page = 1;
                            closeOverlay();
                            await redraw(root);
                        }
                        catch (error) {
                            box.querySelector('#bank-form-error').textContent = errorMessage(error);
                        }
                    });
                },
            });
        });
        root.querySelector('#bank-account')?.addEventListener('change', (ev) => {
            accountId = Number(ev.target.value);
            page = 1;
            void refresh(root);
        });
        root.querySelector('#bank-status')?.addEventListener('change', (ev) => {
            status = ev.target.value;
            page = 1;
            void refresh(root);
        });
        root.querySelector('#bank-prev')?.addEventListener('click', () => { page--; void refresh(root); });
        root.querySelector('#bank-next')?.addEventListener('click', () => { page++; void refresh(root); });
        async function importFile(file) {
            if (!file)
                return;
            const feedback = root.querySelector('#bank-feedback');
            feedback.textContent = 'Importando extrato…';
            try {
                const format = file.name.split('.').at(-1)?.toLowerCase();
                if (format !== 'ofx' && format !== 'csv')
                    throw new Error('Selecione um arquivo OFX ou CSV.');
                if (file.size > 240_000)
                    throw new Error('O arquivo precisa ter até 240 KB. Exporte um período menor.');
                const bytes = await file.arrayBuffer();
                let content;
                try {
                    content = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
                }
                catch {
                    content = new TextDecoder('windows-1252').decode(bytes);
                }
                const result = await apiRequest('POST', '/api/finance/bank-statements/import', {
                    bank_account_id: accountId, format, content,
                });
                status = 'pendente';
                page = 1;
                await redraw(root);
                root.querySelector('#bank-feedback').textContent = `${result.imported} importados. ${result.duplicates} repetidos.`;
            }
            catch (error) {
                feedback.textContent = errorMessage(error);
            }
        }
        root.querySelector('#bank-file')?.addEventListener('change', (ev) => void importFile(ev.target.files?.[0]));
        const drop = root.querySelector('#bank-drop');
        drop?.addEventListener('dragover', (ev) => ev.preventDefault());
        drop?.addEventListener('drop', (ev) => {
            ev.preventDefault();
            void importFile(ev.dataTransfer?.files[0]);
        });
        root.querySelectorAll('[data-bank-match]').forEach((button) => {
            button.addEventListener('click', async () => {
                const entry = rows.find((row) => row.id === Number(button.dataset.bankMatch));
                if (!entry)
                    return;
                try {
                    const incoming = entry.direction === 'entrada';
                    const type = incoming ? 'receivable' : 'payable';
                    const candidates = await apiRequest('GET', incoming ? '/api/receivables' : '/api/payables');
                    const exact = candidates.filter((row) => ['pendente', 'atrasado', 'parcial'].includes(row.status) &&
                        row.amount_cents - (row.paid_cents ?? 0) === Math.abs(entry.amount_cents));
                    const selected = entry.suggestions.length === 1 ? entry.suggestions[0]?.entity_id : null;
                    openModal({ title: 'Confirmar conciliação',
                        bodyHtml: `<p>${escapeHtml(entry.description)} · <strong class="money">${formatMoney(entry.amount_cents)}</strong></p>
              ${exact.length ? `<form id="bank-match-form"><div class="field"><label for="bank-target">${incoming ? 'Parcela a receber' : 'Repasse ao fornecedor'}</label>
              <select class="input" id="bank-target" name="target" required><option value="">Selecione o lançamento</option>
              ${exact.map((row) => `<option value="${row.id}" ${selected === row.id ? 'selected' : ''}>
                ${escapeHtml(row.booking_code)} · ${escapeHtml(row.description ?? 'Parcela ' + row.installment_no)} · ${formatDate(row.due_date)}</option>`).join('')}</select></div>
              <p>A confirmação registra a baixa e atualiza o saldo conciliado.</p><p id="bank-match-error" role="alert"></p></form>`
                            : '<p>Nenhuma parcela ou repasse em aberto tem esse valor. Confira as contas a pagar e a receber antes de voltar.</p>'}`,
                        footerHtml: exact.length ? '<button class="btn btn-primary" type="submit" form="bank-match-form">Conciliar e dar baixa</button>' : '',
                        onMount(box) {
                            box.querySelector('#bank-match-form')?.addEventListener('submit', async (ev) => {
                                ev.preventDefault();
                                const form = new FormData(ev.currentTarget);
                                try {
                                    await apiRequest('POST', `/api/finance/reconciliation/${entry.id}/match`, {
                                        matched_entity_type: type, matched_entity_id: Number(form.get('target')),
                                    });
                                    closeOverlay();
                                    showToast('Lançamento conciliado.', 'success');
                                    await redraw(root);
                                }
                                catch (error) {
                                    box.querySelector('#bank-match-error').textContent = errorMessage(error);
                                }
                            });
                        },
                    });
                }
                catch (error) {
                    showToast(errorMessage(error), 'error');
                }
            });
        });
        root.querySelectorAll('[data-bank-ignore]').forEach((button) => {
            button.addEventListener('click', async () => {
                try {
                    await apiRequest('POST', `/api/finance/reconciliation/${Number(button.dataset.bankIgnore)}/match`, { matched_entity_type: 'ignorado' });
                    showToast('Lançamento marcado como ignorado.', 'info');
                    await redraw(root);
                }
                catch (error) {
                    showToast(errorMessage(error), 'error');
                }
            });
        });
    };
    const refresh = async (root) => {
        try {
            await redraw(root);
        }
        catch (error) {
            root.innerHTML = `<p class="alert-banner danger">${escapeHtml(errorMessage(error))}</p>`;
        }
    };
    return refresh;
}
export function fiscalView() {
    const now = new Date();
    let month = now.getFullYear() + '-' + String(now.getMonth() + 1).padStart(2, '0');
    return async (root) => {
        root.innerHTML = `<section class="card"><h2 class="card-title">Resumo fiscal para NFS-e</h2>
      <div class="field"><label for="fiscal-month">Mês dos pagamentos</label>
      <input class="input" type="month" id="fiscal-month" value="${month}" /></div>
      <div id="fiscal-result" aria-live="polite"></div></section>`;
        const result = root.querySelector('#fiscal-result');
        async function update() {
            const requested = month;
            result.textContent = 'Carregando resumo…';
            try {
                const data = await apiRequest('GET', '/api/finance/fiscal-summary?month=' + encodeURIComponent(month));
                if (requested !== month)
                    return;
                result.innerHTML = `<div class="kpi-grid">${[
                    ['Receita bruta recebida', data.gross_revenue_cents], ['Repasses pagos', data.supplier_transfers_cents],
                    ['Base operacional de intermediação', data.intermediation_base_cents],
                ].map(([label, value]) => `<div class="kpi-card"><span class="kpi-label">${label}</span><strong class="kpi-value money">${formatMoney(Number(value))}</strong></div>`).join('')}</div>
        <p>Resumo por regime de caixa para conferência com os documentos fiscais.</p>
        <div class="btn-group"><button class="btn btn-primary" type="button" data-fiscal-export="csv">Baixar CSV</button>
          <button class="btn" type="button" data-fiscal-export="json">Baixar JSON</button></div>`;
                result.querySelectorAll('[data-fiscal-export]').forEach((button) => {
                    button.addEventListener('click', async () => {
                        const csv = button.dataset.fiscalExport === 'csv';
                        if (csv) {
                            try {
                                await apiDownload('/api/finance/fiscal-summary?format=csv&month=' + encodeURIComponent(data.month), 'resumo-fiscal-' + data.month + '.csv');
                            }
                            catch (error) {
                                showToast(errorMessage(error), 'error');
                            }
                            return;
                        }
                        const url = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' }));
                        const link = document.createElement('a');
                        link.href = url;
                        link.download = 'resumo-fiscal-' + data.month + '.json';
                        link.click();
                        window.setTimeout(() => URL.revokeObjectURL(url), 1000);
                    });
                });
            }
            catch (error) {
                if (requested === month)
                    result.textContent = errorMessage(error);
            }
        }
        root.querySelector('#fiscal-month')?.addEventListener('change', (ev) => {
            month = ev.target.value;
            if (month)
                void update();
        });
        await update();
    };
}
