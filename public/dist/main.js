import { apiRequest } from './api.js';
import { openCommandPalette } from './command_palette.js';
import { HashRouter } from './router.js';
import { clearSession, getCurrentUser, getToken, hasAnyRole, setCurrentUser, setSession, } from './state.js';
import { applyAgencyBranding, applyTheme, closeOverlay, escapeHtml, getCurrentTheme, iconSvg, installFormGuidance, openModal, showToast, toggleTheme, } from './ui.js';
import { renderAuditPage, renderLoginPage, renderUsersPage } from './views/auth.js';
import { renderBookingDetailPage, renderBookingsListPage } from './views/bookings.js';
import { renderCalendarPage } from './views/calendar.js';
import { renderCatalogPage } from './views/catalog.js';
import { renderCrmPage } from './views/crm.js';
import { renderDashboardPage } from './views/dashboard.js';
import { renderFinancePage } from './views/finance.js';
import { renderOperationsPage } from './views/operations.js';
import { renderPublicProposalPage, renderPublicTrackPage, renderPublicVoucherPage } from './views/public_portal.js';
import { renderQuoteDetailPage, renderQuotesListPage } from './views/quotes.js';
import { renderPublicPackagePage, renderPublicPackagesPage } from './views/storefront.js';
const ALL_ROLES = ['admin', 'gerente', 'consultor', 'financeiro', 'operacional'];
const NAV_ITEMS = [
    { section: 'Operação', label: 'Dashboard & Alertas', path: '/dashboard', icon: 'dashboard', roles: ALL_ROLES },
    { label: 'Agenda Operacional', path: '/calendar', icon: 'calendar', roles: ALL_ROLES },
    { label: 'CRM & Passageiros', path: '/crm', icon: 'crm', roles: ALL_ROLES },
    { label: 'Catálogo & Câmbio', path: '/catalog', icon: 'catalog', roles: ALL_ROLES },
    { label: 'Cotações & Roteiros', path: '/quotes', icon: 'quotes', roles: ['admin', 'gerente', 'consultor', 'operacional'] },
    { label: 'Reservas & Vouchers', path: '/bookings', icon: 'bookings', roles: ALL_ROLES },
    { section: 'Gestão', label: 'Financeiro Duplo', path: '/finance', icon: 'finance', roles: ['admin', 'gerente', 'financeiro'] },
    { label: 'Corporativo & Pós-Venda', path: '/operations', icon: 'corp', roles: ALL_ROLES },
    { section: 'Administração', label: 'Equipe & RBAC', path: '/users', icon: 'admin', roles: ['admin', 'gerente'] },
    { label: 'Auditoria', path: '/audit', icon: 'alerts', roles: ['admin', 'gerente', 'financeiro'] },
];
const router = new HashRouter();
let mountedUserId = null;
function openChangePasswordModal(required = false) {
    openModal({
        title: required ? 'Troca obrigatória de senha' : 'Alterar Própria Senha',
        dismissible: !required,
        bodyHtml: `
      ${required ? '<p>Defina uma nova senha para acessar o VoyageCore.</p>' : ''}
      <form id="form-change-pass" class="form-grid">
        <div class="field" style="grid-column:1/-1">
          <label>Senha Atual</label>
          <input class="input" name="current_password" type="password" required />
        </div>
        <div class="field">
          <label>Nova Senha (mín. 8 caracteres)</label>
          <input class="input" name="new_password" type="password" minlength="8" required />
        </div>
        <div class="field">
          <label>Confirmar Nova Senha</label>
          <input class="input" name="confirm_password" type="password" minlength="8" required />
        </div>
      </form>
    `,
        footerHtml: `
      <button class="btn" type="button" id="m-c">${required ? 'Sair' : 'Cancelar'}</button>
      <button class="btn btn-primary" type="submit" form="form-change-pass">Atualizar Senha</button>
    `,
        onMount(box) {
            box.querySelector('[name="current_password"]')?.focus();
            box.querySelector('#m-c')?.addEventListener('click', () => {
                if (required)
                    void signOut();
                else
                    closeOverlay();
            });
            box.querySelector('#form-change-pass')?.addEventListener('submit', async (ev) => {
                ev.preventDefault();
                const fd = new FormData(ev.currentTarget);
                const currentPassword = String(fd.get('current_password') ?? '');
                const newPassword = String(fd.get('new_password') ?? '');
                const confirmPassword = String(fd.get('confirm_password') ?? '');
                if (newPassword !== confirmPassword) {
                    showToast('Confirmação de senha não confere', 'error');
                    return;
                }
                try {
                    const result = await apiRequest('PATCH', '/api/auth/password', {
                        current_password: currentPassword,
                        new_password: newPassword,
                    });
                    const user = getCurrentUser();
                    if (user && result.token)
                        setSession(result.token, { ...user, must_change_password: false });
                    closeOverlay();
                    showToast('Senha alterada com sucesso!', 'success');
                    if (required)
                        await router.resolve();
                }
                catch (err) {
                    showToast(err instanceof Error ? err.message : 'Erro ao alterar senha', 'error');
                }
            });
        },
    });
}
async function signOut() {
    try {
        await apiRequest('POST', '/api/auth/logout', {});
    }
    catch {
        // Local session cleanup also applies when the token is expired.
    }
    finally {
        mountedUserId = null;
        clearSession();
        closeOverlay();
        router.navigate('/login');
    }
}
function renderShell(activePath, title) {
    const root = document.getElementById('app');
    const user = getCurrentUser();
    if (!root || !user)
        return null;
    const existingContent = root.querySelector('#page-content');
    if (existingContent && mountedUserId === user.id) {
        const titleEl = root.querySelector('.topbar-title');
        if (titleEl)
            titleEl.textContent = title;
        root.querySelectorAll('[data-nav]').forEach((btn) => {
            const target = btn.dataset.nav ?? '';
            const active = activePath === target || activePath.startsWith(`${target}/`);
            btn.classList.toggle('active', active);
        });
        root.querySelector('#sidebar')?.classList.remove('open');
        root.querySelector('#sidebar-backdrop')?.classList.remove('open');
        return existingContent;
    }
    mountedUserId = user.id;
    let currentSection = '';
    const navHtml = NAV_ITEMS.filter((item) => hasAnyRole(item.roles))
        .map((item) => {
        let sectionHtml = '';
        if (item.section && item.section !== currentSection) {
            currentSection = item.section;
            sectionHtml = `<div class="nav-section">${escapeHtml(item.section)}</div>`;
        }
        const isActive = activePath === item.path || activePath.startsWith(`${item.path}/`);
        return `${sectionHtml}<button type="button" class="nav-item ${isActive ? 'active' : ''}" data-nav="${item.path}">${iconSvg(item.icon)}<span>${escapeHtml(item.label)}</span></button>`;
    })
        .join('');
    root.innerHTML = `
    <div class="shell">
      <aside class="sidebar" id="sidebar">
        <div class="sidebar-brand">
          ${iconSvg('bookings')}
          <span id="sidebar-brand-name">VoyageCore</span>
        </div>
        <nav class="sidebar-nav">${navHtml}</nav>
        <div class="sidebar-footer">
          <div>${escapeHtml(user.name)}</div>
          <div class="mono">Alçada desc: ${user.max_discount_pct}%</div>
        </div>
      </aside>
      <div class="sidebar-backdrop" id="sidebar-backdrop"></div>
      <div class="main-area">
        <header class="topbar">
          <div class="topbar-left">
            <button type="button" class="menu-toggle" id="menu-toggle">Menu</button>
            <h1 class="topbar-title">${escapeHtml(title)}</h1>
          </div>
          <div class="topbar-user">
            <button type="button" class="btn btn-sm" id="btn-cmdk" aria-label="Busca global (Ctrl+K)">${iconSvg('search')}<span>Buscar (Ctrl+K)</span></button>
            <button type="button" class="btn btn-sm" id="btn-theme-toggle">${getCurrentTheme() === 'dark' ? 'Tema Claro' : 'Tema Escuro'}</button>
            <span class="badge badge-info">${escapeHtml(user.role)}</span>
            <span class="muted">${escapeHtml(user.email)}</span>
            <button type="button" class="btn btn-sm" id="btn-change-pass">Senha</button>
            <button type="button" class="btn btn-sm" id="btn-logout">Sair</button>
          </div>
        </header>
        <main class="page-content" id="page-content"></main>
      </div>
    </div>
  `;
    void apiRequest('GET', '/api/public/agency')
        .then((settings) => applyAgencyBranding(settings))
        .catch(() => { });
    const themeBtn = root.querySelector('#btn-theme-toggle');
    themeBtn?.addEventListener('click', () => {
        const next = toggleTheme();
        themeBtn.textContent = next === 'dark' ? 'Tema Claro' : 'Tema Escuro';
    });
    const sidebar = root.querySelector('#sidebar');
    const backdrop = root.querySelector('#sidebar-backdrop');
    const toggleSidebar = (open) => {
        const next = open ?? !sidebar?.classList.contains('open');
        sidebar?.classList.toggle('open', next);
        backdrop?.classList.toggle('open', next);
    };
    root.querySelector('#menu-toggle')?.addEventListener('click', () => toggleSidebar());
    backdrop?.addEventListener('click', () => toggleSidebar(false));
    root.querySelectorAll('[data-nav]').forEach((btn) => {
        btn.addEventListener('click', () => {
            toggleSidebar(false);
            const target = btn.dataset.nav;
            if (target)
                router.navigate(target);
        });
    });
    root.querySelector('#btn-cmdk')?.addEventListener('click', () => openCommandPalette(router));
    root.querySelector('#btn-change-pass')?.addEventListener('click', () => openChangePasswordModal());
    root.querySelector('#btn-logout')?.addEventListener('click', () => {
        void signOut();
    });
    return root.querySelector('#page-content');
}
function protect(title, roles, renderFn) {
    return async (params) => {
        if (!getToken() || !getCurrentUser()) {
            mountedUserId = null;
            router.navigate('/login');
            return;
        }
        if (getCurrentUser()?.must_change_password) {
            mountedUserId = null;
            document.getElementById('app')?.replaceChildren();
            openChangePasswordModal(true);
            return;
        }
        const cleanPath = (router.currentPath().split('?')[0] ?? '/dashboard');
        const container = renderShell(cleanPath, title);
        if (!container)
            return;
        if (!hasAnyRole(roles)) {
            container.innerHTML = `
        <div class="card">
          <div class="card-header"><h2 class="card-title">Acesso Negado (403)</h2></div>
          <div class="alert-banner danger">
            Perfil <strong>${escapeHtml(getCurrentUser()?.role ?? '')}</strong> não autorizado para <strong>${escapeHtml(title)}</strong>.
          </div>
          <button type="button" class="btn btn-primary" id="btn-denied-dash">Voltar ao Dashboard</button>
        </div>
      `;
            container.querySelector('#btn-denied-dash')?.addEventListener('click', () => router.navigate('/dashboard'));
            return;
        }
        try {
            await renderFn(container, params);
        }
        catch (err) {
            const msg = err instanceof Error ? err.message : 'Erro ao carregar tela';
            container.innerHTML = `<div class="alert-banner danger">${escapeHtml(msg)}</div>`;
        }
    };
}
router.register('/login', async () => {
    mountedUserId = null;
    closeOverlay();
    const root = document.getElementById('app');
    if (root)
        await renderLoginPage(root, router);
});
router.register('/public/proposal/:token', async (p) => {
    mountedUserId = null;
    closeOverlay();
    const root = document.getElementById('app');
    if (root)
        await renderPublicProposalPage(root, String(p.token ?? ''));
});
router.register('/public/voucher/:token', async (p) => {
    mountedUserId = null;
    closeOverlay();
    const root = document.getElementById('app');
    if (root)
        await renderPublicVoucherPage(root, String(p.token ?? ''));
});
router.register('/public/track', () => {
    mountedUserId = null;
    closeOverlay();
    const root = document.getElementById('app');
    if (root)
        renderPublicTrackPage(root);
});
router.register('/public/packages', async () => {
    mountedUserId = null;
    closeOverlay();
    const root = document.getElementById('app');
    if (root)
        await renderPublicPackagesPage(root);
});
router.register('/public/packages/:id', async (p) => {
    mountedUserId = null;
    closeOverlay();
    const root = document.getElementById('app');
    if (root)
        await renderPublicPackagePage(root, String(p.id ?? ''));
});
router.register('/dashboard', protect('Dashboard Executivo & Alertas', ALL_ROLES, (c) => renderDashboardPage(c, router)));
router.register('/calendar', protect('Agenda Operacional & Financeira', ALL_ROLES, (c) => renderCalendarPage(c, router)));
router.register('/crm', protect('CRM 360º & Passageiros', ALL_ROLES, (c) => renderCrmPage(c)));
router.register('/catalog', protect('Fornecedores, Câmbio & Catálogo', ALL_ROLES, (c) => renderCatalogPage(c)));
router.register('/catalog/orders', protect('Pedidos da Vitrine', ['admin', 'gerente', 'consultor'], (c) => renderCatalogPage(c, 'orders')));
router.register('/quotes', protect('Cotações & Roteiros', ['admin', 'gerente', 'consultor', 'operacional'], (c) => renderQuotesListPage(c, router)));
router.register('/quotes/:id', protect('Workspace da Cotação', ['admin', 'gerente', 'consultor', 'operacional'], (c, p) => renderQuoteDetailPage(c, Number(p.id), router)));
router.register('/bookings', protect('Reservas & Operação', ALL_ROLES, (c) => renderBookingsListPage(c, router)));
router.register('/bookings/:id', protect('Detalhe da Reserva', ALL_ROLES, (c, p) => renderBookingDetailPage(c, Number(p.id), router)));
router.register('/finance', protect('Financeiro Duplo & DRE', ['admin', 'gerente', 'financeiro'], (c) => renderFinancePage(c, router)));
router.register('/operations', protect('Corporativo, Ocorrências & NPS', ALL_ROLES, (c) => renderOperationsPage(c, router)));
router.register('/users', protect('Equipe & Perfis RBAC', ['admin', 'gerente'], (c) => renderUsersPage(c)));
router.register('/audit', protect('Trilha de Auditoria', ['admin', 'gerente', 'financeiro'], (c) => renderAuditPage(c)));
window.addEventListener('keydown', (ev) => {
    if ((ev.ctrlKey || ev.metaKey) && ev.key.toLowerCase() === 'k') {
        const path = router.currentPath().split('?')[0] ?? '';
        const user = getCurrentUser();
        if (getToken() && user && !user.must_change_password && !path.startsWith('/public/') && path !== '/login') {
            ev.preventDefault();
            openCommandPalette(router);
        }
    }
});
async function bootstrap() {
    installFormGuidance();
    applyTheme(getCurrentTheme());
    router.start();
    const initialPath = router.currentPath().split('?')[0] ?? '';
    if (initialPath.startsWith('/public/')) {
        await router.resolve();
        return;
    }
    if (getToken()) {
        try {
            const me = await apiRequest('GET', '/api/auth/me');
            setCurrentUser(me);
        }
        catch {
            clearSession();
        }
    }
    if (!getToken() || !getCurrentUser()) {
        router.navigate('/login');
    }
    else {
        if (!window.location.hash || window.location.hash === '#/login') {
            router.navigate('/dashboard');
        }
        else {
            await router.resolve();
        }
    }
}
void bootstrap();
