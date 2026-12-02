import { BadRequestException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import type { AuthContext } from '../auth/types.js';
import { MediaService } from '../media/media.service.js';
import { PrismaService } from '../prisma/prisma.service.js';

export type QuickReplyInput = {
  title: string;
  shortcut: string;
  text?: string | null;
  mediaAssetId?: string | null;
  aiEnabled?: boolean;
  aiUsage?: string | null;
};

const AI_USAGE_MAX_LENGTH = 500;

const quickReplyInclude = {
  mediaAsset: { select: { id: true, filename: true, contentType: true, sizeBytes: true } },
  createdBy: { select: { id: true, name: true } },
} as const;

function normalizedShortcut(value: unknown) {
  const raw = typeof value === 'string' || typeof value === 'number' ? String(value) : '';
  return raw
    .trim()
    .replace(/^\/+/, '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLocaleLowerCase('pt-BR')
    .replace(/\s+/g, '-')
    .replace(/[^a-z0-9_-]/g, '')
    .slice(0, 40);
}

@Injectable()
export class QuickRepliesService {
  constructor(private readonly db: PrismaService, private readonly media: MediaService) {}

  list(auth: AuthContext, rawSearch?: string) {
    const search = String(rawSearch || '').trim().slice(0, 100);
    return this.db.quickReply.findMany({
      where: {
        organizationId: auth.organizationId,
        ...(search ? { OR: [
          { title: { contains: search, mode: 'insensitive' as const } },
          { shortcut: { contains: search.replace(/^\/+/, ''), mode: 'insensitive' as const } },
          { text: { contains: search, mode: 'insensitive' as const } },
        ] } : {}),
      },
      include: quickReplyInclude,
      orderBy: [{ shortcut: 'asc' }, { id: 'asc' }],
    });
  }

  async create(auth: AuthContext, input: QuickReplyInput) {
    if (!auth.userId) throw new BadRequestException('A resposta rápida exige um usuário autenticado');
    const data = this.validate(input);
    this.assertCanChangeAiSettings(auth, { aiEnabled: false, aiUsage: null }, data);
    if (data.mediaAssetId) await this.media.confirmQuickReplyAsset(auth, data.mediaAssetId);
    try {
      const quickReply = await this.db.quickReply.create({
        data: {
          organizationId: auth.organizationId,
          createdById: auth.userId,
          ...data,
        },
        include: quickReplyInclude,
      });
      await this.audit(auth, 'quick_reply.created', quickReply.id, null, {
        title: quickReply.title,
        shortcut: quickReply.shortcut,
        mediaAssetId: quickReply.mediaAssetId,
        aiEnabled: quickReply.aiEnabled,
        aiUsage: quickReply.aiUsage,
      });
      return quickReply;
    } catch (error) {
      this.rethrowDuplicate(error);
    }
  }

  async update(auth: AuthContext, id: string, input: Partial<QuickReplyInput>) {
    const current = await this.find(auth, id);
    const replacingMedia = Object.hasOwn(input, 'mediaAssetId');
    const mediaAssetId = replacingMedia ? String(input.mediaAssetId || '').trim() || null : current.mediaAssetId;
    const data = this.validate({
      title: input.title ?? current.title,
      shortcut: input.shortcut ?? current.shortcut,
      text: input.text === undefined ? current.text : input.text,
      mediaAssetId,
      aiEnabled: input.aiEnabled === undefined ? current.aiEnabled : input.aiEnabled,
      aiUsage: input.aiUsage === undefined ? current.aiUsage : input.aiUsage,
    });
    this.assertCanChangeAiSettings(auth, current, data);
    if (replacingMedia && data.mediaAssetId) await this.media.confirmQuickReplyAsset(auth, data.mediaAssetId, current.id);
    try {
      const quickReply = await this.db.quickReply.update({
        where: { id: current.id },
        data,
        include: quickReplyInclude,
      });
      await this.audit(auth, 'quick_reply.updated', quickReply.id, {
        title: current.title,
        shortcut: current.shortcut,
        mediaAssetId: current.mediaAssetId,
        aiEnabled: current.aiEnabled,
        aiUsage: current.aiUsage,
      }, {
        title: quickReply.title,
        shortcut: quickReply.shortcut,
        mediaAssetId: quickReply.mediaAssetId,
        aiEnabled: quickReply.aiEnabled,
        aiUsage: quickReply.aiUsage,
      });
      if (replacingMedia && current.mediaAssetId && current.mediaAssetId !== quickReply.mediaAssetId) {
        await this.media.deleteAsset(auth, current.mediaAssetId).catch(() => undefined);
      }
      return quickReply;
    } catch (error) {
      this.rethrowDuplicate(error);
    }
  }

  async remove(auth: AuthContext, id: string) {
    const current = await this.find(auth, id);
    await this.db.$transaction([
      this.db.quickReply.delete({ where: { id: current.id } }),
      this.db.auditLog.create({ data: {
        organizationId: auth.organizationId,
        userId: auth.userId,
        action: 'quick_reply.deleted',
        entityType: 'QuickReply',
        entityId: current.id,
        before: { title: current.title, shortcut: current.shortcut, mediaAssetId: current.mediaAssetId },
      } }),
    ]);
    if (current.mediaAssetId) await this.media.deleteAsset(auth, current.mediaAssetId).catch(() => undefined);
    return { id: current.id };
  }

  private find(auth: AuthContext, id: string) {
    return this.db.quickReply.findFirst({
      where: { id, organizationId: auth.organizationId },
      include: quickReplyInclude,
    }).then((quickReply) => {
      if (!quickReply) throw new NotFoundException('Resposta rápida não encontrada');
      return quickReply;
    });
  }

  /** Liberar uma resposta para a IA muda o que o atendimento automático envia: restrito a administradores. */
  private assertCanChangeAiSettings(
    auth: AuthContext,
    current: { aiEnabled: boolean; aiUsage: string | null },
    next: { aiEnabled: boolean; aiUsage: string | null },
  ) {
    if (current.aiEnabled === next.aiEnabled && current.aiUsage === next.aiUsage) return;
    if (auth.roleKey !== 'admin') throw new ForbiddenException('Somente administradores podem liberar respostas rápidas para a IA');
  }

  private validate(input: QuickReplyInput) {
    const title = String(input.title || '').trim();
    const shortcut = normalizedShortcut(input.shortcut);
    const text = String(input.text || '').trim() || null;
    const mediaAssetId = String(input.mediaAssetId || '').trim() || null;
    if (input.aiEnabled !== undefined && typeof input.aiEnabled !== 'boolean') throw new BadRequestException('Informe se a IA pode enviar esta resposta');
    const aiEnabled = input.aiEnabled === true;
    const aiUsage = typeof input.aiUsage === 'string' ? input.aiUsage.trim() || null : null;
    if (aiUsage && aiUsage.length > AI_USAGE_MAX_LENGTH) throw new BadRequestException(`Descreva quando a IA deve usar em até ${AI_USAGE_MAX_LENGTH} caracteres`);
    if (aiEnabled && !aiUsage) throw new BadRequestException('Descreva quando a IA deve enviar esta resposta');
    if (!title || title.length > 100) throw new BadRequestException('Informe um nome de até 100 caracteres');
    if (!shortcut || shortcut.length < 2) throw new BadRequestException('Informe um atalho com pelo menos 2 caracteres');
    if (text && text.length > 4096) throw new BadRequestException('O texto deve ter no máximo 4096 caracteres');
    if (!text && !mediaAssetId) throw new BadRequestException('Informe um texto ou anexo');
    return { title, shortcut, text, mediaAssetId, aiEnabled, aiUsage };
  }

  private audit(auth: AuthContext, action: string, entityId: string, before: object | null, after: object | null) {
    return this.db.auditLog.create({ data: {
      organizationId: auth.organizationId,
      userId: auth.userId,
      action,
      entityType: 'QuickReply',
      entityId,
      ...(before ? { before } : {}),
      ...(after ? { after } : {}),
    } });
  }

  private rethrowDuplicate(error: unknown): never {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
      throw new BadRequestException('Este atalho já está sendo usado por outra resposta rápida');
    }
    throw error;
  }
}
