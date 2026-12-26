export class DomainError extends Error {
  readonly code: string;
  readonly statusCode: number;
  readonly details?: unknown;

  constructor(message: string, code: string, statusCode: number, details?: unknown) {
    super(message);
    this.name = new.target.name;
    this.code = code;
    this.statusCode = statusCode;
    this.details = details;
  }
}

export class ValidationError extends DomainError {
  constructor(message: string, details?: unknown) {
    super(message, 'VALIDATION_ERROR', 400, details);
  }
}

export class AuthError extends DomainError {
  constructor(message = 'Não autenticado ou token inválido') {
    super(message, 'AUTH_ERROR', 401);
  }
}

export class ForbiddenError extends DomainError {
  constructor(message = 'Permissão insuficiente para esta operação') {
    super(message, 'FORBIDDEN', 403);
  }
}

export class NotFoundError extends DomainError {
  constructor(entity: string, id?: number | string) {
    const suffix = id !== undefined ? ` (${id})` : '';
    super(`${entity}${suffix} não encontrado(a)`, 'NOT_FOUND', 404);
  }
}

export class ConflictError extends DomainError {
  constructor(message: string, details?: unknown) {
    super(message, 'CONFLICT', 409, details);
  }
}

export class PolicyViolationError extends DomainError {
  constructor(message: string, details?: unknown) {
    super(message, 'POLICY_VIOLATION', 422, details);
  }
}
