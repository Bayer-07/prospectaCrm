import { DragEvent, FormEvent, type ReactNode, useEffect, useMemo, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { contactTemplateVariables, renderTemplateVariables } from '@prospecta/contracts';
import { AlertTriangle, CalendarClock, CheckCircle2, ChevronRight, Clock3, Download, FileSpreadsheet, LoaderCircle, MessageSquareText, Pause, Play, Plus, Search, Send, ShieldCheck, Trash2, Upload, UserRoundCheck, Users, X } from 'lucide-react';
import { api, apiFetch, dateTime, type Envelope } from '../lib/api';
import { toast } from '../lib/toast';
import { Button, Empty, Field, Modal, PageLoading, Status } from '../components/ui';
import { ConnectionPicker } from '../components/ConnectionPicker';
import { ContactAvatar } from '../components/ContactAvatar';
import {
  CAMPAIGN_SENDING_WINDOW_QUERY_KEY,
  describeSendingWindow,
  OutsideSendingWindowNotice,
  sendingWindowOpensAfter,
  useCampaignSendingWindow,
  useOutsideSendingWindowConfirmation,
} from '../components/CampaignSendingWindow';
import { TagMultiSelect, type TagMultiSelectOption } from '../components/TagMultiSelect';
import { useDebouncedValue } from '../lib/useDebouncedValue';
import {
  contactIsSelected,
  contactMatchesSearch,
  normalizeContactSearch,
} from '../lib/contactSelection';

type CampaignProgress = {
  audience: number;
  sent: number;
  replied: number;
  remaining: number;
  failed: number;
  skipped: number;
};
type CampaignRecipient = {
  id: string;
  status: string;
  exclusionReason?: string;
  lastBubblePosition: number;
  sentAt?: string;
  repliedAt?: string;
  contact: {
    id: string;
    name: string;
    phone?: string;
    email?: string;
    jobTitle?: string;
    companies?: Array<{ company?: { name?: string } }>;
  };
  messages?: unknown;
  renderedMessages?: Array<{ type: string; content: string; mediaKey?: string }>;
};
type Campaign = {
  id: string;
  name: string;
  channel: string;
  status: string;
  skipRemainingMessagesOnReply: boolean;
  scheduledAt?: string;
  createdAt: string;
  waitingForSendingWindowUntil?: string | null;
  stats: Record<string, any>;
  progress?: CampaignProgress;
  instance?: { id: string; name: string; status: string };
  chatbot?: { id: string; name: string; status: string; responseProvider: string } | null;
  bubbles: Array<{ content: string }>;
  recipients?: CampaignRecipient[];
  recipientsTruncated?: boolean;
  _count?: { recipients: number };
};
type Instance = { id: string; name: string; status: string; phone?: string; warmupProfile?: { currentDailyCap: number; sentToday: number } };
type CampaignChatbot = {
  id: string;
  name: string;
  status: string;
  responseProvider: string;
  publishedVersion?: number | null;
  isInstanceDefault?: boolean;
  instance: { id: string; name: string; status: string };
};

function campaignChatbotLabel(chatbot: CampaignChatbot) {
  const engine = chatbot.responseProvider === 'OPENAI' ? 'IA' : 'Regras';
  if (chatbot.status === 'PUBLISHED') return `${chatbot.name} · ${engine}${chatbot.isInstanceDefault ? ' · padrão do número' : ''}`;
  if (chatbot.status === 'PAUSED') return `${chatbot.name} · ${engine} · pausado, ative para usar`;
  return `${chatbot.name} · ${engine} · rascunho, publique para usar`;
}
type CampaignContact = { id: string; name: string; phone?: string; email?: string };
type DraftMessage = { id: string; content: string };
type CsvPreview = {
  total: number;
  valid: number;
  invalid: number;
  columns: string[];
  rows: Array<{ row: number; name: string; phone: string; messages: string[]; hasWhatsapp: boolean }>;
  errors: Array<{ row: number; error: string }>;
};

function campaignProgress(campaign: Campaign): CampaignProgress {
  if (!campaign.progress && campaign.recipients?.length) {
    const count = (statuses: string[]) => campaign.recipients!.filter((recipient) => statuses.includes(recipient.status)).length;
    return {
      audience: Number(campaign._count?.recipients ?? campaign.recipients.length),
      sent: count(['SENT', 'DELIVERED', 'READ', 'REPLIED']),
      replied: count(['REPLIED']),
      remaining: count(['PENDING', 'QUEUED']),
      failed: count(['FAILED']),
      skipped: count(['SKIPPED', 'OPTED_OUT']),
    };
  }
  return campaign.progress || {
    audience: Number(campaign.stats?.audience ?? campaign._count?.recipients ?? 0),
    sent: Number(campaign.stats?.sent || 0),
    replied: Number(campaign.stats?.replied || 0),
    remaining: Number(campaign.stats?.pending || 0),
    failed: Number(campaign.stats?.failed || 0),
    skipped: Number(campaign.stats?.skipped || 0),
  };
}

function campaignRecipientMessages(campaign: Campaign, recipient: CampaignRecipient) {
  const storedMessages = Array.isArray(recipient.messages)
    ? recipient.messages
      .filter((message): message is Record<string, unknown> => Boolean(message && typeof message === 'object' && !Array.isArray(message)))
      .map((message) => ({
        type: typeof message.type === 'string' ? message.type : 'text',
        content: typeof message.content === 'string' ? message.content : '',
        mediaKey: typeof message.mediaKey === 'string' ? message.mediaKey : undefined,
      }))
      .filter((message) => Boolean(message.content))
    : [];
  let messages = campaign.bubbles.map((bubble) => ({ type: 'text', content: bubble.content }));
  if (storedMessages.length) messages = storedMessages;
  if (recipient.renderedMessages?.length) messages = recipient.renderedMessages;
  if (recipient.renderedMessages?.length) return messages;

  const variables = contactTemplateVariables(recipient.contact);
  return messages.map((message) => ({
    ...message,
    content: renderTemplateVariables(message.content, variables),
  }));
}

function trimHyphens(value: string) {
  let start = 0;
  let end = value.length;
  while (value[start] === '-') start += 1;
  while (value[end - 1] === '-') end -= 1;
  return value.slice(start, end);
}

function createDraftMessage(content = ''): DraftMessage {
  return { id: globalThis.crypto.randomUUID(), content };
}

function campaignSearchStatus(pending: boolean, search: string) {
  if (pending) return 'Atualizando filtro…';
  if (search) return `Filtro: ${search}`;
  return 'Todos os contatos acessíveis';
}

function campaignSelectionSummary(selectedSearches: number, selectedContacts: number, excludedContacts: number) {
  if (!selectedSearches) return `${selectedContacts} contato(s) selecionado(s)`;
  let summary = `Todos os resultados de ${selectedSearches} busca(s) selecionados`;
  if (selectedContacts) summary += ` + ${selectedContacts} individual(is)`;
  if (excludedContacts) summary += `, exceto ${excludedContacts}`;
  return summary;
}

function contactsMatchingAnySearch<T extends CampaignContact>(contacts: T[], searches: string[]) {
  return contacts.filter((contact) => searches.some((search) => contactMatchesSearch(contact, search)));
}

type CampaignContactPickerProps = Readonly<{
  search: string;
  searchPending: boolean;
  currentSearch: string;
  currentSearchSelected: boolean;
  loading: boolean;
  contacts: CampaignContact[];
  selectedContacts: CampaignContact[];
  selectedSearches: string[];
  selectedIds: Set<string>;
  excludedIds: Set<string>;
  excludedCount: number;
  tagOptions: TagMultiSelectOption[];
  tagIds: string[];
  onSearchChange(value: string): void;
  onTagIdsChange(value: string[]): void;
  onToggleAll(): void;
  onRemoveSearch(search: string): void;
  onToggleContact(contact: CampaignContact): void;
}>;

function CampaignContactPicker({
  search,
  searchPending,
  currentSearch,
  currentSearchSelected,
  loading,
  contacts,
  selectedContacts,
  selectedSearches,
  selectedIds,
  excludedIds,
  excludedCount,
  tagOptions,
  tagIds,
  onSearchChange,
  onTagIdsChange,
  onToggleAll,
  onRemoveSearch,
  onToggleContact,
}: CampaignContactPickerProps) {
  let contactResults: ReactNode = <div className="campaign-picker-state">Nenhum contato encontrado.</div>;
  if (loading) {
    contactResults = <div className="campaign-picker-state">Buscando contatos…</div>;
  } else if (contacts.length) {
    contactResults = contacts.map((contact) => {
      const selected = contactIsSelected(contact, selectedIds, selectedSearches, excludedIds);
      return <button type="button" key={contact.id} className={selected ? 'selected' : ''} onClick={() => onToggleContact(contact)}>
        <ContactAvatar contact={contact} />
        <div><strong>{contact.name}</strong><small>{contact.phone || contact.email || 'Sem telefone'}</small></div>
        <i>{selected ? <CheckCircle2 size={17} /> : <Plus size={17} />}</i>
      </button>;
    });
  }

  return <div className="campaign-contact-picker">
    <TagMultiSelect label="Filtrar por tags" options={tagOptions} value={tagIds} onChange={onTagIdsChange} />
    <label className="campaign-contact-search"><Search size={16} /><input value={search} onChange={(event) => onSearchChange(event.target.value)} placeholder="Buscar contato por nome, telefone ou e-mail…" /></label>
    <div className="campaign-contact-bulk-actions">
      <button
        type="button"
        className={currentSearchSelected ? 'active' : ''}
        disabled={searchPending || loading || !contacts.length}
        onClick={onToggleAll}
      >
        <CheckCircle2 size={15} />
        {currentSearchSelected ? 'Desmarcar resultados desta busca' : 'Selecionar todos os resultados'}
      </button>
      <small>{campaignSearchStatus(searchPending, currentSearch)}</small>
    </div>
    {selectedSearches.length > 0 && <div className="campaign-selected-searches">{selectedSearches.map((selectedSearch) => <span key={selectedSearch || '__all__'}><b>{selectedSearch ? `Todos com “${selectedSearch}”` : 'Todos os contatos'}</b><button type="button" onClick={() => onRemoveSearch(selectedSearch)} aria-label={`Remover seleção ${selectedSearch || 'de todos os contatos'}`}><X size={13} /></button></span>)}</div>}
    {selectedContacts.length > 0 && <div className="campaign-selected-contacts">{selectedContacts.map((contact) => <span key={contact.id}><ContactAvatar contact={contact} className="campaign-selected-contact-avatar" /><b>{contact.name}</b><button type="button" onClick={() => onToggleContact(contact)} aria-label={`Remover ${contact.name}`}><X size={13} /></button></span>)}</div>}
    <div className="campaign-contact-results">{contactResults}</div>
    <small className="campaign-selection-count">{campaignSelectionSummary(selectedSearches.length, selectedContacts.length, excludedCount)}</small>
  </div>;
}

function withRenderKeys<T extends { content: string; type?: string }>(items: T[]) {
  const occurrences = new Map<string, number>();
  return items.map((item) => {
    const signature = `${item.type || 'text'}:${item.content}`;
    const occurrence = (occurrences.get(signature) || 0) + 1;
    occurrences.set(signature, occurrence);
    return { ...item, renderKey: `${signature}:${occurrence}` };
  });
}

async function downloadInvalidWhatsappNumbers(campaign: Pick<Campaign, 'id' | 'name'>) {
  const response = await apiFetch(`/campaigns/${campaign.id}/invalid-whatsapp-numbers.csv`);
  if (!response.ok) {
    const body = await response.json().catch(() => null) as { message?: string } | null;
    throw new Error(body?.message || 'Não foi possível baixar os números inválidos');
  }

  const normalizedCampaignName = trimHyphens(campaign.name
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-'));
  const fallbackName = `numeros-invalidos-${normalizedCampaignName || campaign.id}.csv`;
  const disposition = response.headers.get('Content-Disposition') || '';
  const filename = /filename="([^"]+)"/i.exec(disposition)?.[1] || fallbackName;
  const href = URL.createObjectURL(await response.blob());
  const anchor = document.createElement('a');
  anchor.href = href;
  anchor.download = filename;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  URL.revokeObjectURL(href);
}

function useInvalidWhatsappDownload() {
  return useMutation({
    mutationFn: downloadInvalidWhatsappNumbers,
    onSuccess: () => toast.success('Números inválidos baixados.'),
    onError: (error) => toast.error(error instanceof Error ? error.message : 'Não foi possível baixar os números inválidos'),
  });
}

type CampaignListItemProps = Readonly<{
  campaign: Campaign;
  schedulePending: boolean;
  scheduledCampaignId?: string;
  cancelSchedulePending: boolean;
  cancelScheduleCampaignId?: string;
  invalidDownloadPending: boolean;
  invalidDownloadCampaignId?: string;
  onOpen(campaignId: string): void;
  onSchedule(campaignId: string): void;
  onEditSchedule(campaign: Campaign): void;
  onCancelSchedule(campaignId: string): void;
  onChangeStatus(campaignId: string, action: 'pause' | 'resume'): void;
  onDownloadInvalid(campaign: Campaign): void;
  onDelete(campaign: Campaign): void;
}>;

function campaignTimingLabel(campaign: Campaign) {
  if (campaign.status === 'SCHEDULED') return `Inicia em ${dateTime(campaign.scheduledAt)}`;
  if (campaign.waitingForSendingWindowUntil) return `Fora do horário de envio · retoma em ${dateTime(campaign.waitingForSendingWindowUntil)}`;
  return `Criada em ${dateTime(campaign.createdAt)}`;
}

function CampaignListItem({
  campaign,
  schedulePending,
  scheduledCampaignId,
  cancelSchedulePending,
  cancelScheduleCampaignId,
  invalidDownloadPending,
  invalidDownloadCampaignId,
  onOpen,
  onSchedule,
  onEditSchedule,
  onCancelSchedule,
  onChangeStatus,
  onDownloadInvalid,
  onDelete,
}: CampaignListItemProps) {
  const progress = campaignProgress(campaign);
  let preview = campaign.bubbles?.[0]?.content;
  if (!preview) {
    preview = campaign.stats?.audienceSource === 'csv'
      ? 'Mensagens personalizadas pelo CSV'
      : 'Sem prévia de conteúdo';
  }
  const schedulingThisCampaign = schedulePending && scheduledCampaignId === campaign.id;
  const cancellingThisCampaign = cancelSchedulePending && cancelScheduleCampaignId === campaign.id;
  const downloadingThisCampaign = invalidDownloadPending && invalidDownloadCampaignId === campaign.id;

  return <article style={{ position: 'relative' }}>
    <button
      type="button"
      aria-label={`Abrir detalhes da campanha ${campaign.name}`}
      onClick={() => onOpen(campaign.id)}
      style={{ position: 'absolute', inset: 0, zIndex: 1, border: 0, background: 'transparent', cursor: 'pointer' }}
    />
    <div className="campaign-channel"><MessageSquareText size={18} /></div>
    <div className="campaign-info"><div><strong>{campaign.name}</strong><Status value={campaign.status} /></div><p>{preview}</p><small>{campaign.instance?.name || 'Sem número de envio'} · {campaignTimingLabel(campaign)}</small></div>
    <div className="campaign-numbers"><div><span>Enviados</span><strong>{progress.sent}</strong></div><div><span>Responderam</span><strong>{progress.replied}</strong></div><div><span>Faltam</span><strong>{progress.remaining}</strong></div></div>
    <div className="campaign-actions" style={{ position: 'relative', zIndex: 2 }}>
      {campaign.status === 'DRAFT' && <button type="button" className="campaign-start-button" title="Validar contatos e iniciar" disabled={schedulePending} onClick={() => onSchedule(campaign.id)}>{schedulingThisCampaign ? <LoaderCircle size={15} className="spin" /> : <Play size={15} />}<span>Iniciar</span></button>}
      {campaign.status === 'SCHEDULED' && <>
        <button type="button" title="Editar horário de início" aria-label={`Editar horário de início da campanha ${campaign.name}`} disabled={cancelSchedulePending} onClick={() => onEditSchedule(campaign)}><CalendarClock size={16} /></button>
        <button type="button" className="campaign-cancel-schedule-button" title="Cancelar agendamento" aria-label={`Cancelar agendamento da campanha ${campaign.name}`} disabled={cancelSchedulePending} onClick={() => onCancelSchedule(campaign.id)}>{cancellingThisCampaign ? <LoaderCircle size={16} className="spin" /> : <X size={16} />}</button>
      </>}
      {campaign.status === 'RUNNING' && <button type="button" title="Pausar" onClick={() => onChangeStatus(campaign.id, 'pause')}><Pause size={16} /></button>}
      {campaign.status === 'PAUSED' && <button type="button" title="Retomar" onClick={() => onChangeStatus(campaign.id, 'resume')}><Play size={16} /></button>}
      <button
        type="button"
        className="campaign-invalid-download-button"
        title="Baixar números sem WhatsApp"
        aria-label={`Baixar números sem WhatsApp da campanha ${campaign.name}`}
        disabled={downloadingThisCampaign}
        onClick={() => onDownloadInvalid(campaign)}
      >
        {downloadingThisCampaign ? <LoaderCircle size={16} className="spin" /> : <Download size={16} />}
      </button>
      <button type="button" className="campaign-delete-button" title="Excluir campanha" aria-label={`Excluir campanha ${campaign.name}`} onClick={() => onDelete(campaign)}><Trash2 size={16} /></button>
      <button type="button" title="Abrir detalhes" aria-label={`Abrir detalhes da campanha ${campaign.name}`} onClick={() => onOpen(campaign.id)}><ChevronRight size={18} /></button>
    </div>
  </article>;
}

export function CampaignsPage() {
  const client = useQueryClient();
  const [modal, setModal] = useState(false);
  const [detailsId, setDetailsId] = useState<string | null>(null);
  const [schedulingCampaign, setSchedulingCampaign] = useState<Campaign | null>(null);
  const [editingSchedule, setEditingSchedule] = useState<Campaign | null>(null);
  const [deleting, setDeleting] = useState<Campaign | null>(null);
  const [filter, setFilter] = useState<'all' | 'RUNNING' | 'SCHEDULED' | 'COMPLETED'>('all');
  const invalidWhatsappDownload = useInvalidWhatsappDownload();
  const campaigns = useQuery({
    queryKey: ['campaigns'],
    queryFn: () => api<Envelope<Campaign[]>>('/campaigns'),
    refetchInterval: 5_000,
  });
  const instances = useQuery({ queryKey: ['instances'], queryFn: () => api<Envelope<Instance[]>>('/whatsapp/instances') });
  const outsideWindow = useOutsideSendingWindowConfirmation();
  const schedule = useMutation({
    mutationFn: ({ id, scheduledAt, confirmOutsideWindow }: { id: string; scheduledAt?: string; confirmOutsideWindow?: boolean }) => api(`/campaigns/${id}/schedule`, {
      method: 'POST',
      body: JSON.stringify(scheduledAt ? { scheduledAt } : { confirmOutsideWindow: Boolean(confirmOutsideWindow) }),
    }),
    onSuccess: (_result, variables) => {
      setSchedulingCampaign(null);
      toast.success(variables.scheduledAt ? 'Campanha agendada.' : 'Campanha iniciada.');
      return client.invalidateQueries({ queryKey: ['campaigns'] });
    },
    onError: () => client.invalidateQueries({ queryKey: CAMPAIGN_SENDING_WINDOW_QUERY_KEY }),
  });
  const reschedule = useMutation({
    mutationFn: ({ id, scheduledAt }: { id: string; scheduledAt: string }) => api(`/campaigns/${id}/reschedule`, {
      method: 'POST',
      body: JSON.stringify({ scheduledAt }),
    }),
    onSuccess: () => {
      setEditingSchedule(null);
      toast.success('Horário da campanha alterado.');
      return client.invalidateQueries({ queryKey: ['campaigns'] });
    },
  });
  const cancelSchedule = useMutation({
    mutationFn: (id: string) => api(`/campaigns/${id}/cancel-schedule`, { method: 'POST' }),
    onSuccess: () => {
      toast.success('Agendamento cancelado. A campanha voltou para rascunho.');
      return client.invalidateQueries({ queryKey: ['campaigns'] });
    },
  });
  const status = useMutation({
    mutationFn: ({ id, action, confirmOutsideWindow }: { id: string; action: string; confirmOutsideWindow?: boolean }) => api(`/campaigns/${id}/${action}`, {
      method: 'POST',
      body: JSON.stringify({ confirmOutsideWindow: Boolean(confirmOutsideWindow) }),
    }),
    onSuccess: (_result, variables) => {
      toast.success(variables.action === 'pause' ? 'Campanha pausada.' : 'Campanha retomada.');
      return client.invalidateQueries({ queryKey: ['campaigns'] });
    },
  });
  const remove = useMutation({
    mutationFn: (id: string) => api(`/campaigns/${id}`, { method: 'DELETE' }),
    onSuccess: () => {
      toast.success('Campanha excluída.');
      setDeleting(null);
      setDetailsId(null);
      client.invalidateQueries({ queryKey: ['campaigns'] });
    },
  });
  if (campaigns.isLoading) return <PageLoading />;
  const allCampaigns = (campaigns.data?.data || []).filter((campaign) => campaign.channel !== 'EMAIL');
  const connectedInstances = (instances.data?.data || []).filter((instance) => instance.status === 'CONNECTED');
  const data = filter === 'all' ? allCampaigns : allCampaigns.filter((campaign) => campaign.status === filter);
  const sent = allCampaigns.reduce((sum, item) => sum + Number(item.stats?.sent || 0), 0);
  const replied = allCampaigns.reduce((sum, item) => sum + Number(item.stats?.replied || 0), 0);
  const responseRate = sent > 0 ? `${((replied / sent) * 100).toLocaleString('pt-BR', { minimumFractionDigits: 1, maximumFractionDigits: 1 })}%` : '—';
  return <div className="campaigns-page">
    <section className="campaign-overview">
      <div><span className="metric-icon violet"><MessageSquareText size={19} /></span><p><small>Campanhas ativas</small><strong>{allCampaigns.filter((item) => ['RUNNING', 'SCHEDULED'].includes(item.status)).length}</strong></p></div>
      <div><span className="metric-icon blue"><Users size={19} /></span><p><small>Contatos alcançados</small><strong>{sent}</strong></p></div>
      <div><span className="metric-icon green"><CheckCircle2 size={19} /></span><p><small>Taxa de resposta</small><strong>{responseRate}</strong></p></div>
      <div><span className="metric-icon amber"><ShieldCheck size={19} /></span><p><small>Opt-outs</small><strong>{allCampaigns.reduce((sum, item) => sum + Number(item.stats?.optedOut || 0), 0)}</strong></p></div>
    </section>
    <div className="toolbar">
      <fieldset className="segmented" aria-label="Filtrar campanhas" style={{ margin: 0, minWidth: 0 }}>
        <button type="button" className={filter === 'all' ? 'active' : ''} aria-pressed={filter === 'all'} onClick={() => setFilter('all')}>Todas</button>
        <button type="button" className={filter === 'RUNNING' ? 'active' : ''} aria-pressed={filter === 'RUNNING'} onClick={() => setFilter('RUNNING')}>Em execução</button>
        <button type="button" className={filter === 'SCHEDULED' ? 'active' : ''} aria-pressed={filter === 'SCHEDULED'} onClick={() => setFilter('SCHEDULED')}>Agendadas</button>
        <button type="button" className={filter === 'COMPLETED' ? 'active' : ''} aria-pressed={filter === 'COMPLETED'} onClick={() => setFilter('COMPLETED')}>Concluídas</button>
      </fieldset>
      <Button type="button" onClick={() => setModal(true)} disabled={!connectedInstances.length}><Plus size={15} />Nova campanha</Button>
    </div>
    {!instances.isLoading && !connectedInstances.length && <div className="inline-alert"><AlertTriangle size={17} /><div><strong>Conecte um número antes de criar campanhas.</strong><p>Vá até Conexões e conecte uma instância.</p></div></div>}
    {data.length ? <div className="campaign-list">{data.map((campaign) => <CampaignListItem
      key={campaign.id}
      campaign={campaign}
      schedulePending={schedule.isPending}
      scheduledCampaignId={schedule.variables?.id}
      cancelSchedulePending={cancelSchedule.isPending}
      cancelScheduleCampaignId={cancelSchedule.variables}
      invalidDownloadPending={invalidWhatsappDownload.isPending}
      invalidDownloadCampaignId={invalidWhatsappDownload.variables?.id}
      onOpen={setDetailsId}
      onSchedule={(campaignId) => setSchedulingCampaign(allCampaigns.find((campaign) => campaign.id === campaignId) || null)}
      onEditSchedule={setEditingSchedule}
      onCancelSchedule={(campaignId) => cancelSchedule.mutate(campaignId)}
      onChangeStatus={(campaignId, action) => {
        if (action !== 'resume') return status.mutate({ id: campaignId, action });
        void outsideWindow.request('Retomar campanha fora do horário', (confirmOutsideWindow) => status.mutate({ id: campaignId, action, confirmOutsideWindow }));
      }}
      onDownloadInvalid={(selectedCampaign) => invalidWhatsappDownload.mutate(selectedCampaign)}
      onDelete={setDeleting}
    />)}</div> : <Empty icon={<MessageSquareText />} title={allCampaigns.length ? 'Nenhuma campanha neste filtro' : 'Nenhuma campanha criada'} description="Crie uma campanha com audiência consentida, mensagens em bolhas e cadência controlada." action={<Button type="button" onClick={() => setModal(true)} disabled={!connectedInstances.length}>Criar campanha</Button>} />}
    {modal && <CampaignModal instances={connectedInstances} onClose={() => setModal(false)} onCreated={() => { setModal(false); client.invalidateQueries({ queryKey: ['campaigns'] }); }} />}
    {schedulingCampaign && <ScheduleCampaignModal
      campaign={schedulingCampaign}
      loading={schedule.isPending}
      onClose={() => !schedule.isPending && setSchedulingCampaign(null)}
      onConfirm={(scheduledAt, confirmOutsideWindow) => schedule.mutate({ id: schedulingCampaign.id, scheduledAt, confirmOutsideWindow })}
    />}
    {editingSchedule && <ScheduleCampaignModal
      campaign={editingSchedule}
      title="Editar início da campanha"
      onlyScheduled
      initialScheduledAt={editingSchedule.scheduledAt}
      loading={reschedule.isPending}
      onClose={() => !reschedule.isPending && setEditingSchedule(null)}
      onConfirm={(scheduledAt) => scheduledAt && reschedule.mutate({ id: editingSchedule.id, scheduledAt })}
    />}
    {outsideWindow.dialog}
    {detailsId && <CampaignDetails campaignId={detailsId} onClose={() => setDetailsId(null)} />}
    {deleting && <DeleteCampaignModal
      campaign={deleting}
      loading={remove.isPending}
      onClose={() => !remove.isPending && setDeleting(null)}
      onConfirm={() => remove.mutate(deleting.id)}
    />}
  </div>;
}

function DeleteCampaignModal({ campaign, loading, onClose, onConfirm }: Readonly<{
  campaign: Campaign;
  loading: boolean;
  onClose(): void;
  onConfirm(): void;
}>) {
  return <Modal title="Excluir campanha" onClose={onClose}>
    <div className="delete-confirm">
      <div className="delete-confirm-icon"><Trash2 size={22} /></div>
      <div>
        <h3>Excluir “{campaign.name}”?</h3>
        <p>A campanha deixará de aparecer no sistema e todos os envios ainda pendentes serão cancelados. Mensagens e resultados já processados serão preservados para auditoria.</p>
      </div>
    </div>
    <div className="modal-actions delete-actions">
      <Button type="button" variant="secondary" onClick={onClose} disabled={loading}>Cancelar</Button>
      <Button type="button" variant="danger" loading={loading} onClick={onConfirm}><Trash2 size={16} />Excluir campanha</Button>
    </div>
  </Modal>;
}

function localDateTimeValue(date: Date) {
  const pad = (value: number) => String(value).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function ScheduleCampaignModal({ campaign, title, onlyScheduled = false, initialScheduledAt, loading, onClose, onConfirm }: Readonly<{
  campaign: Campaign;
  title?: string;
  onlyScheduled?: boolean;
  initialScheduledAt?: string;
  loading: boolean;
  onClose(): void;
  onConfirm(scheduledAt?: string, confirmOutsideWindow?: boolean): void;
}>) {
  const sendingWindow = useCampaignSendingWindow().data;
  const [mode, setMode] = useState<'now' | 'scheduled'>(onlyScheduled ? 'scheduled' : 'now');
  const [scheduledAt, setScheduledAt] = useState(() => {
    const initial = initialScheduledAt ? new Date(initialScheduledAt) : new Date(Date.now() + 30 * 60_000);
    return Number.isFinite(initial.getTime()) ? localDateTimeValue(initial) : localDateTimeValue(new Date(Date.now() + 30 * 60_000));
  });
  const minimumDateTime = useMemo(() => localDateTimeValue(new Date(Date.now() + 60_000)), []);
  const scheduledTimestamp = new Date(scheduledAt).getTime();
  const scheduleIsValid = Number.isFinite(scheduledTimestamp) && scheduledTimestamp > Date.now();
  const canConfirm = mode === 'now' || scheduleIsValid;
  const startsOutsideWindow = mode === 'now' && sendingWindow?.open === false;
  const scheduledOpensAt = mode === 'scheduled' && sendingWindow && scheduleIsValid
    ? sendingWindowOpensAfter(sendingWindow, new Date(scheduledTimestamp))
    : null;

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (!canConfirm) return;
    if (mode === 'scheduled') onConfirm(new Date(scheduledAt).toISOString());
    else onConfirm(undefined, startsOutsideWindow);
  };

  return <Modal title={title ? `${title} “${campaign.name}”` : `Iniciar campanha “${campaign.name}”`} onClose={onClose}>
    <form className="modal-form campaign-schedule-form" onSubmit={submit}>
      <p className="campaign-schedule-intro">{onlyScheduled ? 'Escolha a nova data e horário para iniciar automaticamente os envios.' : 'Escolha quando a validação dos contatos deve ser executada e os envios devem começar.'}</p>
      {!onlyScheduled && <div className="campaign-schedule-options">
        <label className={`campaign-schedule-option${mode === 'now' ? ' active' : ''}`}>
          <input type="radio" name="campaign-schedule-mode" checked={mode === 'now'} onChange={() => setMode('now')} />
          <span><strong>Iniciar agora</strong><small>Valida os contatos e começa os envios assim que possível.</small></span>
        </label>
        <label className={`campaign-schedule-option${mode === 'scheduled' ? ' active' : ''}`}>
          <input type="radio" name="campaign-schedule-mode" checked={mode === 'scheduled'} onChange={() => setMode('scheduled')} />
          <span><strong>Agendar início</strong><small>A campanha será iniciada automaticamente na data e horário escolhidos.</small></span>
        </label>
      </div>}
      {mode === 'scheduled' && <Field
        label="Data e horário de início"
        type="datetime-local"
        value={scheduledAt}
        min={minimumDateTime}
        onChange={(event) => setScheduledAt(event.target.value)}
        error={!scheduleIsValid ? 'Escolha uma data e hora futuras.' : undefined}
        hint="Horário local do seu navegador."
        required
      />}
      {startsOutsideWindow && sendingWindow && <OutsideSendingWindowNotice window={sendingWindow} />}
      {mode === 'scheduled' && <div className="campaign-schedule-note"><CalendarClock size={17} /><span>A campanha ficará como <strong>Agendada</strong> até o horário definido. Você poderá editar o horário ou cancelar o agendamento antes do início.</span></div>}
      {scheduledOpensAt && sendingWindow && <div className="campaign-schedule-note"><Clock3 size={17} /><span>O horário escolhido está fora da janela de envio ({describeSendingWindow(sendingWindow)}). Os envios começarão em <strong>{dateTime(scheduledOpensAt.toISOString())}</strong>.</span></div>}
      <div className="modal-actions">
        <Button type="button" variant="secondary" onClick={onClose} disabled={loading}>Cancelar</Button>
        <Button type="submit" loading={loading} disabled={!canConfirm}>{mode === 'scheduled' ? <><CalendarClock size={16} />Agendar campanha</> : <><Play size={16} />{startsOutsideWindow ? 'Iniciar fora do horário' : 'Iniciar campanha'}</>}</Button>
      </div>
    </form>
  </Modal>;
}

function CampaignModal({ instances, onClose, onCreated }: Readonly<{ instances: Instance[]; onClose(): void; onCreated(): void }>) {
  const [source, setSource] = useState<'contacts' | 'csv'>('contacts');
  const [contactSearch, setContactSearch] = useState('');
  const [contactTagIds, setContactTagIds] = useState<string[]>([]);
  const [selectedContacts, setSelectedContacts] = useState<CampaignContact[]>([]);
  const [selectedSearches, setSelectedSearches] = useState<string[]>([]);
  const [excludedContacts, setExcludedContacts] = useState<CampaignContact[]>([]);
  const [messages, setMessages] = useState<DraftMessage[]>(() => [createDraftMessage()]);
  const [csvFile, setCsvFile] = useState<File | null>(null);
  const [csvName, setCsvName] = useState('');
  const [fileDragging, setFileDragging] = useState(false);
  const [csvVisibleRows, setCsvVisibleRows] = useState(100);
  const fileRef = useRef<HTMLInputElement>(null);
  const dragDepth = useRef(0);
  const chooseFileRef = useRef<(file?: File) => void>(() => undefined);
  const debouncedSearch = useDebouncedValue(contactSearch);
  const contactTagFilter = contactTagIds.join(',');
  const [form, setForm] = useState({
    name: '',
    instanceId: instances[0]?.id || '',
    chatbotId: '',
    bubbleMin: 3,
    bubbleMax: 7,
    contactMin: 15,
    contactMax: 30,
    batchSize: 20,
    pauseMin: 120,
    pauseMax: 300,
    skipRemainingMessagesOnReply: true,
  });
  const chatbots = useQuery({
    queryKey: ['campaign-chatbots', form.instanceId],
    queryFn: () => api<Envelope<CampaignChatbot[]>>(`/campaigns/available-chatbots?instanceId=${encodeURIComponent(form.instanceId)}`),
    enabled: Boolean(form.instanceId),
  });
  const contacts = useQuery({
    queryKey: ['campaign-contacts', debouncedSearch, contactTagFilter],
    queryFn: () => {
      const query = new URLSearchParams({ limit: '100', search: debouncedSearch });
      if (contactTagFilter) query.set('tagId', contactTagFilter);
      return api<Envelope<CampaignContact[]>>(`/contacts?${query}`);
    },
    enabled: source === 'contacts',
  });
  const tags = useQuery({
    queryKey: ['tags'],
    queryFn: () => api<Envelope<TagMultiSelectOption[]>>('/tags'),
    enabled: source === 'contacts',
  });
  const selectedIds = useMemo(() => new Set(selectedContacts.map((contact) => contact.id)), [selectedContacts]);
  const excludedIds = useMemo(() => new Set(excludedContacts.map((contact) => contact.id)), [excludedContacts]);
  const currentContactSearch = normalizeContactSearch(debouncedSearch);
  const contactSearchPending = normalizeContactSearch(contactSearch) !== currentContactSearch;
  const currentSearchSelected = selectedSearches.includes(currentContactSearch);
  const preview = useMutation({
    mutationFn: ({ file, instanceId }: { file: File; instanceId: string }) => api<Envelope<CsvPreview>>(`/campaigns/csv/preview?instanceId=${encodeURIComponent(instanceId)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'text/csv; charset=utf-8' },
      body: file,
    }),
  });
  const create = useMutation({
    mutationFn: () => {
      const cadence = {
        bubbleDelayMinSeconds: Number(form.bubbleMin),
        bubbleDelayMaxSeconds: Number(form.bubbleMax),
        contactDelayMinSeconds: Number(form.contactMin),
        contactDelayMaxSeconds: Number(form.contactMax),
        batchSize: Number(form.batchSize),
        batchPauseMinSeconds: Number(form.pauseMin),
        batchPauseMaxSeconds: Number(form.pauseMax),
      };
      if (source === 'csv') {
        const query = new URLSearchParams({
          name: form.name,
          instanceId: form.instanceId,
          skipRemainingMessagesOnReply: String(form.skipRemainingMessagesOnReply),
          ...Object.fromEntries(Object.entries(cadence).map(([key, value]) => [key, String(value)])),
        });
        if (form.chatbotId) query.set('chatbotId', form.chatbotId);
        return api(`/campaigns/csv?${query}`, {
          method: 'POST',
          headers: { 'Content-Type': 'text/csv; charset=utf-8' },
          body: csvFile,
        });
      }
      return api('/campaigns', {
        method: 'POST',
        body: JSON.stringify({
          name: form.name,
          instanceId: form.instanceId,
          ...(form.chatbotId ? { chatbotId: form.chatbotId } : {}),
          audience: {
            source,
            contactIds: selectedContacts.map((contact) => contact.id),
            contactSearches: selectedSearches,
            tagIds: selectedSearches.length ? contactTagIds : [],
            excludedContactIds: excludedContacts.map((contact) => contact.id),
          },
          bubbles: messages
            .filter((message) => message.content.trim())
            .map((message) => ({ type: 'text', content: message.content })),
          cadence,
          skipRemainingMessagesOnReply: form.skipRemainingMessagesOnReply,
        }),
      });
    },
    onSuccess: () => {
      toast.success('Campanha criada.');
      onCreated();
    },
  });

  const chooseFile = async (file?: File) => {
    preview.reset();
    setCsvFile(null);
    setCsvName('');
    setCsvVisibleRows(100);
    if (!file) return;
    if (!file.name.toLowerCase().endsWith('.csv') && !['text/csv', 'application/csv'].includes(file.type)) {
      toast.warning('Selecione um arquivo no formato CSV.');
      return;
    }
    setCsvFile(file);
    setCsvName(file.name);
  };
  chooseFileRef.current = chooseFile;

  useEffect(() => {
    if (csvFile && form.instanceId) preview.mutate({ file: csvFile, instanceId: form.instanceId });
  }, [csvFile, form.instanceId]);

  useEffect(() => {
    if (form.chatbotId && !chatbots.data?.data.some((chatbot) => chatbot.id === form.chatbotId && chatbot.status === 'PUBLISHED')) {
      setForm((current) => ({ ...current, chatbotId: '' }));
    }
  }, [chatbots.data, form.chatbotId]);

  useEffect(() => {
    const containsFiles = (event: globalThis.DragEvent) => Array.from(event.dataTransfer?.types || []).includes('Files');
    const enter = (event: globalThis.DragEvent) => {
      if (!containsFiles(event)) return;
      event.preventDefault();
      dragDepth.current += 1;
      setFileDragging(true);
    };
    const over = (event: globalThis.DragEvent) => {
      if (!containsFiles(event)) return;
      event.preventDefault();
      if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy';
    };
    const leave = (event: globalThis.DragEvent) => {
      if (!containsFiles(event)) return;
      dragDepth.current = Math.max(0, dragDepth.current - 1);
      if (!dragDepth.current) setFileDragging(false);
    };
    const drop = (event: globalThis.DragEvent) => {
      if (!containsFiles(event)) return;
      event.preventDefault();
      dragDepth.current = 0;
      setFileDragging(false);
      setSource('csv');
      chooseFileRef.current(event.dataTransfer?.files?.[0]);
    };
    window.addEventListener('dragenter', enter);
    window.addEventListener('dragover', over);
    window.addEventListener('dragleave', leave);
    window.addEventListener('drop', drop);
    return () => {
      window.removeEventListener('dragenter', enter);
      window.removeEventListener('dragover', over);
      window.removeEventListener('dragleave', leave);
      window.removeEventListener('drop', drop);
    };
  }, []);

  const dropOnField = (event: DragEvent<HTMLButtonElement>) => {
    event.preventDefault();
    event.stopPropagation();
    dragDepth.current = 0;
    setFileDragging(false);
    void chooseFile(event.dataTransfer.files?.[0]);
  };
  const downloadCsvTemplate = () => {
    const csv = [
      'nome;telefone;mensagem;mensagem_2',
      'Maria Silva;(45) 99922-5389;Olá Maria, tudo bem?;Posso apresentar nossa solução?',
    ].join('\r\n');
    const url = URL.createObjectURL(new Blob([`\uFEFF${csv}`], { type: 'text/csv;charset=utf-8' }));
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = 'modelo-campanha-bzs-one.csv';
    anchor.click();
    URL.revokeObjectURL(url);
  };
  const updateMessage = (id: string, value: string) => setMessages((current) => current.map((message) => {
    if (message.id !== id) return message;
    return { ...message, content: value };
  }));
  const removeMessage = (id: string) => setMessages((current) => current.filter((message) => message.id !== id));
  const addVariable = (variable: string) => setMessages((current) => current.map((message, index) => {
    if (index !== current.length - 1) return message;
    const separator = message.content ? ' ' : '';
    return { ...message, content: `${message.content}${separator}${variable}` };
  }));
  const toggleAllSearchResults = () => {
    if (currentSearchSelected) {
      const remainingSearches = selectedSearches.filter((search) => search !== currentContactSearch);
      setSelectedSearches(remainingSearches);
      setExcludedContacts((current) => contactsMatchingAnySearch(current, remainingSearches));
      return;
    }
    setSelectedSearches((current) => [...current, currentContactSearch]);
    setExcludedContacts((current) => current.filter((contact) =>
      !contactMatchesSearch(contact, currentContactSearch)));
  };
  const toggleContact = (contact: CampaignContact) => {
    const selectedBySearch = selectedSearches.some((search) => contactMatchesSearch(contact, search));
    const selected = contactIsSelected(contact, selectedIds, selectedSearches, excludedIds);
    if (selected) {
      setSelectedContacts((current) => current.filter((item) => item.id !== contact.id));
      if (selectedBySearch) {
        setExcludedContacts((current) => current.some((item) => item.id === contact.id)
          ? current
          : [...current, contact]);
      }
      return;
    }
    setExcludedContacts((current) => current.filter((item) => item.id !== contact.id));
    if (!selectedBySearch) {
      setSelectedContacts((current) => current.some((item) => item.id === contact.id)
        ? current
        : [...current, contact]);
    }
  };
  const removeSelectedSearch = (search: string) => {
    const remainingSearches = selectedSearches.filter((item) => item !== search);
    setSelectedSearches(remainingSearches);
    setExcludedContacts((current) => contactsMatchingAnySearch(current, remainingSearches));
  };
  const csvReady = Boolean(csvFile && preview.data?.data.valid);
  const validCsvRows = (preview.data?.data.rows || []).filter((row) => row.hasWhatsapp);
  const invalidCsvRows = (preview.data?.data.rows || []).filter((row) => !row.hasWhatsapp);
  const csvFormatErrors = (preview.data?.data.errors || []).filter((error) => error.error !== 'Número não possui WhatsApp');
  const canSubmit = Boolean(
    form.name.trim()
    && form.instanceId
    && (source === 'contacts'
      ? (selectedContacts.length || selectedSearches.length) && messages.some((message) => message.content.trim())
      : csvReady),
  );

  return <Modal title="Nova campanha de WhatsApp" width={960} onClose={onClose}>
    <form className="modal-form campaign-create-form" onSubmit={(event: FormEvent) => { event.preventDefault(); if (canSubmit) create.mutate(); }}>
      {fileDragging && <div className="campaign-page-drop-overlay"><div><Upload size={34} /><strong>Solte o arquivo CSV aqui</strong><span>O arquivo será importado para esta campanha.</span></div></div>}
      <section className="campaign-form-section">
        <div className="campaign-form-section-title"><span>1</span><div><h3>Informações da campanha</h3><p>Identifique a campanha e escolha a conexão responsável pelos envios.</p></div></div>
        <div className="form-grid">
          <Field label="Título" value={form.name} onChange={(event) => setForm({ ...form, name: event.target.value })} placeholder="Ex.: Prospecção — Energia SP" required />
          <label className="field"><span>Número de envio</span><ConnectionPicker options={instances} value={form.instanceId} onChange={(value) => setForm({ ...form, instanceId: value })} ariaLabel="Número de envio" /></label>
          <label className="field" style={{ gridColumn: '1 / -1' }}>
            <span>Chatbot ao receber uma resposta <small>(opcional)</small></span>
            <select
              value={form.chatbotId}
              onChange={(event) => setForm({ ...form, chatbotId: event.target.value })}
              disabled={chatbots.isLoading || !form.instanceId}
            >
              <option value="">Não iniciar um chatbot específico</option>
              {(chatbots.data?.data || []).map((chatbot) => <option key={chatbot.id} value={chatbot.id} disabled={chatbot.status !== 'PUBLISHED'}>{campaignChatbotLabel(chatbot)}</option>)}
            </select>
            <small className="form-hint">O fluxo escolhido começa quando o contato responder à mensagem enviada pela campanha. Cada campanha pode usar um chatbot diferente do mesmo número.</small>
          </label>
        </div>
      </section>

      <section className="campaign-form-section">
        <div className="campaign-form-section-title"><span>2</span><div><h3>Contatos</h3><p>Selecione contatos salvos ou importe um CSV que já contenha as mensagens.</p></div></div>
        <fieldset className="campaign-source-tabs" aria-label="Origem dos contatos" style={{ margin: 0, minWidth: 0 }}>
          <button type="button" className={source === 'contacts' ? 'active' : ''} onClick={() => setSource('contacts')}><UserRoundCheck size={17} />Contatos salvos</button>
          <button type="button" className={source === 'csv' ? 'active' : ''} onClick={() => setSource('csv')}><FileSpreadsheet size={17} />Importar CSV</button>
        </fieldset>

        {source === 'contacts' ? <CampaignContactPicker
          search={contactSearch}
          searchPending={contactSearchPending}
          currentSearch={currentContactSearch}
          currentSearchSelected={currentSearchSelected}
          loading={contacts.isLoading}
          contacts={contacts.data?.data || []}
          selectedContacts={selectedContacts}
          selectedSearches={selectedSearches}
          selectedIds={selectedIds}
          excludedIds={excludedIds}
          excludedCount={excludedContacts.length}
          tagOptions={tags.data?.data || []}
          tagIds={contactTagIds}
          onSearchChange={setContactSearch}
          onTagIdsChange={setContactTagIds}
          onToggleAll={toggleAllSearchResults}
          onRemoveSearch={removeSelectedSearch}
          onToggleContact={toggleContact}
        /> : <div className="campaign-csv-area">
          <input ref={fileRef} type="file" accept=".csv,text/csv" hidden onChange={(event) => void chooseFile(event.target.files?.[0])} />
          <button type="button" className={`campaign-file-drop ${csvName ? 'has-file' : ''}`} onClick={() => fileRef.current?.click()} onDragOver={(event) => event.preventDefault()} onDrop={dropOnField}>
            <span>{csvName ? <FileSpreadsheet size={24} /> : <Upload size={24} />}</span>
            <div><strong>{csvName || 'Selecionar ou arrastar um arquivo CSV'}</strong><small>Sem limite definido pelo sistema. Colunas obrigatórias: telefone e mensagem. Use mensagem_2, mensagem_3… para enviar mais bolhas.</small></div>
          </button>
          <button type="button" className="campaign-template-download" onClick={downloadCsvTemplate}><Download size={15} /><span><strong>Baixar modelo CSV</strong><small>Planilha de exemplo pronta para preencher</small></span></button>
          <div className="campaign-csv-help"><ShieldCheck size={16} /><p>O sistema consulta a Evolution usando o <strong>número de envio selecionado</strong> e separa os contatos que possuem ou não WhatsApp.</p></div>
          {preview.isPending && <div className="campaign-picker-state">Consultando os números na Evolution…</div>}
          {preview.data && <div className="campaign-csv-preview">
            <header><div><strong>{preview.data.data.valid}</strong><span>com WhatsApp</span></div><div className={preview.data.data.invalid ? 'has-errors' : ''}><strong>{preview.data.data.invalid}</strong><span>sem WhatsApp ou inválidos</span></div><div><strong>{validCsvRows.reduce((total, row) => total + row.messages.length, 0)}</strong><span>mensagens que poderão ser enviadas</span></div></header>
            <div className="campaign-csv-validation-groups">
              <section className="valid"><h4><CheckCircle2 size={15} />Com WhatsApp <span>{validCsvRows.length}</span></h4><div>{validCsvRows.slice(0, csvVisibleRows).map((row) => <article key={row.row}><ContactAvatar name={row.name} /><div><strong>{row.name}</strong><small>{row.phone} · {row.messages.length} mensagem(ns)</small></div><span className="campaign-whatsapp-result valid">Válido</span></article>)}{!validCsvRows.length && <p className="campaign-validation-empty">Nenhum número com WhatsApp.</p>}</div></section>
              <section className="invalid"><h4><X size={15} />Sem WhatsApp <span>{invalidCsvRows.length}</span></h4><div>{invalidCsvRows.slice(0, csvVisibleRows).map((row) => <article key={row.row}><ContactAvatar name={row.name} /><div><strong>{row.name}</strong><small>{row.phone}</small></div><span className="campaign-whatsapp-result invalid">Ignorado</span></article>)}{!invalidCsvRows.length && <p className="campaign-validation-empty">Nenhum número sem WhatsApp.</p>}</div></section>
            </div>
            {(validCsvRows.length > csvVisibleRows || invalidCsvRows.length > csvVisibleRows) && <button type="button" className="campaign-preview-more" onClick={() => setCsvVisibleRows((current) => current + 100)}>Mostrar mais contatos</button>}
            {csvFormatErrors.length > 0 && <details><summary>Ver {csvFormatErrors.length} linha(s) com formato inválido</summary>{csvFormatErrors.slice(0, 100).map((error) => <p key={`${error.row}-${error.error}`}>Linha {error.row}: {error.error}</p>)}</details>}
          </div>}
        </div>}
      </section>

      {source === 'contacts' && <section className="campaign-form-section">
        <div className="campaign-form-section-title"><span>3</span><div><h3>Mensagens</h3><p>Crie uma ou mais mensagens. Elas serão enviadas na ordem exibida.</p></div></div>
        <div className="campaign-message-list">{messages.map((message, index) => <div className="campaign-message-item" key={message.id}>
          <header><strong>Mensagem {index + 1}</strong>{messages.length > 1 && <button type="button" onClick={() => removeMessage(message.id)}><Trash2 size={15} />Remover</button>}</header>
          <textarea rows={4} value={message.content} onChange={(event) => updateMessage(message.id, event.target.value)} placeholder={index === 0 ? 'Olá {{nome}}, tudo bem?' : 'Digite a próxima mensagem…'} required />
        </div>)}</div>
        <div className="campaign-message-tools">
          <Button type="button" variant="secondary" onClick={() => setMessages((current) => [...current, createDraftMessage()])}><Plus size={15} />Adicionar mensagem</Button>
          <div className="variable-list"><span>Variáveis:</span><button type="button" onClick={() => addVariable('{{saudacao}}')}>{'{{saudacao}}'}</button><button type="button" onClick={() => addVariable('{{dia_semana}}')}>{'{{dia_semana}}'}</button><button type="button" onClick={() => addVariable('{{nome}}')}>{'{{nome}}'}</button><button type="button" onClick={() => addVariable('{{telefone}}')}>{'{{telefone}}'}</button><button type="button" onClick={() => addVariable('{{email}}')}>{'{{email}}'}</button><button type="button" onClick={() => addVariable('{{empresa}}')}>{'{{empresa}}'}</button><button type="button" onClick={() => addVariable('{{cargo}}')}>{'{{cargo}}'}</button></div>
        </div>
      </section>}

      <section className="campaign-form-section">
        <div className="campaign-form-section-title"><span>{source === 'contacts' ? '4' : '3'}</span><div><h3>Resposta do contato</h3><p>Escolha como a sequência deve se comportar quando o contato responder.</p></div></div>
        <label className={`campaign-reply-option${form.skipRemainingMessagesOnReply ? ' active' : ''}`}>
          <input
            type="checkbox"
            checked={form.skipRemainingMessagesOnReply}
            onChange={(event) => setForm({ ...form, skipRemainingMessagesOnReply: event.target.checked })}
          />
          <span>
            <strong>Pular próximas mensagens quando o contato responder</strong>
            <small>{form.skipRemainingMessagesOnReply
              ? 'A sequência desse contato será interrompida e a campanha seguirá para o próximo contato.'
              : 'Todas as mensagens programadas serão enviadas, mesmo que o contato já tenha respondido.'}</small>
          </span>
        </label>
      </section>

      <section className="campaign-form-section">
        <div className="campaign-form-section-title"><span>{source === 'contacts' ? '5' : '4'}</span><div><h3>Intervalos de envio</h3><p>Defina tempos aleatórios para deixar a cadência mais natural.</p></div></div>
        <div className="campaign-cadence-grid">
          <div><h4>Entre cada mensagem</h4><div className="form-grid"><Field label="Mínimo (segundos)" type="number" min={1} value={form.bubbleMin} onChange={(event) => setForm({ ...form, bubbleMin: Number(event.target.value) })} required /><Field label="Máximo (segundos)" type="number" min={1} value={form.bubbleMax} onChange={(event) => setForm({ ...form, bubbleMax: Number(event.target.value) })} required /></div></div>
          <div><h4>Entre cada contato</h4><div className="form-grid"><Field label="Mínimo (segundos)" type="number" min={1} value={form.contactMin} onChange={(event) => setForm({ ...form, contactMin: Number(event.target.value) })} required /><Field label="Máximo (segundos)" type="number" min={1} value={form.contactMax} onChange={(event) => setForm({ ...form, contactMax: Number(event.target.value) })} required /></div></div>
        </div>
        <details className="campaign-advanced-cadence"><summary>Configurações avançadas de lote</summary><div className="form-grid three"><Field label="Contatos por lote" type="number" min={1} value={form.batchSize} onChange={(event) => setForm({ ...form, batchSize: Number(event.target.value) })} /><Field label="Pausa mínima (s)" type="number" min={1} value={form.pauseMin} onChange={(event) => setForm({ ...form, pauseMin: Number(event.target.value) })} /><Field label="Pausa máxima (s)" type="number" min={1} value={form.pauseMax} onChange={(event) => setForm({ ...form, pauseMax: Number(event.target.value) })} /></div></details>
      </section>

      <div className="campaign-validation-note"><ShieldCheck size={18} /><div><strong>Validação obrigatória antes do envio</strong><p>O sistema repete a consulta à Evolution API e ignora automaticamente contatos bloqueados, descadastrados, duplicados ou cujo número não possua WhatsApp.</p></div></div>
      <div className="modal-actions campaign-form-actions"><Button type="button" variant="secondary" onClick={onClose}>Cancelar</Button><Button type="submit" loading={create.isPending} disabled={!canSubmit}><MessageSquareText size={16} />Criar campanha</Button></div>
    </form>
  </Modal>;
}

function CampaignRecipientCard({ campaign, recipient }: Readonly<{ campaign: Campaign; recipient: CampaignRecipient }>) {
  const messages = withRenderKeys(campaignRecipientMessages(campaign, recipient));
  let messageContent: ReactNode = <p className="campaign-recipient-empty">Nenhuma mensagem configurada para este contato.</p>;
  if (messages.length) {
    messageContent = messages.map((message, index) => <div key={message.renderKey}>
      <small>Mensagem {index + 1}{recipient.lastBubblePosition >= index ? ' · enviada' : ''}</small>
      <p>{message.content}</p>
    </div>);
  }

  return <article>
    <header>
      <ContactAvatar contact={recipient.contact} />
      <div><strong>{recipient.contact.name}</strong><small>{recipient.contact.phone || recipient.contact.email || 'Sem contato informado'}</small></div>
      <Status value={recipient.status} />
    </header>
    <div className="campaign-recipient-messages">{messageContent}</div>
    {(recipient.sentAt || recipient.repliedAt || recipient.exclusionReason) && <footer>
      {recipient.sentAt && <span>Enviado em {dateTime(recipient.sentAt)}</span>}
      {recipient.repliedAt && <span>Respondeu em {dateTime(recipient.repliedAt)}</span>}
      {recipient.exclusionReason && <span className="negative">{recipient.exclusionReason}</span>}
    </footer>}
  </article>;
}

function CampaignDetailContent({
  campaign,
  progress,
  progressPercent,
  downloadPending,
  onDownloadInvalid,
}: Readonly<{
  campaign: Campaign;
  progress: CampaignProgress;
  progressPercent: number;
  downloadPending: boolean;
  onDownloadInvalid(): void;
}>) {
  const bubbles = withRenderKeys(campaign.bubbles);
  let recipients: ReactNode = <p className="campaign-recipient-empty">Nenhum destinatário foi adicionado à campanha.</p>;
  if (campaign.recipients?.length) {
    recipients = campaign.recipients.map((recipient) => <CampaignRecipientCard key={recipient.id} campaign={campaign} recipient={recipient} />);
  }

  return <div className="campaign-detail">
    <div className="detail-status">
      <Status value={campaign.status} />
      <span>{campaign.instance?.name || 'Sem número de envio'}</span>
      <span>{campaign.chatbot ? `Chatbot na resposta: ${campaign.chatbot.name}` : 'Sem chatbot específico na resposta'}</span>
      <span>Agendada em {dateTime(campaign.scheduledAt)}</span>
      <span>{campaign.skipRemainingMessagesOnReply ? 'Interrompe sequência após resposta' : 'Mantém sequência após resposta'}</span>
      <div className="campaign-detail-actions">
        {['RUNNING', 'SCHEDULED'].includes(campaign.status) && <span className="campaign-detail-live"><i />Atualização automática</span>}
        <Button type="button" variant="secondary" loading={downloadPending} onClick={onDownloadInvalid}>
          <Download size={15} />Baixar números inválidos
        </Button>
      </div>
    </div>
    <div className="detail-grid campaign-progress-grid">
      <div><Users /><span>Audiência</span><strong>{progress.audience}</strong></div>
      <div><Send /><span>Enviados</span><strong>{progress.sent}</strong></div>
      <div><MessageSquareText /><span>Responderam</span><strong>{progress.replied}</strong></div>
      <div><Clock3 /><span>Faltam enviar</span><strong>{progress.remaining}</strong></div>
    </div>
    <div className="campaign-progress-summary">
      <div><i style={{ transform: `scaleX(${progressPercent / 100})` }} /></div>
      <p><strong>{progressPercent}% processado</strong><span>{progress.failed ? `${progress.failed} falharam · ` : ''}{progress.skipped ? `${progress.skipped} ignorados · ` : ''}{progress.remaining} aguardando envio</span></p>
    </div>

    {bubbles.length > 0 && <>
      <h3>Sequência configurada</h3>
      <div className="bubble-preview">{bubbles.map((bubble, index) => <div key={bubble.renderKey}><small>Mensagem {index + 1}</small><p>{bubble.content}</p></div>)}</div>
    </>}

    <div className="campaign-recipient-heading">
      <div><h3>Mensagens por contato</h3><p>Conteúdo final após aplicar as variáveis de cada destinatário.</p></div>
      <span>{campaign.recipients?.length || 0} de {progress.audience}</span>
    </div>
    <div className="campaign-recipient-list">{recipients}</div>
    {campaign.recipientsTruncated && <p className="campaign-recipient-truncated">Mostrando os primeiros 500 contatos. Os contadores acima consideram toda a campanha.</p>}
  </div>;
}

function CampaignDetails({ campaignId, onClose }: Readonly<{ campaignId: string; onClose(): void }>) {
  const invalidWhatsappDownload = useInvalidWhatsappDownload();
  const details = useQuery({
    queryKey: ['campaign', campaignId],
    queryFn: () => api<Envelope<Campaign>>(`/campaigns/${campaignId}`),
    refetchInterval: 3_000,
  });
  const campaign = details.data?.data;
  const progress = campaign ? campaignProgress(campaign) : null;
  const processed = progress ? progress.sent + progress.failed + progress.skipped : 0;
  const progressPercent = progress?.audience
    ? Math.min(100, Math.round((processed / progress.audience) * 100))
    : 0;

  let content: ReactNode;
  if (details.isLoading) {
    content = <PageLoading />;
  } else if (details.isError || !campaign || !progress) {
    content = <div className="campaign-detail-error">Não foi possível carregar os detalhes desta campanha.</div>;
  } else {
    content = <CampaignDetailContent
      campaign={campaign}
      progress={progress}
      progressPercent={progressPercent}
      downloadPending={invalidWhatsappDownload.isPending}
      onDownloadInvalid={() => invalidWhatsappDownload.mutate(campaign)}
    />;
  }

  return <Modal title={campaign?.name || 'Detalhes da campanha'} width={900} onClose={onClose}>{content}</Modal>;
}
