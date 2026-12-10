import { BadRequestException, ConflictException, ForbiddenException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import { Queue } from 'bullmq';
import { randomUUID } from 'node:crypto';
import { Prisma } from '@prisma/client';
import {
  campaignCadenceSchema,
  campaignSendingWindowSchema,
  campaignSendingWindowState,
  contactTemplateVariables,
  effectiveCampaignSendingWindow,
  normalizePhoneKey,
  renderTemplateVariables,
  storedCampaignSendingWindow,
  type CampaignSendingWindow,
} from '@prospecta/contracts';
import type { AuthContext } from '../auth/types.js';
import { authTeamIds, permissionScope, scopedWhere } from '../auth/data-scope.js';
import { EvolutionService } from '../integrations/evolution.service.js';
import { campaignEmailConfigurationStatus } from '../email/campaign-email-config.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { CAMPAIGN_QUEUE } from '../queue/queue.module.js';
import { parseCampaignCsv, type CampaignCsvRow } from './campaign-csv.js';

const RECIPIENT_INSERT_BATCH_SIZE = 1_000;
const SENT_RECIPIENT_STATUSES = new Set(['SENT', 'DELIVERED', 'READ', 'REPLIED']);
const INVALID_WHATSAPP_REASON = 'Número não possui WhatsApp';
export const OUTSIDE_SENDING_WINDOW_CODE = 'CAMPAIGN_OUTSIDE_SENDING_WINDOW';

type CampaignWindowFields = {
  sendingWindowStart: string;
  sendingWindowEnd: string;
  sendingDays: Prisma.JsonValue;
};
type OrganizationSendingWindow = { window: CampaignSendingWindow; timeZone: string };

type CampaignStatusCount = {
  campaignId: string;
  status: string;
  _count: { _all: number };
};

export type CampaignProgress = {
  audience: number;
  sent: number;
  replied: number;
  remaining: number;
  failed: number;
  skipped: number;
};

export function campaignProgressFromStatusCounts(campaignId: string, rows: CampaignStatusCount[]): CampaignProgress {
  const counts = new Map(
    rows
      .filter((row) => row.campaignId === campaignId)
      .map((row) => [row.status, row._count._all]),
  );
  const count = (status: string) => counts.get(status) || 0;
  return {
    audience: [...counts.values()].reduce((total, current) => total + current, 0),
    sent: [...SENT_RECIPIENT_STATUSES].reduce((total, status) => total + count(status), 0),
    replied: count('REPLIED'),
    remaining: count('PENDING') + count('QUEUED'),
    failed: count('FAILED'),
    skipped: count('SKIPPED') + count('OPTED_OUT'),
  };
}

function jsonRecord(value: Prisma.JsonValue): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
}

type CampaignMessageTemplate = { type: string; content: string; mediaKey?: string | null };
type PreflightContact = {
  id: string;
  phone: string | null;
  email: string | null;
  campaignsBlocked: boolean;
  suppressions: Array<{ channel: string }>;
};
type PreflightRecipient = { recipientId?: string; contact: PreflightContact };
type PreflightResult = {
  recipientId?: string;
  contactId: string;
  phone?: string | null;
  status: 'PENDING' | 'SKIPPED';
  reason?: string;
};

function recipientMessageTemplates(value: Prisma.JsonValue, fallback: CampaignMessageTemplate[]) {
  const custom = Array.isArray(value)
    ? value
      .filter((message): message is Prisma.JsonObject => Boolean(message && typeof message === 'object' && !Array.isArray(message)))
      .map((message) => ({
        type: typeof message.type === 'string' ? message.type : 'text',
        content: typeof message.content === 'string' ? message.content : '',
        mediaKey: typeof message.mediaKey === 'string' ? message.mediaKey : null,
      }))
      .filter((message) => Boolean(message.content))
    : [];
  return custom.length ? custom : fallback;
}

export function renderCampaignContent(content: string, variables: Record<string, unknown>) {
  return renderTemplateVariables(content, variables);
}

export function campaignSendingSchedule(input: Pick<CreateCampaignInput, 'sendingWindowStart' | 'sendingWindowEnd' | 'sendingDays'>) {
  return {
    start: input.sendingWindowStart || '00:00',
    end: input.sendingWindowEnd || '23:59',
    days: input.sendingDays?.length ? input.sendingDays : [0, 1, 2, 3, 4, 5, 6],
  };
}

export function campaignSkipRemainingMessagesOnReply(value?: boolean) {
  return value !== false;
}

function csvCell(value: string) {
  return /[;"\r\n]/.test(value) ? `"${value.replaceAll('"', '""')}"` : value;
}

function primitiveText(value: unknown) {
  return typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean' ? String(value) : '';
}

function trimCharacter(value: string, character: string) {
  let start = 0;
  let end = value.length;
  while (start < end && value[start] === character) start += 1;
  while (end > start && value[end - 1] === character) end -= 1;
  return value.slice(start, end);
}

export function invalidWhatsappRecipientsCsv(
  recipients: Array<{ contact: { name: string; phone: string | null } }>,
) {
  const rows = recipients.map(({ contact }) => [
    csvCell(contact.name),
    csvCell(contact.phone || ''),
  ].join(';'));
  const body = rows.length ? `${rows.join('\r\n')}\r\n` : '';
  return `\uFEFFnome;número\r\n${body}`;
}

function campaignFilenamePart(value: string) {
  const normalized = value
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-');
  return trimCharacter(normalized, '-').slice(0, 80);
}

export type CreateCampaignInput = {
  name: string;
  channel?: 'whatsapp' | 'email';
  instanceId?: string;
  segmentId?: string;
  filters?: Record<string, unknown>;
  bubbles?: Array<{ type?: string; content: string; mediaKey?: string }>;
  emailSubject?: string;
  audience?: {
    source: 'contacts' | 'csv';
    contactIds?: string[];
    contactSearches?: string[];
    tagIds?: string[];
    excludedContactIds?: string[];
    csv?: string;
  };
  cadence?: Record<string, unknown>;
  sendingWindowStart?: string;
  sendingWindowEnd?: string;
  sendingDays?: number[];
  skipRemainingMessagesOnReply?: boolean;
  chatbotId?: string;
};

@Injectable()
export class CampaignsService {
  constructor(
    private readonly db: PrismaService,
    @Inject(CAMPAIGN_QUEUE) private readonly queue: Queue,
    private readonly evolution: EvolutionService,
  ) {}

  async list(auth: AuthContext) {
    const campaigns = await this.db.campaign.findMany({
      where: { organizationId: auth.organizationId, archivedAt: null, ...this.scope(auth) },
      include: {
        instance: { select: { id: true, name: true, status: true, phone: true } }, segment: true,
        chatbot: { select: { id: true, name: true, status: true, responseProvider: true } },
        bubbles: { orderBy: { position: 'asc' } },
        _count: { select: { recipients: true } },
      }, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], take: 100,
    });
    const statusCounts = campaigns.length
      ? await this.db.campaignRecipient.groupBy({
        by: ['campaignId', 'status'],
        where: { campaignId: { in: campaigns.map((campaign) => campaign.id) } },
        _count: { _all: true },
      })
      : [];
    const sendingWindow = campaigns.length ? await this.organizationSendingWindow(auth.organizationId) : null;
    const now = new Date();
    return campaigns.map((campaign) => ({
      ...this.withProgress(campaign, statusCounts),
      waitingForSendingWindowUntil: sendingWindow ? this.waitingForSendingWindowUntil(campaign, sendingWindow, now) : null,
    }));
  }

  async sendingWindowSettings(auth: AuthContext) {
    const { window, timeZone } = await this.organizationSendingWindow(auth.organizationId);
    const state = campaignSendingWindowState(window, new Date(), timeZone);
    return { ...window, timeZone, open: state.open, nextOpenAt: state.nextOpenAt?.toISOString() ?? null };
  }

  async updateSendingWindowSettings(auth: AuthContext, input: unknown) {
    if (auth.roleKey !== 'admin') throw new ForbiddenException('O horário de envio das campanhas é restrito a administradores');
    const parsed = campaignSendingWindowSchema.safeParse(input);
    if (!parsed.success) throw new BadRequestException(parsed.error.issues[0]?.message || 'Horário de envio inválido');
    const before = await this.organizationSendingWindow(auth.organizationId);
    await this.db.organization.update({
      where: { id: auth.organizationId },
      data: {
        campaignSendingWindowStart: parsed.data.start,
        campaignSendingWindowEnd: parsed.data.end,
        campaignSendingDays: parsed.data.days,
      },
    });
    await this.db.auditLog.create({
      data: {
        organizationId: auth.organizationId,
        userId: auth.userId,
        action: 'organization.campaign_sending_window_updated',
        entityType: 'Organization',
        entityId: auth.organizationId,
        before: before.window,
        after: parsed.data,
      },
    });
    return this.sendingWindowSettings(auth);
  }

  async get(auth: AuthContext, id: string) {
    const campaign = await this.db.campaign.findFirst({
      where: { id, organizationId: auth.organizationId, archivedAt: null, ...this.scope(auth) },
      include: {
        instance: { include: { warmupProfile: true } }, segment: true,
        chatbot: { select: { id: true, name: true, status: true, responseProvider: true } },
        bubbles: { orderBy: { position: 'asc' } },
        recipients: {
          include: {
            contact: {
              include: {
                companies: {
                  where: { isPrimary: true },
                  include: { company: { select: { name: true } } },
                  take: 1,
                },
              },
            },
          },
          orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
          take: 500,
        },
        _count: { select: { recipients: true } },
      },
    });
    if (!campaign) throw new NotFoundException('Campanha não encontrada');
    const statusCounts = await this.db.campaignRecipient.groupBy({
      by: ['campaignId', 'status'],
      where: { campaignId: id },
      _count: { _all: true },
    });
    const fallbackMessages = campaign.bubbles.map((bubble) => ({
      type: bubble.type,
      content: bubble.content,
      mediaKey: bubble.mediaKey,
    }));
    const recipients = campaign.recipients.map((recipient) => {
      const companyName = recipient.contact.companies[0]?.company.name || '';
      const variables = {
        ...recipient.contact,
        ...contactTemplateVariables(recipient.contact),
        empresa: companyName,
      };
      return {
        ...recipient,
        renderedMessages: recipientMessageTemplates(recipient.messages, fallbackMessages).map((message) => ({
          ...message,
          content: renderCampaignContent(message.content, variables),
        })),
      };
    });
    return {
      ...this.withProgress(campaign, statusCounts),
      recipients,
      recipientsTruncated: campaign._count.recipients > recipients.length,
    };
  }

  async invalidWhatsappNumbersCsv(auth: AuthContext, id: string) {
    const campaign = await this.db.campaign.findFirst({
      where: { id, organizationId: auth.organizationId, archivedAt: null, ...this.scope(auth) },
      select: { id: true, name: true },
    });
    if (!campaign) throw new NotFoundException('Campanha não encontrada');

    const recipients = await this.db.campaignRecipient.findMany({
      where: {
        campaignId: campaign.id,
        status: 'SKIPPED',
        exclusionReason: INVALID_WHATSAPP_REASON,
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

    const slug = campaignFilenamePart(campaign.name) || campaign.id;
    return {
      filename: `numeros-invalidos-${slug}.csv`,
      content: invalidWhatsappRecipientsCsv(recipients),
      count: recipients.length,
    };
  }

  /** Todos os chatbots do número; só os ativos (publicados) podem ser escolhidos na campanha. */
  async availableChatbots(auth: AuthContext, instanceId?: string) {
    return this.db.chatbot.findMany({
      where: {
        organizationId: auth.organizationId,
        status: { not: 'ARCHIVED' },
        ...(instanceId ? { instanceId } : {}),
      },
      select: {
        id: true,
        name: true,
        status: true,
        responseProvider: true,
        publishedVersion: true,
        isInstanceDefault: true,
        instance: { select: { id: true, name: true, status: true } },
      },
      orderBy: [{ name: 'asc' }, { id: 'asc' }],
    });
  }

  async archive(auth: AuthContext, id: string) {
    const campaign = await this.db.campaign.findFirst({
      where: {
        id,
        organizationId: auth.organizationId,
        archivedAt: null,
        ...this.scope(auth),
      },
      select: { id: true, name: true, channel: true, status: true },
    });
    if (!campaign) throw new NotFoundException('Campanha não encontrada');

    const archivedAt = new Date();
    const activeStatuses = ['DRAFT', 'SCHEDULED', 'RUNNING', 'PAUSED'];
    await this.db.$transaction([
      this.db.campaign.update({
        where: { id },
        data: {
          archivedAt,
          ...(activeStatuses.includes(campaign.status) ? { status: 'CANCELLED' } : {}),
        },
      }),
      this.db.campaignRecipient.updateMany({
        where: { campaignId: id, status: { in: ['PENDING', 'QUEUED'] } },
        data: { status: 'SKIPPED', exclusionReason: 'Campanha excluída' },
      }),
    ]);
    await this.audit(auth, 'campaign.archived', id, {
      name: campaign.name,
      channel: campaign.channel,
      previousStatus: campaign.status,
      archivedAt,
    });
    return { id, archivedAt };
  }

  async create(auth: AuthContext, input: CreateCampaignInput) {
    const userId = auth.userId;
    if (!userId) throw new BadRequestException('Campanha exige usuário');
    const cadence = campaignCadenceSchema.parse(input.cadence || {});
    const { channel, bubbles } = this.validateCampaignInput(input);
    await this.validateCampaignResources(auth, input, channel, bubbles);

    const audience = await this.prepareAudience(auth, input);
    const sendingSchedule = campaignSendingSchedule(input);
    const campaign = await this.db.$transaction(async (tx) => {
      if (audience.newContacts.length) await tx.contact.createMany({ data: audience.newContacts });

      const created = await tx.campaign.create({ data: {
        organizationId: auth.organizationId, createdById: userId, name: input.name.trim(),
        channel, instanceId: input.instanceId, segmentId: input.segmentId, chatbotId: input.chatbotId,
        emailSubject: channel === 'EMAIL' ? input.emailSubject!.trim() : undefined,
        bubbleDelayMinSeconds: cadence.bubbleDelayMinSeconds, bubbleDelayMaxSeconds: cadence.bubbleDelayMaxSeconds,
        contactDelayMinSeconds: cadence.contactDelayMinSeconds, contactDelayMaxSeconds: cadence.contactDelayMaxSeconds,
        batchSize: cadence.batchSize, batchPauseMinSeconds: cadence.batchPauseMinSeconds, batchPauseMaxSeconds: cadence.batchPauseMaxSeconds,
        sendingWindowStart: sendingSchedule.start, sendingWindowEnd: sendingSchedule.end,
        sendingDays: sendingSchedule.days as Prisma.InputJsonValue,
        skipRemainingMessagesOnReply: campaignSkipRemainingMessagesOnReply(input.skipRemainingMessagesOnReply),
        stats: {
          filters: input.filters || {},
          audienceSource: input.audience?.source || 'filters',
          ...(input.audience?.contactSearches?.length
            ? { audienceSearches: input.audience.contactSearches }
            : {}),
          audience: audience.recipients.length,
          ...(audience.csvPreview ? { csvInvalidRows: audience.csvPreview.invalid } : {}),
        } as Prisma.InputJsonValue,
        bubbles: { create: bubbles.map((bubble, position) => ({ position, type: bubble.type || 'text', content: bubble.content, mediaKey: bubble.mediaKey })) },
      }, include: { bubbles: true } });

      for (let index = 0; index < audience.recipients.length; index += RECIPIENT_INSERT_BATCH_SIZE) {
        const batch = audience.recipients.slice(index, index + RECIPIENT_INSERT_BATCH_SIZE);
        await tx.campaignRecipient.createMany({
          data: batch.map((recipient) => ({
            campaignId: created.id,
            contactId: recipient.contactId,
            messages: recipient.messages as Prisma.InputJsonValue,
          })),
        });
      }
      return created;
    }, { timeout: 60_000 });
    await this.audit(auth, 'campaign.created', campaign.id, { name: campaign.name, channel });
    return campaign;
  }

  async previewCsv(auth: AuthContext, instanceId: string, csv: string) {
    try {
      const parsed = parseCampaignCsv(csv);
      const instance = await this.db.whatsappInstance.findFirst({
        where: { id: instanceId, organizationId: auth.organizationId, archivedAt: null, status: 'CONNECTED' },
        select: { instanceKey: true },
      });
      if (!instance) throw new BadRequestException('Selecione um número de WhatsApp conectado');
      const checked = await this.evolution.checkWhatsappNumbers(instance.instanceKey, parsed.rows.map((row) => row.phone));
      const existsByPhone = new Map(checked.map((item) => [item.number, item.exists]));
      const rows = parsed.rows.map((row) => ({
        ...row,
        hasWhatsapp: existsByPhone.get(row.phone.replace(/\D/g, '')) === true,
      }));
      const whatsappErrors = rows
        .filter((row) => !row.hasWhatsapp)
        .map((row) => ({ row: row.row, error: 'Número não possui WhatsApp' }));
      return {
        ...parsed,
        rows,
        valid: rows.filter((row) => row.hasWhatsapp).length,
        invalid: parsed.errors.length + whatsappErrors.length,
        errors: [...parsed.errors, ...whatsappErrors],
      };
    } catch (error) {
      if (error instanceof BadRequestException) throw error;
      throw new BadRequestException(error instanceof Error ? error.message : 'CSV inválido');
    }
  }

  async preflight(auth: AuthContext, id: string) {
    const campaign = await this.getForAction(auth, id);
    if (!['DRAFT', 'PAUSED'].includes(campaign.status)) throw new BadRequestException('Campanha não pode ser revalidada neste estado');
    const filters = ((campaign.stats as Record<string, unknown>)?.filters || {}) as Record<string, unknown>;
    const existingRecipientCount = await this.db.campaignRecipient.count({ where: { campaignId: id } });
    const recipients = await this.preflightRecipients(auth, id, campaign.segmentId, filters, existingRecipientCount);
    const results = this.preflightResults(campaign.channel, recipients);
    await this.verifyWhatsappRecipients(campaign.channel, campaign.instance, results);

    const eligible = results.filter((result) => result.status === 'PENDING').length;
    const skipped = results.length - eligible;
    const reasons = this.preflightReasonCounts(results);
    const verifiedAt = new Date();
    await this.persistPreflight({
      campaignId: id,
      channel: campaign.channel,
      previousStats: campaign.stats,
      filters,
      existingRecipientCount,
      recipientsCount: recipients.length,
      results,
      eligible,
      skipped,
      reasons,
      verifiedAt,
    });
    return { audience: existingRecipientCount || recipients.length, eligible, skipped, reasons };
  }

  async schedule(auth: AuthContext, id: string, scheduledAt?: string, options: { confirmOutsideWindow?: boolean } = {}) {
    const campaign = await this.getForAction(auth, id);
    if (campaign.channel === 'EMAIL') {
      const provider = campaignEmailConfigurationStatus();
      if (!provider.configured) {
        throw new BadRequestException(`SMTP de campanhas não configurado. Preencha: ${provider.missing.join(', ')}`);
      }
    }
    if (!['DRAFT', 'PAUSED'].includes(campaign.status)) throw new BadRequestException('Estado inválido para iniciar campanha');
    const date = scheduledAt ? new Date(scheduledAt) : new Date();
    if (scheduledAt && !Number.isFinite(date.getTime())) {
      throw new BadRequestException('Informe uma data e hora válidas para o agendamento');
    }
    if (scheduledAt && date.getTime() <= Date.now()) {
      throw new BadRequestException('A data e hora do agendamento devem estar no futuro');
    }
    const validation = await this.preflight(auth, id);
    const eligible = validation.eligible;
    if (!eligible) throw new BadRequestException(
      campaign.channel === 'EMAIL'
        ? 'Nenhum contato válido com e-mail foi encontrado para iniciar a campanha'
        : 'Nenhum contato válido com WhatsApp foi encontrado para iniciar a campanha',
    );
    const status = date > new Date(Date.now() + 30_000) ? 'SCHEDULED' : 'RUNNING';
    const sendingWindowOverrideUntil = status === 'RUNNING'
      ? await this.sendingWindowOverride(auth.organizationId, campaign, options.confirmOutsideWindow === true)
      : null;
    await this.db.campaign.update({
      where: { id },
      data: { status, scheduledAt: date, startedAt: status === 'RUNNING' ? new Date() : undefined, sendingWindowOverrideUntil },
    });
    await this.enqueueDispatch(id, date);
    await this.audit(auth, 'campaign.scheduled', id, { scheduledAt: date, eligible, sendingWindowOverrideUntil });
    return this.get(auth, id);
  }

  async reschedule(auth: AuthContext, id: string, scheduledAt: string) {
    const campaign = await this.getForAction(auth, id);
    if (campaign.status !== 'SCHEDULED') throw new BadRequestException('Somente campanhas agendadas podem ter o horário alterado');
    const date = this.parseFutureSchedule(scheduledAt);
    await this.removeScheduledDispatch(campaign.id, campaign.scheduledAt);
    await this.db.campaign.update({ where: { id }, data: { scheduledAt: date } });
    await this.enqueueDispatch(id, date);
    await this.audit(auth, 'campaign.rescheduled', id, { previousScheduledAt: campaign.scheduledAt, scheduledAt: date });
    return this.get(auth, id);
  }

  async cancelSchedule(auth: AuthContext, id: string) {
    const campaign = await this.getForAction(auth, id);
    if (campaign.status !== 'SCHEDULED') throw new BadRequestException('Somente campanhas agendadas podem ter o início cancelado');
    await this.removeScheduledDispatch(campaign.id, campaign.scheduledAt);
    await this.db.campaign.update({ where: { id }, data: { status: 'DRAFT', scheduledAt: null } });
    await this.audit(auth, 'campaign.schedule_cancelled', id, { scheduledAt: campaign.scheduledAt });
    return this.get(auth, id);
  }

  async setStatus(auth: AuthContext, id: string, action: 'pause' | 'resume' | 'cancel', options: { confirmOutsideWindow?: boolean } = {}) {
    const campaign = await this.getForAction(auth, id);
    const map = { pause: 'PAUSED', resume: 'RUNNING', cancel: 'CANCELLED' } as const;
    if (action === 'resume' && campaign.channel === 'EMAIL' && !campaignEmailConfigurationStatus().configured) {
      throw new BadRequestException('SMTP de campanhas não configurado');
    }
    const sendingWindowOverrideUntil = action === 'resume'
      ? await this.sendingWindowOverride(auth.organizationId, campaign, options.confirmOutsideWindow === true)
      : undefined;
    const updated = await this.db.campaign.update({ where: { id }, data: { status: map[action], sendingWindowOverrideUntil } });
    if (action === 'resume') await this.queue.add('dispatch-campaign', { campaignId: id }, { jobId: `campaign-${id}-resume-${Date.now()}`, removeOnComplete: 1000 });
    if (action === 'cancel') await this.db.campaignRecipient.updateMany({ where: { campaignId: id, status: { in: ['PENDING', 'QUEUED'] } }, data: { status: 'SKIPPED', exclusionReason: 'Campanha cancelada' } });
    await this.audit(auth, `campaign.${action}`, id, { previousStatus: campaign.status, ...(sendingWindowOverrideUntil ? { sendingWindowOverrideUntil } : {}) });
    return updated;
  }

  private async preflightRecipients(
    auth: AuthContext,
    campaignId: string,
    segmentId: string | null,
    filters: Record<string, unknown>,
    existingRecipientCount: number,
  ): Promise<PreflightRecipient[]> {
    if (existingRecipientCount) {
      const stored = await this.db.campaignRecipient.findMany({
        where: { campaignId, status: { in: ['PENDING', 'SKIPPED'] } },
        select: {
          id: true,
          contact: {
            select: {
              id: true,
              phone: true,
              email: true,
              campaignsBlocked: true,
              suppressions: { select: { channel: true } },
            },
          },
        },
        orderBy: { createdAt: 'asc' },
      });
      return stored.map((recipient) => ({ recipientId: recipient.id, contact: recipient.contact }));
    }
    const contacts = await this.resolveAudience(auth.organizationId, segmentId, filters);
    return contacts.map((contact) => ({ contact }));
  }

  private recipientExclusionReason(channel: string, contact: PreflightContact, seen: Set<string>) {
    if (contact.campaignsBlocked) return 'Campanhas bloqueadas para este contato';
    if (channel === 'WHATSAPP') {
      if (!contact.phone) return 'Telefone ausente';
      const duplicate = seen.has(contact.phone);
      seen.add(contact.phone);
      if (contact.suppressions.some((item) => item.channel === 'WHATSAPP')) return 'Contato bloqueado ou descadastrado';
      return duplicate ? 'Telefone duplicado' : undefined;
    }
    if (!contact.email) return 'E-mail ausente';
    if (contact.suppressions.some((item) => item.channel === 'EMAIL')) return 'Contato descadastrado do e-mail';
    const emailKey = contact.email.toLowerCase();
    const duplicate = seen.has(emailKey);
    seen.add(emailKey);
    return duplicate ? 'E-mail duplicado' : undefined;
  }

  private preflightResults(channel: string, recipients: PreflightRecipient[]) {
    const seen = new Set<string>();
    return recipients.map(({ recipientId, contact }): PreflightResult => {
      const reason = this.recipientExclusionReason(channel, contact, seen);
      return {
        recipientId,
        contactId: contact.id,
        phone: contact.phone,
        status: reason ? 'SKIPPED' : 'PENDING',
        reason,
      };
    });
  }

  private async verifyWhatsappRecipients(
    channel: string,
    instance: { status: string; instanceKey: string } | null,
    results: PreflightResult[],
  ) {
    const candidates = results.filter((result) => result.status === 'PENDING' && result.phone);
    if (channel !== 'WHATSAPP' || !candidates.length) return;
    if (instance?.status !== 'CONNECTED') throw new BadRequestException('O número de envio não está conectado');
    const checked = await this.evolution.checkWhatsappNumbers(instance.instanceKey, candidates.map((result) => result.phone!));
    const existsByPhone = new Map(checked.map((result) => [result.number, result.exists]));
    for (const result of candidates) {
      if (existsByPhone.get(result.phone!.replace(/\D/g, '')) === true) continue;
      result.status = 'SKIPPED';
      result.reason = 'Número não possui WhatsApp';
    }
  }

  private preflightReasonCounts(results: PreflightResult[]) {
    const reasons: Record<string, number> = {};
    for (const result of results) {
      if (result.reason) reasons[result.reason] = (reasons[result.reason] || 0) + 1;
    }
    return reasons;
  }

  private async persistPreflight(input: {
    campaignId: string;
    channel: string;
    previousStats: Prisma.JsonValue;
    filters: Record<string, unknown>;
    existingRecipientCount: number;
    recipientsCount: number;
    results: PreflightResult[];
    eligible: number;
    skipped: number;
    reasons: Record<string, number>;
    verifiedAt: Date;
  }) {
    await this.db.$transaction(async (tx) => {
      if (!input.existingRecipientCount) {
        for (let index = 0; index < input.results.length; index += RECIPIENT_INSERT_BATCH_SIZE) {
          const batch = input.results.slice(index, index + RECIPIENT_INSERT_BATCH_SIZE);
          await tx.campaignRecipient.createMany({ data: batch.map((result) => ({
            campaignId: input.campaignId,
            contactId: result.contactId,
            status: result.status,
            exclusionReason: result.reason,
            whatsappVerifiedAt: input.channel === 'WHATSAPP' && result.status === 'PENDING' ? input.verifiedAt : undefined,
          })) });
        }
      } else {
        await this.updateStoredPreflightRecipients(tx, input);
      }
      await tx.campaign.update({ where: { id: input.campaignId }, data: { stats: {
        ...(input.previousStats as Record<string, unknown>),
        filters: input.filters,
        audience: input.existingRecipientCount || input.recipientsCount,
        eligible: input.eligible,
        skipped: input.skipped,
        reasons: input.reasons,
        preflightAt: input.verifiedAt.toISOString(),
      } as Prisma.InputJsonValue } });
    }, { timeout: 60_000 });
  }

  private async updateStoredPreflightRecipients(
    tx: Prisma.TransactionClient,
    input: {
      channel: string;
      results: PreflightResult[];
      verifiedAt: Date;
    },
  ) {
    const eligibleIds = input.results.filter((result) => result.status === 'PENDING').map((result) => result.recipientId!);
    if (eligibleIds.length) await tx.campaignRecipient.updateMany({
      where: { id: { in: eligibleIds } },
      data: { status: 'PENDING', exclusionReason: null, whatsappVerifiedAt: input.channel === 'WHATSAPP' ? input.verifiedAt : null },
    });
    const skippedByReason = new Map<string, string[]>();
    for (const result of input.results.filter((item) => item.status === 'SKIPPED')) {
      const reason = result.reason || 'Destinatário inválido';
      skippedByReason.set(reason, [...(skippedByReason.get(reason) || []), result.recipientId!]);
    }
    for (const [reason, recipientIds] of skippedByReason) {
      await tx.campaignRecipient.updateMany({
        where: { id: { in: recipientIds } },
        data: { status: 'SKIPPED', exclusionReason: reason, whatsappVerifiedAt: null },
      });
    }
  }

  private async prepareAudience(auth: AuthContext, input: CreateCampaignInput) {
    const empty = {
      recipients: [] as Array<{ contactId: string; messages: Array<{ type: string; content: string }> }>,
      newContacts: [] as Prisma.ContactCreateManyInput[],
      csvPreview: undefined as ReturnType<typeof parseCampaignCsv> | undefined,
    };
    if (!input.audience) return empty;
    if (input.audience.source === 'contacts') return this.prepareContactAudience(auth, input, empty);

    let csvPreview: ReturnType<typeof parseCampaignCsv>;
    try {
      csvPreview = parseCampaignCsv(input.audience.csv || '');
    } catch (error) {
      throw new BadRequestException(error instanceof Error ? error.message : 'CSV inválido');
    }
    if (!csvPreview.rows.length) throw new BadRequestException('O CSV não possui nenhuma linha válida');

    const phoneKeys = csvPreview.rows.map((row) => normalizePhoneKey(row.phone)!);
    const scope = permissionScope(auth, 'contacts');
    const allExisting = await this.db.contact.findMany({
      where: { organizationId: auth.organizationId, archivedAt: null, phoneKey: { in: phoneKeys } },
      select: { id: true, phoneKey: true, ownerId: true, teamId: true },
    });
    const accessibleExisting = allExisting.filter((contact) =>
      scope === 'ALL'
      || (scope === 'TEAM' && Boolean(contact.teamId) && authTeamIds(auth).includes(contact.teamId!))
      || (scope === 'OWN' && Boolean(auth.userId) && contact.ownerId === auth.userId));
    const accessibleIds = new Set(accessibleExisting.map((contact) => contact.id));
    const inaccessible = allExisting.filter((contact) => !accessibleIds.has(contact.id));
    if (inaccessible.length) {
      throw new BadRequestException(`${inaccessible.length} contato(s) do CSV pertencem a outra carteira ou equipe`);
    }

    const existingByPhone = new Map(accessibleExisting.map((contact) => [contact.phoneKey, contact]));
    const rowByContactId = new Map<string, CampaignCsvRow>();
    const defaultTeamId = await this.defaultTeamId(auth.organizationId);
    for (const row of csvPreview.rows) {
      const phoneKey = normalizePhoneKey(row.phone)!;
      const existing = existingByPhone.get(phoneKey);
      const contactId = existing?.id || randomUUID();
      rowByContactId.set(contactId, row);
      if (!existing) {
        empty.newContacts.push({
          id: contactId,
          organizationId: auth.organizationId,
          ownerId: auth.userId,
          teamId: defaultTeamId,
          name: row.name,
          phone: row.phone,
          phoneKey,
          email: row.email,
          source: 'Campanha via CSV',
        });
      }
    }

    return {
      ...empty,
      csvPreview,
      recipients: [...rowByContactId.entries()].map(([contactId, row]) => ({
        contactId,
        messages: row.messages.map((content) => ({ type: 'text', content })),
      })),
    };
  }

  private async prepareContactAudience(
    auth: AuthContext,
    input: CreateCampaignInput,
    empty: {
      recipients: Array<{ contactId: string; messages: Array<{ type: string; content: string }> }>;
      newContacts: Prisma.ContactCreateManyInput[];
      csvPreview: ReturnType<typeof parseCampaignCsv> | undefined;
    },
  ) {
    const audience = input.audience!;
    const contactIds = [...new Set(audience.contactIds || [])];
    const contactSearches = [...new Set(
      (audience.contactSearches || [])
        .filter((search): search is string => typeof search === 'string')
        .map((search) => search.trim())
        .slice(0, 20),
    )];
    const tagIds = [...new Set(
      (audience.tagIds || [])
        .filter((tagId): tagId is string => typeof tagId === 'string')
        .map((tagId) => tagId.trim())
        .filter(Boolean)
        .slice(0, 50),
    )];
    const excludedContactIds = [...new Set(audience.excludedContactIds || [])];
    const explicitlySelected = contactIds.length
      ? await this.db.contact.findMany({
        where: { id: { in: contactIds }, organizationId: auth.organizationId, archivedAt: null, ...scopedWhere(auth, 'contacts') },
        select: { id: true },
      })
      : [];
    if (explicitlySelected.length !== contactIds.length) {
      throw new BadRequestException('Um ou mais contatos selecionados não estão disponíveis');
    }
    const tagCondition: Prisma.ContactWhereInput | undefined = tagIds.length
      ? { tags: { some: { tagId: { in: tagIds } } } }
      : undefined;
    const selectsAllContacts = contactSearches.includes('');
    const selectionConditions: Prisma.ContactWhereInput[] = [
      ...(contactIds.length ? [{ id: { in: contactIds } }] : []),
      ...contactSearches.filter(Boolean).map((search): Prisma.ContactWhereInput => {
        const searchCondition: Prisma.ContactWhereInput = { OR: [
          { name: { contains: search, mode: 'insensitive' } },
          { email: { contains: search, mode: 'insensitive' } },
          { phone: { contains: search } },
        ] };
        return tagCondition ? { AND: [tagCondition, searchCondition] } : searchCondition;
      }),
      ...(contactSearches.includes('') && tagCondition ? [tagCondition] : []),
      ...(!contactSearches.length && tagCondition ? [tagCondition] : []),
    ];
    const contacts = await this.db.contact.findMany({
      where: {
        organizationId: auth.organizationId,
        archivedAt: null,
        ...scopedWhere(auth, 'contacts'),
        ...(excludedContactIds.length ? { id: { notIn: excludedContactIds } } : {}),
        ...((input.channel || 'whatsapp').toUpperCase() === 'EMAIL' ? { email: { not: null } } : {}),
        ...(!selectsAllContacts && selectionConditions.length ? { OR: selectionConditions } : {}),
        ...(selectsAllContacts && tagCondition ? { OR: selectionConditions } : {}),
      },
      select: { id: true },
    });
    if (!contacts.length) throw new BadRequestException('A seleção não possui contatos disponíveis');
    return { ...empty, recipients: contacts.map(({ id: contactId }) => ({ contactId, messages: [] })) };
  }

  private validateCampaignInput(input: CreateCampaignInput) {
    if (!input.name?.trim()) throw new BadRequestException('O título da campanha é obrigatório');
    const channel = (input.channel || 'whatsapp').toUpperCase() as 'WHATSAPP' | 'EMAIL';
    if (channel === 'WHATSAPP' && !input.instanceId) throw new BadRequestException('Selecione um número de WhatsApp');
    if (channel === 'EMAIL' && !input.emailSubject?.trim()) throw new BadRequestException('Informe o assunto do e-mail');
    const bubbles = (input.bubbles || [])
      .map((bubble) => ({ ...bubble, content: bubble.content?.trim() }))
      .filter((bubble) => Boolean(bubble.content));
    if (input.audience?.source !== 'csv' && !bubbles.length) throw new BadRequestException('Informe ao menos uma mensagem');
    if (input.audience?.source === 'contacts' && !input.audience.contactIds?.length && !input.audience.contactSearches?.length && !input.audience.tagIds?.length) {
      throw new BadRequestException('Selecione ao menos um contato');
    }
    if (input.audience?.source === 'csv' && !input.audience.csv) throw new BadRequestException('Selecione um arquivo CSV');
    return { channel, bubbles };
  }

  private async validateCampaignResources(
    auth: AuthContext,
    input: CreateCampaignInput,
    channel: 'WHATSAPP' | 'EMAIL',
    bubbles: Array<{ type?: string; content: string; mediaKey?: string }>,
  ) {
    if (channel === 'WHATSAPP') {
      const instance = await this.db.whatsappInstance.findFirst({
        where: { id: input.instanceId, organizationId: auth.organizationId, archivedAt: null, status: 'CONNECTED' },
        select: { id: true },
      });
      if (!instance) throw new BadRequestException('Selecione um número de WhatsApp conectado');
      if (input.chatbotId) {
        const chatbot = await this.db.chatbot.findFirst({
          where: {
            id: input.chatbotId,
            organizationId: auth.organizationId,
            instanceId: input.instanceId,
            status: 'PUBLISHED',
            publishedVersion: { not: null },
          },
          select: { id: true },
        });
        if (!chatbot) throw new BadRequestException('Selecione um chatbot publicado nesta conexão');
      }
    } else if (input.chatbotId) {
      throw new BadRequestException('O chatbot de resposta só pode ser usado em campanhas de WhatsApp');
    }
    const mediaKeys = bubbles.map((bubble) => bubble.mediaKey).filter((key): key is string => Boolean(key));
    if (!mediaKeys.length) return;
    const media = await this.db.mediaAsset.findMany({ where: { key: { in: mediaKeys } }, select: { key: true } });
    if (media.length !== new Set(mediaKeys).size || media.some((item) => !item.key.startsWith(`${auth.organizationId}/`))) {
      throw new BadRequestException('Uma ou mais mídias são inválidas');
    }
  }

  private async resolveAudience(organizationId: string, segmentId: string | null, filters: Record<string, unknown>) {
    const staticMemberIds = segmentId ? await this.db.segmentMember.findMany({ where: { segmentId }, select: { contactId: true } }) : [];
    return this.db.contact.findMany({
      where: {
        organizationId, archivedAt: null,
        ...(staticMemberIds.length ? { id: { in: staticMemberIds.map((item) => item.contactId) } } : {}),
        ...(filters.teamId ? { teamId: primitiveText(filters.teamId) } : {}),
        ...(filters.ownerId ? { ownerId: primitiveText(filters.ownerId) } : {}),
        ...(filters.tagId ? { tags: { some: { tagId: primitiveText(filters.tagId) } } } : {}),
      },
      select: {
        id: true,
        phone: true,
        email: true,
        consentStatus: true,
        campaignsBlocked: true,
        suppressions: { select: { channel: true } },
      },
      take: 50_000,
    });
  }

  private async getForAction(auth: AuthContext, id: string) {
    const campaign = await this.db.campaign.findFirst({
      where: { id, organizationId: auth.organizationId, archivedAt: null, ...this.scope(auth) },
      select: {
        id: true,
        channel: true,
        status: true,
        segmentId: true,
        stats: true,
        scheduledAt: true,
        sendingWindowStart: true,
        sendingWindowEnd: true,
        sendingDays: true,
        instance: { select: { instanceKey: true, status: true } },
      },
    });
    if (!campaign) throw new NotFoundException('Campanha não encontrada');
    return campaign;
  }

  private parseFutureSchedule(scheduledAt: string) {
    const date = new Date(scheduledAt);
    if (!Number.isFinite(date.getTime())) throw new BadRequestException('Informe uma data e hora válidas para o agendamento');
    if (date.getTime() <= Date.now()) throw new BadRequestException('A data e hora do agendamento devem estar no futuro');
    return date;
  }

  private async enqueueDispatch(campaignId: string, scheduledAt: Date) {
    await this.queue.add(
      'dispatch-campaign',
      { campaignId, scheduledAt: scheduledAt.toISOString() },
      {
        jobId: `campaign-${campaignId}-${scheduledAt.getTime()}`,
        delay: Math.max(0, scheduledAt.getTime() - Date.now()),
        attempts: 5,
        backoff: { type: 'exponential', delay: 5000 },
        removeOnComplete: 1000,
      },
    );
  }

  private async removeScheduledDispatch(campaignId: string, scheduledAt: Date | null) {
    if (!scheduledAt) return;
    const job = await this.queue.getJob(`campaign-${campaignId}-${scheduledAt.getTime()}`);
    if (job) await job.remove();
  }

  private async organizationSendingWindow(organizationId: string): Promise<OrganizationSendingWindow> {
    const organization = await this.db.organization.findUniqueOrThrow({
      where: { id: organizationId },
      select: { timezone: true, campaignSendingWindowStart: true, campaignSendingWindowEnd: true, campaignSendingDays: true },
    });
    return {
      timeZone: organization.timezone,
      window: storedCampaignSendingWindow(
        organization.campaignSendingWindowStart,
        organization.campaignSendingWindowEnd,
        organization.campaignSendingDays,
      ),
    };
  }

  private campaignSendingWindow(organization: OrganizationSendingWindow, campaign: CampaignWindowFields) {
    return effectiveCampaignSendingWindow(
      organization.window,
      storedCampaignSendingWindow(campaign.sendingWindowStart, campaign.sendingWindowEnd, campaign.sendingDays),
    );
  }

  /**
   * Iniciar ou retomar fora da janela exige confirmação explícita. Confirmado, os envios
   * ignoram a janela até a próxima abertura e, daí em diante, seguem a regra normal.
   */
  private async sendingWindowOverride(organizationId: string, campaign: CampaignWindowFields, confirmed: boolean) {
    const organization = await this.organizationSendingWindow(organizationId);
    const state = campaignSendingWindowState(this.campaignSendingWindow(organization, campaign), new Date(), organization.timeZone);
    if (state.open) return null;
    if (!confirmed) {
      throw new ConflictException({
        statusCode: 409,
        error: 'Conflict',
        code: OUTSIDE_SENDING_WINDOW_CODE,
        message: 'A campanha está fora do horário de envio configurado. Confirme para enviar mesmo assim.',
        nextOpenAt: state.nextOpenAt?.toISOString() ?? null,
      });
    }
    return state.nextOpenAt;
  }

  private waitingForSendingWindowUntil(
    campaign: CampaignWindowFields & { status: string; sendingWindowOverrideUntil: Date | null },
    organization: OrganizationSendingWindow,
    now: Date,
  ) {
    if (campaign.status !== 'RUNNING') return null;
    if (campaign.sendingWindowOverrideUntil && campaign.sendingWindowOverrideUntil > now) return null;
    const state = campaignSendingWindowState(this.campaignSendingWindow(organization, campaign), now, organization.timeZone);
    return state.nextOpenAt?.toISOString() ?? null;
  }

  private audit(auth: AuthContext, action: string, entityId: string, after: object) {
    return this.db.auditLog.create({ data: { organizationId: auth.organizationId, userId: auth.userId, action, entityType: 'Campaign', entityId, after } });
  }

  private scope(auth: AuthContext) {
    const scope = permissionScope(auth, 'campaigns');
    if (scope === 'ALL') return {};
    if (scope === 'TEAM') {
      const teamIds = authTeamIds(auth);
      return teamIds.length ? { createdBy: { teamMemberships: { some: { teamId: { in: teamIds } } } } } : { id: '__none__' };
    }
    return auth.userId ? { createdById: auth.userId } : { id: '__none__' };
  }

  private withProgress<T extends { id: string; stats: Prisma.JsonValue }>(campaign: T, rows: CampaignStatusCount[]) {
    const progress = campaignProgressFromStatusCounts(campaign.id, rows);
    return {
      ...campaign,
      progress,
      stats: {
        ...jsonRecord(campaign.stats),
        audience: progress.audience,
        sent: progress.sent,
        replied: progress.replied,
        pending: progress.remaining,
        failed: progress.failed,
        skipped: progress.skipped,
      },
    };
  }

  private async defaultTeamId(organizationId: string) {
    const team = await this.db.team.findFirst({ where: { organizationId, isDefault: true }, select: { id: true } });
    if (!team) throw new BadRequestException('A equipe Geral não está configurada');
    return team.id;
  }
}
