import { apiRequest } from './api.js';
import { closeOverlay, escapeHtml, formatDocument, openModal, statusBadge } from './ui.js';
export function openCommandPalette(router) {
    let activeIdx = 0;
    let items = [];
    let timer = null;
    openModal({
        title: 'Busca Global (Ctrl+K)',
        bodyHtml: `
      <input id="cmdk-input" class="input" type="search" placeholder="Digite nome, CPF/CNPJ, passaporte, código VYQ/VYR, destino ou PNR..." autocomplete="off" />
      <div id="cmdk-results" class="cmdk-list">
        <div class="empty-state">Digite ao menos 2 caracteres para buscar no sistema.</div>
      </div>
    `,
        footerHtml: `<span class="muted" style="font-size:12px">Use ↑ ↓ para navegar, Enter para abrir e Esc para fechar.</span>`,
        onMount(box) {
            const input = box.querySelector('#cmdk-input');
            const resultsEl = box.querySelector('#cmdk-results');
            const navigateEntry = (idx) => {
                const target = items[idx];
                if (!target)
                    return;
                closeOverlay();
                router.navigate(target.path);
            };
            const renderList = () => {
                if (items.length === 0) {
                    resultsEl.innerHTML = '<div class="empty-state">Nenhum resultado encontrado.</div>';
                    return;
                }
                let html = '';
                let lastGroup = '';
                items.forEach((entry, idx) => {
                    if (entry.group !== lastGroup) {
                        lastGroup = entry.group;
                        html += `<div class="cmdk-group">${escapeHtml(entry.group)}</div>`;
                    }
                    html += `
            <button type="button" class="cmdk-row ${idx === activeIdx ? 'active' : ''}" data-cmdk-idx="${idx}">
              <div>
                <strong>${escapeHtml(entry.title)}</strong>
                <div class="muted" style="font-size:12px">${escapeHtml(entry.subtitle)}</div>
              </div>
              <div>${entry.badgeHtml}</div>
            </button>
          `;
                });
                resultsEl.innerHTML = html;
                resultsEl.querySelectorAll('[data-cmdk-idx]').forEach((btn) => {
                    btn.addEventListener('click', () => {
                        navigateEntry(Number(btn.dataset.cmdkIdx));
                    });
                });
            };
            const runSearch = async (query) => {
                const trimmed = query.trim();
                if (trimmed.length < 2) {
                    items = [];
                    resultsEl.innerHTML =
                        '<div class="empty-state">Digite ao menos 2 caracteres para buscar no sistema.</div>';
                    return;
                }
                try {
                    const data = await apiRequest('GET', `/api/search?q=${encodeURIComponent(trimmed)}`);
                    const next = [];
                    for (const c of data.customers) {
                        next.push({
                            group: 'Clientes',
                            path: `/crm?customer_id=${c.id}`,
                            title: c.name,
                            subtitle: `${c.type} — ${formatDocument(c.document)}`,
                            badgeHtml: statusBadge(c.vip_tier),
                        });
                    }
                    for (const t of data.travelers) {
                        next.push({
                            group: 'Passageiros',
                            path: t.customer_id ? `/crm?customer_id=${t.customer_id}` : '/crm?tab=travelers',
                            title: t.full_name,
                            subtitle: `Categoria ${t.category}`,
                            badgeHtml: `<span class="badge badge-neutral">${escapeHtml(t.category)}</span>`,
                        });
                    }
                    for (const q of data.quotes) {
                        next.push({
                            group: 'Cotações',
                            path: `/quotes/${q.id}`,
                            title: `${q.code} (v${q.version}) — ${q.title}`,
                            subtitle: q.destination,
                            badgeHtml: statusBadge(q.status),
                        });
                    }
                    for (const b of data.bookings) {
                        next.push({
                            group: 'Reservas',
                            path: `/bookings/${b.id}`,
                            title: `${b.code} — ${b.title}`,
                            subtitle: `${b.destination} (${b.departure_date})`,
                            badgeHtml: statusBadge(b.status),
                        });
                    }
                    items = next;
                    activeIdx = 0;
                    renderList();
                }
                catch (err) {
                    resultsEl.innerHTML = `<div class="alert-banner danger">${escapeHtml(err instanceof Error ? err.message : 'Erro na busca')}</div>`;
                }
            };
            input.addEventListener('input', () => {
                if (timer !== null)
                    window.clearTimeout(timer);
                timer = window.setTimeout(() => void runSearch(input.value), 180);
            });
            input.addEventListener('keydown', (ev) => {
                if (items.length === 0)
                    return;
                if (ev.key === 'ArrowDown') {
                    ev.preventDefault();
                    activeIdx = (activeIdx + 1) % items.length;
                    renderList();
                }
                else if (ev.key === 'ArrowUp') {
                    ev.preventDefault();
                    activeIdx = (activeIdx - 1 + items.length) % items.length;
                    renderList();
                }
                else if (ev.key === 'Enter') {
                    ev.preventDefault();
                    navigateEntry(activeIdx);
                }
            });
            window.setTimeout(() => input.focus(), 20);
        },
    });
}
