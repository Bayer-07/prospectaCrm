import { z } from 'zod';
import { DEFAULT_TEMPLATE_TIME_ZONE } from './template-variables.js';

/**
 * Janela de envio de campanhas: horário local (HH:MM, término inclusivo no minuto)
 * e dias da semana (0 = domingo … 6 = sábado) em que os disparos podem acontecer.
 */
export type CampaignSendingWindow = { start: string; end: string; days: number[] };

export type CampaignSendingWindowState = {
  open: boolean;
  /** Próxima abertura da janela quando ela está fechada; `null` quando está aberta. */
  nextOpenAt: Date | null;
};

export const FULL_DAY_CAMPAIGN_SENDING_WINDOW: CampaignSendingWindow = {
  start: '00:00',
  end: '23:59',
  days: [0, 1, 2, 3, 4, 5, 6],
};

const TIME_PATTERN = /^([01]\d|2[0-3]):[0-5]\d$/;
const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const MINUTES_PER_DAY = 1_440;

export const campaignSendingWindowSchema = z.object({
  start: z.string().regex(TIME_PATTERN, 'Informe o horário de início no formato HH:MM'),
  end: z.string().regex(TIME_PATTERN, 'Informe o horário de término no formato HH:MM'),
  days: z.array(z.number().int().min(0).max(6))
    .min(1, 'Selecione ao menos um dia da semana para envio')
    .transform((days) => [...new Set(days)].sort((a, b) => a - b)),
}).refine((window) => window.start < window.end, {
  message: 'O horário de término deve ser posterior ao horário de início',
  path: ['end'],
});

/** Lê uma janela persistida; valores inválidos voltam ao dia inteiro para nunca travar uma campanha. */
export function storedCampaignSendingWindow(start: unknown, end: unknown, days: unknown): CampaignSendingWindow {
  const parsed = campaignSendingWindowSchema.safeParse({ start, end, days });
  return parsed.success ? parsed.data : FULL_DAY_CAMPAIGN_SENDING_WINDOW;
}

/**
 * Janela efetiva de uma campanha: interseção da regra da organização com a janela
 * própria da campanha. Se não houver horário em comum, prevalece a regra da organização.
 */
export function effectiveCampaignSendingWindow(
  organization: CampaignSendingWindow,
  campaign: CampaignSendingWindow,
): CampaignSendingWindow {
  const days = organization.days.filter((day) => campaign.days.includes(day));
  const start = organization.start > campaign.start ? organization.start : campaign.start;
  const end = organization.end < campaign.end ? organization.end : campaign.end;
  return days.length && start <= end ? { start, end, days } : organization;
}

const clockFormatters = new Map<string, Intl.DateTimeFormat>();

function localClock(date: Date, timeZone: string) {
  let formatter = clockFormatters.get(timeZone);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat('en-US', {
      timeZone,
      weekday: 'short',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    });
    clockFormatters.set(timeZone, formatter);
  }
  const parts = formatter.formatToParts(date);
  const value = (type: Intl.DateTimeFormatPartTypes) => parts.find((part) => part.type === type)?.value || '';
  return {
    weekday: WEEKDAYS.indexOf(value('weekday')),
    minutes: (Number(value('hour')) % 24) * 60 + Number(value('minute')),
  };
}

function minutesOf(time: string) {
  const [hour, minute] = time.split(':').map(Number);
  return hour * 60 + minute;
}

export function campaignSendingWindowState(
  window: CampaignSendingWindow,
  now: Date = new Date(),
  timeZone: string = DEFAULT_TEMPLATE_TIME_ZONE,
): CampaignSendingWindowState {
  const start = minutesOf(window.start);
  const end = minutesOf(window.end);
  const clock = localClock(now, timeZone);
  if (window.days.includes(clock.weekday) && clock.minutes >= start && clock.minutes <= end) {
    return { open: true, nextOpenAt: null };
  }

  const currentMinute = Math.floor(now.getTime() / 60_000) * 60_000;
  for (let offset = 0; offset <= 7; offset += 1) {
    if (!window.days.includes((clock.weekday + offset) % 7)) continue;
    if (offset === 0 && clock.minutes >= start) continue;
    let candidate = currentMinute + (offset * MINUTES_PER_DAY + start - clock.minutes) * 60_000;
    // Corrige mudanças de horário de verão entre agora e a abertura.
    const drift = start - localClock(new Date(candidate), timeZone).minutes;
    if (drift && Math.abs(drift) <= 180) candidate += drift * 60_000;
    return { open: false, nextOpenAt: new Date(candidate) };
  }
  return { open: false, nextOpenAt: null };
}

/** Primeiro instante permitido pela janela a partir de `date` (o próprio `date` se a janela estiver aberta). */
export function nextSendingWindowTime(
  window: CampaignSendingWindow,
  date: Date,
  timeZone: string = DEFAULT_TEMPLATE_TIME_ZONE,
) {
  const state = campaignSendingWindowState(window, date, timeZone);
  return state.open ? date : state.nextOpenAt || date;
}

const zonedOffsetFormatters = new Map<string, Intl.DateTimeFormat>();

function zonedOffsetMinutes(date: Date, timeZone: string) {
  let formatter = zonedOffsetFormatters.get(timeZone);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat('en-US', {
      timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
    });
    zonedOffsetFormatters.set(timeZone, formatter);
  }
  const parts = Object.fromEntries(formatter.formatToParts(date).map((part) => [part.type, part.value]));
  const asUtc = Date.UTC(Number(parts.year), Number(parts.month) - 1, Number(parts.day), Number(parts.hour) % 24, Number(parts.minute));
  return Math.round((asUtc - Math.floor(date.getTime() / 60_000) * 60_000) / 60_000);
}

/** Converte "AAAA-MM-DDTHH:mm" no fuso informado para o instante UTC; `null` se for inválido. */
export function zonedDateTimeToUtc(value: string, timeZone: string = DEFAULT_TEMPLATE_TIME_ZONE) {
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/.exec(value.trim());
  if (!match) return null;
  const [year, month, day, hour, minute] = match.slice(1).map(Number);
  if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59) return null;
  const asUtc = Date.UTC(year, month - 1, day, hour, minute);
  const check = new Date(asUtc);
  if (check.getUTCMonth() !== month - 1 || check.getUTCDate() !== day) return null;
  let instant = asUtc - zonedOffsetMinutes(new Date(asUtc), timeZone) * 60_000;
  instant = asUtc - zonedOffsetMinutes(new Date(instant), timeZone) * 60_000;
  return new Date(instant);
}
