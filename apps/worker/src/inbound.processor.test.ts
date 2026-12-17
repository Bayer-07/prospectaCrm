import { describe, expect, it, vi } from 'vitest';
import { createCipheriv, hkdfSync } from 'node:crypto';
import { InboundProcessor } from './inbound.processor.js';

vi.mock('@prospecta/database', () => ({
  markLatestWhatsappActivityReplied: vi.fn().mockResolvedValue(null),
  projectTaskActivity: vi.fn().mockResolvedValue(null),
  projectWhatsappMessageActivity: vi.fn().mockResolvedValue(null),
}));
import { advanceEvolutionMessageStatus, campaignChatbotForReply, campaignReplyActions, decodeWhatsappSecretEdit, decryptEvolutionSecretEdit, deletedMessagePayload, editedMessagePayload, evolutionCaptionRelation, evolutionEditedMessage, evolutionMediaCaptionCandidate, evolutionMessageDate, evolutionMessageJids, evolutionMessageNeedsReconciliation, evolutionMessagesFingerprint, evolutionMessageText, evolutionMessageType, evolutionMessageUpdateId, evolutionMessageUpdateStatus, evolutionReaction, evolutionReplyProviderMessageId, evolutionSecretEditEnvelope, incomingConversationRoute, incomingConversationStatus, incomingMessagePreview, isSynchronizableEvolutionMessage, nextEvolutionSyncDelay, normalizeEvolutionEventType } from './inbound.processor.js';

describe('normalização dos eventos da Evolution', () => {
  it.each([
    ['messages.upsert', 'MESSAGES_UPSERT'],
    ['MESSAGES_UPSERT', 'MESSAGES_UPSERT'],
    ['messages-update', 'MESSAGES_UPDATE'],
    ['connection.update', 'CONNECTION_UPDATE'],
  ])('normaliza %s', (input, expected) => {
    expect(normalizeEvolutionEventType(input)).toBe(expected);
  });
});

describe('atualizações de entrega da Evolution', () => {
  it('usa keyId em vez do id interno da tabela da Evolution', () => {
    expect(evolutionMessageUpdateId({ keyId: 'wa-message-id', messageId: 'provider-row-id' })).toBe('wa-message-id');
  });

  it.each([
    ['ERROR', 'FAILED'],
    ['DELIVERY_ACK', 'DELIVERED'],
    ['READ', 'READ'],
    ['SERVER_ACK', 'SENT'],
  ])('converte %s para %s', (input, expected) => {
    expect(evolutionMessageUpdateStatus({ status: input })).toBe(expected);
  });

  it.each([
    ['SENT', 'DELIVERED', 'DELIVERED'],
    ['DELIVERED', 'READ', 'READ'],
    ['READ', 'SENT', 'READ'],
    ['DELIVERED', 'SENT', 'DELIVERED'],
  ])('keeps delivery progress from %s when receiving %s', (current, incoming, expected) => {
    expect(advanceEvolutionMessageStatus(current, incoming)).toBe(expected);
  });

  it('keeps confirmed delivery when a late failure arrives', () => {
    expect(advanceEvolutionMessageStatus('DELIVERED', 'FAILED')).toBe('DELIVERED');
  });
});

describe('fila de atendimento', () => {
  it('mantém sem responsável na fila aguardando', () => {
    expect(incomingConversationStatus(null)).toBe('WAITING');
  });

  it('mantém conversa atribuída aberta', () => {
    expect(incomingConversationStatus('user-id')).toBe('OPEN');
  });

  it('envia uma conversa encerrada de volta para a fila sem atendente', () => {
    expect(incomingConversationRoute('CLOSED', 'user-id')).toEqual({
      status: 'WAITING',
      assigneeId: null,
      reopened: true,
    });
  });

  it('não remove o atendente de uma conversa que já está aberta', () => {
    expect(incomingConversationRoute('OPEN', 'user-id')).toEqual({
      status: 'OPEN',
      assigneeId: 'user-id',
      reopened: false,
    });
  });
});

describe('endereçamento de mensagens com LID', () => {
  it('usa o JID numérico alternativo para manter a conversa do contato', () => {
    expect(evolutionMessageJids({
      key: {
        remoteJid: '83953759293475:1@lid',
        remoteJidAlt: '5545999999999:2@s.whatsapp.net',
      },
    })).toEqual(['83953759293475@lid', '5545999999999@s.whatsapp.net']);
  });

  it('não cria outro contato quando o webhook chega com LID e telefone alternativo', async () => {
    const conversationUpdate = vi.fn().mockResolvedValue({ id: 'conversation-1', assigneeId: null, teamId: 'team-1' });
    const messageCreate = vi.fn().mockResolvedValue({ id: 'message-1' });
    const db = {
      conversation: {
        findMany: vi.fn().mockResolvedValue([{
          id: 'conversation-1',
          status: 'OPEN',
          assigneeId: null,
          teamId: 'team-1',
          lastMessageAt: null,
          unreadCount: 0,
          remoteJid: '5545999999999@s.whatsapp.net',
          phoneJid: '5545999999999@s.whatsapp.net',
          contact: { id: 'contact-1', name: 'Maria', phone: '+5545999999999' },
        }]),
        update: conversationUpdate,
      },
      contact: { findFirst: vi.fn().mockResolvedValue({ id: 'contact-1', name: 'Maria' }), create: vi.fn() },
      message: { findUnique: vi.fn().mockResolvedValue(null), create: messageCreate },
      team: { findFirst: vi.fn() },
    };
    const processor = new InboundProcessor(db as never, undefined, {} as never);

    await (processor as unknown as { message(instance: object, payload: object): Promise<unknown> }).message(
      { id: 'instance-1', organizationId: 'organization-1', instanceKey: 'comercial', teams: [{ teamId: 'team-1' }] },
      {
        data: {
          key: {
            id: 'provider-lid-1',
            remoteJid: '83953759293475@lid',
            remoteJidAlt: '5545999999999@s.whatsapp.net',
            fromMe: true,
          },
          message: { conversation: 'Mensagem do contato' },
        },
      },
    );

    expect(db.contact.create).not.toHaveBeenCalled();
    expect(messageCreate).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ conversationId: 'conversation-1' }) }));
    expect(conversationUpdate).toHaveBeenCalledWith(expect.objectContaining({ where: { id: 'conversation-1' } }));
  });

  it('publica a conversa canônica quando corrige uma duplicata criada antes do vínculo do LID', async () => {
    const currentConversation = {
      id: 'conversation-lid',
      instanceId: 'instance-1',
      contactId: 'contact-duplicate',
      remoteJid: '83953759293475@lid',
      phoneJid: null,
      unreadCount: 1,
      lastMessageAt: new Date('2026-09-21T10:00:00Z'),
      contact: { id: 'contact-duplicate', phone: null },
    };
    const canonicalConversation = {
      id: 'conversation-phone',
      instanceId: 'instance-1',
      contactId: 'contact-1',
      remoteJid: '5545999999999@s.whatsapp.net',
      phoneJid: '5545999999999@s.whatsapp.net',
      unreadCount: 0,
      lastMessageAt: new Date('2026-09-21T09:00:00Z'),
      contact: { id: 'contact-1', phone: '+5545999999999' },
    };
    const tx = {
      message: { update: vi.fn(), updateMany: vi.fn().mockResolvedValue({ count: 1 }) },
      conversationEvent: { updateMany: vi.fn().mockResolvedValue({ count: 0 }) },
      conversationFollowUp: { updateMany: vi.fn().mockResolvedValue({ count: 0 }) },
      conversationAiGeneration: { updateMany: vi.fn().mockResolvedValue({ count: 0 }) },
      conversationAiProposal: { updateMany: vi.fn().mockResolvedValue({ count: 0 }) },
      conversationPin: { findMany: vi.fn().mockResolvedValue([]), deleteMany: vi.fn() },
      chatbotSession: { findUnique: vi.fn().mockResolvedValue(null) },
      conversation: {
        findUnique: vi.fn().mockResolvedValue(currentConversation),
        findMany: vi.fn().mockResolvedValue([canonicalConversation]),
        update: vi.fn().mockResolvedValue({}),
        delete: vi.fn().mockResolvedValue({}),
      },
    };
    const db = {
      message: {
        findUnique: vi.fn().mockResolvedValue({
          id: 'message-1',
          conversationId: currentConversation.id,
          status: 'SENT',
          deliveredAt: null,
          readAt: null,
        }),
      },
      $transaction: vi.fn((callback: (client: typeof tx) => unknown) => callback(tx)),
    };
    const processor = new InboundProcessor(db as never, undefined, {} as never);

    await expect((processor as unknown as { messageUpdate(instanceId: string, payload: object): Promise<unknown> }).messageUpdate(
      'instance-1',
      {
        data: {
          keyId: 'provider-1',
          key: { remoteJid: '83953759293475@lid', remoteJidAlt: '5545999999999@s.whatsapp.net' },
          status: 'READ',
        },
      },
    )).resolves.toEqual({ conversationId: 'conversation-phone', mergedConversationIds: ['conversation-lid'] });

    expect(tx.message.updateMany).toHaveBeenCalledWith({ where: { conversationId: 'conversation-lid' }, data: { conversationId: 'conversation-phone' } });
    expect(tx.conversation.delete).toHaveBeenCalledWith({ where: { id: 'conversation-lid' } });
    expect(tx.conversation.update).toHaveBeenLastCalledWith({ where: { id: 'conversation-phone' }, data: { remoteJid: '83953759293475@lid' } });
  });

  it('grava o LID revelado por uma atualização de status na conversa que ainda usa o telefone', async () => {
    const conversation = {
      id: 'conversation-phone',
      instanceId: 'instance-1',
      contactId: 'contact-1',
      remoteJid: '554588312336@s.whatsapp.net',
      phoneJid: null,
      contact: { id: 'contact-1', phone: '+554588312336' },
    };
    const tx = {
      message: { update: vi.fn() },
      conversation: {
        findUnique: vi.fn().mockResolvedValue(conversation),
        findMany: vi.fn().mockResolvedValue([]),
        update: vi.fn().mockResolvedValue({}),
      },
    };
    const db = {
      message: {
        findUnique: vi.fn().mockResolvedValue({ id: 'message-1', conversationId: conversation.id, status: 'SENT', deliveredAt: null, readAt: null }),
      },
      $transaction: vi.fn((callback: (client: typeof tx) => unknown) => callback(tx)),
    };
    const processor = new InboundProcessor(db as never, undefined, {} as never);

    await (processor as unknown as { messageUpdate(instanceId: string, payload: object): Promise<unknown> }).messageUpdate('instance-1', {
      data: { keyId: '3EB04B918C35DD7D23D60C', fromMe: true, status: 'DELIVERY_ACK', remoteJid: '257663829024838@lid' },
    });

    expect(tx.conversation.update).toHaveBeenCalledWith({
      where: { id: 'conversation-phone' },
      data: { phoneJid: '554588312336@s.whatsapp.net', remoteJid: '257663829024838@lid' },
    });
  });

  it('não grava o LID do SERVER_ACK, que é do nosso próprio número', async () => {
    const conversation = {
      id: 'conversation-phone',
      instanceId: 'instance-1',
      contactId: 'contact-1',
      remoteJid: '555596891207@s.whatsapp.net',
      phoneJid: '555596891207@s.whatsapp.net',
      contact: { id: 'contact-1', phone: '+555596891207' },
    };
    const tx = {
      message: { update: vi.fn() },
      conversation: {
        findUnique: vi.fn().mockResolvedValue(conversation),
        findMany: vi.fn().mockResolvedValue([]),
        update: vi.fn().mockResolvedValue({}),
      },
    };
    const db = {
      message: {
        findUnique: vi.fn().mockResolvedValue({ id: 'message-1', conversationId: conversation.id, status: 'PENDING', deliveredAt: null, readAt: null }),
      },
      $transaction: vi.fn((callback: (client: typeof tx) => unknown) => callback(tx)),
    };
    const processor = new InboundProcessor(db as never, undefined, {} as never);
    const update = (status: string, remoteJid: string) => (processor as unknown as {
      messageUpdate(instanceId: string, payload: object): Promise<unknown>;
    }).messageUpdate('instance-1', { data: { keyId: '3EB07D8F46594B099DFD5F', fromMe: true, status, remoteJid } });

    await update('SERVER_ACK', '58738710982911@lid');
    await update('ERROR', '58738710982911:99@hosted.lid');

    expect(tx.conversation.findMany).not.toHaveBeenCalled();
    expect(tx.conversation.update).not.toHaveBeenCalled();
  });
});

describe('equipe da conversa ao processar mensagens', () => {
  it('preserva a equipe atribuída em mensagens enviadas pelo WhatsApp', async () => {
    const conversationFindFirst = vi.fn().mockImplementation(({ select }: { select?: { teamId?: boolean } }) => Promise.resolve({
      id: 'conversation-1',
      status: 'OPEN',
      assigneeId: 'user-1',
      lastMessageAt: null,
      contact: { id: 'contact-1', name: 'Maria' },
      ...(select?.teamId ? { teamId: 'team-atual' } : {}),
    }));
    const conversationFindMany = vi.fn().mockResolvedValue([{
      id: 'conversation-1',
      status: 'OPEN',
      assigneeId: 'user-1',
      teamId: 'team-atual',
      lastMessageAt: null,
      unreadCount: 0,
      remoteJid: '5545999999999@s.whatsapp.net',
      phoneJid: '5545999999999@s.whatsapp.net',
      contact: { id: 'contact-1', name: 'Maria', phone: '+5545999999999' },
    }]);
    const conversationUpdate = vi.fn().mockResolvedValue({ id: 'conversation-1', assigneeId: 'user-1' });
    const db = {
      conversation: { findFirst: conversationFindFirst, findMany: conversationFindMany, update: conversationUpdate },
      contact: { findFirst: vi.fn().mockResolvedValue({ id: 'contact-1', name: 'Maria' }) },
      message: {
        findUnique: vi.fn().mockResolvedValue(null),
        create: vi.fn().mockResolvedValue({ id: 'message-1' }),
      },
      team: { findFirst: vi.fn().mockResolvedValue({ id: 'team-geral' }) },
    };
    const processor = new InboundProcessor(db as never, undefined, {} as never);

    await (processor as unknown as { message(instance: object, payload: object): Promise<unknown> }).message(
      { id: 'instance-1', organizationId: 'organization-1', instanceKey: 'comercial', teams: [] },
      {
        data: {
          key: { id: 'provider-1', remoteJid: '5545999999999@s.whatsapp.net', fromMe: true },
          message: { conversation: 'Mensagem enviada' },
        },
      },
    );

    expect(conversationUpdate).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: 'conversation-1' },
      data: expect.objectContaining({ teamId: 'team-atual' }),
    }));
    expect(db.team.findFirst).not.toHaveBeenCalled();
  });
});

describe('notificações de mensagens recebidas', () => {
  it('usa o texto como prévia e identifica mensagens de mídia sem legenda', () => {
    expect(incomingMessagePreview('text', '  Preciso\n de atendimento  ')).toBe('Preciso de atendimento');
    expect(incomingMessagePreview('image', null)).toBe('Imagem recebida');
    expect(incomingMessagePreview('audio', null)).toBe('Áudio recebido');
  });

  it('notifica somente os usuários ativos vinculados à equipe do ticket aguardando', async () => {
    const findRecipients = vi.fn().mockResolvedValue([{ id: 'user-team-1' }, { id: 'user-team-2' }]);
    const createMany = vi.fn().mockResolvedValue({ count: 2 });
    const tx = {
      campaignRecipient: { findMany: vi.fn().mockResolvedValue([]), updateMany: vi.fn() },
      conversationAiGeneration: { updateMany: vi.fn().mockResolvedValue({ count: 0 }) },
      workflowEnrollment: { updateMany: vi.fn().mockResolvedValue({ count: 0 }) },
      conversationFollowUp: { findFirst: vi.fn().mockResolvedValue(null) },
      user: { findMany: findRecipients },
      notification: { create: vi.fn(), createMany },
    };
    const db = { $transaction: vi.fn((callback: (client: typeof tx) => unknown) => callback(tx)) };
    const processor = new InboundProcessor(db as never, undefined, {} as never);

    await (processor as unknown as { handleInboundEffects(
      instance: object,
      conversation: object,
      contact: object,
      messageId: string,
      text: string,
    ): Promise<boolean> }).handleInboundEffects(
      { id: 'instance-1', organizationId: 'organization-1', instanceKey: 'comercial', teams: [{ teamId: 'team-1' }] },
      { id: 'conversation-1', assigneeId: null, teamId: 'team-1' },
      { id: 'contact-1', name: 'Maria' },
      'message-1',
      'Preciso de atendimento',
    );

    expect(findRecipients).toHaveBeenCalledWith({
      where: {
        organizationId: 'organization-1',
        status: 'ACTIVE',
        teamMemberships: { some: { teamId: 'team-1' } },
      },
      select: { id: true },
    });
    expect(createMany).toHaveBeenCalledWith({ data: [
      expect.objectContaining({ userId: 'user-team-1', type: 'conversation.message', body: 'Preciso de atendimento', actionUrl: '/inbox/conversation-1' }),
      expect.objectContaining({ userId: 'user-team-2', type: 'conversation.message', body: 'Preciso de atendimento', actionUrl: '/inbox/conversation-1' }),
    ] });
    expect(tx.notification.create).not.toHaveBeenCalled();
  });

  it('inicia o chatbot configurado na campanha quando a primeira resposta chega', async () => {
    const chatbotAdd = vi.fn().mockResolvedValue({});
    const tx = {
      campaignRecipient: {
        findMany: vi.fn().mockResolvedValue([{
          id: 'recipient-1',
          campaignId: 'campaign-1',
          status: 'DELIVERED',
          campaign: {
            skipRemainingMessagesOnReply: true,
            instanceId: 'instance-1',
            chatbotId: 'chatbot-campaign',
            createdAt: new Date('2026-01-02'),
          },
        }]),
        updateMany: vi.fn().mockResolvedValue({ count: 1 }),
      },
      conversationAiGeneration: { updateMany: vi.fn().mockResolvedValue({ count: 0 }) },
      workflowEnrollment: { updateMany: vi.fn().mockResolvedValue({ count: 0 }) },
      conversationFollowUp: { findFirst: vi.fn().mockResolvedValue(null) },
    };
    const db = { $transaction: vi.fn((callback: (client: typeof tx) => unknown) => callback(tx)) };
    const processor = new InboundProcessor(db as never, { add: chatbotAdd } as never, {} as never);

    await (processor as unknown as { handleInboundEffects(
      instance: object,
      conversation: object,
      contact: object,
      messageId: string,
      text: string,
    ): Promise<boolean> }).handleInboundEffects(
      { id: 'instance-1', organizationId: 'organization-1', instanceKey: 'axiom-forge', teams: [] },
      { id: 'conversation-1', assigneeId: null, teamId: null },
      { id: 'contact-1', name: 'Maria' },
      'message-1',
      'Tenho interesse',
    );

    expect(chatbotAdd).toHaveBeenCalledWith(
      'process-chatbot-message',
      { messageId: 'message-1', chatbotId: 'chatbot-campaign' },
      expect.objectContaining({ jobId: 'chatbot-inbound-message-1' }),
    );
  });
});

describe('reações da Evolution', () => {
  it('identifica a mensagem original sem criar uma nova bolha', () => {
    expect(evolutionReaction({
      message: { reactionMessage: { key: { id: 'original-message-id' }, text: '😂' } },
    })).toEqual({ targetProviderMessageId: 'original-message-id', emoji: '😂' });
  });

  it('ignora mensagens comuns', () => {
    expect(evolutionReaction({ message: { conversation: 'Olá' } })).toBeNull();
  });
});

describe('respostas recebidas pela Evolution', () => {
  it('interrompe apenas campanhas configuradas para pular o restante', () => {
    expect(campaignReplyActions([
      { id: 'skip', campaignId: 'campaign-skip', status: 'QUEUED', campaign: { skipRemainingMessagesOnReply: true } },
      { id: 'continue', campaignId: 'campaign-continue', status: 'QUEUED', campaign: { skipRemainingMessagesOnReply: false } },
      { id: 'sent', campaignId: 'campaign-sent', status: 'SENT', campaign: { skipRemainingMessagesOnReply: false } },
    ], false)).toEqual({
      stopRecipientIds: ['skip', 'sent'],
      continueRecipientIds: ['continue'],
    });
  });

  it('interrompe todas as campanhas de WhatsApp em caso de descadastro', () => {
    expect(campaignReplyActions([
      { id: 'skip', campaignId: 'campaign-skip', status: 'PENDING', campaign: { skipRemainingMessagesOnReply: true } },
      { id: 'continue', campaignId: 'campaign-continue', status: 'QUEUED', campaign: { skipRemainingMessagesOnReply: false } },
    ], true)).toEqual({
      stopRecipientIds: ['skip', 'continue'],
      continueRecipientIds: [],
    });
  });

  it('seleciona o chatbot da campanha enviada mais recente e ignora campanhas ainda não enviadas', () => {
    expect(campaignChatbotForReply([
      {
        id: 'queued',
        campaignId: 'campaign-queued',
        status: 'QUEUED',
        campaign: { skipRemainingMessagesOnReply: true, chatbotId: 'chatbot-queued', createdAt: new Date('2026-01-03') },
      },
      {
        id: 'old',
        campaignId: 'campaign-old',
        status: 'SENT',
        campaign: { skipRemainingMessagesOnReply: true, chatbotId: 'chatbot-old', createdAt: new Date('2026-01-01') },
      },
      {
        id: 'new',
        campaignId: 'campaign-new',
        status: 'DELIVERED',
        campaign: { skipRemainingMessagesOnReply: true, chatbotId: 'chatbot-new', createdAt: new Date('2026-01-02') },
      },
    ])).toBe('chatbot-new');
  });

  it('usa o chatbot da campanha quando a resposta chega no meio da sequência de bolhas', () => {
    const campaign = { skipRemainingMessagesOnReply: true, chatbotId: 'chatbot-ste', createdAt: new Date('2026-12-10') };
    expect(campaignChatbotForReply([
      { id: 'sending', campaignId: 'campaign-ste', status: 'QUEUED', lastBubblePosition: 0, campaign },
      { id: 'old', campaignId: 'campaign-sga', status: 'READ', campaign: { ...campaign, chatbotId: 'chatbot-sga', createdAt: new Date('2026-12-01') } },
    ])).toBe('chatbot-ste');
    expect(campaignChatbotForReply([
      { id: 'not-sent', campaignId: 'campaign-ste', status: 'QUEUED', lastBubblePosition: -1, campaign },
    ])).toBeNull();
  });

  it('extrai o ID da mensagem citada no contextInfo do evento', () => {
    expect(evolutionReplyProviderMessageId({
      contextInfo: {
        stanzaId: '3EB0C1E456BF121371A58E',
        quotedMessage: { conversation: 'Mensagem original' },
      },
      message: { conversation: 'Resposta do cliente' },
    })).toBe('3EB0C1E456BF121371A58E');
  });

  it('extrai o ID quando o contexto vem dentro de extendedTextMessage', () => {
    expect(evolutionReplyProviderMessageId({
      message: {
        extendedTextMessage: {
          text: 'Resposta',
          contextInfo: { stanzaId: 'provider-original' },
        },
      },
    })).toBe('provider-original');
  });

  it('ignora mensagens que não respondem outra mensagem', () => {
    expect(evolutionReplyProviderMessageId({ message: { conversation: 'Mensagem comum' } })).toBeNull();
  });
});

describe('mensagens apagadas', () => {
  it('preserva texto, tipo e dados anteriores ao marcar uma mensagem como apagada', () => {
    expect(deletedMessagePayload({
      type: 'image',
      text: 'Legenda original',
      payload: { provider: { key: { id: 'wa-1' } } },
    }, '2026-07-21T12:00:00.000Z')).toEqual({
      provider: { key: { id: 'wa-1' } },
      deleted: true,
      deletedAt: '2026-07-21T12:00:00.000Z',
      originalType: 'image',
      originalText: 'Legenda original',
    });
  });
});

describe('mensagens editadas no WhatsApp', () => {
  const lengthDelimited = (field: number, value: Buffer) => Buffer.concat([
    Buffer.from([(field << 3) | 2, value.length]),
    value,
  ]);

  it('decodifica e descriptografa o envelope MESSAGE_EDIT recente', () => {
    const targetProviderMessageId = 'ORIGINAL-1';
    const jid = '83953759293475@lid';
    const editedText = 'Texto editado no celular';
    const messageKey = Buffer.concat([
      lengthDelimited(1, Buffer.from('58738710982911@lid')),
      Buffer.from([0x10, 0x01]),
      lengthDelimited(3, Buffer.from(targetProviderMessageId)),
    ]);
    const extendedText = lengthDelimited(1, Buffer.from(editedText));
    const editedMessage = lengthDelimited(6, extendedText);
    const protocol = Buffer.concat([
      lengthDelimited(1, messageKey),
      Buffer.from([0x10, 0x0e]),
      lengthDelimited(14, editedMessage),
    ]);
    const plaintext = lengthDelimited(12, protocol);
    const messageSecret = Buffer.from(Array.from({ length: 32 }, (_, index) => index + 1));
    const iv = Buffer.from(Array.from({ length: 12 }, (_, index) => 20 + index));
    const key = Buffer.from(hkdfSync(
      'sha256',
      messageSecret,
      Buffer.alloc(0),
      Buffer.from(`${targetProviderMessageId}${jid}${jid}Message Edit`),
      32,
    ));
    const cipher = createCipheriv('aes-256-gcm', key, iv);
    const encryptedPayload = Buffer.concat([cipher.update(plaintext), cipher.final(), cipher.getAuthTag()]);
    const edit = {
      key: { id: 'EDIT-1', remoteJid: jid, fromMe: false },
      message: {
        secretEncryptedMessage: {
          targetMessageKey: { id: targetProviderMessageId, remoteJid: '58738710982911@lid', fromMe: true },
          secretEncType: 2,
          encIv: Object.fromEntries(iv.entries()),
          encPayload: Object.fromEntries(encryptedPayload.entries()),
        },
      },
    };
    const original = {
      key: { id: targetProviderMessageId, remoteJid: '554599225389@s.whatsapp.net', fromMe: false },
      message: {
        conversation: 'Texto original',
        messageContextInfo: { messageSecret: Object.fromEntries(messageSecret.entries()) },
      },
    };

    expect(evolutionSecretEditEnvelope(edit)).toMatchObject({
      providerMessageId: 'EDIT-1',
      targetProviderMessageId,
    });
    expect(decodeWhatsappSecretEdit(plaintext)).toEqual({ targetProviderMessageId, text: editedText });
    expect(decryptEvolutionSecretEdit(edit, original)).toEqual({
      providerMessageId: 'EDIT-1',
      targetProviderMessageId,
      text: editedText,
    });
  });

  it('entende o evento MESSAGES_EDITED tradicional da Evolution', () => {
    expect(evolutionEditedMessage({
      data: {
        key: { id: 'ORIGINAL-2' },
        type: 14,
        editedMessage: { extendedTextMessage: { text: 'Nova versão' } },
      },
    })).toEqual({ targetProviderMessageId: 'ORIGINAL-2', text: 'Nova versão' });
  });

  it('preserva a versão anterior e não duplica o mesmo evento', () => {
    const first = editedMessagePayload(
      { text: 'Antes', payload: { provider: { key: { id: 'ORIGINAL-3' } } } },
      'Depois',
      '2026-07-27T17:47:30.000Z',
      'EDIT-3',
    );
    expect(first).toMatchObject({
      edited: true,
      editedSource: 'WHATSAPP',
      editEventIds: ['EDIT-3'],
      editHistory: [{ text: 'Antes', editedAt: '2026-07-27T17:47:30.000Z', editedBy: null }],
    });
    expect(editedMessagePayload(
      { text: 'Depois', payload: first },
      'Depois',
      '2026-07-27T17:47:30.000Z',
      'EDIT-3',
    )).toBeNull();
  });
});

describe('tipos de mensagem da Evolution', () => {
  it('identifica botões e usa o texto da mensagem como conteúdo', () => {
    const message = {
      buttonsMessage: {
        contentText: 'Como podemos ajudar?',
        buttons: [{ buttonId: 'sales', buttonText: { displayText: 'Comercial' } }],
      },
    };
    expect(evolutionMessageType(message)).toBe('interactive');
    expect(evolutionMessageText(message)).toBe('Como podemos ajudar?');
    expect(isSynchronizableEvolutionMessage({
      key: { id: 'buttons-1', remoteJid: '554588433153@s.whatsapp.net', fromMe: true },
      messageTimestamp: 1785262532,
      message,
    }, new Date('2026-07-28T00:00:00.000Z'))).toBe(true);
  });

  it('extrai o conteúdo de templates com botão de link', () => {
    const message = {
      templateMessage: {
        fourRowTemplate: {
          contentText: 'Confira o resultado no link abaixo.',
          hydratedButtons: [{
            urlButton: { displayText: 'Ver resultado', url: 'https://example.com/resultado' },
          }],
        },
      },
    };
    expect(evolutionMessageType(message)).toBe('interactive');
    expect(evolutionMessageText(message)).toBe('Confira o resultado no link abaixo.');
    expect(isSynchronizableEvolutionMessage({
      key: { id: 'template-1', remoteJid: '554588433153@s.whatsapp.net', fromMe: false },
      messageTimestamp: 1785262532,
      message,
    }, new Date('2026-07-28T00:00:00.000Z'))).toBe(true);
  });

  it('usa o texto selecionado pelo cliente em respostas de botão', () => {
    const message = {
      buttonsResponseMessage: {
        selectedButtonId: 'support',
        selectedDisplayText: 'Suporte',
      },
    };
    expect(evolutionMessageType(message)).toBe('interactive');
    expect(evolutionMessageText(message)).toBe('Suporte');
  });

  it('identifica e sincroniza uma localização mesmo sem texto', () => {
    const message = {
      locationMessage: {
        degreesLatitude: -24.5588903,
        degreesLongitude: -54.0577961,
        jpegThumbnail: { 0: 255, 1: 216, 2: 255 },
      },
    };
    expect(evolutionMessageType(message)).toBe('location');
    expect(isSynchronizableEvolutionMessage({
      key: { id: 'location-1', remoteJid: '554588433153@s.whatsapp.net', fromMe: false },
      messageTimestamp: 1785262532,
      message,
    }, new Date('2026-07-28T00:00:00.000Z'))).toBe(true);
  });

  it('usa nome ou endereço de uma localização como prévia quando disponível', () => {
    expect(evolutionMessageText({
      locationMessage: {
        degreesLatitude: -24.55,
        degreesLongitude: -54.05,
        name: 'Escritório BZS',
      },
    })).toBe('Escritório BZS');
  });

  it('identifica um contato compartilhado e usa o nome como prévia', () => {
    const message = {
      contactMessage: {
        displayName: 'José Inácio',
        vcard: 'BEGIN:VCARD\nFN:José Inácio\nTEL;waid=553791911020:+55 37 99191-1020\nEND:VCARD',
      },
    };
    expect(evolutionMessageType(message)).toBe('contact');
    expect(evolutionMessageText(message)).toBe('José Inácio');
  });

  it('sincroniza contatos compartilhados recentes mesmo sem texto comum', () => {
    expect(isSynchronizableEvolutionMessage({
      key: { id: 'contact-1', remoteJid: '553791183525@s.whatsapp.net', fromMe: false },
      messageTimestamp: 1785159591,
      message: {
        contactMessage: {
          displayName: 'José Inácio',
          vcard: 'BEGIN:VCARD\nFN:José Inácio\nTEL;waid=553791911020:+55 37 99191-1020\nEND:VCARD',
        },
      },
    }, new Date('2026-07-27T13:38:00.000Z'))).toBe(true);
  });

  it('identifica figurinhas como mídia própria', () => {
    expect(evolutionMessageType({ stickerMessage: { mimetype: 'image/webp' } })).toBe('sticker');
  });

  it('extrai a legenda de documentos encapsulados', () => {
    const message = { documentWithCaptionMessage: { message: { documentMessage: { fileName: 'arquivo.pdf', caption: 'Texto do arquivo' } } } };
    expect(evolutionMessageType(message)).toBe('document');
    expect(evolutionMessageText(message)).toBe('Texto do arquivo');
  });

  it('encontra a cópia posterior do mesmo arquivo quando ela contém a legenda', () => {
    const original = {
      key: { id: 'original', fromMe: false },
      messageTimestamp: 100,
      message: { documentMessage: { fileName: 'Proposta.pdf', fileSha256: { 0: 1, 1: 2 } } },
    };
    const match = evolutionMediaCaptionCandidate(original, [{
      key: { id: 'with-caption', fromMe: false },
      messageTimestamp: 119,
      message: { documentMessage: { fileName: 'Proposta.pdf', fileSha256: { 0: 1, 1: 2 }, caption: 'Segue a proposta' } },
    }]);

    expect(match).toMatchObject({ text: 'Segue a proposta', candidate: { key: { id: 'with-caption' } } });
  });

  it('diferencia uma mensagem anterior com legenda de uma cópia posterior do provedor', () => {
    expect(evolutionCaptionRelation({ messageTimestamp: 120 }, { messageTimestamp: 115 })).toBe('companion');
    expect(evolutionCaptionRelation({ messageTimestamp: 120 }, { messageTimestamp: 135 })).toBe('replacement');
  });

  it('preserva a data original ao sincronizar uma mensagem que não teve webhook', () => {
    expect(evolutionMessageDate({ messageTimestamp: 1784639348 }).toISOString()).toBe('2026-07-21T13:09:08.000Z');
  });

  it('sincroniza um documento recente com texto mesmo sem webhook', () => {
    expect(isSynchronizableEvolutionMessage({
      key: { id: '3EB0C4B322F23822E3BEDD', remoteJid: '554599225389@s.whatsapp.net', fromMe: true },
      messageTimestamp: 1784639348,
      message: { documentMessage: { fileName: 'arquivo.pdf', caption: 'oi' } },
    }, new Date('2026-07-21T13:08:00.000Z'))).toBe(true);
  });

  it('não importa mensagens anteriores à janela incremental', () => {
    expect(isSynchronizableEvolutionMessage({
      key: { id: 'antiga', remoteJid: '554599225389@s.whatsapp.net' },
      messageTimestamp: 1784639348,
      message: { documentMessage: { fileName: 'arquivo.pdf', caption: 'oi' } },
    }, new Date('2026-07-21T13:10:00.000Z'))).toBe(false);
  });
});

describe('sincronização incremental da Evolution', () => {
  it('reduz a frequência gradualmente quando a instância permanece ociosa', () => {
    expect(nextEvolutionSyncDelay(5_000, false)).toBe(7_500);
    expect(nextEvolutionSyncDelay(10_000, false)).toBe(15_000);
    expect(nextEvolutionSyncDelay(60_000, false)).toBe(15_000);
  });

  it('volta ao intervalo rápido quando encontra atividade', () => {
    expect(nextEvolutionSyncDelay(60_000, true)).toBe(5_000);
  });

  it('detecta alteração de legenda sem reconsultar o banco quando nada mudou', () => {
    const base = [{
      key: { id: 'message-1' },
      messageTimestamp: 123,
      message: { documentMessage: { fileName: 'arquivo.pdf' } },
    }];
    const captioned = [{
      ...base[0],
      message: { documentMessage: { fileName: 'arquivo.pdf', caption: 'Legenda' } },
    }];

    expect(evolutionMessagesFingerprint(base)).toBe(evolutionMessagesFingerprint(base));
    expect(evolutionMessagesFingerprint(captioned)).not.toBe(evolutionMessagesFingerprint(base));
  });

  it('reconcilia uma legenda que chegou depois do arquivo', () => {
    expect(evolutionMessageNeedsReconciliation(
      { type: 'document', text: null, media: [{ id: 'media-1' }] },
      { message: { documentMessage: { fileName: 'arquivo.pdf', caption: 'Legenda tardia' } } },
    )).toBe(true);
  });

  it('tenta recuperar uma midia conhecida que ainda nao foi armazenada', () => {
    expect(evolutionMessageNeedsReconciliation(
      { type: 'image', text: null, media: [] },
      { message: { imageMessage: { mimetype: 'image/jpeg' } } },
    )).toBe(true);
  });

  it('ignora uma mensagem conhecida que ja esta completa', () => {
    expect(evolutionMessageNeedsReconciliation(
      { type: 'document', text: 'Legenda', media: [{ id: 'media-1' }] },
      { message: { documentMessage: { fileName: 'arquivo.pdf', caption: 'Legenda' } } },
    )).toBe(false);
  });
});
