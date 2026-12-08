import type { VoyageApp } from '../app.ts';
import { AuthError, ValidationError } from '../errors.ts';
import type { TokenPayload } from '../security.ts';
import type { RequestContext } from '../types.ts';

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

export function publicPackageTerms(app: VoyageApp, id: unknown) {
  if (id == null) return { inclusions: [], exclusions: [] };
  const { inclusions, exclusions } = app.catalog.getPackageById(Number(id));
  return { inclusions, exclusions };
}
