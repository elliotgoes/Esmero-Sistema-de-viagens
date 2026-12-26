import type { AgencyApp } from '../app.ts';
import { AuthError, DomainError, ValidationError } from '../errors.ts';
import type { TokenPayload } from '../security.ts';
import { Roles, type RequestContext } from '../types.ts';

export const FINANCIAL_ROLES = [Roles.ADMIN, Roles.GERENTE, Roles.FINANCEIRO] as const;

export type RouteParams = Record<string, string>;

export interface RouteDef {
  method: string;
  pattern: string;
  segments: string[];
  public?: boolean;
  handler: (req: ParsedRequest, params: RouteParams) => unknown;
}

export type AddRoute = (
  method: string,
  pattern: string,
  handler: RouteDef['handler'],
  isPublic?: boolean,
) => void;

interface ParsedRequest {
  method: string;
  path: string;
  query: URLSearchParams;
  body: Record<string, unknown>;
  rawBody?: Buffer;
  headers?: Record<string, string | string[] | undefined>;
  ctx: RequestContext | null;
  tokenPayload: TokenPayload | null;
  ip: string;
}

export function parseIntParam(raw: string | undefined, name: string): number {
  const num = Number(raw);
  if (!raw || !Number.isInteger(num) || num <= 0) {
    throw new ValidationError(`Parâmetro '${name}' inválido: ${String(raw)}`);
  }
  return num;
}

export function requireCtx(req: ParsedRequest): RequestContext {
  if (!req.ctx) throw new AuthError();
  return req.ctx;
}

export function publicPackageTerms(app: AgencyApp, id: unknown) {
  if (id == null) return { inclusions: [], exclusions: [] };
  const { inclusions, exclusions } = app.catalog.getPackageById(Number(id));
  return { inclusions, exclusions };
}

export function createWindowRateLimiter(maxFailures: number, windowMs: number, messagePrefix: string) {
  const buckets = new Map<string, { count: number; resetAt: number }>();
  let nextCleanup = 0;
  return {
    assertAllowed(key: string): void {
      const nowMs = Date.now();
      const rec = buckets.get(key);
      if (rec && rec.resetAt <= nowMs) {
        buckets.delete(key);
      } else if (rec && rec.count >= maxFailures) {
        const retrySec = Math.max(1, Math.ceil((rec.resetAt - nowMs) / 1000));
        throw new DomainError(
          `${messagePrefix}. Tente novamente em ${retrySec}s`,
          'RATE_LIMITED',
          429,
          { retry_after_seconds: retrySec },
        );
      }
    },
    recordFailure(key: string): void {
      const nowMs = Date.now();
      if (nowMs >= nextCleanup) {
        for (const [bucket, value] of buckets) {
          if (value.resetAt <= nowMs) buckets.delete(bucket);
        }
        nextCleanup = nowMs + windowMs;
      }
      const cur = buckets.get(key);
      if (!cur || cur.resetAt <= nowMs) {
        if (!cur && buckets.size >= 10_000) {
          throw new DomainError(messagePrefix, 'RATE_LIMITED', 429, { retry_after_seconds: Math.ceil(windowMs / 1000) });
        }
        buckets.set(key, { count: 1, resetAt: nowMs + windowMs });
      } else {
        cur.count += 1;
      }
    },
    clear(key: string): void {
      buckets.delete(key);
    },
  };
}
