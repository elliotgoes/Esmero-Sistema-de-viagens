export interface OpenApiRouteInput {
  method: string;
  pattern: string;
  public?: boolean;
}

const TAGS = [
  { name: 'Auth & RBAC', resources: ['auth', 'users', 'audit-logs'] },
  { name: 'CRM 360', resources: ['customers', 'travelers', 'interactions'] },
  { name: 'Catálogo & Câmbio', resources: ['catalog', 'suppliers', 'fx-rates', 'packages', 'package-orders', 'promo-codes'] },
  { name: 'Cotações & Propostas', resources: ['quotes', 'share-links'] },
  { name: 'Reservas', resources: ['bookings'] },
  { name: 'Financeiro', resources: ['receivables', 'payables', 'commissions', 'finance', 'gift-vouchers', 'refund-requests'] },
  { name: 'Portal Público', resources: ['public'] },
  { name: 'TeamTalk & Comunicação', resources: ['teamtalk', 'notifications', 'access-groups'] },
  { name: 'Administração', resources: ['admin', 'settings', 'webhooks'] },
  { name: 'Operações & Relatórios', resources: ['operations', 'reports', 'incidents', 'corporate', 'search'] },
  { name: 'Sistema', resources: ['health', 'openapi.json'] },
];

function inferTag(pattern: string): string {
  const resource = pattern.split('/')[2] ?? '';
  return TAGS.find((tag) => tag.resources.includes(resource))?.name ?? 'Sistema';
}

export function routeSuccessStatus({ method, pattern }: OpenApiRouteInput): number {
  return method === 'POST' &&
    ![
      '/api/auth/login',
      '/api/auth/logout',
      '/api/public/track-booking',
      '/api/customers/:id/lgpd-anonymize',
      '/api/users/:id/reset-password',
      '/api/teamtalk/conversations/:id/read',
      '/api/teamtalk/polls/:id/vote',
      '/api/teamtalk/polls/:id/close',
      '/api/notifications/read',
    ].includes(pattern)
    ? 201
    : 200;
}

const publicPackageSchema = {
  type: 'object',
  properties: {
    id: { type: 'integer' }, name: { type: 'string' }, destination: { type: 'string' },
    departure_date: { type: 'string', format: 'date' }, return_date: { type: 'string', format: 'date' },
    price_cents: { type: 'integer' }, child_price_cents: { type: ['integer', 'null'] },
    installments_max: { type: 'integer' }, seats_available: { type: 'integer', minimum: 0 },
    status: { enum: ['aberto', 'lotado', 'encerrado'] }, summary: { type: ['string', 'null'] },
    highlights: { type: 'array', items: { type: 'string' } },
    inclusions: { type: 'array', items: { type: 'string' } }, exclusions: { type: 'array', items: { type: 'string' } },
    discount_tiers: { type: 'array', items: { type: 'object', properties: {
      min_pax: { type: 'integer', minimum: 1 }, discount_pct: { type: 'number', minimum: 0, maximum: 100 },
    } } },
  },
};

const storefrontResponses: Record<string, object> = {
  '/api/public/packages': { type: 'object', properties: {
    agency: { type: 'object' }, packages: { type: 'array', items: publicPackageSchema },
  } },
  '/api/public/packages/:id': { ...publicPackageSchema, properties: {
    ...publicPackageSchema.properties, agency: { type: 'object' },
  } },
  '/api/public/packages/:id/order': { type: 'object', properties: {
    order_code: { type: 'string' }, status: { type: 'string' }, seats_requested: { type: 'integer' },
    children_count: { type: 'integer' }, installments_count: { type: 'integer' },
    expires_at: { type: ['string', 'null'], format: 'date-time' },
    unit_price_cents: { type: 'integer' }, discount_pct: { type: 'number' }, total_cents: { type: 'integer' },
    waitlist_position: { type: 'integer', minimum: 1 }, pix_payload: { type: 'string' },
    pix_qr_svg: { type: 'string' }, whatsapp_url: { type: ['string', 'null'], format: 'uri' },
  } },
};

function responseContent(pattern: string): Record<string, unknown> {
  if (pattern.endsWith('/calendar.ics')) {
    return { 'text/calendar': { schema: { type: 'string' } } };
  }
  if (pattern.endsWith('/rooms.csv')) {
    return { 'text/csv': { schema: { type: 'string' } } };
  }
  if (pattern === '/api/teamtalk/attachments/:id') {
    return { 'application/pdf': { schema: { type: 'string', format: 'binary' } } };
  }
  if (pattern === '/api/teamtalk/stream') {
    return { 'text/event-stream': { schema: { type: 'string' } } };
  }
  if (pattern === '/api/reports/export') {
    return { 'application/json': {}, 'text/csv': { schema: { type: 'string' } } };
  }
  if (pattern === '/api/customers/:id/lgpd-export') {
    return { 'application/json': { schema: {
      type: 'object', required: ['exported_at', 'customer', 'travelers', 'interactions', 'quotes', 'bookings'],
      properties: {
        exported_at: { type: 'string', format: 'date-time' }, customer: { type: 'object' },
        travelers: { type: 'array', items: { type: 'object' } }, interactions: { type: 'array', items: { type: 'object' } },
        quotes: { type: 'array', items: { type: 'object' } }, bookings: { type: 'array', items: { type: 'object' } },
        package_orders: { type: 'array', items: { type: 'object' } },
      },
    } } };
  }
  if (pattern === '/api/openapi.json') return { 'application/json': {} };
  const data = pattern === '/api/auth/config'
    ? {
        type: 'object',
        required: ['needs_setup', 'demo_mode'],
        properties: { needs_setup: { type: 'boolean' }, demo_mode: { type: 'boolean' } },
      }
    : storefrontResponses[pattern] ?? {};
  return {
    ...(pattern === '/api/finance/fiscal-summary' ? { 'text/csv': { schema: { type: 'string' } } } : {}),
    'application/json': {
      schema: {
        type: 'object',
        required: ['ok', 'data'],
        properties: { ok: { const: true }, data },
      },
    },
  };
}

function toOpenApiPath(pattern: string): string {
  return pattern.replace(/:([a-zA-Z0-9_]+)/g, '{$1}');
}

const FINANCE_QUERY_PARAMETERS: Record<string, Array<{ name: string; required?: boolean; schema: object }>> = {
  '/api/package-orders': [
    { name: 'package_id', schema: { type: 'integer', minimum: 1 } },
    { name: 'status', schema: { enum: ['novo', 'em_atendimento', 'lista_espera', 'cancelado', 'convertido'] } },
  ],
  '/api/finance/fiscal-summary': [
    { name: 'month', required: true, schema: { type: 'string', pattern: '^[0-9]{4}-(0[1-9]|1[0-2])$' } },
    { name: 'format', schema: { enum: ['csv', 'json'] } },
  ],
  '/api/finance/reconciliation': [
    { name: 'bank_account_id', schema: { type: 'integer', minimum: 1 } },
    { name: 'status', schema: { enum: ['pendente', 'conciliado', 'ignorado', 'todos'] } },
    { name: 'page', schema: { type: 'integer', minimum: 1, default: 1 } },
  ],
  '/api/bookings/:id/cancel-preview': [{ name: 'as_of_date', schema: { type: 'string', format: 'date' } }],
};

const insuranceProperties = {
  insurer_name: { type: 'string' }, plan_name: { type: 'string' }, policy_number: { type: 'string' },
  coverage_start: { type: 'string', format: 'date' }, coverage_end: { type: 'string', format: 'date' },
  medical_coverage_usd: { type: ['integer', 'null'], minimum: 0 }, emergency_phone: { type: ['string', 'null'] },
};

const FINANCE_BODIES: Record<string, { required: string[]; properties: object }> = {
  '/api/quotes/:id/suppliers': { required: ['name', 'category'], properties: {
    name: { type: 'string', minLength: 1 },
    category: { enum: ['aereo', 'hospedagem', 'transporte', 'passeio', 'seguro', 'cruzeiro', 'visto', 'pacote'] },
  } },
  '/api/bookings': { required: ['customer_id', 'total_sell_cents'], properties: {
    customer_id: { type: 'integer', minimum: 1 }, package_id: { type: 'integer', minimum: 1 },
    seats: { type: 'integer', minimum: 1 }, title: { type: 'string' }, destination: { type: 'string' },
    country: { type: 'string' }, is_international: { type: 'boolean' },
    departure_date: { type: 'string', format: 'date' }, return_date: { type: 'string', format: 'date' },
    total_sell_cents: { type: 'integer', minimum: 1 },
  } },
  '/api/bookings/:id/status': { required: ['status'], properties: {
    status: { enum: ['confirmada', 'emitida', 'em_viagem', 'concluida'] },
    override_reason: { type: 'string', description: 'Motivo ao forçar embarque com bloqueio. Apenas Admin e Gerente.' },
  } },
  '/api/bookings/:id/cancel': { required: ['reason', 'refund_mode'], properties: {
    reason: { type: 'string', minLength: 5 }, refund_mode: { enum: ['credito', 'reembolso'] },
    as_of_date: { type: 'string', format: 'date' },
    override_penalty_cents: { type: 'integer', minimum: 0 },
    expected_paid_cents: { type: 'integer', minimum: 0 },
    expected_penalty_cents: { type: 'integer', minimum: 0 },
    expected_retained_cents: { type: 'integer', minimum: 0 },
    expected_refundable_cents: { type: 'integer', minimum: 0 },
    expected_commission_cancelled_cents: { type: 'integer', minimum: 0 },
  } },
  '/api/bookings/:id/insurances': {
    required: ['insurer_name', 'plan_name', 'policy_number', 'coverage_start', 'coverage_end'],
    properties: insuranceProperties,
  },
  '/api/bookings/:id/insurances/:insuranceId': { required: [], properties: insuranceProperties },
  '/api/public/packages/:id/order': {
    required: ['buyer_name', 'buyer_email', 'buyer_phone', 'seats_requested'],
    properties: {
      buyer_name: { type: 'string', maxLength: 120 },
      buyer_email: { type: 'string', format: 'email', maxLength: 254 },
      buyer_phone: { type: 'string', maxLength: 30 },
      buyer_cpf: { type: 'string', maxLength: 18 },
      seats_requested: { type: 'integer', minimum: 1 },
      children_count: { type: 'integer', minimum: 0, default: 0 },
      installments_count: { type: 'integer', minimum: 1, default: 1 },
      notes: { type: 'string', maxLength: 800 },
      request_key: { type: 'string', minLength: 20, maxLength: 64 },
      expected_total_cents: { type: 'integer', minimum: 1 },
    },
  },
  '/api/package-orders/:id/status': {
    required: ['status'], properties: { status: { enum: ['em_atendimento', 'cancelado'] } },
  },
  '/api/finance/bank-accounts': { required: ['name'], properties: {
    name: { type: 'string' }, bank_code: { type: 'string' }, agency_number: { type: 'string' },
    account_number: { type: 'string' }, initial_balance_cents: { type: 'integer' },
  } },
  '/api/finance/bank-statements/import': { required: ['bank_account_id','content'], properties: {
    bank_account_id: { type: 'integer', minimum: 1 }, content: { type: 'string' }, format: { enum: ['ofx', 'csv'] },
  } },
  '/api/finance/reconciliation/:txId/match': { required: ['matched_entity_type'], properties: {
    matched_entity_type: { enum: ['receivable', 'payable', 'ignorado'] }, matched_entity_id: { type: 'integer', minimum: 1 },
  } },
};

export function buildOpenApiSpec(routes: readonly OpenApiRouteInput[]): Record<string, unknown> {
  const paths: Record<string, Record<string, unknown>> = {};
  for (const r of routes) {
    const oaPath = toOpenApiPath(r.pattern);
    const methodKey = r.method.toLowerCase();
    const pathParams = Array.from(r.pattern.matchAll(/:([a-zA-Z0-9_]+)/g)).map((m) => ({
      name: m[1],
      in: 'path',
      required: true,
      schema: m[1] === 'txId' || r.pattern.startsWith('/api/bookings/') || r.pattern.startsWith('/api/customers/:id/lgpd-') ||
          r.pattern.startsWith('/api/public/packages/:id') || r.pattern.startsWith('/api/package-orders/:id')
        ? { type: 'integer', minimum: 1 } : { type: 'string' },
    }));

    const operation: Record<string, unknown> = {
      tags: [inferTag(r.pattern)],
      summary: `${r.method} ${r.pattern}`,
      security: r.public ? [] : [{ bearerAuth: [] }],
      responses: {
        [routeSuccessStatus(r)]: { description: 'Sucesso', content: responseContent(r.pattern) },
        ...(r.public ? {} : { '401': { description: 'Sessão inválida' }, '403': { description: 'Acesso negado' } }),
      },
    };
    const queryParams = (FINANCE_QUERY_PARAMETERS[r.pattern] ?? []).map((param) => ({ in: 'query', ...param }));
    if (pathParams.length || queryParams.length) {
      operation.parameters = [...pathParams, ...queryParams];
    }
    const financeBody = ['POST', 'PATCH'].includes(r.method) ? FINANCE_BODIES[r.pattern] : undefined;
    if (financeBody) {
      operation.requestBody = {
        required: true, content: { 'application/json': { schema: { type: 'object', ...financeBody } } },
      };
      Object.assign(operation.responses as object, {
        '400': { description: 'Dados inválidos ou valor incompatível com o saldo em aberto' },
        '409': { description: r.pattern === '/api/bookings/:id/cancel'
          ? 'Reserva já encerrada ou valores da prévia desatualizados' : 'Lançamento já tratado' },
      });
    }
    if (r.pattern === '/api/auth/setup') {
      operation.requestBody = {
        required: true,
        content: {
          'application/json': {
            schema: {
              type: 'object',
              required: ['name', 'email', 'password'],
              properties: {
                name: { type: 'string', minLength: 1 },
                email: { type: 'string', format: 'email' },
                password: { type: 'string', minLength: 10, format: 'password' },
                agency: { type: 'object', required: ['trade_name'], properties: {
                  trade_name: { type: 'string', minLength: 1, maxLength: 120 },
                  whatsapp: { type: 'string', maxLength: 30 }, cadastur: { type: 'string', maxLength: 40 },
                  pix_key: { type: 'string', maxLength: 77 },
                } },
              },
            },
          },
        },
      };
      Object.assign(operation.responses as object, {
        '400': { description: 'Dados inválidos ou senha fraca' },
        '409': { description: 'Configuração inicial já concluída' },
      });
    }
    if (r.pattern === '/api/customers/:id/lgpd-export') operation.description = 'Download de dados do titular. Perfis Admin e Gerente.';
    if (r.pattern.startsWith('/api/package-orders')) operation.description = 'Perfis Admin, Gerente e Consultor.';
    if (r.pattern.startsWith('/api/public/packages')) {
      Object.assign(operation.responses as object, {
        429: { description: 'Limite de solicitações atingido' },
        ...(r.pattern.includes(':id') ? { 404: { description: 'Pacote indisponível na vitrine' } } : {}),
      });
    }
    if (r.pattern === '/api/customers/:id/lgpd-anonymize') {
      operation.description = 'Anonimização irreversível para o perfil Admin.';
      operation.requestBody = { required: true, content: { 'application/json': { schema: {
        type: 'object', required: ['confirm', 'reason'],
        properties: { confirm: { const: true }, reason: { type: 'string', minLength: 5, maxLength: 500 } },
      } } } };
      Object.assign(operation.responses as object, {
        '400': { description: 'Confirmação ou motivo inválido' },
        '409': { description: 'Titular já anonimizado' },
      });
    }
    if (!paths[oaPath]) {
      paths[oaPath] = {};
    }
    paths[oaPath][methodKey] = operation;
  }

  return {
    openapi: '3.1.0',
    info: {
      title: 'Esmero — Agências de Viagens API',
      version: '1.0.0',
      description: 'API REST para gerenciar clientes, cotações, reservas, comunicação interna e pagamentos, além de integrar o portal do viajante.',
    },
    servers: [{ url: '/' }],
    tags: TAGS.map(({ name }) => ({ name })),
    components: {
      securitySchemes: {
        bearerAuth: {
          type: 'http',
          scheme: 'bearer',
          bearerFormat: 'JWT',
        },
      },
    },
    paths,
  };
}
