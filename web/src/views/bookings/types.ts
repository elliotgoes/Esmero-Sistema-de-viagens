interface BookingItemRow {
  id: number;
  supplier_id: number;
  supplier_name: string;
  service_type: string;
  description: string;
  quantity: number;
  currency_code: string;
  cost_brl_cents: number;
  sell_brl_cents: number;
  margin_brl_cents: number;
  pnr_code: string | null;
  ticket_number: string | null;
  status: string;
  supplier_deadline: string | null;
  notes: string | null;
}

interface BookingTravelerRow {
  id: number;
  traveler_id: number;
  full_name: string;
  birth_date: string;
  category: string;
  room_label: string | null;
  room_type: string | null;
  special_notes: string | null;
}

export interface BookingDetail {
  id: number;
  code: string;
  quote_id: number | null;
  customer_id: number;
  consultant_id: number;
  package_id: number | null;
  reserved_seats: number | null;
  cost_center_code: string | null;
  title: string;
  destination: string;
  country: string;
  is_international: number;
  departure_date: string;
  return_date: string;
  status: string;
  total_cost_cents: number;
  total_sell_cents: number;
  discount_cents: number;
  total_paid_cents: number;
  cancellation_penalty_cents: number;
  refund_amount_cents: number;
  credit_issued_cents: number;
  cancellation_reason: string | null;
  items: BookingItemRow[];
  travelers: BookingTravelerRow[];
  itinerary: Array<{
    day_number: number;
    day_date: string | null;
    title: string;
    description: string;
    location: string | null;
  }>;
  receivables: Array<{
    id: number;
    installment_no: number;
    method: string;
    due_date: string;
    amount_cents: number;
    paid_cents: number;
    fee_cents: number;
    status: string;
  }>;
  payables: Array<{
    id: number;
    supplier_id: number;
    supplier_name?: string;
    description: string;
    due_date: string;
    amount_cents: number;
    status: string;
    paid_at?: string | null;
  }>;
}

export interface DreReport {
  booking_id: number;
  booking_code: string;
  status: string;
  gross_revenue_cents: number;
  refunds_cents: number;
  supplier_cost_cents: number;
  payment_fees_cents: number;
  commission_cents: number;
  net_profit_cents: number;
  net_margin_pct: number;
  client_paid_cents: number;
  client_open_cents: number;
  supplier_paid_cents: number;
  supplier_open_cents: number;
}

export interface ReadinessResult {
  ready: boolean;
  is_international: boolean;
  required_passport_min_expiry: string | null;
  blockers: string[];
  warnings: string[];
  traveler_checks: Array<{
    traveler_id: number;
    full_name: string;
    documents_count: number;
    ok: boolean;
    issues: string[];
  }>;
}

export interface VoucherResult {
  voucher_number: string;
  generated_at: string;
  agency: { brand: string; support_channel: string | null };
  booking: {
    code: string;
    title: string;
    destination: string;
    country: string;
    departure_date: string;
    return_date: string;
    status: string;
  };
  customer: { name: string; document: string; email: string; phone: string };
  services: BookingItemRow[];
  rooming: {
    rooms: Array<{ room_label: string; room_type: string | null; travelers: BookingTravelerRow[] }>;
    unassigned_travelers: BookingTravelerRow[];
  };
  itinerary: BookingDetail['itinerary'];
}

export interface BookingTravelerOption {
  id: number;
  customer_id: number | null;
  full_name: string;
  category: string;
}
