import crypto from 'node:crypto';
import { AuthError, ForbiddenError } from './errors.ts';
import type { AuthUser, Role } from './types.ts';
import { Roles } from './types.ts';

const FALLBACK_DEV_SECRET = 'voyage-core-dev-secret-change-in-prod';

export function getJwtSecret(): string {
  const envSecret = process.env.VOYAGE_JWT_SECRET?.trim();
  if (process.env.NODE_ENV === 'production') {
    if (!envSecret || envSecret === FALLBACK_DEV_SECRET || envSecret.length < 24) {
      throw new Error(
        'VOYAGE_JWT_SECRET obrigatório (>= 24 caracteres e diferente do padrão) quando NODE_ENV=production',
      );
    }
    return envSecret;
  }
  return envSecret || FALLBACK_DEV_SECRET;
}

export function assertProductionSecurityConfig(): void {
  getJwtSecret();
}

export const DEFAULT_DISCOUNT_LIMIT_BY_ROLE: Record<Role, number> = {
  [Roles.ADMIN]: 100,
  [Roles.GERENTE]: 30,
  [Roles.CONSULTOR]: 5,
  [Roles.FINANCEIRO]: 10,
  [Roles.OPERACIONAL]: 0,
};

export function hashPassword(password: string): string {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(password, salt, 64).toString('hex');
  return `${salt}:${derived}`;
}

export function verifyPassword(password: string, storedHash: string): boolean {
  const [salt, keyHex] = storedHash.split(':');
  if (!salt || !keyHex) return false;
  const keyBuf = Buffer.from(keyHex, 'hex');
  const derived = crypto.scryptSync(password, salt, 64);
  if (keyBuf.length !== derived.length) return false;
  return crypto.timingSafeEqual(keyBuf, derived);
}

export interface TokenPayload {
  sub: number;
  role: Role;
  email: string;
  jti: string;
  exp: number;
  password_setup?: true;
}

export function signAuthToken<T extends Pick<AuthUser, 'id' | 'role' | 'email'> & Partial<Pick<AuthUser, 'must_change_password'>>>(
  user: T,
  ttlSeconds = 86_400,
): string {
  const secret = getJwtSecret();
  const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
  const payload: TokenPayload = {
    sub: user.id,
    role: user.role,
    email: user.email,
    jti: crypto.randomUUID(),
    exp: Math.floor(Date.now() / 1000) + ttlSeconds,
    ...(user.must_change_password ? { password_setup: true } : {}),
  };
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const sig = crypto
    .createHmac('sha256', secret)
    .update(`${header}.${body}`)
    .digest('base64url');
  return `${header}.${body}.${sig}`;
}

export function verifyAuthToken(token: string): TokenPayload {
  const secret = getJwtSecret();
  const parts = token.split('.');
  if (parts.length !== 3) {
    throw new AuthError('Token malformado');
  }
  const [header, body, sig] = parts;
  if (!header || !body || !sig) {
    throw new AuthError('Token incompleto');
  }
  const expectedSig = crypto
    .createHmac('sha256', secret)
    .update(`${header}.${body}`)
    .digest('base64url');

  const sigBuf = Buffer.from(sig);
  const expBuf = Buffer.from(expectedSig);
  if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
    throw new AuthError('Assinatura do token inválida');
  }

  let parsed: TokenPayload;
  try {
    parsed = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as TokenPayload;
  } catch {
    throw new AuthError('Payload do token inválido');
  }

  if (
    typeof parsed.sub !== 'number' ||
    typeof parsed.exp !== 'number' ||
    typeof parsed.jti !== 'string' ||
    parsed.jti.length === 0
  ) {
    throw new AuthError('Claims inválidas no token');
  }
  if (parsed.exp < Math.floor(Date.now() / 1000)) {
    throw new AuthError('Token expirado');
  }
  return parsed;
}

export function assertRole(user: AuthUser, allowed: readonly Role[]): void {
  if (!allowed.includes(user.role)) {
    throw new ForbiddenError(
      `Perfil '${user.role}' não autorizado; necessário: ${allowed.join(', ')}`,
    );
  }
}

function getEncryptionKey(): Buffer {
  const material = process.env.VOYAGE_ENC_KEY?.trim() || getJwtSecret();
  return crypto.createHash('sha256').update(material).digest();
}

export function encryptSensitive(plain: string): string {
  if (plain.startsWith('enc:v1:')) {
    return plain;
  }
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', getEncryptionKey(), iv);
  const encrypted = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `enc:v1:${iv.toString('base64url')}:${tag.toString('base64url')}:${encrypted.toString('base64url')}`;
}

export function decryptSensitive(value: string): string {
  if (!value.startsWith('enc:v1:')) {
    return value;
  }
  const parts = value.split(':');
  if (parts.length !== 5) {
    throw new AuthError('Formato de dado criptografado inválido');
  }
  const ivB64 = parts[2];
  const tagB64 = parts[3];
  const dataB64 = parts[4];
  if (!ivB64 || !tagB64 || !dataB64) {
    throw new AuthError('Bloco criptografado incompleto');
  }
  const decipher = crypto.createDecipheriv(
    'aes-256-gcm',
    getEncryptionKey(),
    Buffer.from(ivB64, 'base64url'),
  );
  decipher.setAuthTag(Buffer.from(tagB64, 'base64url'));
  const decrypted = Buffer.concat([
    decipher.update(Buffer.from(dataB64, 'base64url')),
    decipher.final(),
  ]);
  return decrypted.toString('utf8');
}

export function maskDocumentNumber(raw: string): string {
  let plain: string;
  try {
    plain = decryptSensitive(raw).trim();
  } catch {
    return '***';
  }
  if (plain.length <= 2) return '***';
  const tailLen = Math.min(4, Math.max(1, plain.length - 1));
  return `***${plain.slice(-tailLen)}`;
}
