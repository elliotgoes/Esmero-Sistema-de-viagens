export const Roles = {
  ADMIN: 'admin',
  GERENTE: 'gerente',
  CONSULTOR: 'consultor',
  FINANCEIRO: 'financeiro',
  OPERACIONAL: 'operacional',
} as const;
export type Role = (typeof Roles)[keyof typeof Roles];

export const CustomerTypes = {
  PF: 'PF',
  PJ: 'PJ',
} as const;
export type CustomerType = (typeof CustomerTypes)[keyof typeof CustomerTypes];

export const VipTiers = {
  STANDARD: 'standard',
  GOLD: 'gold',
  PLATINUM: 'platinum',
  CORPORATE: 'corporate',
} as const;
export type VipTier = (typeof VipTiers)[keyof typeof VipTiers];

export const TravelerCategories = {
  ADT: 'ADT',
  CHD: 'CHD',
  INF: 'INF',
} as const;
export type TravelerCategory = (typeof TravelerCategories)[keyof typeof TravelerCategories];

export const DocumentTypes = {
  PASSAPORTE: 'passaporte',
  VISTO: 'visto',
  VACINA: 'vacina',
  RG: 'rg',
  CNH: 'cnh',
} as const;
export type DocumentType = (typeof DocumentTypes)[keyof typeof DocumentTypes];

export const ServiceTypes = {
  AEREO: 'aereo',
  HOSPEDAGEM: 'hospedagem',
  TRANSPORTE: 'transporte',
  PASSEIO: 'passeio',
  SEGURO: 'seguro',
  CRUZEIRO: 'cruzeiro',
  VISTO: 'visto',
  PACOTE: 'pacote',
} as const;
export type ServiceType = (typeof ServiceTypes)[keyof typeof ServiceTypes];

export const QuoteStatuses = {
  RASCUNHO: 'rascunho',
  AGUARDANDO_APROVACAO: 'aguardando_aprovacao',
  ENVIADA: 'enviada',
  APROVADA: 'aprovada',
  REJEITADA: 'rejeitada',
  EXPIRADA: 'expirada',
  SUBSTITUIDA: 'substituida',
  CONVERTIDA: 'convertida',
} as const;
export type QuoteStatus = (typeof QuoteStatuses)[keyof typeof QuoteStatuses];

export const BookingStatuses = {
  PENDENTE: 'pendente',
  CONFIRMADA: 'confirmada',
  EMITIDA: 'emitida',
  EM_VIAGEM: 'em_viagem',
  CONCLUIDA: 'concluida',
  CANCELADA: 'cancelada',
} as const;
export type BookingStatus = (typeof BookingStatuses)[keyof typeof BookingStatuses];

export const BookingItemStatuses = {
  SOLICITADO: 'solicitado',
  CONFIRMADO: 'confirmado',
  EMITIDO: 'emitido',
  CANCELADO: 'cancelado',
} as const;
export type BookingItemStatus = (typeof BookingItemStatuses)[keyof typeof BookingItemStatuses];

export const RoomTypes = {
  SINGLE: 'single',
  DUPLO: 'duplo',
  TRIPLO: 'triplo',
  FAMILIA: 'familia',
} as const;
export type RoomType = (typeof RoomTypes)[keyof typeof RoomTypes];

export const ReceivableStatuses = {
  PENDENTE: 'pendente',
  PARCIAL: 'parcial',
  PAGO: 'pago',
  ATRASADO: 'atrasado',
  CANCELADO: 'cancelado',
} as const;
export type ReceivableStatus = (typeof ReceivableStatuses)[keyof typeof ReceivableStatuses];

export const PayableStatuses = {
  PENDENTE: 'pendente',
  PAGO: 'pago',
  ATRASADO: 'atrasado',
  CANCELADO: 'cancelado',
} as const;
export type PayableStatus = (typeof PayableStatuses)[keyof typeof PayableStatuses];

export const PaymentMethods = {
  PIX: 'pix',
  CARTAO_CREDITO: 'cartao_credito',
  BOLETO: 'boleto',
  TRANSFERENCIA: 'transferencia',
  FATURADO_PJ: 'faturado_pj',
  CREDITO_CARTEIRA: 'credito_carteira',
} as const;
export type PaymentMethod = (typeof PaymentMethods)[keyof typeof PaymentMethods];

export const CommissionStatuses = {
  PREVISTA: 'prevista',
  LIBERADA: 'liberada',
  PAGA: 'paga',
  CANCELADA: 'cancelada',
} as const;
export type CommissionStatus = (typeof CommissionStatuses)[keyof typeof CommissionStatuses];

export const IncidentStatuses = {
  ABERTA: 'aberta',
  EM_ATENDIMENTO: 'em_atendimento',
  RESOLVIDA: 'resolvida',
} as const;
export type IncidentStatus = (typeof IncidentStatuses)[keyof typeof IncidentStatuses];

export interface AuthUser {
  id: number;
  name: string;
  email: string;
  role: Role;
  max_discount_pct: number;
  commission_rate_pct: number;
  active: number;
  must_change_password: boolean;
}

export interface RequestContext {
  user: AuthUser;
  ip?: string;
}
