import assert from 'node:assert/strict';
import { test } from 'node:test';
import { convertCents, pctOfCents } from '../src/money.ts';

/** As telas rodam no navegador e não importam `src/`: aqui se prova que as contas espelhadas são as mesmas. */
const dist = (file: string) => import(new URL(`../public/dist/${file}`, import.meta.url).href);
const ui = await dist('ui.js') as typeof import('../web/src/ui.ts');

test('valor digitado em reais vira os centavos certos ou é recusado', () => {
  const accepted: Array<[string, number]> = [
    ['1500', 150_000], ['1.500', 150_000], ['1.500,00', 150_000], ['R$ 1.500,5', 150_050], ['1.234.567,89', 123_456_789],
    ['1500,00', 150_000], ['1500.00', 150_000], ['15.5', 1_550], ['0,07', 7], ['1,15', 115], ['-200,10', -20_010], ['', 0],
  ];
  for (const [typed, cents] of accepted) assert.equal(ui.parseMoneyToCents(typed), cents, typed);
  for (const typed of ['abc', '1.50.0', '1,500.00', '12.34,5', '1.5000', '10,999', '1e3', '--5']) {
    assert.throws(() => ui.parseMoneyToCents(typed), /não é um valor em reais/, typed);
  }
});

test('percentual aceita vírgula ou ponto', () => {
  assert.equal(ui.parsePercent('7,5'), 7.5);
  assert.equal(ui.parsePercent('7.5'), 7.5);
  assert.equal(ui.parsePercent('12'), 12);
  for (const typed of ['dez', '1,2,3', '5..5']) assert.throws(() => ui.parsePercent(typed), typed);
});

test('prévia da tela usa a mesma conta que o servidor grava', () => {
  for (let cents = 1; cents <= 400_000_000; cents = Math.ceil(cents * 1.07)) {
    for (const pct of [2.5, 3.2, 7.5, 15, 18, 33.33]) assert.equal(ui.pctOfCents(cents, pct), pctOfCents(cents, pct));
    for (const rate of [0.036512, 5.61, 6.123457]) assert.equal(ui.convertCents(cents, rate), convertCents(cents, rate));
  }
});

test('datas aparecem no dia de Brasília', () => {
  assert.equal(ui.formatDate('2026-02-01'), '01/02/2026');
  assert.equal(ui.formatDate('2026-02-01T02:59:59.000Z'), '31/01/2026');
  assert.equal(ui.formatDate('2026-02-01T03:00:00.000Z'), '01/02/2026');
  assert.equal(ui.formatDate('2026-02-01T00:00:00.000Z'), '01/02/2026', 'data gravada sem hora mantém o dia');
});

test('rodapé da proposta mostra subtotal, desconto e total que fecham', () => {
  const cells = (html: string) => [...html.matchAll(/R\$\s([\d.,]+)/g)].map((match) => match[1]);
  assert.deepEqual(cells(ui.proposalTotalsHtml({ subtotal_sell_cents: 550_000, discount_cents: 160_000, total_sell_cents: 390_000 })),
    ['5.500,00', '1.600,00', '3.900,00']);
  assert.deepEqual(cells(ui.proposalTotalsHtml({ subtotal_sell_cents: 550_000, discount_cents: 0, total_sell_cents: 550_000 })),
    ['5.500,00']);
});

test('faixas de desconto aceitam vírgula decimal, vírgula separadora e linhas', async () => {
  const { parseDiscountTiersInput } = await dist('views/catalog.js') as typeof import('../web/src/views/catalog.ts');
  const expected = [{ min_pax: 4, discount_pct: 7.5 }, { min_pax: 8, discount_pct: 10 }];
  for (const typed of ['4:7,5, 8:10', '4:7.5,8:10', '4:7,5; 8:10', '4:7,5\n8:10\n', '4: 7,5 , 8: 10,']) {
    assert.deepEqual(parseDiscountTiersInput(typed), expected, JSON.stringify(typed));
  }
  assert.deepEqual(parseDiscountTiersInput(''), []);
  for (const typed of ['4', '4-5', '4:', '7,5', '4:5, 8']) assert.throws(() => parseDiscountTiersInput(typed), /"[^"]+" não é uma faixa/, typed);
});
