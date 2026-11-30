import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AuthContext } from '../auth/types.js';
import { CampaignsService, campaignProgressFromStatusCounts, campaignSendingSchedule, campaignSkipRemainingMessagesOnReply, invalidWhatsappRecipientsCsv, renderCampaignContent } from './campaigns.service.js';

const auth: AuthContext = {
  type: 'session',
  organizationId: 'organization-1',
  userId: 'user-1',
  roleKey: 'admin',
  name: 'Gabriel',
  permissions: [{ resource: '*', action: '*', scope: 'ALL' }],
};

describe('pré-validação de campanhas', () => {
  it('calcula enviados, respostas e pendentes usando o estado real dos destinatários', () => {
    const result = campaignProgressFromStatusCounts('campaign-1', [
      { campaignId: 'campaign-1', status: 'PENDING', _count: { _all: 4 } },
      { campaignId: 'campaign-1', status: 'QUEUED', _count: { _all: 1 } },
      { campaignId: 'campaign-1', status: 'SENT', _count: { _all: 3 } },
      { campaignId: 'campaign-1', status: 'DELIVERED', _count: { _all: 2 } },
      { campaignId: 'campaign-1', status: 'REPLIED', _count: { _all: 2 } },
      { campaignId: 'campaign-1', status: 'FAILED', _count: { _all: 1 } },
      { campaignId: 'campaign-1', status: 'SKIPPED', _count: { _all: 1 } },
    ]);

    expect(result).toEqual({
      audience: 14,
      sent: 7,
      replied: 2,
      remaining: 5,
      failed: 1,
      skipped: 1,
    });
  });

  it('mostra no detalhe o conteúdo final personalizado para o contato', () => {
    expect(renderCampaignContent(
      'Olá {{nome}}, posso falar com você sobre a {{empresa}}?',
      { nome: 'Maria', empresa: 'Acme' },
    )).toBe('Olá Maria, posso falar com você sobre a Acme?');
  });

  it('permite iniciar campanhas imediatamente em qualquer dia por padrão', () => {
    expect(campaignSendingSchedule({})).toEqual({
      start: '00:00',
      end: '23:59',
      days: [0, 1, 2, 3, 4, 5, 6],
    });
    expect(campaignSendingSchedule({
      sendingWindowStart: '08:00',
      sendingWindowEnd: '17:00',
      sendingDays: [1, 2, 3, 4, 5],
    })).toEqual({
      start: '08:00',
      end: '17:00',
      days: [1, 2, 3, 4, 5],
    });
  });

  it('preserva a interrupção por resposta como padrão e permite desativá-la', () => {
    expect(campaignSkipRemainingMessagesOnReply()).toBe(true);
    expect(campaignSkipRemainingMessagesOnReply(true)).toBe(true);
    expect(campaignSkipRemainingMessagesOnReply(false)).toBe(false);
  });

  it('gera CSV compatível com Excel contendo somente nome e número', () => {
    const csv = invalidWhatsappRecipientsCsv([
      { contact: { name: 'Empresa; Exemplo', phone: '+5545999999999' } },
      { contact: { name: 'Contato "Especial"', phone: '+5545888888888' } },
    ]);

    expect(csv).toBe(
      '\uFEFFnome;número\r\n"Empresa; Exemplo";+5545999999999\r\n"Contato ""Especial""";+5545888888888\r\n',
    );
  });

  it('baixa apenas os destinatários ignorados por não possuírem WhatsApp', async () => {
    const findMany = vi.fn().mockResolvedValue([
      { contact: { name: 'Contato inválido', phone: '+5545999999999' } },
    ]);
    const service = new CampaignsService({
      campaign: {
        findFirst: vi.fn().mockResolvedValue({
          id: 'campaign-1',
          name: 'Administradoras de Condomínios',
        }),
      },
      campaignRecipient: { findMany },
    } as never, {} as never, {} as never);

    const result = await service.invalidWhatsappNumbersCsv(auth, 'campaign-1');

    expect(findMany).toHaveBeenCalledWith({
      where: {
        campaignId: 'campaign-1',
        status: 'SKIPPED',
        exclusionReason: 'Número não possui WhatsApp',
      },
      select: {
        contact: {
          select: {
            name: true,
            phone: true,
          },
        },
      },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      take: 50_000,
    });
    expect(result).toEqual({
      filename: 'numeros-invalidos-administradoras-de-condominios.csv',
      content: '\uFEFFnome;número\r\nContato inválido;+5545999999999\r\n',
      count: 1,
    });
  });

  it('exclui logicamente a campanha e cancela destinatários pendentes', async () => {
    const campaignUpdate = vi.fn().mockResolvedValue({});
    const recipientUpdateMany = vi.fn().mockResolvedValue({ count: 2 });
    const auditCreate = vi.fn().mockResolvedValue({});
    const transaction = vi.fn().mockResolvedValue([]);
    const service = new CampaignsService({
      campaign: {
        findFirst: vi.fn().mockResolvedValue({
          id: 'campaign-1',
          name: 'Campanha antiga',
          channel: 'EMAIL',
          status: 'RUNNING',
        }),
        update: campaignUpdate,
      },
      campaignRecipient: { updateMany: recipientUpdateMany },
      auditLog: { create: auditCreate },
      $transaction: transaction,
    } as never, {} as never, {} as never);

    const result = await service.archive(auth, 'campaign-1');

    expect(campaignUpdate).toHaveBeenCalledWith({
      where: { id: 'campaign-1' },
      data: { archivedAt: expect.any(Date), status: 'CANCELLED' },
    });
    expect(recipientUpdateMany).toHaveBeenCalledWith({
      where: { campaignId: 'campaign-1', status: { in: ['PENDING', 'QUEUED'] } },
      data: { status: 'SKIPPED', exclusionReason: 'Campanha excluída' },
    });
    expect(transaction).toHaveBeenCalledOnce();
    expect(auditCreate).toHaveBeenCalledWith({ data: expect.objectContaining({
      action: 'campaign.archived',
      entityId: 'campaign-1',
    }) });
    expect(result).toEqual({ id: 'campaign-1', archivedAt: expect.any(Date) });
  });

  it('seleciona no servidor todos os contatos que correspondem à busca', async () => {
    const findMany = vi.fn().mockResolvedValue([
      { id: 'contact-1' },
      { id: 'contact-2' },
    ]);
    const service = new CampaignsService({
      contact: { findMany },
    } as never, {} as never, {} as never);

    const result = await (service as unknown as {
      prepareAudience(authContext: AuthContext, input: unknown): Promise<{
        recipients: Array<{ contactId: string }>;
      }>;
    }).prepareAudience(auth, {
      channel: 'email',
      audience: {
        source: 'contacts',
        contactSearches: ['bzs.com.br'],
        excludedContactIds: ['contact-excluded'],
      },
    });

    expect(findMany).toHaveBeenCalledWith({
      where: {
        organizationId: auth.organizationId,
        archivedAt: null,
        id: { notIn: ['contact-excluded'] },
        email: { not: null },
        OR: [{
          OR: [
            { name: { contains: 'bzs.com.br', mode: 'insensitive' } },
            { email: { contains: 'bzs.com.br', mode: 'insensitive' } },
            { phone: { contains: 'bzs.com.br' } },
          ],
        }],
      },
      select: { id: true },
    });
    expect(result.recipients).toEqual([
      { contactId: 'contact-1', messages: [] },
      { contactId: 'contact-2', messages: [] },
    ]);
  });

  it('seleciona todos os contatos acessíveis quando a busca está vazia', async () => {
    const findMany = vi.fn().mockResolvedValue([{ id: 'contact-1' }]);
    const service = new CampaignsService({
      contact: { findMany },
    } as never, {} as never, {} as never);

    await (service as unknown as {
      prepareAudience(authContext: AuthContext, input: unknown): Promise<unknown>;
    }).prepareAudience(auth, {
      channel: 'email',
      audience: { source: 'contacts', contactSearches: [''] },
    });

    expect(findMany).toHaveBeenCalledWith({
      where: {
        organizationId: auth.organizationId,
        archivedAt: null,
        email: { not: null },
      },
      select: { id: true },
    });
  });

  it('aplica o filtro de tags ao selecionar todos os contatos', async () => {
    const findMany = vi.fn().mockResolvedValue([{ id: 'contact-1' }]);
    const service = new CampaignsService({
      contact: { findMany },
    } as never, {} as never, {} as never);

    await (service as unknown as {
      prepareAudience(authContext: AuthContext, input: unknown): Promise<unknown>;
    }).prepareAudience(auth, {
      channel: 'whatsapp',
      audience: { source: 'contacts', contactSearches: [''], tagIds: ['tag-1', 'tag-2'] },
    });

    expect(findMany).toHaveBeenCalledWith({
      where: {
        organizationId: auth.organizationId,
        archivedAt: null,
        OR: [{ tags: { some: { tagId: { in: ['tag-1', 'tag-2'] } } } }],
      },
      select: { id: true },
    });
  });

  it('consulta o WhatsApp e pula o destinatário cujo número não existe', async () => {
    const updateMany = vi.fn().mockResolvedValue({ count: 1 });
    const campaignUpdate = vi.fn().mockResolvedValue({});
    const tx = { campaignRecipient: { updateMany }, campaign: { update: campaignUpdate } };
    const db = {
      campaign: {
        findFirst: vi.fn().mockResolvedValue({
          id: 'campaign-1',
          channel: 'WHATSAPP',
          status: 'DRAFT',
          segmentId: null,
          stats: { audienceSource: 'contacts' },
          instance: { instanceKey: 'comercial', status: 'CONNECTED' },
        }),
      },
      campaignRecipient: {
        count: vi.fn().mockResolvedValue(2),
        findMany: vi.fn().mockResolvedValue([
          { id: 'recipient-1', contact: { id: 'contact-1', phone: '+5511999999999', email: null, consentStatus: 'UNKNOWN', suppressions: [] } },
          { id: 'recipient-2', contact: { id: 'contact-2', phone: '+5511988888888', email: null, consentStatus: 'GRANTED', suppressions: [] } },
        ]),
      },
      $transaction: vi.fn((callback: (client: typeof tx) => unknown) => callback(tx)),
    };
    const evolution = {
      checkWhatsappNumbers: vi.fn().mockResolvedValue([
        { number: '5511999999999', exists: true },
        { number: '5511988888888', exists: false },
      ]),
    };
    const service = new CampaignsService(db as never, {} as never, evolution as never);

    const result = await service.preflight(auth, 'campaign-1');

    expect(evolution.checkWhatsappNumbers).toHaveBeenCalledWith('comercial', ['+5511999999999', '+5511988888888']);
    expect(updateMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: { in: ['recipient-2'] } },
      data: { status: 'SKIPPED', exclusionReason: 'Número não possui WhatsApp', whatsappVerifiedAt: null },
    }));
    expect(result).toEqual({
      audience: 2,
      eligible: 1,
      skipped: 1,
      reasons: { 'Número não possui WhatsApp': 1 },
    });
  });

  it('não consulta nem envia WhatsApp para contato bloqueado para campanhas', async () => {
    const updateMany = vi.fn().mockResolvedValue({ count: 1 });
    const tx = { campaignRecipient: { updateMany }, campaign: { update: vi.fn() } };
    const db = {
      campaign: {
        findFirst: vi.fn().mockResolvedValue({
          id: 'campaign-1',
          channel: 'WHATSAPP',
          status: 'DRAFT',
          segmentId: null,
          stats: {},
          instance: { instanceKey: 'comercial', status: 'CONNECTED' },
        }),
      },
      campaignRecipient: {
        count: vi.fn().mockResolvedValue(1),
        findMany: vi.fn().mockResolvedValue([{
          id: 'recipient-1',
          contact: {
            id: 'contact-1',
            phone: '+5511999999999',
            email: 'contato@example.com',
            consentStatus: 'GRANTED',
            campaignsBlocked: true,
            suppressions: [],
          },
        }]),
      },
      $transaction: vi.fn((callback: (client: typeof tx) => unknown) => callback(tx)),
    };
    const evolution = { checkWhatsappNumbers: vi.fn() };
    const service = new CampaignsService(db as never, {} as never, evolution as never);

    const result = await service.preflight(auth, 'campaign-1');

    expect(evolution.checkWhatsappNumbers).not.toHaveBeenCalled();
    expect(updateMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: { in: ['recipient-1'] } },
      data: {
        status: 'SKIPPED',
        exclusionReason: 'Campanhas bloqueadas para este contato',
        whatsappVerifiedAt: null,
      },
    }));
    expect(result).toEqual({
      audience: 1,
      eligible: 0,
      skipped: 1,
      reasons: { 'Campanhas bloqueadas para este contato': 1 },
    });
  });

  it('executa a pré-validação automaticamente ao iniciar', async () => {
    const db = {
      campaign: {
        findFirst: vi.fn().mockResolvedValue({
          id: 'campaign-1',
          channel: 'WHATSAPP',
          status: 'DRAFT',
          segmentId: null,
          stats: {},
          instance: { instanceKey: 'comercial', status: 'CONNECTED' },
        }),
      },
    };
    const service = new CampaignsService(db as never, {} as never, {} as never);
    const preflight = vi.spyOn(service, 'preflight').mockResolvedValue({
      audience: 1,
      eligible: 0,
      skipped: 1,
      reasons: { 'Número não possui WhatsApp': 1 },
    });

    await expect(service.schedule(auth, 'campaign-1')).rejects.toThrow(/Nenhum contato válido/);
    expect(preflight).toHaveBeenCalledWith(auth, 'campaign-1');
  });

  it('agenda o disparo para o horário informado', async () => {
    const campaignUpdate = vi.fn().mockResolvedValue({});
    const queueAdd = vi.fn().mockResolvedValue({});
    const auditCreate = vi.fn().mockResolvedValue({});
    const db = {
      campaign: {
        findFirst: vi.fn().mockResolvedValue({
          id: 'campaign-1',
          channel: 'WHATSAPP',
          status: 'DRAFT',
          segmentId: null,
          stats: {},
          instance: { instanceKey: 'comercial', status: 'CONNECTED' },
        }),
        update: campaignUpdate,
      },
      auditLog: { create: auditCreate },
    };
    const service = new CampaignsService(db as never, { add: queueAdd } as never, {} as never);
    vi.spyOn(service, 'preflight').mockResolvedValue({ audience: 1, eligible: 1, skipped: 0, reasons: {} });
    vi.spyOn(service, 'get').mockResolvedValue({ id: 'campaign-1' } as never);
    const scheduledAt = new Date(Date.now() + 10 * 60_000);

    await service.schedule(auth, 'campaign-1', scheduledAt.toISOString());

    expect(campaignUpdate).toHaveBeenCalledWith({
      where: { id: 'campaign-1' },
      data: { status: 'SCHEDULED', scheduledAt, startedAt: undefined, sendingWindowOverrideUntil: null },
    });
    expect(queueAdd).toHaveBeenCalledWith(
      'dispatch-campaign',
      { campaignId: 'campaign-1', scheduledAt: scheduledAt.toISOString() },
      expect.objectContaining({ delay: expect.any(Number) }),
    );
    expect(auditCreate).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ action: 'campaign.scheduled', entityId: 'campaign-1' }),
    }));
  });

  it('rejeita uma data de agendamento inválida antes de validar os contatos', async () => {
    const db = {
      campaign: {
        findFirst: vi.fn().mockResolvedValue({
          id: 'campaign-1',
          channel: 'WHATSAPP',
          status: 'DRAFT',
          segmentId: null,
          stats: {},
          instance: { instanceKey: 'comercial', status: 'CONNECTED' },
        }),
      },
    };
    const service = new CampaignsService(db as never, {} as never, {} as never);
    const preflight = vi.spyOn(service, 'preflight');

    await expect(service.schedule(auth, 'campaign-1', 'data-invalida')).rejects.toThrow('Informe uma data e hora válidas');
    expect(preflight).not.toHaveBeenCalled();
  });

  it('altera o horário de uma campanha agendada e remove o job anterior', async () => {
    const previousScheduledAt = new Date(Date.now() + 10 * 60_000);
    const nextScheduledAt = new Date(Date.now() + 20 * 60_000);
    const campaignUpdate = vi.fn().mockResolvedValue({});
    const oldJobRemove = vi.fn().mockResolvedValue(undefined);
    const queueAdd = vi.fn().mockResolvedValue({});
    const db = {
      campaign: {
        findFirst: vi.fn().mockResolvedValue({
          id: 'campaign-1',
          channel: 'WHATSAPP',
          status: 'SCHEDULED',
          scheduledAt: previousScheduledAt,
          segmentId: null,
          stats: {},
          instance: { instanceKey: 'comercial', status: 'CONNECTED' },
        }),
        update: campaignUpdate,
      },
      auditLog: { create: vi.fn().mockResolvedValue({}) },
    };
    const service = new CampaignsService(db as never, {
      add: queueAdd,
      getJob: vi.fn().mockResolvedValue({ remove: oldJobRemove }),
    } as never, {} as never);
    vi.spyOn(service, 'get').mockResolvedValue({ id: 'campaign-1' } as never);

    await service.reschedule(auth, 'campaign-1', nextScheduledAt.toISOString());

    expect(oldJobRemove).toHaveBeenCalledOnce();
    expect(campaignUpdate).toHaveBeenCalledWith({ where: { id: 'campaign-1' }, data: { scheduledAt: nextScheduledAt } });
    expect(queueAdd).toHaveBeenCalledWith(
      'dispatch-campaign',
      { campaignId: 'campaign-1', scheduledAt: nextScheduledAt.toISOString() },
      expect.objectContaining({ delay: expect.any(Number) }),
    );
  });

  it('cancela somente o agendamento e mantém a campanha como rascunho', async () => {
    const scheduledAt = new Date(Date.now() + 10 * 60_000);
    const campaignUpdate = vi.fn().mockResolvedValue({});
    const oldJobRemove = vi.fn().mockResolvedValue(undefined);
    const db = {
      campaign: {
        findFirst: vi.fn().mockResolvedValue({
          id: 'campaign-1',
          channel: 'WHATSAPP',
          status: 'SCHEDULED',
          scheduledAt,
          segmentId: null,
          stats: {},
          instance: { instanceKey: 'comercial', status: 'CONNECTED' },
        }),
        update: campaignUpdate,
      },
      auditLog: { create: vi.fn().mockResolvedValue({}) },
    };
    const service = new CampaignsService(db as never, { getJob: vi.fn().mockResolvedValue({ remove: oldJobRemove }) } as never, {} as never);
    vi.spyOn(service, 'get').mockResolvedValue({ id: 'campaign-1' } as never);

    await service.cancelSchedule(auth, 'campaign-1');

    expect(oldJobRemove).toHaveBeenCalledOnce();
    expect(campaignUpdate).toHaveBeenCalledWith({ where: { id: 'campaign-1' }, data: { status: 'DRAFT', scheduledAt: null } });
  });

  it('classifica os contatos do CSV pelo WhatsApp ao carregar o arquivo', async () => {
    const db = {
      whatsappInstance: {
        findFirst: vi.fn().mockResolvedValue({ instanceKey: 'comercial' }),
      },
    };
    const evolution = {
      checkWhatsappNumbers: vi.fn().mockResolvedValue([
        { number: '5545999225389', exists: true },
        { number: '5545999112233', exists: false },
      ]),
    };
    const service = new CampaignsService(db as never, {} as never, evolution as never);

    const result = await service.previewCsv(auth, 'instance-1', [
      'nome;telefone;mensagem',
      'Maria;(45) 99922-5389;Olá Maria',
      'João;(45) 99911-2233;Olá João',
    ].join('\n'));

    expect(evolution.checkWhatsappNumbers).toHaveBeenCalledWith('comercial', ['+5545999225389', '+5545999112233']);
    expect(result).toMatchObject({ total: 2, valid: 1, invalid: 1 });
    expect(result.rows).toEqual([
      expect.objectContaining({ name: 'Maria', hasWhatsapp: true }),
      expect.objectContaining({ name: 'João', hasWhatsapp: false }),
    ]);
  });

  it('pula contatos sem e-mail ou descadastrados em campanhas de e-mail', async () => {
    const updateMany = vi.fn().mockResolvedValue({ count: 1 });
    const tx = { campaignRecipient: { updateMany }, campaign: { update: vi.fn() } };
    const db = {
      campaign: {
        findFirst: vi.fn().mockResolvedValue({
          id: 'campaign-email',
          channel: 'EMAIL',
          status: 'DRAFT',
          segmentId: null,
          stats: {},
          instance: null,
        }),
      },
      campaignRecipient: {
        count: vi.fn().mockResolvedValue(4),
        findMany: vi.fn().mockResolvedValue([
          { id: 'recipient-1', contact: { id: 'contact-1', phone: null, email: 'valido@example.com', consentStatus: 'UNKNOWN', suppressions: [] } },
          { id: 'recipient-2', contact: { id: 'contact-2', phone: null, email: null, consentStatus: 'UNKNOWN', suppressions: [] } },
          { id: 'recipient-3', contact: { id: 'contact-3', phone: null, email: 'saiu@example.com', consentStatus: 'UNKNOWN', suppressions: [{ channel: 'EMAIL' }] } },
          { id: 'recipient-4', contact: { id: 'contact-4', phone: null, email: 'bloqueado@example.com', consentStatus: 'UNKNOWN', campaignsBlocked: true, suppressions: [] } },
        ]),
      },
      $transaction: vi.fn((callback: (client: typeof tx) => unknown) => callback(tx)),
    };
    const service = new CampaignsService(db as never, {} as never, {} as never);

    const result = await service.preflight(auth, 'campaign-email');

    expect(result).toEqual({
      audience: 4,
      eligible: 1,
      skipped: 3,
      reasons: {
        'E-mail ausente': 1,
        'Contato descadastrado do e-mail': 1,
        'Campanhas bloqueadas para este contato': 1,
      },
    });
  });
});

describe('horário de envio das campanhas', () => {
  // Segunda-feira 30/11/2026 às 20h em São Paulo: fora da janela comercial.
  const mondayEvening = new Date('2026-11-30T20:00:00-03:00');
  const nextOpening = new Date('2026-12-01T08:00:00-03:00');
  const businessHours = {
    timezone: 'America/Sao_Paulo',
    campaignSendingWindowStart: '08:00',
    campaignSendingWindowEnd: '18:00',
    campaignSendingDays: [1, 2, 3, 4, 5],
  };
  const draftCampaign = {
    id: 'campaign-1',
    channel: 'WHATSAPP',
    status: 'DRAFT',
    segmentId: null,
    stats: {},
    scheduledAt: null,
    sendingWindowStart: '00:00',
    sendingWindowEnd: '23:59',
    sendingDays: [0, 1, 2, 3, 4, 5, 6],
    instance: { instanceKey: 'comercial', status: 'CONNECTED' },
  };

  afterEach(() => { vi.useRealTimers(); });

  function setup(campaign: Record<string, unknown> = draftCampaign) {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(mondayEvening);
    const campaignUpdate = vi.fn().mockResolvedValue({ id: 'campaign-1' });
    const queueAdd = vi.fn().mockResolvedValue({});
    const organizationUpdate = vi.fn().mockResolvedValue({});
    const auditCreate = vi.fn().mockResolvedValue({});
    const db = {
      campaign: { findFirst: vi.fn().mockResolvedValue(campaign), update: campaignUpdate },
      organization: { findUniqueOrThrow: vi.fn().mockResolvedValue(businessHours), update: organizationUpdate },
      auditLog: { create: auditCreate },
    };
    const service = new CampaignsService(db as never, { add: queueAdd } as never, {} as never);
    vi.spyOn(service, 'preflight').mockResolvedValue({ audience: 1, eligible: 1, skipped: 0, reasons: {} });
    vi.spyOn(service, 'get').mockResolvedValue({ id: 'campaign-1' } as never);
    return { service, campaignUpdate, queueAdd, organizationUpdate, auditCreate };
  }

  it('pede confirmação para iniciar agora fora do horário', async () => {
    const { service, campaignUpdate, queueAdd } = setup();

    await expect(service.schedule(auth, 'campaign-1')).rejects.toMatchObject({
      status: 409,
      response: expect.objectContaining({ code: 'CAMPAIGN_OUTSIDE_SENDING_WINDOW', nextOpenAt: nextOpening.toISOString() }),
    });
    expect(campaignUpdate).not.toHaveBeenCalled();
    expect(queueAdd).not.toHaveBeenCalled();
  });

  it('com confirmação, inicia agora e ignora a janela até a próxima abertura', async () => {
    const { service, campaignUpdate } = setup();

    await service.schedule(auth, 'campaign-1', undefined, { confirmOutsideWindow: true });

    expect(campaignUpdate).toHaveBeenCalledWith({
      where: { id: 'campaign-1' },
      data: expect.objectContaining({ status: 'RUNNING', sendingWindowOverrideUntil: nextOpening }),
    });
  });

  it('agenda para um horário futuro sem pedir confirmação', async () => {
    const { service, campaignUpdate } = setup();
    const scheduledAt = new Date(mondayEvening.getTime() + 30 * 60_000);

    await service.schedule(auth, 'campaign-1', scheduledAt.toISOString());

    expect(campaignUpdate).toHaveBeenCalledWith({
      where: { id: 'campaign-1' },
      data: expect.objectContaining({ status: 'SCHEDULED', sendingWindowOverrideUntil: null }),
    });
  });

  it('pede confirmação para retomar fora do horário e libera até a abertura quando confirmado', async () => {
    const { service, campaignUpdate, queueAdd } = setup({ ...draftCampaign, status: 'PAUSED' });

    await expect(service.setStatus(auth, 'campaign-1', 'resume')).rejects.toMatchObject({ status: 409 });
    expect(campaignUpdate).not.toHaveBeenCalled();

    await service.setStatus(auth, 'campaign-1', 'resume', { confirmOutsideWindow: true });
    expect(campaignUpdate).toHaveBeenCalledWith({
      where: { id: 'campaign-1' },
      data: { status: 'RUNNING', sendingWindowOverrideUntil: nextOpening },
    });
    expect(queueAdd).toHaveBeenCalledWith('dispatch-campaign', { campaignId: 'campaign-1' }, expect.any(Object));
  });

  it('pausa sem consultar o horário de envio', async () => {
    const { service, campaignUpdate } = setup({ ...draftCampaign, status: 'RUNNING' });

    await service.setStatus(auth, 'campaign-1', 'pause');

    expect(campaignUpdate).toHaveBeenCalledWith({ where: { id: 'campaign-1' }, data: { status: 'PAUSED', sendingWindowOverrideUntil: undefined } });
  });

  it('informa o horário configurado e se a janela está aberta', async () => {
    const { service } = setup();

    await expect(service.sendingWindowSettings(auth)).resolves.toEqual({
      start: '08:00',
      end: '18:00',
      days: [1, 2, 3, 4, 5],
      timeZone: 'America/Sao_Paulo',
      open: false,
      nextOpenAt: nextOpening.toISOString(),
    });
  });

  it('salva o horário de envio somente para administradores e com valores válidos', async () => {
    const { service, organizationUpdate, auditCreate } = setup();

    await expect(service.updateSendingWindowSettings({ ...auth, roleKey: 'sdr' }, { start: '08:00', end: '18:00', days: [1] }))
      .rejects.toThrow(/restrito a administradores/);
    await expect(service.updateSendingWindowSettings(auth, { start: '18:00', end: '08:00', days: [1] }))
      .rejects.toThrow(/término deve ser posterior/);
    await expect(service.updateSendingWindowSettings(auth, { start: '08:00', end: '18:00', days: [] }))
      .rejects.toThrow(/ao menos um dia/);
    expect(organizationUpdate).not.toHaveBeenCalled();

    await service.updateSendingWindowSettings(auth, { start: '09:00', end: '17:30', days: [5, 1, 3] });

    expect(organizationUpdate).toHaveBeenCalledWith({
      where: { id: 'organization-1' },
      data: { campaignSendingWindowStart: '09:00', campaignSendingWindowEnd: '17:30', campaignSendingDays: [1, 3, 5] },
    });
    expect(auditCreate).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ action: 'organization.campaign_sending_window_updated' }),
    }));
  });
});
