import { addDaysIso, nowIso } from './validators.ts';

export interface BookingIcalInput {
  agencyName: string;
  booking: {
    id: number;
    code: string;
    title: string;
    destination: string;
    country: string;
    departure_date: string;
    return_date: string;
    status: string;
  };
  services: Array<{
    service_type: string;
    supplier_name: string;
    description: string;
    pnr_code?: string | null;
    ticket_number?: string | null;
  }>;
  itinerary: Array<{
    day_number: number;
    day_date?: string | null;
    title: string;
    description: string;
    location?: string | null;
  }>;
  insurances: Array<{
    insurer_name: string;
    plan_name: string;
    policy_number: string;
    emergency_phone?: string | null;
  }>;
}

function escapeIcalText(raw: string): string {
  return raw
    .replaceAll('\\', '\\\\')
    .replaceAll('\r\n', '\n')
    .replaceAll('\r', '\n')
    .replaceAll('\n', '\\n')
    .replaceAll(';', '\\;')
    .replaceAll(',', '\\,');
}

function foldIcalLine(line: string): string {
  const maxBytes = 75;
  if (Buffer.byteLength(line) <= maxBytes) return line;
  const parts: string[] = [];
  let part = '';
  let bytes = 0;
  for (const character of line) {
    const size = Buffer.byteLength(character);
    if (bytes + size > maxBytes) {
      parts.push(part);
      part = ' ';
      bytes = 1;
    }
    part += character;
    bytes += size;
  }
  parts.push(part);
  return parts.join('\r\n');
}

function formatIcalDate(isoDate: string): string {
  return isoDate.replaceAll('-', '');
}

function formatIcalTimestamp(iso: string): string {
  return `${iso.replaceAll('-', '').replaceAll(':', '').slice(0, 15)}Z`;
}

function pushEvent(
  lines: string[],
  evt: {
    uid: string;
    dtstamp: string;
    startIsoDate: string;
    endExclusiveIsoDate: string;
    summary: string;
    location: string;
    description: string;
  },
): void {
  lines.push('BEGIN:VEVENT');
  lines.push(foldIcalLine(`UID:${evt.uid}`));
  lines.push(`DTSTAMP:${evt.dtstamp}`);
  lines.push(`DTSTART;VALUE=DATE:${formatIcalDate(evt.startIsoDate)}`);
  lines.push(`DTEND;VALUE=DATE:${formatIcalDate(evt.endExclusiveIsoDate)}`);
  lines.push(foldIcalLine(`SUMMARY:${escapeIcalText(evt.summary)}`));
  lines.push(foldIcalLine(`LOCATION:${escapeIcalText(evt.location)}`));
  lines.push(foldIcalLine(`DESCRIPTION:${escapeIcalText(evt.description)}`));
  lines.push('END:VEVENT');
}

export function buildBookingIcal(input: BookingIcalInput): string {
  const dtstamp = formatIcalTimestamp(nowIso());
  const { booking } = input;
  const defaultLocation = `${booking.destination}, ${booking.country}`;

  const serviceLines = input.services.map((s) => {
    const pnr = s.pnr_code ? ` | Localizador PNR: ${s.pnr_code}` : '';
    const ticket = s.ticket_number ? ` | Bilhete: ${s.ticket_number}` : '';
    return `- [${s.service_type.toUpperCase()}] ${s.description} (${s.supplier_name})${pnr}${ticket}`;
  });
  const insuranceLines = input.insurances.map((ins) => {
    const phone = ins.emergency_phone ? ` | Emergencia: ${ins.emergency_phone}` : '';
    return `Seguro: ${ins.insurer_name} - ${ins.plan_name} (Apolice: ${ins.policy_number})${phone}`;
  });

  const tripSummaryDesc = [
    `Reserva: ${booking.code} (${booking.status})`,
    `Agencia: ${input.agencyName}`,
    ...serviceLines,
    ...insuranceLines,
  ].join('\n');

  const lines: string[] = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//VoyageCore//Travel Agency ERP//PT',
    'CALSCALE:GREGORIAN',
    'METHOD:PUBLISH',
    foldIcalLine(`X-WR-CALNAME:${escapeIcalText(`${input.agencyName} - ${booking.title} (${booking.code})`)}`),
  ];

  pushEvent(lines, {
    uid: `voyagecore-booking-${booking.id}-departure@voyagecore.local`,
    dtstamp,
    startIsoDate: booking.departure_date,
    endExclusiveIsoDate: addDaysIso(booking.departure_date, 1),
    summary: `Embarque: ${booking.title} (${booking.code})`,
    location: defaultLocation,
    description: tripSummaryDesc,
  });

  for (const day of input.itinerary) {
    const dayDate = day.day_date || addDaysIso(booking.departure_date, Math.max(0, day.day_number - 1));
    pushEvent(lines, {
      uid: `voyagecore-booking-${booking.id}-day-${day.day_number}@voyagecore.local`,
      dtstamp,
      startIsoDate: dayDate,
      endExclusiveIsoDate: addDaysIso(dayDate, 1),
      summary: `Dia ${day.day_number}: ${day.title} (${booking.code})`,
      location: day.location || defaultLocation,
      description: day.description,
    });
  }

  pushEvent(lines, {
    uid: `voyagecore-booking-${booking.id}-return@voyagecore.local`,
    dtstamp,
    startIsoDate: booking.return_date,
    endExclusiveIsoDate: addDaysIso(booking.return_date, 1),
    summary: `Retorno: ${booking.title} (${booking.code})`,
    location: defaultLocation,
    description: `Retorno da viagem ${booking.title} (${booking.code}) - ${input.agencyName}`,
  });

  lines.push('END:VCALENDAR', '');
  return lines.join('\r\n');
}
