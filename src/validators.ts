import { ValidationError } from './errors.ts';

export function onlyDigits(value: string): string {
  return value.replace(/\D/g, '');
}

export function isValidCpf(raw: string): boolean {
  const cpf = onlyDigits(raw);
  if (cpf.length !== 11 || /^(\d)\1{10}$/.test(cpf)) {
    return false;
  }
  const calcDigit = (sliceLen: number): number => {
    let sum = 0;
    for (let i = 0; i < sliceLen; i++) {
      sum += Number(cpf[i]) * (sliceLen + 1 - i);
    }
    const rem = (sum * 10) % 11;
    return rem === 10 ? 0 : rem;
  };
  return calcDigit(9) === Number(cpf[9]) && calcDigit(10) === Number(cpf[10]);
}

export function isValidCnpj(raw: string): boolean {
  const cnpj = onlyDigits(raw);
  if (cnpj.length !== 14 || /^(\d)\1{13}$/.test(cnpj)) {
    return false;
  }
  const calcDigit = (length: number): number => {
    const weights =
      length === 12
        ? [5, 4, 3, 2, 9, 8, 7, 6, 5, 4, 3, 2]
        : [6, 5, 4, 3, 2, 9, 8, 7, 6, 5, 4, 3, 2];
    let sum = 0;
    for (let i = 0; i < length; i++) {
      sum += Number(cnpj[i]) * (weights[i] ?? 0);
    }
    const rem = sum % 11;
    return rem < 2 ? 0 : 11 - rem;
  };
  return calcDigit(12) === Number(cnpj[12]) && calcDigit(13) === Number(cnpj[13]);
}

export function assertNonEmpty(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new ValidationError(`Campo '${field}' é obrigatório`);
  }
  return value.trim();
}

export function assertEmail(value: unknown, field = 'email'): string {
  const email = assertNonEmpty(value, field).toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    throw new ValidationError(`E-mail inválido em '${field}'`);
  }
  return email;
}

export function assertIsoDate(value: unknown, field: string): string {
  const str = assertNonEmpty(value, field);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(str)) {
    throw new ValidationError(`Data inválida em '${field}', use formato YYYY-MM-DD`);
  }
  const parsed = new Date(`${str}T00:00:00Z`);
  if (Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== str) {
    throw new ValidationError(`Data inexistente em '${field}': ${str}`);
  }
  return str;
}

/** Momento de um pagamento: só o dia (gravado ao meio-dia UTC, mesmo dia no Brasil) ou data e hora ISO. */
export function assertPaymentMoment(value: unknown, field: string): string {
  const str = assertNonEmpty(value, field);
  const day = assertIsoDate(str.slice(0, 10), field);
  if (str === day) return `${day}T12:00:00.000Z`;
  const parsed = new Date(str);
  if (str[10] !== 'T' || Number.isNaN(parsed.getTime())) {
    throw new ValidationError(`Data inválida em '${field}', use YYYY-MM-DD ou data e hora ISO`);
  }
  return parsed.toISOString();
}

export function assertPositiveInt(value: unknown, field: string): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value <= 0) {
    throw new ValidationError(`Campo '${field}' deve ser inteiro positivo`);
  }
  return value;
}

export function assertNonNegativeInt(value: unknown, field: string): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
    throw new ValidationError(`Campo '${field}' deve ser inteiro >= 0`);
  }
  return value;
}

export function assertNumberInRange(
  value: unknown,
  min: number,
  max: number,
  field: string,
): number {
  if (typeof value !== 'number' || Number.isNaN(value) || value < min || value > max) {
    throw new ValidationError(`Campo '${field}' deve estar entre ${min} e ${max}`);
  }
  return value;
}

export function addDaysIso(isoDate: string, days: number): string {
  const date = new Date(`${isoDate}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

export function diffDaysIso(fromIso: string, toIso: string): number {
  const from = new Date(`${fromIso}T00:00:00Z`).getTime();
  const to = new Date(`${toIso}T00:00:00Z`).getTime();
  return Math.round((to - from) / 86_400_000);
}

export function addMonthsIso(isoDate: string, months: number): string {
  const date = new Date(`${isoDate}T00:00:00Z`);
  const day = date.getUTCDate();
  date.setUTCMonth(date.getUTCMonth() + months);
  if (date.getUTCDate() < day) {
    date.setUTCDate(0);
  }
  return date.toISOString().slice(0, 10);
}

/** Fuso das datas de negócio: vencimento, validade, multa e fechamento do mês. */
const BUSINESS_DAY = new Intl.DateTimeFormat('sv-SE', { timeZone: 'America/Sao_Paulo' });

/** Dia corrente em Brasília; em UTC, das 21h à meia-noite já seria amanhã. */
export function todayIso(now = new Date()): string {
  return BUSINESS_DAY.format(now);
}

export function nowIso(): string {
  return new Date().toISOString();
}
