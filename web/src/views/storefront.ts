import { apiRequest } from '../api.js';
import { bindPixPanel, pixPanel } from '../pix.js';
import { buildWhatsAppUrl, escapeHtml, formatDate, formatMoney, pctOfCents, type AgencySettingsDto } from '../ui.js';
import { agencyMetaHtml, packageTerms } from './public_portal.js';

interface PublicPackage {
  id: number;
  name: string;
  destination: string;
  departure_date: string;
  return_date: string;
  price_cents: number;
  child_price_cents?: number | null;
  installments_max: number;
  seats_available: number;
  status: 'aberto' | 'lotado' | 'encerrado';
  summary: string | null;
  highlights: string[];
  inclusions: string[];
  exclusions: string[];
  discount_tiers: { min_pax: number; discount_pct: number }[];
}

interface Confirmation {
  order_code: string;
  status: 'novo' | 'lista_espera' | 'em_atendimento' | 'convertido' | 'cancelado';
  seats_requested: number;
  children_count?: number;
  installments_count?: number;
  unit_price_cents: number;
  discount_pct: number;
  total_cents: number;
  waitlist_position?: number;
  pix_payload?: string;
  pix_qr_svg?: string;
  whatsapp_url: string | null;
}

function storefrontHeader(agency: AgencySettingsDto): string {
  return `<header class="storefront-header">
    <div>
      <a class="storefront-brand" href="#/public/packages">${escapeHtml(agency.trade_name)}</a>
      ${agencyMetaHtml(agency)}
    </div>
    <a class="storefront-track" href="#/public/track">Já tenho uma reserva</a>
  </header>`;
}

function whatsapp(url: string | null, label: string): string {
  if (!url || !/^https:\/\/wa\.me\/\d{10,15}\?text=/.test(url)) return '';
  return `<a class="btn btn-primary public-whatsapp" href="${escapeHtml(url)}" target="_blank" rel="noopener">${label}</a>`;
}

function contactAgency(agency: AgencySettingsDto): string {
  const phone = agency.whatsapp || agency.phone;
  return phone ? whatsapp(buildWhatsAppUrl(phone, 'Olá! Gostaria de saber mais sobre os pacotes.'), 'Falar no WhatsApp') : '';
}

function dates(pkg: PublicPackage): string {
  return `${formatDate(pkg.departure_date)} a ${formatDate(pkg.return_date)}`;
}

function availability(pkg: PublicPackage): string {
  if (pkg.status === 'encerrado') return 'Pacote encerrado';
  if (pkg.seats_available === 0) return 'Lista de espera';
  return pkg.seats_available === 1 ? '1 vaga disponível' : `${escapeHtml(pkg.seats_available)} vagas disponíveis`;
}

function highlights(pkg: PublicPackage): string {
  return pkg.highlights.length ? `<ul class="storefront-highlights">${pkg.highlights.map((item) => `<li>${escapeHtml(item)}</li>`).join('')}</ul>` : '';
}

function price(pkg: PublicPackage): string {
  return `<div class="storefront-price"><strong>${formatMoney(pkg.price_cents)}</strong> <span>por pessoa</span></div>
    ${pkg.installments_max > 1 ? `<div>Até ${escapeHtml(pkg.installments_max)} parcelas com a agência</div>` : ''}`;
}

export function storefrontPackageCard(pkg: PublicPackage): string {
  return `<article class="card storefront-card">
    <div class="storefront-destination">${escapeHtml(pkg.destination)}</div>
    <h2>${escapeHtml(pkg.name)}</h2>
    <p class="storefront-dates">${dates(pkg)}</p>
    ${pkg.summary ? `<p>${escapeHtml(pkg.summary)}</p>` : ''}
    ${highlights(pkg)}
    <div class="storefront-card-actions">
      ${price(pkg)}
      <p>${availability(pkg)}</p>
      <a class="btn btn-primary" href="#/public/packages/${encodeURIComponent(pkg.id)}">Ver viagem<span class="sr-only"> ${escapeHtml(pkg.name)}</span></a>
    </div>
  </article>`;
}

function viewError(container: HTMLElement, error: unknown): void {
  container.innerHTML = `<main class="public-wrap"><p role="alert">${escapeHtml(error instanceof Error ? error.message : 'Não foi possível carregar os pacotes.')}</p>
    <a href="#/public/packages">Ver pacotes</a></main>`;
}

export async function renderPublicPackagesPage(container: HTMLElement): Promise<void> {
  const path = window.location.hash;
  container.innerHTML = '<main class="public-wrap"><p role="status">Carregando pacotes…</p></main>';
  try {
    const { agency, packages } = await apiRequest<{ agency: AgencySettingsDto; packages: PublicPackage[] }>('GET', '/api/public/packages');
    if (window.location.hash !== path) return;
    container.innerHTML = `<main class="public-wrap storefront">
      ${storefrontHeader(agency)}
      <h1>Pacotes de viagem</h1>
      <div class="storefront-filters">
        <label for="package-search">Buscar viagem <input class="input" id="package-search" type="search" placeholder="Nome ou destino" /></label>
        <label for="package-availability">Disponibilidade
          <select class="input" id="package-availability"><option value="all">Todos os pacotes</option><option value="open">Com vagas disponíveis</option></select>
        </label>
      </div>
      <p id="package-results" class="muted" role="status"></p>
      <div class="storefront-grid" id="storefront-list"></div>
      ${contactAgency(agency)}
    </main>`;
    const search = container.querySelector<HTMLInputElement>('#package-search')!;
    const filter = container.querySelector<HTMLSelectElement>('#package-availability')!;
    const list = container.querySelector<HTMLElement>('#storefront-list')!;
    const status = container.querySelector<HTMLElement>('#package-results')!;
    const normalized = (value: string) => value.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();
    const draw = () => {
      const query = normalized(search.value.trim());
      const visible = packages.filter((pkg) => (filter.value !== 'open' || pkg.status === 'aberto') &&
        normalized(pkg.name + ' ' + pkg.destination).includes(query));
      status.textContent = visible.length ? `${visible.length} ${visible.length === 1 ? 'pacote encontrado' : 'pacotes encontrados'}`
        : packages.length ? 'Nenhum pacote neste filtro.' : 'A agência ainda não publicou pacotes.';
      list.innerHTML = visible.map(storefrontPackageCard).join('');
    };
    search.addEventListener('input', draw);
    filter.addEventListener('change', draw);
    draw();
  } catch (error) {
    if (window.location.hash === path) viewError(container, error);
  }
}

export async function renderPublicPackagePage(container: HTMLElement, id: string): Promise<void> {
  const path = window.location.hash;
  const route = '/api/public/packages/' + encodeURIComponent(id);
  container.innerHTML = '<main class="public-wrap"><p role="status">Carregando viagem…</p></main>';
  try {
    const pkg = await apiRequest<PublicPackage & { agency: AgencySettingsDto }>('GET', route);
    if (window.location.hash !== path) return;
    container.innerHTML = `<main class="public-wrap storefront">
      ${storefrontHeader(pkg.agency)}
      <a href="#/public/packages">← Todos os pacotes</a>
      <div class="storefront-detail">
        <article class="card storefront-trip">
          <div class="storefront-destination">${escapeHtml(pkg.destination)}</div>
          <h1>${escapeHtml(pkg.name)}</h1>
          <p class="storefront-dates">${dates(pkg)}</p>
          ${pkg.summary ? `<p>${escapeHtml(pkg.summary)}</p>` : ''}
          ${highlights(pkg)}
          ${packageTerms(pkg.inclusions, pkg.exclusions, 'O que está incluso', 'Não incluso')}
          ${pkg.discount_tiers.length ? `<section>
            <h2>Descontos para grupos e famílias</h2>
            <table class="storefront-discounts"><thead><tr><th scope="col">Viajantes</th><th scope="col">Desconto</th></tr></thead>
              <tbody>${pkg.discount_tiers.map((tier) => `<tr><td>A partir de ${escapeHtml(tier.min_pax)}</td><td>${escapeHtml(tier.discount_pct.toLocaleString('pt-BR'))}%</td></tr>`).join('')}</tbody>
            </table></section>` : ''}
        </article>
        <section class="card storefront-checkout" aria-labelledby="package-checkout-title">
          <h2 id="package-checkout-title">Seu pedido</h2>
          ${price(pkg)}
          <p>${availability(pkg)}</p>
          ${pkg.status === 'encerrado' ? '' : `<form id="package-checkout">
            <label>Nome <input class="input" name="buyer_name" autocomplete="name" maxlength="120" required /></label>
            <label>WhatsApp <input class="input" name="buyer_phone" type="tel" autocomplete="tel" maxlength="30" required /></label>
            <label>E-mail <input class="input" name="buyer_email" type="email" autocomplete="email" maxlength="254" required /></label>
            <label>CPF (opcional) <input class="input" name="buyer_cpf" inputmode="numeric" maxlength="18" /></label>
            <label>Adultos <input class="input" name="adults_count" type="number" inputmode="numeric" min="0" step="1" value="1" required /></label>
            ${pkg.child_price_cents != null ? `<label>Crianças (${formatMoney(pkg.child_price_cents)}) <input class="input" name="children_count" type="number" inputmode="numeric" min="0" step="1" value="0" /></label>` : ''}
            <label>Forma de pagamento
              <select class="input" name="installments_count">
                <option value="1">1x — Pix à vista</option>
                ${Array.from({ length: Math.max(0, pkg.installments_max - 1) }, (_, i) => `<option value="${i + 2}">${i + 2}x com a agência</option>`).join('')}
              </select>
            </label>
            <label>Observação (opcional) <textarea class="input" name="notes" maxlength="800" rows="2"></textarea></label>
            <div aria-live="polite" class="storefront-total">
              <span data-checkout-discount></span><strong data-checkout-total></strong>
              <span data-checkout-wait></span>
            </div>
            <button type="submit" class="btn btn-primary">Enviar pedido</button>
            <p role="alert" data-checkout-error></p>
          </form>`}
        </section>
      </div>
      ${contactAgency(pkg.agency)}
    </main>`;
    const form = container.querySelector<HTMLFormElement>('#package-checkout');
    if (!form) return;
    const adultsInput = form.elements.namedItem('adults_count') as HTMLInputElement;
    const childrenInput = form.elements.namedItem('children_count') as HTMLInputElement | null;
    const installmentsInput = form.elements.namedItem('installments_count') as HTMLSelectElement;
    const submit = form.querySelector<HTMLButtonElement>('button')!;
    const errorBox = form.querySelector<HTMLElement>('[data-checkout-error]')!;
    const calculate = () => {
      const adults = adultsInput.valueAsNumber;
      const children = childrenInput?.valueAsNumber ?? 0;
      const seats = adults + children;
      const subtotal = adults * pkg.price_cents + children * (pkg.child_price_cents ?? 0);
      const valid =
        Number.isSafeInteger(adults) &&
        adults >= 0 &&
        Number.isSafeInteger(children) &&
        children >= 0 &&
        Number.isSafeInteger(seats) &&
        seats >= 1 &&
        Number.isSafeInteger(subtotal);
      const discount = pkg.discount_tiers.reduce((best, tier) => seats >= tier.min_pax ? Math.max(best, tier.discount_pct) : best, 0);
      return { seats, children, valid, discount, total: valid ? subtotal - pctOfCents(subtotal, discount) : 0 };
    };
    const refresh = () => {
      const values = calculate();
      const wait = values.valid && values.seats > pkg.seats_available;
      form.querySelector('[data-checkout-discount]')!.textContent = values.discount ? `Desconto de ${values.discount.toLocaleString('pt-BR')}%` : '';
      form.querySelector('[data-checkout-total]')!.textContent = values.valid ? `Total ${formatMoney(values.total)}` : 'Informe uma quantidade válida';
      form.querySelector('[data-checkout-wait]')!.textContent = wait ? 'Seu grupo entra na lista de espera.' : '';
      submit.textContent = wait ? 'Entrar na lista de espera' : 'Enviar pedido';
    };
    adultsInput.addEventListener('input', refresh);
    childrenInput?.addEventListener('input', refresh);
    refresh();
    let attempt: { signature: string; key: string } | undefined;
    form.addEventListener('submit', async (event) => {
      event.preventDefault();
      const { seats, children, valid, total } = calculate();
      if (submit.disabled) return;
      if (!valid) {
        errorBox.textContent = 'Informe pelo menos um viajante.';
        return;
      }
      const values = new FormData(form);
      const fields = {
        buyer_name: String(values.get('buyer_name')).trim(),
        buyer_email: String(values.get('buyer_email')).trim(),
        buyer_phone: String(values.get('buyer_phone')).trim(),
        buyer_cpf: String(values.get('buyer_cpf')).trim() || undefined,
        seats_requested: seats,
        children_count: children,
        installments_count: Number(installmentsInput.value),
        notes: String(values.get('notes')).trim() || undefined,
        expected_total_cents: total,
      };
      const signature = JSON.stringify(fields);
      if (attempt?.signature !== signature) {
        const key = Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) => byte.toString(16).padStart(2, '0')).join('');
        attempt = { signature, key };
      }
      submit.disabled = true;
      errorBox.textContent = '';
      try {
        const result = await apiRequest<Confirmation>('POST', route + '/order', { ...fields, request_key: attempt.key });
        if (window.location.hash !== path) return;
        showConfirmation(container, pkg, result);
      } catch (error) {
        errorBox.textContent = error instanceof Error ? error.message : 'Não foi possível enviar. Tente novamente.';
      } finally { submit.disabled = false; }
    });
  } catch (error) {
    if (window.location.hash === path) viewError(container, error);
  }
}

function showConfirmation(container: HTMLElement, pkg: PublicPackage & { agency: AgencySettingsDto }, result: Confirmation): void {
  const waiting = result.waitlist_position != null;
  container.innerHTML = `<main class="public-wrap storefront">
    ${storefrontHeader(pkg.agency)}
    <section class="card storefront-confirmation">
      <h1 tabindex="-1">${waiting ? 'Você entrou na lista de espera' : 'Pedido recebido'}</h1>
      <p>Código do pedido <strong class="storefront-code">${escapeHtml(result.order_code)}</strong></p>
      <p>${escapeHtml(pkg.name)} · ${escapeHtml(result.seats_requested)} viajante(s)</p>
      ${waiting
        ? `<p>Posição atual na fila <strong>${escapeHtml(result.waitlist_position)}</strong>. A agência entra em contato quando houver vagas para seu grupo.</p>`
        : `<p>Valor do pedido <strong>${formatMoney(result.total_cents)}</strong>${(result.installments_count ?? 1) > 1 ? ` em ${escapeHtml(result.installments_count)} parcelas com a agência` : ''}. A agência confirma a reserva após conferir o pedido.</p>`}
      ${result.pix_payload && result.pix_qr_svg ? pixPanel({
        payload: result.pix_payload, qr_svg: result.pix_qr_svg, amount_cents: result.total_cents, txid: result.order_code,
      }) : ''}
      <div class="storefront-confirmation-actions">
        ${whatsapp(result.whatsapp_url, 'Enviar pedido no WhatsApp')}
        <a href="#/public/packages">Voltar aos pacotes</a>
      </div>
    </section>
  </main>`;
  bindPixPanel(container);
  container.querySelector<HTMLElement>('h1')?.focus();
  window.scrollTo(0, 0);
}
