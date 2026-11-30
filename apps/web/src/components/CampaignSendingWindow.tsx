import { useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { campaignSendingWindowState } from '@prospecta/contracts';
import { AlertTriangle, Send } from 'lucide-react';
import { api, dateTime, type Envelope } from '../lib/api';
import { Button, Modal } from './ui';

export type CampaignSendingWindowSettings = {
  start: string;
  end: string;
  days: number[];
  timeZone: string;
  open: boolean;
  nextOpenAt: string | null;
};

export const CAMPAIGN_SENDING_WINDOW_QUERY_KEY = ['campaign-sending-window'] as const;
export const WEEKDAY_LABELS = ['Dom', 'Seg', 'Ter', 'Qua', 'Qui', 'Sex', 'Sáb'];

function fetchCampaignSendingWindow() {
  return api<Envelope<CampaignSendingWindowSettings>>('/settings/campaigns/sending-window').then((result) => result.data);
}

export function useCampaignSendingWindow() {
  return useQuery({ queryKey: CAMPAIGN_SENDING_WINDOW_QUERY_KEY, queryFn: fetchCampaignSendingWindow, refetchInterval: 60_000 });
}

export function describeSendingWindow(window: Pick<CampaignSendingWindowSettings, 'start' | 'end' | 'days'>) {
  const days = window.days.length === 7
    ? 'todos os dias'
    : window.days.map((day) => WEEKDAY_LABELS[day]?.toLowerCase()).join(', ');
  return `${window.start} às ${window.end} · ${days}`;
}

/** Próxima abertura quando `date` cai fora da janela; `null` se estiver dentro. */
export function sendingWindowOpensAfter(window: CampaignSendingWindowSettings, date: Date) {
  const state = campaignSendingWindowState(window, date, window.timeZone);
  return state.open ? null : state.nextOpenAt;
}

export function OutsideSendingWindowNotice({ window }: Readonly<{ window: CampaignSendingWindowSettings }>) {
  return <div className="inline-alert campaign-window-alert" role="alert">
    <AlertTriangle size={17} />
    <div>
      <strong>Fora do horário de envio</strong>
      <p>
        O horário permitido para campanhas é {describeSendingWindow(window)}.
        {' '}Se continuar, os envios começam agora e seguem fora do horário
        {window.nextOpenAt ? ` até ${dateTime(window.nextOpenAt)}` : ''}; depois disso voltam a pausar automaticamente fora da janela.
      </p>
    </div>
  </div>;
}

type PendingConfirmation = { window: CampaignSendingWindowSettings; title: string; run(confirmOutsideWindow: boolean): void };

/**
 * Antes de iniciar ou retomar uma campanha, consulta a janela de envio. Dentro do horário executa
 * direto; fora dele abre uma confirmação. O servidor valida de novo e recusa sem a confirmação.
 */
export function useOutsideSendingWindowConfirmation() {
  const client = useQueryClient();
  const [pending, setPending] = useState<PendingConfirmation | null>(null);

  const request = async (title: string, run: (confirmOutsideWindow: boolean) => void) => {
    let window: CampaignSendingWindowSettings;
    try {
      window = await client.fetchQuery({ queryKey: CAMPAIGN_SENDING_WINDOW_QUERY_KEY, queryFn: fetchCampaignSendingWindow, staleTime: 0 });
    } catch {
      run(false);
      return;
    }
    if (window.open) run(false);
    else setPending({ window, title, run });
  };

  const dialog = pending ? <Modal title={pending.title} onClose={() => setPending(null)}>
    <div className="modal-form campaign-schedule-form">
      <OutsideSendingWindowNotice window={pending.window} />
      <div className="modal-actions">
        <Button type="button" variant="secondary" onClick={() => setPending(null)}>Cancelar</Button>
        <Button type="button" onClick={() => { pending.run(true); setPending(null); }}><Send size={16} />Enviar mesmo assim</Button>
      </div>
    </div>
  </Modal> : null;

  return { request, dialog };
}
