import { describe, expect, it } from 'vitest';
import {
  campaignSendingWindowSchema,
  campaignSendingWindowState,
  effectiveCampaignSendingWindow,
  FULL_DAY_CAMPAIGN_SENDING_WINDOW,
  nextSendingWindowTime,
  storedCampaignSendingWindow,
  zonedDateTimeToUtc,
} from './campaign-sending-window.js';

const businessHours = { start: '08:00', end: '18:00', days: [1, 2, 3, 4, 5] };
// America/Sao_Paulo = UTC-3. 2026-11-30 é uma segunda-feira.
const saoPaulo = (local: string) => new Date(`${local}-03:00`);

describe('campaignSendingWindowState', () => {
  it('considera aberta dentro do horário e dia configurados, com término inclusivo', () => {
    expect(campaignSendingWindowState(businessHours, saoPaulo('2026-11-30T08:00:00'))).toEqual({ open: true, nextOpenAt: null });
    expect(campaignSendingWindowState(businessHours, saoPaulo('2026-11-30T18:00:59'))).toEqual({ open: true, nextOpenAt: null });
  });

  it('aponta a abertura do mesmo dia quando ainda não começou', () => {
    const state = campaignSendingWindowState(businessHours, saoPaulo('2026-11-30T06:12:40'));
    expect(state).toEqual({ open: false, nextOpenAt: saoPaulo('2026-11-30T08:00:00') });
  });

  it('pausa após o término e retoma no próximo dia no horário de início', () => {
    const state = campaignSendingWindowState(businessHours, saoPaulo('2026-11-30T18:01:00'));
    expect(state).toEqual({ open: false, nextOpenAt: saoPaulo('2026-12-01T08:00:00') });
  });

  it('pula dias não permitidos', () => {
    // Sexta 19h -> segunda 08h.
    const state = campaignSendingWindowState(businessHours, saoPaulo('2026-12-04T19:00:00'));
    expect(state).toEqual({ open: false, nextOpenAt: saoPaulo('2026-12-07T08:00:00') });
  });

  it('volta ao mesmo dia da semana seguinte quando é o único dia permitido', () => {
    const state = campaignSendingWindowState({ ...businessHours, days: [1] }, saoPaulo('2026-11-30T20:00:00'));
    expect(state).toEqual({ open: false, nextOpenAt: saoPaulo('2026-12-07T08:00:00') });
  });

  it('respeita o fuso informado', () => {
    // 11:30 UTC = 08:30 em São Paulo, mas 06:30 em Nova York (UTC-5 em dezembro).
    const now = new Date('2026-12-01T11:30:00Z');
    expect(campaignSendingWindowState(businessHours, now, 'America/Sao_Paulo').open).toBe(true);
    expect(campaignSendingWindowState(businessHours, now, 'America/New_York')).toEqual({
      open: false,
      nextOpenAt: new Date('2026-12-01T13:00:00Z'),
    });
  });

  it('corrige a próxima abertura quando há troca de horário de verão no caminho', () => {
    // Sábado 2026-03-07 20h em Nova York (EST); domingo 08/03 entra EDT (UTC-4).
    const state = campaignSendingWindowState({ start: '08:00', end: '18:00', days: [1] }, new Date('2026-03-08T01:00:00Z'), 'America/New_York');
    expect(state.nextOpenAt).toEqual(new Date('2026-03-09T12:00:00Z'));
  });
});

describe('campaignSendingWindowSchema', () => {
  it('normaliza os dias e rejeita janelas inválidas', () => {
    expect(campaignSendingWindowSchema.parse({ start: '08:00', end: '18:00', days: [5, 1, 1] })).toEqual({ start: '08:00', end: '18:00', days: [1, 5] });
    expect(campaignSendingWindowSchema.safeParse({ start: '18:00', end: '08:00', days: [1] }).success).toBe(false);
    expect(campaignSendingWindowSchema.safeParse({ start: '08:00', end: '18:00', days: [] }).success).toBe(false);
    expect(campaignSendingWindowSchema.safeParse({ start: '24:00', end: '18:00', days: [1] }).success).toBe(false);
  });

  it('usa o dia inteiro quando o valor persistido está corrompido', () => {
    expect(storedCampaignSendingWindow('x', '18:00', [1])).toEqual(FULL_DAY_CAMPAIGN_SENDING_WINDOW);
    expect(storedCampaignSendingWindow('08:00', '18:00', [1, 2])).toEqual({ start: '08:00', end: '18:00', days: [1, 2] });
  });
});

describe('effectiveCampaignSendingWindow', () => {
  it('intersecta a regra da organização com a janela da campanha', () => {
    expect(effectiveCampaignSendingWindow(businessHours, FULL_DAY_CAMPAIGN_SENDING_WINDOW)).toEqual(businessHours);
    expect(effectiveCampaignSendingWindow(businessHours, { start: '10:00', end: '20:00', days: [3, 4, 5, 6] }))
      .toEqual({ start: '10:00', end: '18:00', days: [3, 4, 5] });
  });

  it('mantém a regra da organização quando não há horário em comum', () => {
    expect(effectiveCampaignSendingWindow(businessHours, { start: '19:00', end: '22:00', days: [1] })).toEqual(businessHours);
  });
});

describe('nextSendingWindowTime', () => {
  it('mantém o horário dentro da janela e adia para a próxima abertura fora dela', () => {
    const inside = saoPaulo('2026-11-30T10:00:00');
    expect(nextSendingWindowTime(businessHours, inside)).toEqual(inside);
    expect(nextSendingWindowTime(businessHours, saoPaulo('2026-12-04T21:00:00'))).toEqual(saoPaulo('2026-12-07T08:00:00'));
  });
});

describe('zonedDateTimeToUtc', () => {
  it('converte horário local do fuso para UTC', () => {
    expect(zonedDateTimeToUtc('2026-12-07T10:00', 'America/Sao_Paulo')).toEqual(new Date('2026-12-07T13:00:00Z'));
    expect(zonedDateTimeToUtc('2026-07-01T10:00', 'America/New_York')).toEqual(new Date('2026-07-01T14:00:00Z'));
    expect(zonedDateTimeToUtc('2026-12-01T10:00', 'America/New_York')).toEqual(new Date('2026-12-01T15:00:00Z'));
  });

  it('rejeita datas inválidas', () => {
    expect(zonedDateTimeToUtc('2026-02-30T10:00')).toBeNull();
    expect(zonedDateTimeToUtc('amanhã às 10h')).toBeNull();
    expect(zonedDateTimeToUtc('2026-12-07T25:00')).toBeNull();
  });
});
