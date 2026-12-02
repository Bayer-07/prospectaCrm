import { BadRequestException, ForbiddenException, Inject, Injectable, NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import { Prisma, type AiGenerationType, type AiSummaryScope, type ConversationAiGeneration } from '@prisma/client';
import type { Queue } from 'bullmq';
import { AI_GLOBAL_INSTRUCTIONS_MAX_LENGTH } from '@prospecta/contracts';
import { createHash, randomUUID } from 'node:crypto';
import type { AuthContext } from '../auth/types.js';
import { encryptSecret } from '../common/encryption.js';
import { conversationVisibilityWhere } from '../integrations/conversation-visibility.js';
import { MediaService } from '../media/media.service.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { AI_GENERATION_QUEUE, AI_KNOWLEDGE_QUEUE } from '../queue/queue.module.js';

const DEFAULT_FALLBACK = 'No momento não consegui continuar o atendimento automático. Vou encaminhar você para nossa equipe.';
const VALID_FIELDS = new Set(['name', 'email', 'jobTitle', 'company', 'qualificationNote']);
const OPENAI_MODELS = Object.freeze([
  { id: 'gpt-5.6-luna', name: 'GPT-5.6 Luna', description: 'Mais econômico para alto volume.' },
  { id: 'gpt-5.6-terra', name: 'GPT-5.6 Terra', description: 'Equilíbrio entre qualidade e custo.' },
  { id: 'gpt-5.6-sol', name: 'GPT-5.6 Sol', description: 'Maior qualidade para atendimentos complexos.' },
]);
const OPENAI_MODEL_IDS = new Set(OPENAI_MODELS.map((model) => model.id));

const MAX_FOLLOW_UP_SUGGESTIONS = 5;
const CONVERSATION_GENERATION_TYPES = new Set(['SUMMARY', 'REPLY_SUGGESTION', 'MESSAGE_IMPROVEMENT', 'FOLLOW_UP_SUGGESTION']);

export type GenerationRequest = {
  type: 'SUMMARY' | 'REPLY_SUGGESTION' | 'MESSAGE_IMPROVEMENT' | 'FOLLOW_UP_SUGGESTION';
  scope?: 'CURRENT_ATTENDANCE' | 'FULL_CONVERSATION';
  message?: string;
  messageCount?: number;
  instructions?: string;
  scheduledAt?: string;
};

function jsonObject(value: Prisma.JsonValue | null | undefined): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function hashKey(parts: Array<string | null | undefined>) {
  return createHash('sha256').update(parts.map((part) => part || '-').join(':')).digest('hex');
}

function hasPermission(auth: AuthContext, resource: string, action: string) {
  return auth.permissions.some((permission) =>
    (permission.resource === '*' || permission.resource === resource)
    && (permission.action === '*' || permission.action === action));
}

function contactUpdates(fields: string[], changes: Record<string, unknown>) {
  const data: Prisma.ContactUpdateInput = {};
  if (fields.includes('name') && typeof changes.name === 'string') data.name = changes.name.trim();
  if (fields.includes('email') && typeof changes.email === 'string') data.email = changes.email.trim().toLowerCase();
  if (fields.includes('jobTitle') && typeof changes.jobTitle === 'string') data.jobTitle = changes.jobTitle.trim();
  return data;
}

function generationPriority(type: AiGenerationType) {
  const priorities: Record<AiGenerationType, number> = { CHATBOT_REPLY: 1, REPLY_SUGGESTION: 2, MESSAGE_IMPROVEMENT: 2, FOLLOW_UP_SUGGESTION: 2, SUMMARY: 3, CONFIG_TEST: 4 };
  return priorities[type];
}

function configuredApiKeySource(settings: { openAiApiKeyEncrypted?: string | null } | null) {
  if (settings?.openAiApiKeyEncrypted) return 'organization' as const;
  if (process.env.OPENAI_API_KEY?.trim()) return 'environment' as const;
  return 'none' as const;
}

function assertProposalRequest(auth: AuthContext, input: { action: string; fields?: unknown }): asserts auth is AuthContext & { userId: string } {
  if (!auth.userId) throw new ForbiddenException('A operação exige um usuário');
  if (!['apply', 'dismiss'].includes(input.action)) throw new BadRequestException('Ação da proposta é inválida');
  if (input.fields !== undefined && !Array.isArray(input.fields)) throw new BadRequestException('Os campos da proposta são inválidos');
  if (!hasPermission(auth, 'contacts', 'write')) throw new ForbiddenException('Você não possui permissão para alterar contatos');
}

@Injectable()
export class AiService {
  constructor(
    private readonly db: PrismaService,
    @Inject(AI_GENERATION_QUEUE) private readonly queue: Queue,
    @Inject(AI_KNOWLEDGE_QUEUE) private readonly knowledgeQueue: Queue,
    private readonly media: MediaService,
  ) {}

  async getSettings(auth: AuthContext) {
    this.assertAdmin(auth);
    const settings = await this.db.organizationAiSettings.findUnique({ where: { organizationId: auth.organizationId } });
    const apiKeySource = configuredApiKeySource(settings);
    const runtime = await this.runtimeStatus(apiKeySource !== 'none');
    return {
      enabled: settings?.enabled ?? false,
      globalInstructions: settings?.globalInstructions ?? '',
      fallbackMessage: settings?.fallbackMessage ?? DEFAULT_FALLBACK,
      model: settings?.model || process.env.OPENAI_MODEL || 'gpt-5.6-luna',
      models: OPENAI_MODELS,
      apiKeyConfigured: apiKeySource !== 'none',
      apiKeySource,
      apiKeyLastFour: apiKeySource === 'organization' ? settings?.openAiApiKeyLastFour || null : null,
      runtime,
    };
  }

  async updateSettings(auth: AuthContext, input: {
    enabled?: boolean;
    globalInstructions?: string;
    fallbackMessage?: string;
    model?: string;
    apiKey?: string;
    removeApiKey?: boolean;
  }) {
    this.assertAdmin(auth);
    if (input.enabled !== undefined && typeof input.enabled !== 'boolean') throw new BadRequestException('O estado da IA deve ser verdadeiro ou falso');
    if (input.fallbackMessage !== undefined && typeof input.fallbackMessage !== 'string') throw new BadRequestException('A mensagem de indisponibilidade é inválida');
    if (input.globalInstructions !== undefined && typeof input.globalInstructions !== 'string') throw new BadRequestException('As instruções gerais são inválidas');
    if (input.model !== undefined && (typeof input.model !== 'string' || !OPENAI_MODEL_IDS.has(input.model))) throw new BadRequestException('Selecione um modelo da OpenAI válido');
    if (input.apiKey !== undefined && typeof input.apiKey !== 'string') throw new BadRequestException('A chave da OpenAI é inválida');
    if (input.removeApiKey !== undefined && typeof input.removeApiKey !== 'boolean') throw new BadRequestException('A remoção da chave é inválida');
    if (input.removeApiKey && input.apiKey?.trim()) throw new BadRequestException('Não é possível adicionar e remover a chave ao mesmo tempo');
    const fallbackMessage = input.fallbackMessage?.trim();
    if (fallbackMessage !== undefined && (fallbackMessage.length < 5 || fallbackMessage.length > 1_000)) {
      throw new BadRequestException('A mensagem de indisponibilidade deve ter entre 5 e 1.000 caracteres');
    }
    const globalInstructions = input.globalInstructions?.trim();
    if (globalInstructions && globalInstructions.length > AI_GLOBAL_INSTRUCTIONS_MAX_LENGTH) {
      throw new BadRequestException(`As instruções podem ter no máximo ${AI_GLOBAL_INSTRUCTIONS_MAX_LENGTH.toLocaleString('pt-BR')} caracteres`);
    }
    const apiKey = input.apiKey?.trim();
    if (apiKey && (apiKey.length < 20 || apiKey.length > 512)) throw new BadRequestException('A chave da OpenAI deve ter entre 20 e 512 caracteres');
    if (apiKey && !(process.env.ENCRYPTION_KEY || process.env.SESSION_SECRET)) {
      throw new ServiceUnavailableException('Configure ENCRYPTION_KEY ou SESSION_SECRET antes de salvar a chave da OpenAI');
    }
    const existing = await this.db.organizationAiSettings.findUnique({
      where: { organizationId: auth.organizationId },
      select: { openAiApiKeyEncrypted: true },
    });
    if (input.removeApiKey && existing?.openAiApiKeyEncrypted && !process.env.OPENAI_API_KEY?.trim()) {
      const knowledgeDocuments = await this.db.aiKnowledgeDocument.count({ where: { organizationId: auth.organizationId } });
      if (knowledgeDocuments) {
        throw new BadRequestException('Remova os documentos da base de conhecimento antes de excluir a única chave da OpenAI');
      }
    }
    const apiKeyConfigured = Boolean(
      apiKey
      || (!input.removeApiKey && existing?.openAiApiKeyEncrypted)
      || process.env.OPENAI_API_KEY?.trim(),
    );
    if (input.enabled && !apiKeyConfigured) throw new BadRequestException('Informe uma chave da OpenAI antes de habilitar os recursos de IA');
    let credentialData: { openAiApiKeyEncrypted?: string | null; openAiApiKeyLastFour?: string | null } = {};
    if (apiKey) credentialData = { openAiApiKeyEncrypted: encryptSecret(apiKey), openAiApiKeyLastFour: apiKey.slice(-4) };
    else if (input.removeApiKey) credentialData = { openAiApiKeyEncrypted: null, openAiApiKeyLastFour: null };
    await this.db.organizationAiSettings.upsert({
      where: { organizationId: auth.organizationId },
      create: {
        organizationId: auth.organizationId,
        enabled: input.enabled ?? false,
        globalInstructions: globalInstructions || '',
        fallbackMessage: fallbackMessage || DEFAULT_FALLBACK,
        model: input.model || process.env.OPENAI_MODEL || 'gpt-5.6-luna',
        ...credentialData,
        updatedById: auth.userId,
      },
      update: {
        ...(input.enabled === undefined ? {} : { enabled: input.enabled }),
        ...(globalInstructions === undefined ? {} : { globalInstructions }),
        ...(fallbackMessage === undefined ? {} : { fallbackMessage }),
        ...(input.model === undefined ? {} : { model: input.model }),
        ...credentialData,
        updatedById: auth.userId,
      },
    });
    return this.getSettings(auth);
  }

  async test(auth: AuthContext, message?: string) {
    this.assertAdmin(auth);
    this.assertFeatureEnabled();
    await this.assertOrganizationEnabled(auth.organizationId);
    if (message !== undefined && (typeof message !== 'string' || message.length > 2_000)) throw new BadRequestException('A mensagem de teste é inválida');
    const generation = await this.db.conversationAiGeneration.create({
      data: {
        organizationId: auth.organizationId,
        requestedById: auth.userId,
        type: 'CONFIG_TEST',
        deduplicationKey: `config-test:${auth.organizationId}:${randomUUID()}`,
        input: { message: message?.trim() || 'Responda em português: o serviço de IA da OpenAI está funcionando.' },
      },
    });
    await this.enqueue(generation.id, 'CONFIG_TEST', generation.updatedAt);
    return generation;
  }

  async getTest(auth: AuthContext, generationId: string) {
    this.assertAdmin(auth);
    const generation = await this.db.conversationAiGeneration.findFirst({
      where: { id: generationId, organizationId: auth.organizationId, type: 'CONFIG_TEST' },
    });
    if (!generation) throw new NotFoundException('Teste de IA não encontrado');
    return generation;
  }

  async listKnowledgeDocuments(auth: AuthContext) {
    this.assertAdmin(auth);
    return this.db.aiKnowledgeDocument.findMany({
      where: { organizationId: auth.organizationId },
      select: {
        id: true,
        status: true,
        error: true,
        indexedAt: true,
        createdAt: true,
        updatedAt: true,
        mediaAsset: { select: { id: true, filename: true, contentType: true, sizeBytes: true } },
        createdBy: { select: { id: true, name: true } },
      },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    });
  }

  async addKnowledgeDocument(auth: AuthContext, mediaAssetId?: string) {
    this.assertAdmin(auth);
    this.assertFeatureEnabled();
    await this.assertOrganizationEnabled(auth.organizationId);
    if (!mediaAssetId || typeof mediaAssetId !== 'string') throw new BadRequestException('Selecione um documento para adicionar');
    const asset = await this.media.confirmAiKnowledgeAsset(auth, mediaAssetId);
    let document;
    try {
      document = await this.db.$transaction(async (tx) => {
        const created = await tx.aiKnowledgeDocument.create({
          data: { organizationId: auth.organizationId, mediaAssetId: asset.id, createdById: auth.userId },
          include: { mediaAsset: true, createdBy: { select: { id: true, name: true } } },
        });
        await tx.auditLog.create({ data: {
          organizationId: auth.organizationId,
          userId: auth.userId,
          action: 'ai.knowledge_document_created',
          entityType: 'AiKnowledgeDocument',
          entityId: created.id,
          after: { filename: asset.filename, sizeBytes: asset.sizeBytes },
        } });
        return created;
      });
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
        throw new BadRequestException('Este documento já foi adicionado à base de conhecimento');
      }
      throw error;
    }
    await this.enqueueKnowledge(document.id, 'index', document.updatedAt);
    return document;
  }

  async retryKnowledgeDocument(auth: AuthContext, documentId: string) {
    this.assertAdmin(auth);
    this.assertFeatureEnabled();
    await this.assertOrganizationEnabled(auth.organizationId);
    const document = await this.db.aiKnowledgeDocument.findFirst({ where: { id: documentId, organizationId: auth.organizationId } });
    if (!document) throw new NotFoundException('Documento da base de conhecimento não encontrado');
    if (document.status !== 'FAILED') throw new BadRequestException('Somente documentos com falha podem ser reprocessados');
    const updated = await this.db.aiKnowledgeDocument.update({
      where: { id: document.id },
      data: { status: 'INDEXING', error: null, indexedAt: null },
    });
    await this.enqueueKnowledge(updated.id, 'retry', updated.updatedAt);
    return updated;
  }

  async deleteKnowledgeDocument(auth: AuthContext, documentId: string) {
    this.assertAdmin(auth);
    const document = await this.db.aiKnowledgeDocument.findFirst({ where: { id: documentId, organizationId: auth.organizationId } });
    if (!document) throw new NotFoundException('Documento da base de conhecimento não encontrado');
    if (document.status === 'DELETING') return { id: document.id, status: document.status };
    const updated = await this.db.$transaction(async (tx) => {
      const deleting = await tx.aiKnowledgeDocument.update({ where: { id: document.id }, data: { status: 'DELETING', error: null } });
      await tx.auditLog.create({ data: {
        organizationId: auth.organizationId,
        userId: auth.userId,
        action: 'ai.knowledge_document_deleted',
        entityType: 'AiKnowledgeDocument',
        entityId: document.id,
      } });
      return deleting;
    });
    await this.enqueueKnowledge(updated.id, 'delete', updated.updatedAt);
    return { id: updated.id, status: updated.status };
  }

  async createGeneration(
    auth: AuthContext,
    conversationId: string,
    input: GenerationRequest,
  ) {
    this.assertFeatureEnabled();
    await this.assertOrganizationEnabled(auth.organizationId);
    if (!CONVERSATION_GENERATION_TYPES.has(input.type)) throw new BadRequestException('Tipo de geração não suportado');
    if (input.scope !== undefined && !['CURRENT_ATTENDANCE', 'FULL_CONVERSATION'].includes(input.scope)) {
      throw new BadRequestException('Escopo de resumo não suportado');
    }
    const conversation = await this.visibleConversation(auth, conversationId);
    if (input.type === 'MESSAGE_IMPROVEMENT') {
      const message = typeof input.message === 'string' ? input.message.trim() : '';
      if (!message) throw new BadRequestException('Escreva uma mensagem antes de solicitar a melhoria');
      if (message.length > 4_096) throw new BadRequestException('A mensagem deve ter no máximo 4096 caracteres');
      const key = hashKey([input.type, conversationId, auth.userId, message]);
      let generation = await this.db.conversationAiGeneration.upsert({
        where: { deduplicationKey: key },
        create: {
          organizationId: auth.organizationId,
          conversationId,
          requestedById: auth.userId,
          type: input.type,
          deduplicationKey: key,
          input: { message },
        },
        update: {},
      });
      generation = await this.retryFailedGeneration(generation, auth.userId);
      if (['PENDING', 'WAITING_INPUT'].includes(generation.status)) {
        await this.enqueue(generation.id, generation.type, generation.updatedAt);
      }
      return generation;
    }
    if (input.type === 'FOLLOW_UP_SUGGESTION') return this.createFollowUpSuggestion(auth, conversation, input);
    const scope: AiSummaryScope | null = input.type === 'SUMMARY' ? (input.scope || 'CURRENT_ATTENDANCE') : null;
    const boundary = scope === 'CURRENT_ATTENDANCE' ? await this.currentAttendanceStart(conversationId) : null;
    const messageWhere = { conversationId, ...(boundary ? { createdAt: { gte: boundary } } : {}) };
    const [first, last] = await Promise.all([
      this.db.message.findFirst({ where: messageWhere, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }], select: { id: true } }),
      this.db.message.findFirst({ where: messageWhere, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], select: { id: true } }),
    ]);
    if (!last) throw new BadRequestException('A conversa ainda não possui mensagens para analisar');
    const key = hashKey([input.type, conversationId, scope, first?.id, last.id, conversation.assigneeId]);
    let generation = await this.db.conversationAiGeneration.upsert({
      where: { deduplicationKey: key },
      create: {
        organizationId: auth.organizationId,
        conversationId,
        requestedById: auth.userId,
        type: input.type,
        scope,
        deduplicationKey: key,
        sourceFirstMessageId: first?.id,
        sourceLastMessageId: last.id,
        input: boundary ? { attendanceStartedAt: boundary.toISOString(), assigneeId: conversation.assigneeId } : { assigneeId: conversation.assigneeId },
      },
      update: {},
    });
    generation = await this.retryFailedGeneration(generation, auth.userId);
    if (['PENDING', 'WAITING_INPUT'].includes(generation.status)) {
      await this.enqueue(generation.id, generation.type, generation.updatedAt);
    }
    return generation;
  }

  private async createFollowUpSuggestion(
    auth: AuthContext,
    conversation: { id: string; assigneeId: string | null },
    input: GenerationRequest,
  ) {
    const messageCount = input.messageCount === undefined ? 1 : input.messageCount;
    if (!Number.isInteger(messageCount) || messageCount < 1 || messageCount > MAX_FOLLOW_UP_SUGGESTIONS) {
      throw new BadRequestException(`Escolha entre 1 e ${MAX_FOLLOW_UP_SUGGESTIONS} mensagens de follow-up`);
    }
    if (input.instructions !== undefined && typeof input.instructions !== 'string') throw new BadRequestException('As orientações para a IA são inválidas');
    const instructions = input.instructions?.trim() || '';
    if (instructions.length > 1_000) throw new BadRequestException('As orientações para a IA podem ter no máximo 1.000 caracteres');
    let scheduledAt: string | undefined;
    if (input.scheduledAt !== undefined) {
      const parsed = typeof input.scheduledAt === 'string' ? new Date(input.scheduledAt) : null;
      if (!parsed || Number.isNaN(parsed.getTime())) throw new BadRequestException('A data do follow-up é inválida');
      scheduledAt = parsed.toISOString();
    }
    const [first, last] = await Promise.all([
      this.db.message.findFirst({ where: { conversationId: conversation.id }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }], select: { id: true } }),
      this.db.message.findFirst({ where: { conversationId: conversation.id }, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], select: { id: true } }),
    ]);
    if (!last) throw new BadRequestException('A conversa ainda não possui mensagens para analisar');
    // Each request is a fresh draft: users regenerate to get a different wording, so no deduplication by content.
    const generation = await this.db.conversationAiGeneration.create({
      data: {
        organizationId: auth.organizationId,
        conversationId: conversation.id,
        requestedById: auth.userId,
        type: 'FOLLOW_UP_SUGGESTION',
        deduplicationKey: `follow-up-suggestion:${conversation.id}:${randomUUID()}`,
        sourceFirstMessageId: first?.id,
        sourceLastMessageId: last.id,
        input: { messageCount, instructions, assigneeId: conversation.assigneeId, ...(scheduledAt ? { scheduledAt } : {}) },
      },
    });
    await this.enqueue(generation.id, generation.type, generation.updatedAt);
    return generation;
  }

  async getGeneration(auth: AuthContext, conversationId: string, generationId: string) {
    await this.visibleConversation(auth, conversationId);
    const generation = await this.db.conversationAiGeneration.findFirst({ where: { id: generationId, conversationId, organizationId: auth.organizationId } });
    if (!generation) throw new NotFoundException('Geração de IA não encontrada');
    return generation;
  }

  async latestSummary(auth: AuthContext, conversationId: string) {
    await this.visibleConversation(auth, conversationId);
    return this.db.conversationAiGeneration.findFirst({
      where: { conversationId, organizationId: auth.organizationId, type: 'SUMMARY', status: { in: ['COMPLETED', 'STALE'] } },
      orderBy: [{ completedAt: 'desc' }, { createdAt: 'desc' }],
    });
  }

  async listProposals(auth: AuthContext, conversationId: string) {
    await this.visibleConversation(auth, conversationId);
    return this.db.conversationAiProposal.findMany({
      where: { conversationId, organizationId: auth.organizationId, status: { in: ['PENDING', 'PARTIALLY_APPLIED'] } },
      include: { generation: { select: { id: true, createdAt: true, model: true } } },
      orderBy: { createdAt: 'desc' },
    });
  }

  async updateProposal(
    auth: AuthContext,
    conversationId: string,
    proposalId: string,
    input: { action: 'apply' | 'dismiss'; fields?: string[]; companyId?: string },
  ) {
    assertProposalRequest(auth, input);
    await this.visibleConversation(auth, conversationId);
    const proposal = await this.db.conversationAiProposal.findFirst({
      where: { id: proposalId, conversationId, organizationId: auth.organizationId },
      include: { contact: true },
    });
    if (!proposal) throw new NotFoundException('Sugestão de IA não encontrada');
    if (input.action === 'dismiss') {
      return this.db.conversationAiProposal.update({ where: { id: proposal.id }, data: { status: 'DISMISSED', appliedById: auth.userId, appliedAt: new Date() } });
    }
    const fields = [...new Set(input.fields || [])].filter((field) => VALID_FIELDS.has(field));
    if (!fields.length) throw new BadRequestException('Selecione ao menos uma sugestão para aplicar');
    const changes = jsonObject(proposal.changes);
    const contactData = contactUpdates(fields, changes);
    const transaction: Prisma.PrismaPromise<unknown>[] = [];
    let activityCompanyId = proposal.contact.primaryCompanyId;
    if (Object.keys(contactData).length) transaction.push(this.db.contact.update({ where: { id: proposal.contactId }, data: contactData }));
    if (fields.includes('company')) {
      const company = await this.resolveCompany(auth.organizationId, input.companyId, changes.companyName);
      if (!company) throw new BadRequestException('Selecione uma empresa existente para aplicar esta sugestão');
      activityCompanyId = company.id;
      transaction.push(
        this.db.contactCompany.upsert({ where: { contactId_companyId: { contactId: proposal.contactId, companyId: company.id } }, create: { contactId: proposal.contactId, companyId: company.id, isPrimary: true }, update: { isPrimary: true } }),
        this.db.contact.update({ where: { id: proposal.contactId }, data: { primaryCompanyId: company.id } }),
      );
    }
    if (fields.includes('qualificationNote') && typeof changes.qualificationNote === 'string' && changes.qualificationNote.trim()) {
      const noteId = randomUUID();
      const occurredAt = new Date();
      const body = `Qualificação sugerida pela IA:\n${changes.qualificationNote.trim()}`;
      transaction.push(
        this.db.note.create({ data: { id: noteId, authorId: auth.userId, contactId: proposal.contactId, body } }),
        this.db.activity.create({ data: {
          organizationId: auth.organizationId,
          teamId: proposal.contact.teamId,
          userId: auth.userId,
          companyId: activityCompanyId,
          contactId: proposal.contactId,
          category: 'NOTE',
          origin: 'AUTOMATION',
          status: 'COMPLETED',
          type: 'note.created',
          title: 'Qualificação sugerida pela IA',
          body,
          sourceType: 'NOTE',
          sourceId: noteId,
          occurredAt,
          completedAt: occurredAt,
          details: { conversationId },
        } }),
      );
    }
    const previousApplied = Array.isArray(proposal.appliedFields) ? proposal.appliedFields.filter((item): item is string => typeof item === 'string') : [];
    const appliedFields = [...new Set([...previousApplied, ...fields])];
    const proposedFields = Object.keys(changes).filter((field) => Boolean(changes[field])).map((field) => field === 'companyName' ? 'company' : field);
    const status = appliedFields.length >= proposedFields.length ? 'APPLIED' : 'PARTIALLY_APPLIED';
    transaction.push(this.db.conversationAiProposal.update({
      where: { id: proposal.id },
      data: { status, appliedFields, appliedById: auth.userId, appliedAt: new Date() },
    }));
    await this.db.$transaction(transaction);
    return this.db.conversationAiProposal.findUnique({ where: { id: proposal.id } });
  }

  private assertAdmin(auth: AuthContext) {
    if (auth.roleKey !== 'admin') throw new ForbiddenException('A configuração de IA é restrita a administradores');
  }

  private assertFeatureEnabled() {
    if (process.env.AI_ASSISTANT_ENABLED !== 'true') throw new ServiceUnavailableException('O assistente de IA está desativado neste ambiente');
  }

  private async assertOrganizationEnabled(organizationId: string) {
    const settings = await this.db.organizationAiSettings.findUnique({
      where: { organizationId },
      select: { enabled: true, openAiApiKeyEncrypted: true },
    });
    if (!settings?.enabled) throw new ServiceUnavailableException('Ative a IA nas configurações antes de usar o assistente');
    if (!settings.openAiApiKeyEncrypted && !process.env.OPENAI_API_KEY?.trim()) {
      throw new ServiceUnavailableException('Configure a chave da OpenAI antes de usar o assistente');
    }
  }

  private async visibleConversation(auth: AuthContext, id: string) {
    const conversation = await this.db.conversation.findFirst({
      where: { id, organizationId: auth.organizationId, ...conversationVisibilityWhere(auth, auth.roleKey === 'admin') },
      select: { id: true, assigneeId: true, status: true, contactId: true },
    });
    if (!conversation) throw new NotFoundException('Conversa não encontrada');
    return conversation;
  }

  private currentAttendanceStart(conversationId: string) {
    return this.db.conversationEvent.findFirst({
      where: { conversationId, type: { in: ['started', 'reopened'] } },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      select: { createdAt: true },
    }).then((event) => event?.createdAt || null);
  }

  private async exactCompany(organizationId: string, name: string) {
    const matches = await this.db.company.findMany({
      where: { organizationId, archivedAt: null, name: { equals: name.trim(), mode: 'insensitive' } },
      take: 2,
    });
    return matches.length === 1 ? matches[0] : null;
  }

  private resolveCompany(organizationId: string, companyId: string | undefined, proposedName: unknown) {
    if (companyId) return this.db.company.findFirst({ where: { id: companyId, organizationId, archivedAt: null } });
    if (typeof proposedName === 'string') return this.exactCompany(organizationId, proposedName);
    return null;
  }

  private async retryFailedGeneration(generation: ConversationAiGeneration, requestedById?: string) {
    if (generation.status !== 'FAILED') return generation;
    await this.db.conversationAiGeneration.updateMany({
      where: { id: generation.id, status: 'FAILED' },
      data: {
        status: 'PENDING',
        requestedById,
        result: Prisma.DbNull,
        error: null,
        progress: 0,
        model: null,
        promptEvalCount: null,
        evalCount: null,
        totalDurationMs: null,
        completedAt: null,
      },
    });
    return this.db.conversationAiGeneration.findUniqueOrThrow({ where: { id: generation.id } });
  }

  private async enqueue(generationId: string, type: AiGenerationType, updatedAt: Date) {
    const priority = generationPriority(type);
    await this.queue.add('generate', { generationId }, {
      jobId: `ai-${generationId}-${updatedAt.getTime()}`,
      priority,
      attempts: 1,
      removeOnComplete: 1_000,
      removeOnFail: 5_000,
    });
  }

  private async enqueueKnowledge(documentId: string, action: 'index' | 'retry' | 'delete', updatedAt: Date) {
    await this.knowledgeQueue.add('sync-document', { documentId, action }, {
      jobId: `ai-knowledge-${action}-${documentId}-${updatedAt.getTime()}`,
      attempts: 3,
      backoff: { type: 'exponential', delay: 5_000 },
      removeOnComplete: 1_000,
      removeOnFail: 5_000,
    }).catch(() => undefined);
  }

  private async runtimeStatus(apiKeyConfigured: boolean) {
    if (process.env.AI_ASSISTANT_ENABLED !== 'true') return { available: false, reason: 'disabled', provider: 'openai' as const };
    if (!apiKeyConfigured) return { available: false, reason: 'not_configured', provider: 'openai' as const };
    return { available: true, provider: 'openai' as const };
  }
}
