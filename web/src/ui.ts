export interface AgencySettingsDto {
  trade_name: string;
  brand?: string;
  legal_name: string | null;
  cnpj: string | null;
  cadastur: string | null;
  email: string | null;
  phone: string | null;
  whatsapp: string | null;
  address: string | null;
  brand_color: string;
  footer_note: string | null;
  support_channel?: string | null;
  pix_key?: string | null;
  pix_merchant_name?: string | null;
  pix_city?: string | null;
}

export function installFormGuidance(): void {
  let fieldId = 0;
  const hydrate = () => {
    for (const field of document.querySelectorAll<HTMLElement>('.field')) {
      const label = field.querySelector<HTMLLabelElement>(':scope > label');
      const control = field.querySelector<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>('input:not([type="hidden"]),select,textarea');
      if (!label || !control) continue;
      if (!label.htmlFor && !label.contains(control)) {
        control.id ||= 'field-' + ++fieldId;
        label.htmlFor = control.id;
      }
      if (control instanceof HTMLInputElement && !control.inputMode && control.type === 'text') {
        if (/^(phone|whatsapp|emergency_phone)$/.test(control.name)) control.inputMode = 'tel';
        else if (/amount|price|cost|balance|fee|penalty/.test(control.name)) control.inputMode = 'decimal';
        else if (/^cnpj$|^cpf$|^points_balance$/.test(control.name)) control.inputMode = 'numeric';
      }
    }
    for (const button of document.querySelectorAll<HTMLButtonElement>('[data-empty-action]')) {
      const target = document.querySelector(button.dataset.emptyAction ?? '#unused');
      button.hidden = !target;
    }
  };
  const observer = new MutationObserver(hydrate);
  observer.observe(document.body, { childList: true, subtree: true });
  hydrate();

  const feedback = (event: Event) => {
    const control = event.target;
    if (!(control instanceof HTMLInputElement || control instanceof HTMLTextAreaElement || control instanceof HTMLSelectElement)) return;
    const field = control.closest('.field');
    if (!field || !control.willValidate || field.querySelector('.field-error:not([data-native-error])')) return;
    let error = field.querySelector<HTMLElement>('[data-native-error]');
    if (event.type === 'input' && !error) return;
    if (!control.validity.valid) {
      if (!error) {
        error = document.createElement('p');
        error.className = 'field-error';
        error.dataset.nativeError = '';
        error.id = 'field-message-' + ++fieldId;
        error.setAttribute('role', 'status');
        field.append(error);
        const description = control.getAttribute('aria-describedby');
        control.setAttribute('aria-describedby', [description, error.id].filter(Boolean).join(' '));
      }
      error.textContent = control.validity.valueMissing ? 'Preencha este campo para continuar.' : control.validationMessage;
      control.setAttribute('aria-invalid', 'true');
    } else if (error) {
      error.textContent = '';
      control.removeAttribute('aria-invalid');
    }
  };
  document.addEventListener('focusout', feedback);
  document.addEventListener('input', feedback);
  document.addEventListener('invalid', feedback, true);
  document.addEventListener('click', (event) => {
    if (!(event.target instanceof Element)) return;
    if (event.target.closest('#modal-root a[href^="#/"]')) closeOverlay();
    const trigger = event.target.closest<HTMLButtonElement>('[data-empty-action]');
    const target = trigger?.dataset.emptyAction ? document.querySelector<HTMLElement>(trigger.dataset.emptyAction) : null;
    if (target instanceof HTMLButtonElement) target.click();
    else if (target instanceof HTMLFormElement) target.querySelector<HTMLElement>('input, textarea, select')?.focus();
    else if (target) target.focus();
  });
}

const THEME_STORAGE_KEY = 'voyagecore_theme';

export function getCurrentTheme(): 'light' | 'dark' {
  const saved = localStorage.getItem(THEME_STORAGE_KEY);
  return saved === 'dark' ? 'dark' : 'light';
}

export function applyTheme(theme: 'light' | 'dark'): void {
  localStorage.setItem(THEME_STORAGE_KEY, theme);
  document.documentElement.setAttribute('data-theme', theme);
}

export function toggleTheme(): 'light' | 'dark' {
  const next = getCurrentTheme() === 'dark' ? 'light' : 'dark';
  applyTheme(next);
  return next;
}

export function applyAgencyBranding(settings: Partial<AgencySettingsDto>): void {
  const color = settings.brand_color?.trim();
  if (color && /^#[0-9a-fA-F]{6}$/.test(color)) {
    document.documentElement.style.setProperty('--brand-primary', color);
    document.documentElement.style.setProperty('--bg-sidebar-active', color);
  }
  const brandEl = document.getElementById('sidebar-brand-name');
  if (brandEl && settings.trade_name) {
    brandEl.textContent = settings.trade_name;
  }
}

export function buildWhatsAppUrl(phoneRaw: string | null | undefined, message: string): string {
  const digits = String(phoneRaw ?? '').replace(/\D/g, '');
  const normalized = digits.length >= 10 && digits.length <= 11 ? `55${digits}` : digits;
  const base = normalized ? `https://wa.me/${normalized}` : 'https://wa.me/';
  return `${base}?text=${encodeURIComponent(message)}`;
}

export function escapeHtml(value: unknown): string {
  if (value === null || value === undefined) return '';
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function formatMoney(cents: unknown, currency = 'BRL'): string {
  const num = Number(cents ?? 0) / 100;
  try {
    return new Intl.NumberFormat('pt-BR', {
      style: 'currency',
      currency: currency.toUpperCase(),
    }).format(num);
  } catch {
    return `${currency.toUpperCase()} ${num.toFixed(2)}`;
  }
}

export function parseMoneyToCents(raw: string): number {
  const trimmed = raw.trim();
  if (!trimmed) return 0;
  // Aceita 1.234,56 ou 1234.56
  const normalized = trimmed.includes(',')
    ? trimmed.replace(/\./g, '').replace(',', '.')
    : trimmed;
  const val = Number(normalized);
  if (Number.isNaN(val)) return 0;
  return Math.round(val * 100);
}

export function formatDate(iso: unknown): string {
  if (!iso || typeof iso !== 'string') return '-';
  const datePart = iso.slice(0, 10);
  const parts = datePart.split('-');
  if (parts.length !== 3) return iso;
  return `${parts[2]}/${parts[1]}/${parts[0]}`;
}

export function formatDateTime(iso: unknown): string {
  if (!iso || typeof iso !== 'string') return '-';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString('pt-BR');
}

export function formatDocument(doc: unknown): string {
  const digits = String(doc ?? '').replace(/\D/g, '');
  if (digits.length === 11) {
    return digits.replace(/(\d{3})(\d{3})(\d{3})(\d{2})/, '$1.$2.$3-$4');
  }
  if (digits.length === 14) {
    return digits.replace(/(\d{2})(\d{3})(\d{3})(\d{4})(\d{2})/, '$1.$2.$3/$4-$5');
  }
  return String(doc ?? '');
}

export function statusBadge(status: unknown): string {
  const s = String(status ?? '');
  const map: Record<string, string> = {
    aprovada: 'badge-success',
    confirmada: 'badge-success',
    confirmado: 'badge-success',
    emitida: 'badge-info',
    emitido: 'badge-info',
    em_viagem: 'badge-info',
    concluida: 'badge-success',
    pago: 'badge-success',
    paga: 'badge-success',
    liberada: 'badge-info',
    aberto: 'badge-success',
    resolvido: 'badge-success',
    resolvida: 'badge-success',
    promovido: 'badge-success',
    convertida: 'badge-info',
    rascunho: 'badge-neutral',
    solicitado: 'badge-neutral',
    pendente: 'badge-warning',
    parcial: 'badge-warning',
    prevista: 'badge-warning',
    enviada: 'badge-info',
    aguardando: 'badge-warning',
    aguardando_aprovacao: 'badge-warning',
    em_atendimento: 'badge-warning',
    lotado: 'badge-warning',
    atrasado: 'badge-danger',
    cancelada: 'badge-danger',
    cancelado: 'badge-danger',
    rejeitada: 'badge-danger',
    expirada: 'badge-danger',
    critica: 'badge-danger',
    alta: 'badge-danger',
    media: 'badge-warning',
    baixa: 'badge-neutral',
    substituida: 'badge-neutral',
  };
  const cls = map[s] ?? 'badge-neutral';
  return `<span class="badge ${cls}">${escapeHtml(s.replace(/_/g, ' '))}</span>`;
}

export function showToast(message: string, kind: 'info' | 'success' | 'error' = 'info'): void {
  const root = document.getElementById('toast-root');
  if (!root) return;
  const el = document.createElement('div');
  el.className = `toast toast-${kind}`;
  el.textContent = message;
  root.appendChild(el);
  window.setTimeout(() => {
    el.remove();
  }, 4000);
}

let activeEscHandler: ((ev: KeyboardEvent) => void) | null = null;

export function closeOverlay(): void {
  if (activeEscHandler) {
    window.removeEventListener('keydown', activeEscHandler);
    activeEscHandler = null;
  }
  const root = document.getElementById('modal-root');
  if (root) root.innerHTML = '';
}

export function openModal(options: {
  title: string;
  bodyHtml: string;
  footerHtml?: string;
  drawer?: boolean;
  dismissible?: boolean;
  onMount?: (container: HTMLElement) => void;
}): void {
  closeOverlay();
  const root = document.getElementById('modal-root');
  if (!root) return;

  const backdropCls = options.drawer ? 'drawer-backdrop' : 'modal-backdrop';
  const boxCls = options.drawer ? 'drawer-box' : 'modal-box';
  const dismissible = options.dismissible !== false;

  root.innerHTML = `
    <div class="${backdropCls}" data-close-backdrop="1">
      <div class="${boxCls}" role="dialog" aria-modal="true" aria-labelledby="modal-title">
        <div class="modal-head">
          <h3 id="modal-title">${escapeHtml(options.title)}</h3>
          ${dismissible ? '<button class="btn btn-sm" type="button" data-close-btn="1" aria-label="Fechar diálogo">Fechar</button>' : ''}
        </div>
        <div class="modal-body">${options.bodyHtml}</div>
        ${options.footerHtml ? `<div class="modal-foot">${options.footerHtml}</div>` : ''}
      </div>
    </div>
  `;

  activeEscHandler = (ev: KeyboardEvent) => {
    if (dismissible && ev.key === 'Escape') {
      closeOverlay();
    }
  };
  window.addEventListener('keydown', activeEscHandler);

  root.querySelector('[data-close-btn]')?.addEventListener('click', closeOverlay);
  root.querySelector('[data-close-backdrop]')?.addEventListener('click', (ev) => {
    if (dismissible && ev.target === ev.currentTarget) closeOverlay();
  });

  const box = root.querySelector(`.${boxCls}`) as HTMLElement | null;
  if (box && options.onMount) {
    options.onMount(box);
  }
}

export function confirmDialog(message: string): Promise<boolean> {
  return new Promise((resolve) => {
    openModal({
      title: 'Confirmar operação',
      bodyHtml: `<p>${escapeHtml(message)}</p>`,
      footerHtml: `
        <button class="btn" type="button" id="confirm-no">Cancelar</button>
        <button class="btn btn-primary" type="button" id="confirm-yes">Confirmar</button>
      `,
      onMount(box) {
        box.querySelector('#confirm-no')?.addEventListener('click', () => {
          closeOverlay();
          resolve(false);
        });
        box.querySelector('#confirm-yes')?.addEventListener('click', () => {
          closeOverlay();
          resolve(true);
        });
      },
    });
  });
}

export function iconSvg(name: string): string {
  const paths: Record<string, string> = {
    dashboard: '<path d="M3 13h8V3H3v10zm0 8h8v-6H3v6zm10 0h8V11h-8v10zm0-18v6h8V3h-8z"/>',
    crm: '<path d="M16 11c1.66 0 2.99-1.34 2.99-3S17.66 5 16 5s-3 1.34-3 3 1.34 3 3 3zm-8 0c1.66 0 2.99-1.34 2.99-3S9.66 5 8 5 5 6.34 5 8s1.34 3 3 3zm0 2c-2.33 0-7 1.17-7 3.5V19h14v-2.5c0-2.33-4.67-3.5-7-3.5zm8 0c-.29 0-.62.02-.97.05 1.16.84 1.97 1.97 1.97 3.45V19h6v-2.5c0-2.33-4.67-3.5-7-3.5z"/>',
    catalog: '<path d="M20 6h-4V4c0-1.11-.89-2-2-2h-4c-1.11 0-2 .89-2 2v2H4c-1.11 0-2 .89-2 2v11c0 1.11.89 2 2 2h16c1.11 0 2-.89 2-2V8c0-1.11-.89-2-2-2zm-6 0h-4V4h4v2z"/>',
    quotes: '<path d="M14 2H6c-1.1 0-1.99.9-1.99 2L4 20c0 1.1.89 2 1.99 2H18c1.1 0 2-.9 2-2V8l-6-6zm2 16H8v-2h8v2zm0-4H8v-2h8v2zm-3-5V3.5L18.5 9H13z"/>',
    bookings: '<path d="M21 16v-2l-8-5V3.5c0-.83-.67-1.5-1.5-1.5S10 2.67 10 3.5V9l-8 5v2l8-2.5V19l-2 1.5V22l3.5-1 3.5 1v-1.5L13 19v-5.5l8 2.5z"/>',
    finance: '<path d="M11.8 10.9c-2.27-.59-3-1.2-3-2.15 0-1.09 1.01-1.85 2.7-1.85 1.78 0 2.44.85 2.5 2.1h2.21c-.07-1.72-1.12-3.3-3.21-3.81V3h-3v2.16c-1.94.42-3.5 1.68-3.5 3.61 0 2.31 1.91 3.46 4.7 4.13 2.5.6 3 1.48 3 2.41 0 .69-.49 1.79-2.7 1.79-2.06 0-2.87-.92-2.98-2.1h-2.2c.12 2.19 1.76 3.42 3.68 3.83V21h3v-2.15c1.95-.37 3.5-1.5 3.5-3.55 0-2.84-2.43-3.81-4.7-4.4z"/>',
    alerts: '<path d="M12 22c1.1 0 2-.9 2-2h-4c0 1.1.89 2 2 2zm6-6v-5c0-3.07-1.64-5.64-4.5-6.32V4c0-.83-.67-1.5-1.5-1.5s-1.5.67-1.5 1.5v.68C7.63 5.36 6 7.92 6 11v5l-2 2v1h16v-1l-2-2z"/>',
    corp: '<path d="M12 7V3H2v18h20V7H12zM6 19H4v-2h2v2zm0-4H4v-2h2v2zm0-4H4V9h2v2zm0-4H4V5h2v2zm4 12H8v-2h2v2zm0-4H8v-2h2v2zm0-4H8V9h2v2zm0-4H8V5h2v2zm10 12h-8v-2h2v-2h-2v-2h2v-2h-2V9h8v10z"/>',
    admin: '<path d="M12 1L3 5v6c0 5.55 3.84 10.74 9 12 5.16-1.26 9-6.45 9-12V5l-9-4zm0 10.99h7c-.53 4.12-3.28 7.79-7 8.94V12H5V6.3l7-3.11v8.8z"/>',
    calendar: '<path d="M19 4h-1V2h-2v2H8V2H6v2H5c-1.11 0-1.99.9-1.99 2L3 20c0 1.1.89 2 2 2h14c1.1 0 2-.9 2-2V6c0-1.1-.9-2-2-2zm0 16H5V9h14v11z"/>',
    search: '<path d="M15.5 14h-.79l-.28-.27A6.471 6.471 0 0 0 16 9.5 6.5 6.5 0 1 0 9.5 16c1.61 0 3.09-.59 4.23-1.57l.27.28v.79l5 4.99L20.49 19l-4.99-5zm-6 0C7.01 14 5 11.99 5 9.5S7.01 5 9.5 5 14 7.01 14 9.5 11.99 14 9.5 14z"/>',
  };
  return `<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">${paths[name] ?? paths.dashboard}</svg>`;
}

export function openShareLinkModal(
  title: string,
  link: { token: string; public_hash: string; expires_at: string },
  onRevoked?: () => Promise<void> | void,
  onRevokeRequest?: (token: string) => Promise<void>,
): void {
  const cleanHash = link.public_hash.startsWith('#') ? link.public_hash : `#${link.public_hash}`;
  const fullUrl = `${window.location.origin}/${cleanHash}`;
  if (navigator.clipboard?.writeText) {
    void navigator.clipboard.writeText(fullUrl).catch(() => {});
  }
  openModal({
    title,
    bodyHtml: `
      <div class="alert-banner success">Link público ativo (validade: <span class="mono">${formatDateTime(link.expires_at)}</span>).</div>
      <div class="field">
        <label>URL Pública para Envio ao Cliente</label>
        <input class="input mono" id="share-url-input" readonly value="${escapeHtml(fullUrl)}" />
      </div>
    `,
    footerHtml: `
      <button class="btn" type="button" id="share-copy">Copiar Link</button>
      <a class="btn btn-primary" href="${escapeHtml(cleanHash)}" target="_blank" rel="noopener">Abrir Portal</a>
      ${onRevokeRequest ? '<button class="btn btn-danger" type="button" id="share-revoke">Revogar Link</button>' : ''}
      <button class="btn" type="button" id="m-close">Fechar</button>
    `,
    onMount(box) {
      box.querySelector('#m-close')?.addEventListener('click', closeOverlay);
      box.querySelector('#share-copy')?.addEventListener('click', async () => {
        const inp = box.querySelector('#share-url-input') as HTMLInputElement;
        inp.select();
        try {
          await navigator.clipboard.writeText(fullUrl);
        } catch {
          // fallback selection already applied
        }
        showToast('Link copiado!', 'success');
      });
      box.querySelector('#share-revoke')?.addEventListener('click', async () => {
        if (!onRevokeRequest) return;
        try {
          await onRevokeRequest(link.token);
          closeOverlay();
          showToast('Link público revogado', 'info');
          await onRevoked?.();
        } catch (err) {
          showToast(err instanceof Error ? err.message : 'Erro ao revogar link', 'error');
        }
      });
    },
  });
}
