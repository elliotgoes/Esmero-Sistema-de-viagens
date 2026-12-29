/**
 * Contas em centavos inteiros. Percentual e câmbio viram inteiros antes da
 * multiplicação: em ponto flutuante, 50 * 0.15 dá 7.499999999999999 e o
 * arredondamento perde um centavo.
 */
const SCALE = 1_000_000;

/** `pct`% de um valor em centavos, arredondado ao centavo (meio centavo sobe). */
export function pctOfCents(cents: number, pct: number): number {
  return Math.round((cents * Math.round(pct * 10_000)) / SCALE);
}

/** Converte centavos por uma taxa de câmbio de até seis casas decimais. */
export function convertCents(cents: number, rate: number): number {
  return Math.round((cents * Math.round(rate * SCALE)) / SCALE);
}

/** Reparte um total em centavos na proporção dos pesos, sem criar nem perder centavo. */
export function splitCents(total: number, weights: number[]): number[] {
  const sum = weights.reduce((acc, weight) => acc + weight, 0);
  let seen = 0;
  let given = 0;
  return weights.map((weight) => {
    seen += weight;
    const upToHere = sum > 0 ? Math.round((total * seen) / sum) : 0;
    const part = upToHere - given;
    given = upToHere;
    return part;
  });
}

const BRL = new Intl.NumberFormat('pt-BR', { style: 'currency', currency: 'BRL' });

/** Centavos como texto em reais, para as mensagens que o usuário lê. */
export function formatBrl(cents: unknown): string {
  return BRL.format(Number(cents) / 100);
}
