import { describe, expect, it, vi } from 'vitest';
import { OutboundProcessor } from './outbound.processor.js';

vi.mock('@prospecta/database', () => ({
  projectTaskActivity: vi.fn().mockResolvedValue(null),
  projectWhatsappMessageActivity: vi.fn().mockResolvedValue(null),
}));

vi.mock('./storage.js', () => ({
  signedMediaUrl: vi.fn().mockResolvedValue('http://minio.local/proposta-assinada'),
  storedMediaBase64: vi.fn().mockResolvedValue('audio-base64'),
  deleteStoredMedia: vi.fn().mockResolvedValue(undefined),
}));

describe('sequência de mensagens do follow-up', () => {
  it('agenda a próxima mensagem somente depois do envio bem-sucedido da anterior', async () => {
    const followUp = { id: 'follow-up-1', revision: 3, status: 'RUNNING', organizationId: 'organization-1', conversationId: 'conversation-1', taskId: 'task-1', responsibleId: 'user-1' };
    const message = {
      id: 'message-1',
      instanceId: 'instance-1',
      conversationId: 'conversation-1',
      providerMessageId: 'local-id',
      type: 'text',
      text: 'Primeira mensagem',
      status: 'QUEUED',
      payload: {},
      media: [],
      replyTo: null,
      instance: { instanceKey: 'comercial' },
      conversation: { remoteJid: '5545999999999@s.whatsapp.net', phoneJid: null, assigneeId: 'user-1', firstResponseAt: null, contact: { phone: '+5545999999999' }, chatbotSession: null },
      followUpStep: { id: 'step-1', position: 0, status: 'QUEUED', followUp },
    };
    const nextStep = { id: 'step-2', delaySeconds: 120, position: 1, status: 'PENDING' };
    const db = {
      message: { findFirst: vi.fn().mockResolvedValue(null), findUnique: vi.fn().mockResolvedValue(message), update: vi.fn().mockResolvedValue({}) },
      conversation: { update: vi.fn().mockResolvedValue({}) },
      conversationFollowUpStep: { findFirst: vi.fn().mockResolvedValue(nextStep), update: vi.fn().mockResolvedValue({}) },
      conversationFollowUp: { update: vi.fn() },
      task: { update: vi.fn() },
      conversationEvent: { create: vi.fn() },
      $transaction: vi.fn((operations: Array<Promise<unknown>>) => Promise.all(operations)),
    };
    const evolution = { send: vi.fn().mockResolvedValue({ key: { id: 'provider-id' } }) };
    const followUpQueue = { add: vi.fn().mockResolvedValue({}) };
    const processor = new OutboundProcessor(db as never, evolution as never, followUpQueue as never, { add: vi.fn() } as never);
    const before = Date.now();

    await expect(processor.process({ data: { messageId: 'message-1' }, attemptsMade: 0, opts: { attempts: 5 } } as never)).resolves.toMatchObject({ tasksUpdated: true });
    const queueOptions = followUpQueue.add.mock.calls[0]?.[2];
    expect(followUpQueue.add).toHaveBeenCalledWith('execute-follow-up', { followUpId: 'follow-up-1', revision: 3, stepId: 'step-2' }, expect.objectContaining({ jobId: 'follow-up-follow-up-1-r3-step-2' }));
    expect(queueOptions.delay).toBeGreaterThanOrEqual(119_000);
    expect(queueOptions.delay).toBeLessThanOrEqual((before + 121_000) - Date.now());
    expect(db.conversationFollowUpStep.update).toHaveBeenCalledWith({ where: { id: 'step-2' }, data: { scheduledAt: expect.any(Date) } });
  });

  it('preserva nome e MIME do documento ao enviar uma etapa agendada', async () => {
    const followUp = { id: 'follow-up-2', revision: 1, status: 'RUNNING', organizationId: 'organization-1', conversationId: 'conversation-1', taskId: 'task-1', responsibleId: 'user-1' };
    const message = {
      id: 'message-document',
      conversationId: 'conversation-1',
      providerMessageId: 'followup:follow-up-2:step-document',
      type: 'document',
      text: 'Segue a proposta',
      status: 'QUEUED',
      payload: { mediaKey: 'organization-1/2026-08-24/proposta.pdf' },
      media: [{
        key: 'organization-1/2026-08-24/proposta.pdf',
        filename: 'Proposta comercial.PDF',
        contentType: 'application/pdf',
      }],
      instance: { instanceKey: 'comercial' },
      conversation: {
        remoteJid: '5545999999999@s.whatsapp.net',
        assigneeId: 'user-1',
        firstResponseAt: new Date(),
        contact: { phone: '+5545999999999' },
        chatbotSession: null,
      },
      followUpStep: { id: 'step-document', position: 0, status: 'QUEUED', followUp },
    };
    const db = {
      message: { findFirst: vi.fn().mockResolvedValue(null), findUnique: vi.fn().mockResolvedValue(message), update: vi.fn().mockResolvedValue({}) },
      conversation: { update: vi.fn().mockResolvedValue({}) },
      conversationFollowUpStep: { findFirst: vi.fn().mockResolvedValue(null), update: vi.fn().mockResolvedValue({}) },
      conversationFollowUp: { update: vi.fn().mockResolvedValue({}) },
      task: { update: vi.fn().mockResolvedValue({}) },
      conversationEvent: { create: vi.fn().mockResolvedValue({}) },
      $transaction: vi.fn((operations: Array<Promise<unknown>>) => Promise.all(operations)),
    };
    const evolution = { send: vi.fn().mockResolvedValue({ key: { id: 'provider-document' } }) };
    const processor = new OutboundProcessor(db as never, evolution as never, { add: vi.fn() } as never);

    await processor.process({ data: { messageId: message.id }, attemptsMade: 0, opts: { attempts: 5 } } as never);

    expect(evolution.send).toHaveBeenCalledWith('comercial', expect.objectContaining({
      type: 'document',
      mediaUrl: 'http://minio.local/proposta-assinada',
      fileName: 'Proposta comercial.PDF',
      mimeType: 'application/pdf',
    }));
  });

  it('recupera os metadados pelo mediaKey ao reenviar uma mensagem legada', async () => {
    const mediaKey = 'organization-1/2026-08-24/contrato.docx';
    const message = {
      id: 'message-retry',
      conversationId: 'conversation-1',
      providerMessageId: 'local:retry',
      type: 'document',
      text: null,
      status: 'QUEUED',
      payload: { mediaKey },
      media: [],
      instance: { instanceKey: 'comercial' },
      conversation: {
        remoteJid: '5545999999999@s.whatsapp.net',
        assigneeId: 'user-1',
        firstResponseAt: new Date(),
        contact: { phone: '+5545999999999' },
        chatbotSession: null,
      },
      followUpStep: null,
    };
    const db = {
      message: { findFirst: vi.fn().mockResolvedValue(null), findUnique: vi.fn().mockResolvedValue(message), update: vi.fn().mockResolvedValue({}) },
      mediaAsset: { findUnique: vi.fn().mockResolvedValue({ key: mediaKey, filename: 'Contrato', contentType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' }) },
      conversation: { update: vi.fn().mockResolvedValue({}) },
      $transaction: vi.fn((operations: Array<Promise<unknown>>) => Promise.all(operations)),
    };
    const evolution = { send: vi.fn().mockResolvedValue({ key: { id: 'provider-retry' } }) };
    const processor = new OutboundProcessor(db as never, evolution as never);

    await processor.process({ data: { messageId: message.id }, attemptsMade: 0, opts: { attempts: 5 } } as never);

    expect(db.mediaAsset.findUnique).toHaveBeenCalledWith({
      where: { key: mediaKey },
      select: { key: true, filename: true, contentType: true },
    });
    expect(evolution.send).toHaveBeenCalledWith('comercial', expect.objectContaining({
      fileName: 'Contrato.docx',
      mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    }));
  });
});

describe('eco do próprio envio', () => {
  it('funde a cópia importada pelo webhook em vez de falhar e reenviar a mídia', async () => {
    const message = {
      id: 'message-ai-pdf',
      instanceId: 'instance-1',
      conversationId: 'conversation-1',
      providerMessageId: 'ai:generation-1:material:qr-pdf',
      type: 'document',
      text: 'Segue a nossa carta de apresentação:',
      status: 'QUEUED',
      payload: { automated: true, mediaKey: 'organization-1/carta.pdf' },
      media: [],
      instance: { instanceKey: 'comercial' },
      conversation: { remoteJid: '5545999999999@s.whatsapp.net', assigneeId: null, firstResponseAt: null, contact: { phone: '+5545999999999' }, chatbotSession: { status: 'WAITING' } },
      followUpStep: null,
    };
    const echo = { id: 'message-echo', conversationId: 'conversation-1', direction: 'OUTBOUND', status: 'DELIVERED', media: [{ key: 'organization-1/echo.pdf' }] };
    const db = {
      message: {
        findUnique: vi.fn().mockResolvedValue(message),
        findFirst: vi.fn().mockResolvedValue(echo),
        update: vi.fn().mockResolvedValue({}),
        delete: vi.fn().mockResolvedValue({}),
      },
      mediaAsset: { findUnique: vi.fn().mockResolvedValue({ key: 'organization-1/carta.pdf', filename: 'carta.pdf', contentType: 'application/pdf' }) },
      activity: { deleteMany: vi.fn().mockResolvedValue({ count: 1 }) },
      conversation: { update: vi.fn().mockResolvedValue({}) },
      $transaction: vi.fn((operations: Array<Promise<unknown>>) => Promise.all(operations)),
    };
    const evolution = { send: vi.fn().mockResolvedValue({ key: { id: 'WA-123' } }) };
    const processor = new OutboundProcessor(db as never, evolution as never, { add: vi.fn() } as never, { add: vi.fn() } as never);

    await processor.process({ data: { messageId: 'message-ai-pdf' }, attemptsMade: 0, opts: { attempts: 5 } } as never);

    expect(evolution.send).toHaveBeenCalledTimes(1);
    expect(db.message.findFirst).toHaveBeenCalledWith(expect.objectContaining({
      where: { instanceId: 'instance-1', providerMessageId: 'WA-123', id: { not: 'message-ai-pdf' } },
    }));
    expect(db.activity.deleteMany).toHaveBeenCalledWith({ where: { sourceType: 'WHATSAPP_MESSAGE', sourceId: 'message-echo' } });
    expect(db.message.delete).toHaveBeenCalledWith({ where: { id: 'message-echo' } });
    expect(db.message.update).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: 'message-ai-pdf' },
      data: expect.objectContaining({ providerMessageId: 'WA-123', status: 'DELIVERED' }),
    }));
  });
});
