import type { DatabaseSync } from 'node:sqlite';
import type { PixSettings } from './pix.ts';
import { validatePixKey } from './pix.ts';
import { ValidationError } from './errors.ts';
import { assertNonEmpty, nowIso, onlyDigits } from './validators.ts';

export interface AgencyBranding {
  trade_name: string;
  brand: string;
  legal_name: string | null;
  cnpj: string | null;
  cadastur: string | null;
  email: string | null;
  phone: string | null;
  whatsapp: string | null;
  address: string | null;
  brand_color: string;
  footer_note: string | null;
  support_channel: string | null;
  updated_at: string;
}

export function getAgencyBranding(db: DatabaseSync): AgencyBranding {
  const row = db.prepare('SELECT * FROM agency_settings WHERE id = 1').get() as
    | Record<string, unknown>
    | undefined;
  const tradeName = row?.trade_name ? String(row.trade_name) : 'Minha Agência';
  const email = (row?.email as string | null) ?? null;
  const phone = (row?.phone as string | null) ?? null;
  return {
    trade_name: tradeName,
    brand: tradeName,
    legal_name: (row?.legal_name as string | null) ?? null,
    cnpj: (row?.cnpj as string | null) ?? null,
    cadastur: (row?.cadastur as string | null) ?? null,
    email,
    phone,
    whatsapp: (row?.whatsapp as string | null) ?? null,
    address: (row?.address as string | null) ?? null,
    brand_color: row?.brand_color ? String(row.brand_color) : '#0f4c81',
    footer_note: (row?.footer_note as string | null) ?? null,
    support_channel: email || phone || null,
    updated_at: row?.updated_at ? String(row.updated_at) : nowIso(),
  };
}

export function parseAgencySetup(raw: unknown) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new ValidationError('Informe os dados da sua agência.');
  const input = raw as Record<string, unknown>;
  const tradeName = assertNonEmpty(input.trade_name, 'nome da agência');
  if (tradeName.length > 120) throw new ValidationError('O nome da agência aceita até 120 caracteres.');
  const optionalText = (value: unknown, field: string, max: number) => {
    if (value == null) return null;
    if (typeof value !== 'string' || value.length > max) throw new ValidationError(`Revise o campo ${field}.`);
    return value.trim() || null;
  };
  const phone = optionalText(input.whatsapp, 'WhatsApp', 30);
  const whatsapp = phone ? onlyDigits(phone) : null;
  if (phone && (!/^[\d() +.-]+$/.test(phone) || !/^\d{10,15}$/.test(whatsapp!))) {
    throw new ValidationError('Informe um WhatsApp válido com DDD.');
  }
  const pixKey = optionalText(input.pix_key, 'chave Pix', 77);
  if (pixKey) validatePixKey(pixKey);
  return { tradeName, whatsapp, pixKey, cadastur: optionalText(input.cadastur, 'CADASTUR', 40) };
}

export function getPixSettings(db: DatabaseSync): PixSettings {
  return db.prepare('SELECT pix_key, pix_merchant_name, pix_city FROM agency_settings WHERE id = 1')
    .get() as unknown as PixSettings;
}
