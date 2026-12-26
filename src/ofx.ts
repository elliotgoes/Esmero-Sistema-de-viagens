import { createHash } from 'node:crypto';
import { ValidationError } from './errors.ts';
import { assertIsoDate } from './validators.ts';

export interface StatementEntry {
  fitid: string;
  posted_at: string;
  amount_cents: number;
  description: string;
}
const MAX_ENTRIES = 5_000;

function date(value: string): string {
  const ofx = /^(\d{4})(\d{2})(\d{2})(?:\d{6}(?:\.\d+)?(?:\[[^\]]+\])?)?$/.exec(value);
  const brazil = /^(\d{2})\/(\d{2})\/(\d{4})$/.exec(value);
  return assertIsoDate(ofx ? [ofx[1], ofx[2], ofx[3]].join('-') :
    brazil ? [brazil[3], brazil[2], brazil[1]].join('-') : value, 'data do extrato');
}

function cents(value: string, ofx: boolean): number {
  let text = value.trim().replace(/^R\$\s*/i, '').replace(/\s/g, '');
  if (/^\(.*\)$/.test(text)) text = '-' + text.slice(1, -1);
  if (!ofx && /^[+-]?(?:\d+|\d{1,3}(?:\.\d{3})+),\d{1,2}$/.test(text)) {
    text = text.replace(/\./g, '').replace(',', '.');
  }
  const parts = /^([+-]?)(\d+)(?:\.(\d{1,2}))?$/.exec(text);
  if (!parts) throw new ValidationError('Valor inválido no extrato. Use centavos separados por ponto ou vírgula.');
  const amount = (Number(parts[2]) * 100 + Number((parts[3] ?? '').padEnd(2, '0'))) * (parts[1] === '-' ? -1 : 1);
  if (!Number.isSafeInteger(amount) || amount === 0) throw new ValidationError('O valor do lançamento deve ser diferente de zero e caber em centavos.');
  return amount;
}

function parseCsv(content: string): string[][] {
  const separator = content.split(/\r?\n/, 1)[0]?.includes(';') ? ';' : ',';
  const rows: string[][] = [];
  let line: string[] = [];
  let field = '';
  let quoted = false;
  let closedQuote = false;
  const addLine = () => {
    line.push(field.trim());
    if (line.some(Boolean)) {
      rows.push(line);
      if (rows.length > MAX_ENTRIES + 1) throw new ValidationError('Importe até 5.000 lançamentos por lote.');
    }
    line = [];
    field = '';
    closedQuote = false;
  };
  for (let i = 0; i < content.length; i++) {
    const ch = content[i];
    if (quoted) {
      if (ch !== '"') field += ch;
      else if (content[i + 1] === '"') { field += '"'; i++; }
      else { quoted = false; closedQuote = true; }
    } else if (ch === separator) {
      line.push(field.trim());
      field = '';
      closedQuote = false;
    } else if (ch === '\r' || ch === '\n') {
      if (ch === '\r' && content[i + 1] === '\n') i++;
      addLine();
    } else if (ch === '"' && !closedQuote && !field.trim()) {
      field = '';
      quoted = true;
    } else if (ch === '"' || (closedQuote && !/\s/.test(ch!))) {
      throw new ValidationError('O CSV contém um campo com aspas inválidas.');
    } else if (!closedQuote) field += ch;
  }
  if (quoted) throw new ValidationError('O CSV contém um campo com aspas sem fechamento.');
  addLine();
  return rows;
}

function ofxField(block: string, name: string): string {
  const raw = new RegExp('<' + name + '\\s*>([^<]*)', 'i').exec(block)?.[1]?.trim() ?? '';
  return raw.replace(/&(?:amp|lt|gt|quot|apos);/g, (entity) =>
    ({ '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"', '&apos;': "'" })[entity] ?? entity,
  );
}

type InputLine = { id: string; when: string; value: string; description: string };

function csvEntries(content: string): InputLine[] {
  const rows = parseCsv(content);
  const first = rows[0] ?? [];
  const labels = first.map((field) => field.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase());
  const dateColumn = labels.findIndex((label) => /^(data|date|posted_at)$/.test(label));
  if (dateColumn < 0) {
    if (rows.some((row) => row.length !== 3)) throw new ValidationError('Use as colunas data, descrição e valor no CSV.');
    return rows.map(([when, description, value]) => ({ when: when!, description: description!, value: value!, id: '' }));
  }
  const descriptionColumn = labels.findIndex((label) => /^(descricao|description|historico|memo)$/.test(label));
  const amountColumn = labels.findIndex((label) => /^(valor|amount|valor \(r\$\))$/.test(label));
  const idColumn = labels.findIndex((label) => /^(fitid|id)$/.test(label));
  if (descriptionColumn < 0 || amountColumn < 0) throw new ValidationError('Inclua data, descrição e valor no cabeçalho do CSV.');
  if (rows.some((row) => row.length !== labels.length)) throw new ValidationError('O CSV contém uma linha com quantidade incorreta de colunas.');
  return rows.slice(1).map((row) => ({
    when: row[dateColumn] ?? '', value: row[amountColumn] ?? '',
    description: row[descriptionColumn] ?? '', id: row[idColumn] ?? '',
  }));
}

export function parseStatement(text: string, format?: string): StatementEntry[] {
  const content = text.replace(/^\uFEFF/, '').trim();
  // eslint-disable-next-line no-control-regex -- Rejeita caracteres de controle inválidos no extrato.
  if (!content || /[\x00-\x08\x0B\x0C\x0E-\x1F]/.test(content)) throw new ValidationError('Extrato vazio ou corrompido.');
  if (format !== undefined && format !== 'ofx' && format !== 'csv') throw new ValidationError('Escolha um extrato OFX ou CSV.');
  const ofx = format === 'ofx' || (format === undefined && /<OFX\b|OFXHEADER:/i.test(content));
  if (ofx && [...content.matchAll(/<CURDEF\s*>([^<\r\n]+)/gi)].some((match) => match[1]?.trim().toUpperCase() !== 'BRL')) {
    throw new ValidationError('Use um extrato em reais (BRL) para conciliar pagamentos.');
  }
  let rows: InputLine[];
  if (ofx) {
    const envelope = /<OFX\s*>([\s\S]*?)<\/OFX\s*>$/i.exec(content);
    if (!envelope) throw new ValidationError('O extrato OFX está incompleto.');
    rows = [];
    const lists = [...envelope[1]!.matchAll(/<BANKTRANLIST\s*>([\s\S]*?)<\/BANKTRANLIST\s*>/gi)];
    for (const [, body] of lists) {
      let block: number | undefined;
      for (const tag of body!.matchAll(/<(\/?)(?:STMTTRN)\s*>/gi)) {
        if (!tag[1] && block === undefined) {
          block = tag.index + tag[0].length;
        } else if (tag[1] && block !== undefined) {
          const entry = body!.slice(block, tag.index);
          rows.push({
            when: ofxField(entry, 'DTPOSTED'), value: ofxField(entry, 'TRNAMT'),
            description: ofxField(entry, 'MEMO') || ofxField(entry, 'NAME'), id: ofxField(entry, 'FITID'),
          });
          if (rows.length > MAX_ENTRIES) throw new ValidationError('Importe até 5.000 lançamentos por lote.');
          block = undefined;
        } else throw new ValidationError('O extrato OFX contém uma transação incompleta.');
      }
      if (block !== undefined) throw new ValidationError('O extrato OFX contém uma transação incompleta.');
    }
    const transactionTags = (envelope[1]!.match(/<\/?STMTTRN\s*>/gi) ?? []).length;
    if (transactionTags !== rows.length * 2) throw new ValidationError('O extrato OFX contém transações fora da lista de lançamentos.');
  } else rows = csvEntries(content);
  if (!rows.length) throw new ValidationError('O extrato não contém lançamentos.');
  if (rows.length > MAX_ENTRIES) throw new ValidationError('Importe até 5.000 lançamentos por lote.');
  const occurrences = new Map<string, number>();
  return rows.map((row) => {
    const posted_at = date(row.when);
    const amount_cents = cents(row.value, ofx);
    const description = (row.description || 'Lançamento bancário').replace(/\s+/g, ' ').trim();
    const key = createHash('sha256').update(JSON.stringify([posted_at, amount_cents, description])).digest('hex');
    const sequence = (occurrences.get(key) ?? 0) + 1;
    occurrences.set(key, sequence);
    return { fitid: row.id || 'extrato:' + key + ':' + sequence, posted_at, amount_cents, description };
  });
}
