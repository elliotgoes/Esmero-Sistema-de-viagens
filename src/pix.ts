import { ValidationError } from './errors.ts';

export interface PixSettings {
  pix_key: string | null;
  pix_merchant_name: string | null;
  pix_city: string | null;
}

function merchantText(value: string, limit: number): string {
  return value.normalize('NFD').replace(/\p{M}/gu, '').toUpperCase()
    .replace(/[^A-Z0-9 .&'-]/g, '').trim().slice(0, limit).trimEnd();
}

export function validatePixKey(key: string): void {
  if (Buffer.byteLength(key) > 77 || !/^(?:\d{11}|\d{14}|\+[1-9]\d{5,14}|[!-~]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}|[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12})$/i.test(key)) {
    throw new ValidationError('Use uma chave Pix válida no formato CPF, CNPJ, e-mail, telefone internacional ou chave aleatória.');
  }
}

export function canIssuePix(settings: PixSettings): boolean {
  return Boolean(settings.pix_key && merchantText(settings.pix_merchant_name ?? '', 25) && merchantText(settings.pix_city ?? '', 15));
}

export function validatePixSettings(settings: PixSettings): void {
  if (!settings.pix_key) return;
  validatePixKey(settings.pix_key);
  if (!merchantText(settings.pix_merchant_name ?? '', 25) || !merchantText(settings.pix_city ?? '', 15)) {
    throw new ValidationError('Informe o nome e a cidade do recebedor para gerar cobranças Pix.');
  }
}

function tlv(id: string, value: string): string {
  return id + Buffer.byteLength(value).toString().padStart(2, '0') + value;
}

export function crc16(text: string): number {
  let crc = 0xffff;
  for (const byte of Buffer.from(text, 'utf8')) {
    crc ^= byte << 8;
    for (let bit = 0; bit < 8; bit++) crc = ((crc << 1) ^ (crc & 0x8000 ? 0x1021 : 0)) & 0xffff;
  }
  return crc;
}

export function makePix(settings: PixSettings, cents: number, txid: string) {
  if (!settings.pix_key) throw new ValidationError('Configure a chave Pix da agência antes de gerar uma cobrança.');
  validatePixSettings(settings);
  if (!Number.isSafeInteger(cents) || cents < 1 || cents > 999999999) {
    throw new ValidationError('O valor da cobrança Pix está fora do intervalo aceito.');
  }
  if (!/^[a-z\d]{1,25}$/i.test(txid)) throw new ValidationError('Identificador da cobrança Pix inválido.');
  const amount = Math.floor(cents / 100) + '.' + String(cents % 100).padStart(2, '0');
  const fields = [
    tlv('00', '01'), tlv('26', tlv('00', 'br.gov.bcb.pix') + tlv('01', settings.pix_key)),
    tlv('52', '0000'), tlv('53', '986'), tlv('54', amount), tlv('58', 'BR'),
    tlv('59', merchantText(settings.pix_merchant_name ?? '', 25)),
    tlv('60', merchantText(settings.pix_city ?? '', 15)), tlv('62', tlv('05', txid)), '6304',
  ].join('');
  const payload = fields + crc16(fields).toString(16).toUpperCase().padStart(4, '0');
  return { payload, qr_svg: qrSvg(payload), amount_cents: cents, txid, pix_key: settings.pix_key };
}

// QR Model 2, versão 10-M: 4 blocos de 43 bytes e 1 de 44, com 26 bytes Reed–Solomon por bloco.
const SIZE = 57;
const DATA_WORDS = 216;
const ECC_WORDS = 26;
const ALPHANUMERIC = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ $%*+-./:';

function multiply(a: number, b: number): number {
  let product = 0;
  for (; b; b >>>= 1) {
    if (b & 1) product ^= a;
    a = (a << 1) ^ (a & 0x80 ? 0x11d : 0);
  }
  return product;
}

function correction(block: number[]): number[] {
  const generator = Array<number>(ECC_WORDS).fill(0);
  generator[ECC_WORDS - 1] = 1;
  let root = 1;
  for (let i = 0; i < ECC_WORDS; i++) {
    for (let j = 0; j < ECC_WORDS; j++) {
      generator[j] = multiply(generator[j]!, root) ^ (generator[j + 1] ?? 0);
    }
    root = multiply(root, 2);
  }
  const remainder = Array<number>(ECC_WORDS).fill(0);
  for (const byte of block) {
    const factor = byte ^ remainder.shift()!;
    remainder.push(0);
    for (let j = 0; j < ECC_WORDS; j++) remainder[j] = remainder[j]! ^ multiply(generator[j]!, factor);
  }
  return remainder;
}

function codewords(bytes: Buffer): number[] {
  const modes = [
    { tag: 1, countBits: 12, alphabet: '0123456789', width: (length: number) => Math.ceil(length * 10 / 3) },
    { tag: 2, countBits: 11, alphabet: ALPHANUMERIC, width: (length: number) => Math.ceil(length * 11 / 2) },
    { tag: 4, countBits: 16, alphabet: null, width: (length: number) => length * 8 },
  ];
  if (bytes.length > 513) throw new ValidationError('O texto é grande demais para o QR Code Pix.');
  const plans: { cost: number; end: number; mode: (typeof modes)[number] }[] = [];
  for (let begin = bytes.length - 1; begin >= 0; begin--) {
    let best = { cost: Infinity, end: begin + 1, mode: modes[2]! };
    for (const mode of modes) {
      for (let end = begin + 1; end <= bytes.length; end++) {
        if (mode.alphabet && !mode.alphabet.includes(String.fromCharCode(bytes[end - 1]!))) break;
        const length = end - begin;
        const cost = 4 + mode.countBits + mode.width(length) + (plans[end]?.cost ?? 0);
        if (cost < best.cost) best = { cost, end, mode };
      }
    }
    plans[begin] = best;
  }
  if ((plans[0]?.cost ?? 0) > DATA_WORDS * 8) throw new ValidationError('O texto é grande demais para o QR Code Pix.');
  const bits: number[] = [];
  const append = (value: number, width: number) => {
    for (let bit = width - 1; bit >= 0; bit--) bits.push((value >>> bit) & 1);
  };
  for (let begin = 0; begin < bytes.length;) {
    const { end, mode } = plans[begin]!;
    append(mode.tag, 4);
    append(end - begin, mode.countBits);
    if (mode.tag === 4) {
      for (let i = begin; i < end; i++) append(bytes[i]!, 8);
    } else if (mode.tag === 1) {
      for (let i = begin; i < end; i += 3) {
        const group = bytes.toString('ascii', i, Math.min(i + 3, end));
        append(Number(group), mode.width(group.length));
      }
    } else {
      for (let i = begin; i < end; i += 2) {
        const first = ALPHANUMERIC.indexOf(String.fromCharCode(bytes[i]!));
        append(i + 1 === end ? first : first * 45 + ALPHANUMERIC.indexOf(String.fromCharCode(bytes[i + 1]!)),
          i + 1 === end ? 6 : 11);
      }
    }
    begin = end;
  }
  append(0, Math.min(4, DATA_WORDS * 8 - bits.length));
  append(0, (8 - bits.length % 8) % 8);
  const data: number[] = [];
  for (let i = 0; i < bits.length; i += 8) data.push(parseInt(bits.slice(i, i + 8).join(''), 2));
  for (let pad = 0; data.length < DATA_WORDS; pad++) data.push(pad % 2 === 0 ? 0xec : 0x11);
  const blocks = [0, 43, 86, 129, 172].map((start) => data.slice(start, start + (start === 172 ? 44 : 43)));
  const ecc = blocks.map(correction);
  return [
    ...Array.from({ length: 44 }, (_, i) => blocks.flatMap((block) => block[i] === undefined ? [] : [block[i]])),
    ...Array.from({ length: ECC_WORDS }, (_, i) => ecc.map((block) => block[i]!)),
  ].flat();
}

export function qrSvg(payload: string): string {
  const modules = Array.from({ length: SIZE }, () => new Int8Array(SIZE).fill(-1));
  const put = (x: number, y: number, dark: boolean) => {
    if (x >= 0 && y >= 0 && x < SIZE && y < SIZE) modules[y]![x] = dark ? 1 : 0;
  };
  for (let i = 0; i < SIZE; i++) {
    put(6, i, i % 2 === 0);
    put(i, 6, i % 2 === 0);
  }
  for (const [x, y] of [[3, 3], [SIZE - 4, 3], [3, SIZE - 4]] as const) {
    for (let dy = -4; dy <= 4; dy++) {
      for (let dx = -4; dx <= 4; dx++) {
        const distance = Math.max(Math.abs(dx), Math.abs(dy));
        put(x + dx, y + dy, distance !== 2 && distance !== 4);
      }
    }
  }
  for (const y of [6, 28, 50]) {
    for (const x of [6, 28, 50]) {
      if ((x === 6 && y !== 28) || (x === 50 && y === 6)) continue;
      for (let dy = -2; dy <= 2; dy++) {
        for (let dx = -2; dx <= 2; dx++) put(x + dx, y + dy, Math.max(Math.abs(dx), Math.abs(dy)) !== 1);
      }
    }
  }

  let versionRemainder = 10;
  for (let i = 0; i < 12; i++) versionRemainder = (versionRemainder << 1) ^ ((versionRemainder >>> 11) * 0x1f25);
  const versionBits = (10 << 12) | versionRemainder;
  for (let i = 0; i < 18; i++) {
    const x = SIZE - 11 + i % 3;
    const y = Math.floor(i / 3);
    put(x, y, Boolean((versionBits >>> i) & 1));
    put(y, x, Boolean((versionBits >>> i) & 1));
  }
  // Bits de formato para correção M e máscara 0.
  const format = (i: number) => Boolean((0x5412 >>> i) & 1);
  for (let i = 0; i <= 5; i++) put(8, i, format(i));
  put(8, 7, format(6));
  put(8, 8, format(7));
  put(7, 8, format(8));
  for (let i = 9; i < 15; i++) put(14 - i, 8, format(i));
  for (let i = 0; i < 8; i++) put(SIZE - 1 - i, 8, format(i));
  for (let i = 8; i < 15; i++) put(8, SIZE - 15 + i, format(i));
  put(8, SIZE - 8, true);

  const words = codewords(Buffer.from(payload, 'utf8'));
  let bit = 0;
  for (let right = SIZE - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    const upwards = ((right + 1) & 2) === 0;
    for (let offset = 0; offset < SIZE; offset++) {
      const y = upwards ? SIZE - 1 - offset : offset;
      for (const x of [right, right - 1]) {
        if (modules[y]![x] !== -1) continue;
        const value = ((words[bit >>> 3] ?? 0) >>> (7 - bit % 8)) & 1;
        put(x, y, Boolean(value ^ ((x + y) % 2 === 0 ? 1 : 0)));
        bit++;
      }
    }
  }
  const path = modules.flatMap((row, y) =>
    Array.from(row).flatMap((dark, x) => dark === 1 ? ['M' + (x + 4) + ' ' + (y + 4) + 'h1v1h-1z'] : []),
  ).join('');
  return '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 65 65" role="img" aria-label="QR Code Pix" shape-rendering="crispEdges"><path fill="#fff" d="M0 0h65v65H0z"/><path fill="#000" d="' + path + '"/></svg>';
}
