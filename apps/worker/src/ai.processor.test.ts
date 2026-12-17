import { afterEach, describe, expect, it, vi } from 'vitest';
import { createCipheriv, createHash, randomBytes } from 'node:crypto';
import {
  AiGenerationProcessor,
  generateInPortuguese,
  isProbablyEnglishText,
  isSilentChatbotReply,
  typingDelayMs,
  chatbotReplyMessages,
  withoutTrailingPeriod,
  nextAiFollowUp,
  aiMaterialsInstructions,
  materialMessageType,
  messageLine,
  splitTranscript,
  validateChatbotDecision,
  validateFollowUpSuggestion,
  validateImprovedMessage,
  validateSuggestedReply,
  validateSummary,
} from './ai.processor.js';

function encryptTestSecret(value: string, secret: string) {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', createHash('sha256').update(secret).digest(), iv);
  const encrypted = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]);
  return `v1.${iv.toString('base64url')}.${cipher.getAuthTag().toString('base64url')}.${encrypted.toString('base64url')}`;
}

afterEach(() => vi.unstubAllEnvs());

describe('processamento estruturado da IA', () => {
  it('divide conversas longas sem perder nem reordenar mensagens', () => {
    const lines = ['primeira mensagem', 'segunda mensagem', 'terceira mensagem'];
    expect(splitTranscript(lines, 35)).toEqual(['primeira mensagem\nsegunda mensagem', 'terceira mensagem']);
  });

  it('normaliza um resumo válido', () => {
    expect(validateSummary({
      overview: '  Conversa comercial ', need: ' Integração ', commitments: [' Retornar '], nextSteps: [], pending: [' Preço '],
    })).toEqual({ overview: 'Conversa comercial', need: 'Integração', commitments: ['Retornar'], nextSteps: [], pending: ['Preço'] });
  });

  it('distingue uma saída claramente inglesa de um resumo em português', () => {
    expect(isProbablyEnglishText('The customer requested information about the system and the next steps are pending.')).toBe(true);
    expect(isProbablyEnglishText('O cliente solicitou informações sobre o sistema e os próximos passos estão pendentes.')).toBe(false);
  });

  it('refaz em português uma geração inicialmente escrita em inglês', async () => {
    const generate = vi.fn()
      .mockResolvedValueOnce({ data: { reply: 'Hello, how can I help you with this system?' }, model: 'gpt-5.6-luna', metrics: {}, sources: [] })
      .mockResolvedValueOnce({ data: { reply: 'Olá, como posso ajudar com este sistema?' }, model: 'gpt-5.6-luna', metrics: {}, sources: [] });

    await expect(generateInPortuguese<{ reply: string }>({ generate } as never, {
      system: 'Responda ao cliente.', prompt: 'O cliente disse olá.', schema: { type: 'object' }, timeoutMs: 1_000,
    }, (data) => data.reply)).resolves.toMatchObject({ data: { reply: 'Olá, como posso ajudar com este sistema?' } });

    expect(generate).toHaveBeenCalledTimes(2);
    expect(generate).toHaveBeenNthCalledWith(1, expect.objectContaining({ system: expect.stringContaining('exclusivamente em português do Brasil') }));
    expect(generate).toHaveBeenNthCalledWith(2, expect.objectContaining({ prompt: expect.stringContaining('foi escrita em inglês e foi rejeitada') }));
  });

  it('rejeita respostas incompletas ou confiança fora do intervalo', () => {
    expect(() => validateSuggestedReply({ reply: '' })).toThrow(/resposta sugerida/);
    expect(() => validateImprovedMessage({ reply: 'a'.repeat(4_097) })).toThrow(/excede 4096/);
    expect(() => validateChatbotDecision({ reply: 'Olá', action: 'continue', confidence: 1.2, proposal: {} })).toThrow(/confiança/);
  });

  it('melhora o texto do composer sem carregar o histórico da conversa', async () => {
    vi.stubEnv('AI_ASSISTANT_ENABLED', 'true');
    const generation = {
      id: 'generation-improvement', organizationId: 'org-1', conversationId: 'conversation-1', chatbotSessionId: null,
      type: 'MESSAGE_IMPROVEMENT', status: 'PENDING', input: { message: 'oi td bem consegue mandar proposta' },
    };
    const update = vi.fn().mockResolvedValue({});
    const db = {
      conversationAiGeneration: {
        findUnique: vi.fn().mockResolvedValue(generation),
        updateMany: vi.fn().mockResolvedValue({ count: 1 }),
        update,
      },
      organizationAiSettings: { findUnique: vi.fn().mockResolvedValue({ enabled: true, globalInstructions: 'Use um tom cordial.', model: 'gpt-5.6-luna' }) },
    };
    const ai = { generate: vi.fn().mockResolvedValue({
      data: { reply: 'Olá, tudo bem? Você consegue me enviar a proposta?' },
      model: 'gpt-5.6-luna', metrics: {}, sources: [],
    }) };
    const processor = new AiGenerationProcessor(db as never, {} as never, {} as never, {} as never, {} as never, ai as never);

    await expect(processor.process({ data: { generationId: 'generation-improvement' } } as never)).resolves.toMatchObject({
      payload: { conversationId: 'conversation-1', generationId: 'generation-improvement', status: 'COMPLETED' },
    });

    expect(ai.generate).toHaveBeenCalledWith(expect.objectContaining({
      system: expect.stringContaining('Não responda à mensagem: apenas a reescreva'),
      prompt: expect.stringContaining('oi td bem consegue mandar proposta'),
      validate: validateImprovedMessage,
    }));
    expect(update).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: 'generation-improvement' },
      data: expect.objectContaining({ status: 'COMPLETED', result: { reply: 'Olá, tudo bem? Você consegue me enviar a proposta?' } }),
    }));
    expect(db).not.toHaveProperty('message');
  });

  it('normaliza as mensagens de follow-up e respeita a quantidade pedida', () => {
    expect(validateFollowUpSuggestion({ messages: [{ text: ' Oi {{nome}} ' }, { text: '  ' }, { text: 'Segunda' }, { text: 'Terceira' }] }, 2))
      .toEqual({ messages: [{ text: 'Oi {{nome}}' }, { text: 'Segunda' }] });
    expect(() => validateFollowUpSuggestion({ messages: [{ text: ' ' }] }, 1)).toThrow(/nenhuma mensagem/);
    expect(() => validateFollowUpSuggestion({ reply: 'x' }, 1)).toThrow(/lista de mensagens/);
  });

  it('gera mensagens de follow-up a partir do histórico da conversa', async () => {
    vi.stubEnv('AI_ASSISTANT_ENABLED', 'true');
    const generation = {
      id: 'generation-follow-up', organizationId: 'org-1', conversationId: 'conversation-1', chatbotSessionId: null,
      type: 'FOLLOW_UP_SUGGESTION', status: 'PENDING', sourceLastMessageId: 'message-2',
      input: { messageCount: 2, instructions: 'Retomar a proposta com {{nome}} na {{dia_semana}}', scheduledAt: '2026-11-10T12:00:00.000Z', assigneeId: 'user-1' },
    };
    const update = vi.fn().mockResolvedValue({});
    const findMany = vi.fn().mockResolvedValue([
      { id: 'message-2', direction: 'OUTBOUND', type: 'text', text: 'Segue a proposta em anexo.', transcriptionText: null, createdAt: new Date('2026-11-05T10:01:00.000Z'), media: [] },
      { id: 'message-1', direction: 'INBOUND', type: 'text', text: 'Pode me mandar a proposta?', transcriptionText: null, createdAt: new Date('2026-11-05T10:00:00.000Z'), media: [] },
    ]);
    const db = {
      conversationAiGeneration: {
        findUnique: vi.fn().mockResolvedValue(generation),
        findFirst: vi.fn().mockResolvedValue(null),
        updateMany: vi.fn().mockResolvedValue({ count: 1 }),
        update,
      },
      conversation: { findUnique: vi.fn().mockResolvedValue({ assigneeId: 'user-1', contact: { id: 'contact-1', name: 'Maria', companies: [] }, chatbotSession: null }) },
      organizationAiSettings: { findUnique: vi.fn().mockResolvedValue({ enabled: true, globalInstructions: '' }) },
      aiKnowledgeDocument: { findFirst: vi.fn().mockResolvedValue(null) },
      quickReply: { findMany: vi.fn().mockResolvedValue([]) },
      organization: { findUnique: vi.fn().mockResolvedValue(null) },
      message: { findMany },
    };
    const ai = { generate: vi.fn().mockResolvedValue({
      data: { messages: [{ text: '{{saudacao}}, {{nome}}! Conseguiu ver a proposta?' }, { text: 'Fico à disposição caso tenha dúvidas.' }] },
      model: 'gpt-5.6-luna', metrics: {}, sources: [],
    }) };
    const processor = new AiGenerationProcessor(db as never, {} as never, {} as never, {} as never, {} as never, ai as never);

    await expect(processor.process({ data: { generationId: 'generation-follow-up' } } as never)).resolves.toMatchObject({
      payload: { generationId: 'generation-follow-up', status: 'COMPLETED' },
    });
    expect(findMany).toHaveBeenCalledWith(expect.objectContaining({ take: 40 }));
    const options = ai.generate.mock.calls[0][0];
    expect(options.prompt).toMatch(/Cliente: Pode me mandar a proposta\?[\s\S]*BZS: Segue a proposta em anexo\./);
    expect(options.prompt).toContain('Gere exatamente 2 mensagens');
    expect(options.prompt).toContain('Retomar a proposta com \\"Maria\\" na {{dia_semana}}');
    expect(options.system).toContain('{{dia_semana}} (dia da semana no momento do envio');
    expect(options.validate({ messages: [{ text: 'a' }, { text: 'b' }, { text: 'c' }] })).toEqual({ messages: [{ text: 'a' }, { text: 'b' }] });
    expect(update).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: 'generation-follow-up' },
      data: expect.objectContaining({
        status: 'COMPLETED',
        result: { messages: [{ text: '{{saudacao}}, {{nome}}! Conseguiu ver a proposta?' }, { text: 'Fico à disposição caso tenha dúvidas.' }], knowledgeSources: [] },
      }),
    }));
  });

  it('mantém somente propostas textuais declaradas pelo modelo', () => {
    expect(validateChatbotDecision({
      reply: 'Vou entender melhor.', action: 'continue', confidence: 0.82,
      proposal: { name: ' Maria ', email: null, companyName: ' BZS ', unknown: 'ignorar' },
    })).toEqual({ reply: 'Vou entender melhor', messages: ['Vou entender melhor'], action: 'continue', confidence: 0.82, proposal: { name: 'Maria', companyName: 'BZS' }, materials: [], followUp: { mode: 'none', at: null, reason: null } });
  });

  it('aguarda e agenda a transcrição antes de resumir um áudio', async () => {
    vi.stubEnv('AI_ASSISTANT_ENABLED', 'true');
    const generation = {
      id: 'generation-1', organizationId: 'org-1', conversationId: 'conversation-1', chatbotSessionId: null,
      type: 'SUMMARY', status: 'PENDING', input: {}, sourceLastMessageId: 'message-1',
    };
    const update = vi.fn().mockResolvedValue({});
    const db = {
      conversationAiGeneration: {
        findUnique: vi.fn().mockResolvedValue(generation),
        updateMany: vi.fn().mockResolvedValue({ count: 1 }),
        update,
      },
      conversation: { findUnique: vi.fn().mockResolvedValue({ assigneeId: 'user-1', contact: { id: 'contact-1', name: 'Maria', companies: [] }, chatbotSession: null }) },
      organizationAiSettings: { findUnique: vi.fn().mockResolvedValue({ enabled: true }) },
      aiKnowledgeDocument: { findFirst: vi.fn().mockResolvedValue(null) },
      quickReply: { findMany: vi.fn().mockResolvedValue([]) },
      organization: { findUnique: vi.fn().mockResolvedValue(null) },
      message: { findMany: vi.fn().mockResolvedValue([{ id: 'message-1', direction: 'INBOUND', type: 'audio', text: null, transcriptionText: null, createdAt: new Date(), media: [] }]) },
    };
    const aiQueue = { add: vi.fn().mockResolvedValue({}) };
    const transcriptionQueue = { add: vi.fn().mockResolvedValue({}) };
    const ai = { model: 'test', generate: vi.fn() };
    const processor = new AiGenerationProcessor(db as never, aiQueue as never, {} as never, {} as never, transcriptionQueue as never, ai as never);

    await expect(processor.process({ data: { generationId: 'generation-1' } } as never)).resolves.toMatchObject({ payload: { status: 'WAITING_INPUT' } });
    expect(transcriptionQueue.add).toHaveBeenCalledWith('transcribe-audio', { messageId: 'message-1' }, expect.objectContaining({ jobId: 'transcription-message-1' }));
    expect(update).toHaveBeenCalledWith(expect.objectContaining({ where: { id: 'generation-1' }, data: expect.objectContaining({ status: 'WAITING_INPUT' }) }));
    expect(aiQueue.add).toHaveBeenCalledWith('generate', { generationId: 'generation-1' }, expect.objectContaining({ delay: 5_000 }));
    expect(ai.generate).not.toHaveBeenCalled();
  });

  it('gera e enfileira a resposta do chatbot a partir do áudio transcrito', async () => {
    vi.stubEnv('AI_ASSISTANT_ENABLED', 'true');
    const startedAt = new Date('2026-08-24T18:00:00.000Z');
    const audio = {
      id: 'audio-1', direction: 'INBOUND', type: 'audio', text: null,
      transcriptionStatus: 'COMPLETED',
      transcriptionText: 'Preciso integrar o WhatsApp ao meu sistema.',
      transcriptionError: null,
      createdAt: startedAt,
      media: [{ filename: 'audio.ogg', contentType: 'audio/ogg' }],
    };
    const generation = {
      id: 'generation-audio', organizationId: 'org-1', conversationId: 'conversation-1', chatbotSessionId: 'session-1',
      type: 'CHATBOT_REPLY', status: 'PENDING',
      input: { nodeId: 'ai-1', nextNodeId: 'handoff-1', turnCount: 1, maxInteractions: 6, minimumConfidence: 65 },
      sourceLastMessageId: 'audio-1',
    };
    const conversation = {
      id: 'conversation-1', organizationId: 'org-1', instanceId: 'instance-1', assigneeId: null, teamId: null,
      contact: { id: 'contact-1', name: 'Maria', phone: '+5545999999999', email: null, jobTitle: null, companies: [] },
      chatbotSession: { id: 'session-1', context: {}, startedAt },
    };
    const generationUpdate = vi.fn().mockResolvedValue({});
    const messageCreate = vi.fn().mockResolvedValue({});
    const db = {
      conversationAiGeneration: {
        findUnique: vi.fn().mockImplementation((query) => query.select ? { status: 'RUNNING' } : generation),
        updateMany: vi.fn().mockResolvedValue({ count: 1 }),
        update: generationUpdate,
      },
      conversation: {
        findUnique: vi.fn().mockImplementation((query) => query.include
          ? conversation
          : query.select?.contact
            ? conversation
            : { assigneeId: null }),
      },
      organizationAiSettings: { findUnique: vi.fn().mockResolvedValue({ enabled: true, globalInstructions: '', model: 'gpt-5.6-luna' }) },
      aiKnowledgeDocument: { findFirst: vi.fn().mockResolvedValue(null) },
      quickReply: { findMany: vi.fn().mockResolvedValue([]) },
      organization: { findUnique: vi.fn().mockResolvedValue(null) },
      message: {
        findFirst: vi.fn().mockResolvedValue({ id: 'audio-1' }),
        findMany: vi.fn().mockResolvedValue([audio]),
        create: messageCreate,
      },
      chatbotSession: { update: vi.fn().mockResolvedValue({}) },
    };
    const outboundQueue = { add: vi.fn().mockResolvedValue({}) };
    const transcriptionQueue = { add: vi.fn().mockResolvedValue({}) };
    const ai = {
      generate: vi.fn().mockResolvedValue({
        data: { reply: 'Claro! Qual sistema você usa hoje?', action: 'continue', confidence: 0.92, proposal: null },
        model: 'gpt-5.6-luna', metrics: {}, sources: [],
      }),
    };
    const processor = new AiGenerationProcessor(
      db as never,
      { add: vi.fn() } as never,
      outboundQueue as never,
      { add: vi.fn() } as never,
      transcriptionQueue as never,
      ai as never,
    );

    await expect(processor.process({ data: { generationId: 'generation-audio' } } as never)).resolves.toMatchObject({
      payload: { status: 'COMPLETED' },
    });

    expect(ai.generate).toHaveBeenCalledWith(expect.objectContaining({
      prompt: expect.stringContaining('Cliente: Preciso integrar o WhatsApp ao meu sistema.'),
    }));
    expect(transcriptionQueue.add).not.toHaveBeenCalled();
    expect(messageCreate).toHaveBeenCalledWith({ data: expect.objectContaining({
      direction: 'OUTBOUND',
      type: 'text',
      text: 'Claro! Qual sistema você usa hoje?',
    }) });
    expect(outboundQueue.add).toHaveBeenCalledWith(
      'send-message',
      expect.objectContaining({ messageId: expect.any(String) }),
      expect.objectContaining({ attempts: 5 }),
    );
    expect(generationUpdate).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: 'generation-audio' },
      data: expect.objectContaining({ status: 'COMPLETED' }),
    }));
  });

  it('substitui variáveis do contato e do chatbot nas instruções e na resposta da IA', async () => {
    vi.stubEnv('AI_ASSISTANT_ENABLED', 'true');
    const startedAt = new Date('2026-08-24T18:00:00.000Z');
    const inbound = {
      id: 'message-1', direction: 'INBOUND', type: 'text', text: 'Quero saber do plano', transcriptionStatus: null,
      transcriptionText: null, transcriptionError: null, createdAt: startedAt, media: [],
    };
    const generation = {
      id: 'generation-vars', organizationId: 'org-1', conversationId: 'conversation-1', chatbotSessionId: 'session-1',
      type: 'CHATBOT_REPLY', status: 'PENDING', sourceLastMessageId: 'message-1',
      input: {
        nodeId: 'ai-1', nextNodeId: 'handoff-1', turnCount: 1, maxInteractions: 6, minimumConfidence: 65,
        objective: 'Qualificar {{empresa}} pelo CNPJ {{cnpj}}', instructions: 'Trate {{nome}} pelo nome. Pedido: {{mensagem}}',
        transferCriteria: 'Transfira se {{resposta.status}} for inativo',
      },
    };
    const contact = {
      id: 'contact-1', name: 'Maria', phone: '+5545999999999', email: null, jobTitle: null,
      companies: [{ company: { name: 'BZS Tecnologia' } }],
    };
    const conversation = {
      id: 'conversation-1', organizationId: 'org-1', instanceId: 'instance-1', assigneeId: null, teamId: null, contact,
      chatbotSession: { id: 'session-1', startedAt, context: { variables: { cnpj: '12.345.678/0001-90', resposta: { status: 'ativo' } } } },
    };
    const messageCreate = vi.fn().mockResolvedValue({});
    const db = {
      conversationAiGeneration: {
        findUnique: vi.fn().mockImplementation((query) => query.select ? { status: 'RUNNING' } : generation),
        updateMany: vi.fn().mockResolvedValue({ count: 1 }),
        update: vi.fn().mockResolvedValue({}),
      },
      conversation: { findUnique: vi.fn().mockImplementation((query) => query.include || query.select?.contact ? conversation : { assigneeId: null }) },
      organizationAiSettings: { findUnique: vi.fn().mockResolvedValue({ enabled: true, globalInstructions: 'Atenda {{nome}} ({{telefone}}) e cumprimente com {{saudacao}}. Hoje é {{dia_semana}}.', model: 'gpt-5.6-luna' }) },
      aiKnowledgeDocument: { findFirst: vi.fn().mockResolvedValue(null) },
      quickReply: { findMany: vi.fn().mockResolvedValue([]) },
      organization: { findUnique: vi.fn().mockResolvedValue(null) },
      message: { findFirst: vi.fn().mockResolvedValue({ id: 'message-1' }), findMany: vi.fn().mockResolvedValue([inbound]), create: messageCreate },
      chatbotSession: { update: vi.fn().mockResolvedValue({}) },
    };
    const ai = { generate: vi.fn().mockResolvedValue({
      data: { reply: '{{saudacao}}, {{nome}}! Confirma o CNPJ {{cnpj}}?', action: 'continue', confidence: 0.9, proposal: null },
      model: 'gpt-5.6-luna', metrics: {}, sources: [],
    }) };
    const processor = new AiGenerationProcessor(db as never, { add: vi.fn() } as never, { add: vi.fn().mockResolvedValue({}) } as never, { add: vi.fn() } as never, { add: vi.fn() } as never, ai as never);

    await expect(processor.process({ data: { generationId: 'generation-vars' } } as never)).resolves.toMatchObject({ payload: { status: 'COMPLETED' } });

    const { system } = ai.generate.mock.calls[0][0];
    expect(system).toContain('Atenda "Maria" ("+5545999999999") e cumprimente com {{saudacao}}.');
    expect(system).toMatch(/Hoje é "(Segunda|Terça|Quarta|Quinta|Sexta)-feira"\.|Hoje é "(Sábado|Domingo)"\./);
    expect(system).toContain('Objetivo deste bloco: Qualificar "BZS Tecnologia" pelo CNPJ "12.345.678/0001-90"');
    expect(system).toContain('Instruções: Trate "Maria" pelo nome. Pedido: "Quero saber do plano"');
    expect(system).toContain('Critérios de transferência: Transfira se "ativo" for inativo');
    expect(messageCreate).toHaveBeenCalledWith({ data: expect.objectContaining({
      text: expect.stringMatching(/^(Bom dia|Boa tarde|Boa noite), Maria! Confirma o CNPJ 12\.345\.678\/0001-90\?$/),
    }) });
  });

  it('descarta a resposta automática se um atendente assumir durante a geração', async () => {
    vi.stubEnv('AI_ASSISTANT_ENABLED', 'true');
    vi.stubEnv('ENCRYPTION_KEY', 'segredo-de-criptografia-do-teste');
    const sessionStartedAt = new Date('2026-08-18T14:00:01.000Z');
    const firstInbound = {
      id: 'message-initial', direction: 'INBOUND', type: 'text', text: 'Olá', transcriptionText: null,
      createdAt: new Date('2026-08-18T14:00:00.000Z'), media: [],
    };
    const currentInbound = {
      id: 'message-1', direction: 'INBOUND', type: 'text', text: 'Quero ajuda', transcriptionText: null,
      createdAt: new Date('2026-08-18T14:01:00.000Z'), media: [],
    };
    const generation = {
      id: 'generation-2', organizationId: 'org-1', conversationId: 'conversation-1', chatbotSessionId: 'session-1',
      type: 'CHATBOT_REPLY', status: 'PENDING', input: { nodeId: 'ai-1', turnCount: 1, maxInteractions: 6, minimumConfidence: 65 },
      sourceLastMessageId: 'message-1',
    };
    const update = vi.fn().mockResolvedValue({});
    const db = {
      conversationAiGeneration: {
        findUnique: vi.fn().mockResolvedValueOnce(generation).mockResolvedValueOnce({ status: 'CANCELLED' }),
        updateMany: vi.fn().mockResolvedValue({ count: 1 }),
        update,
      },
      conversation: {
        findUnique: vi.fn()
          .mockResolvedValueOnce({ assigneeId: null, contact: { id: 'contact-1', name: 'Maria', email: null, jobTitle: null, companies: [] }, chatbotSession: { id: 'session-1', context: {}, startedAt: sessionStartedAt } })
          .mockResolvedValueOnce({ assigneeId: 'human-1' }),
      },
      organizationAiSettings: { findUnique: vi.fn().mockResolvedValue({
        enabled: true,
        globalInstructions: '',
        fallbackMessage: 'Transferindo.',
        model: 'gpt-5.6-terra',
        openAiVectorStoreId: 'vs-1',
        openAiApiKeyEncrypted: encryptTestSecret('chave-da-organizacao', 'segredo-de-criptografia-do-teste'),
      }) },
      aiKnowledgeDocument: { findFirst: vi.fn().mockResolvedValue({ id: 'knowledge-1' }) },
      quickReply: { findMany: vi.fn().mockResolvedValue([]) },
      organization: { findUnique: vi.fn().mockResolvedValue(null) },
      message: {
        findFirst: vi.fn().mockResolvedValue({ id: 'message-initial' }),
        findMany: vi.fn().mockResolvedValueOnce([currentInbound]).mockResolvedValueOnce([firstInbound]),
      },
    };
    const outboundQueue = { add: vi.fn() };
    const ai = { model: 'test', generate: vi.fn().mockResolvedValue({ data: { reply: 'Claro!', action: 'continue', confidence: 0.9, proposal: {} }, model: 'test', metrics: {}, sources: [{ fileId: 'file-1', filename: 'catalogo.pdf' }] }) };
    const processor = new AiGenerationProcessor(db as never, {} as never, outboundQueue as never, {} as never, {} as never, ai as never);

    await processor.process({ data: { generationId: 'generation-2' } } as never);

    expect(update).toHaveBeenCalledWith({ where: { id: 'generation-2' }, data: expect.objectContaining({ status: 'CANCELLED' }) });
    expect(outboundQueue.add).not.toHaveBeenCalled();
    expect(db.message.findMany).toHaveBeenNthCalledWith(1, expect.objectContaining({
      where: { conversationId: 'conversation-1', createdAt: { gte: sessionStartedAt } },
      take: 12,
    }));
    expect(ai.generate).toHaveBeenCalledWith(expect.objectContaining({
      prompt: expect.stringContaining('Cliente: Olá'),
    }));
    expect(ai.generate).toHaveBeenCalledWith(expect.objectContaining({
      prompt: expect.stringContaining('Cliente: Quero ajuda'),
      model: 'gpt-5.6-terra',
      apiKey: 'chave-da-organizacao',
      vectorStoreId: 'vs-1',
    }));
  });

  it('reconhece o marcador de silêncio da IA', () => {
    expect(isSilentChatbotReply('[SEM_RESPOSTA]')).toBe(true);
    expect(isSilentChatbotReply(' [ sem_resposta ] ')).toBe(true);
    expect(isSilentChatbotReply('SEM_RESPOSTA')).toBe(true);
    expect(isSilentChatbotReply('Mensagem automática detectada. [SEM_RESPOSTA]')).toBe(true);
    expect(isSilentChatbotReply('Olá! Sem resposta do financeiro ainda?')).toBe(false);
  });

  it('não envia nada ao cliente quando a IA responde [SEM_RESPOSTA]', async () => {
    vi.stubEnv('AI_ASSISTANT_ENABLED', 'true');
    const startedAt = new Date('2026-12-02T14:00:00.000Z');
    const inbound = {
      id: 'message-1', direction: 'INBOUND', type: 'text', text: 'Digite 1 para vendas, 2 para suporte', transcriptionStatus: null,
      transcriptionText: null, transcriptionError: null, createdAt: startedAt, media: [],
    };
    const generation = {
      id: 'generation-silent', organizationId: 'org-1', conversationId: 'conversation-1', chatbotSessionId: 'session-1',
      type: 'CHATBOT_REPLY', status: 'PENDING', sourceLastMessageId: 'message-1',
      input: { nodeId: 'ai-1', nextNodeId: 'handoff-1', turnCount: 1, maxInteractions: 6, minimumConfidence: 65 },
    };
    const conversation = {
      id: 'conversation-1', organizationId: 'org-1', instanceId: 'instance-1', assigneeId: null, teamId: null,
      contact: { id: 'contact-1', name: 'Maria', phone: '+5545999999999', email: null, jobTitle: null, companies: [] },
      chatbotSession: { id: 'session-1', startedAt, context: {} },
    };
    const generationUpdate = vi.fn().mockResolvedValue({});
    const db = {
      conversationAiGeneration: {
        findUnique: vi.fn().mockImplementation((query) => query.select ? { status: 'RUNNING' } : generation),
        updateMany: vi.fn().mockResolvedValue({ count: 1 }),
        update: generationUpdate,
      },
      conversation: { findUnique: vi.fn().mockImplementation((query) => query.include || query.select?.contact ? conversation : { assigneeId: null }) },
      organizationAiSettings: { findUnique: vi.fn().mockResolvedValue({ enabled: true, globalInstructions: 'Em bots, envie somente [SEM_RESPOSTA].', model: 'gpt-5.6-luna' }) },
      aiKnowledgeDocument: { findFirst: vi.fn().mockResolvedValue(null) },
      quickReply: { findMany: vi.fn().mockResolvedValue([]) },
      organization: { findUnique: vi.fn().mockResolvedValue(null) },
      message: { findFirst: vi.fn().mockResolvedValue({ id: 'message-1' }), findMany: vi.fn().mockResolvedValue([inbound]), create: vi.fn() },
      conversationEvent: { create: vi.fn().mockResolvedValue({}) },
      chatbotSession: { update: vi.fn().mockResolvedValue({}) },
    };
    const outboundQueue = { add: vi.fn() };
    const ai = { generate: vi.fn().mockResolvedValue({
      data: { reply: '[SEM_RESPOSTA]', action: 'continue', confidence: 0.95, proposal: null },
      model: 'gpt-5.6-luna', metrics: {}, sources: [],
    }) };
    const processor = new AiGenerationProcessor(db as never, { add: vi.fn() } as never, outboundQueue as never, { add: vi.fn() } as never, { add: vi.fn() } as never, ai as never);

    await expect(processor.process({ data: { generationId: 'generation-silent' } } as never)).resolves.toMatchObject({ payload: { status: 'COMPLETED' } });

    expect(db.message.create).not.toHaveBeenCalled();
    expect(outboundQueue.add).not.toHaveBeenCalled();
    expect(db.conversationEvent.create).toHaveBeenCalledWith({ data: expect.objectContaining({ type: 'ai_silent', conversationId: 'conversation-1' }) });
    expect(generationUpdate).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: 'generation-silent' },
      data: expect.objectContaining({ status: 'COMPLETED', result: expect.objectContaining({ silent: true }) }),
    }));
    expect(db.chatbotSession.update).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ status: 'WAITING' }) }));
  });

  it('mapeia o tipo de mensagem pelo arquivo do material', () => {
    expect(materialMessageType('application/pdf')).toBe('document');
    expect(materialMessageType('image/png')).toBe('image');
    expect(materialMessageType('video/mp4')).toBe('video');
    expect(materialMessageType('audio/ogg')).toBe('audio');
    expect(materialMessageType(null)).toBe('text');
  });

  it('descreve materiais disponíveis e já enviados no prompt', () => {
    const base = { text: null, media: null, quickReplyId: 'q', usage: 'Quando pedirem' };
    const text = aiMaterialsInstructions([
      { ...base, key: 'M1', title: 'Apresentação', alreadySent: false },
      { ...base, key: 'M2', title: 'Site', alreadySent: true },
    ]);
    expect(text).toContain('- M1: Apresentação. Quando usar: Quando pedirem');
    expect(text).not.toContain('M2:');
    expect(text).toContain('Já enviados nesta conversa (não envie de novo): Site.');
    expect(aiMaterialsInstructions([])).toBe('');
  });

  it('envia o material escolhido pela IA depois da resposta e não oferece de novo o que já foi enviado', async () => {
    vi.stubEnv('AI_ASSISTANT_ENABLED', 'true');
    const startedAt = new Date('2026-12-02T14:00:00.000Z');
    const inbound = {
      id: 'message-1', direction: 'INBOUND', type: 'text', text: 'Me manda uma apresentação de vocês', transcriptionStatus: null,
      transcriptionText: null, transcriptionError: null, createdAt: startedAt, media: [],
    };
    const generation = {
      id: 'generation-material', organizationId: 'org-1', conversationId: 'conversation-1', chatbotSessionId: 'session-1',
      type: 'CHATBOT_REPLY', status: 'PENDING', sourceLastMessageId: 'message-1',
      input: { nodeId: 'ai-1', nextNodeId: 'handoff-1', turnCount: 1, maxInteractions: 6, minimumConfidence: 65 },
    };
    const conversation = {
      id: 'conversation-1', organizationId: 'org-1', instanceId: 'instance-1', assigneeId: null, teamId: null,
      contact: { id: 'contact-1', name: 'Maria', phone: '+5545999999999', email: null, jobTitle: null, companies: [] },
      chatbotSession: { id: 'session-1', startedAt, context: {} },
    };
    const messageCreate = vi.fn().mockResolvedValue({});
    const db = {
      conversationAiGeneration: {
        findUnique: vi.fn().mockImplementation((query) => query.select ? { status: 'RUNNING' } : generation),
        updateMany: vi.fn().mockResolvedValue({ count: 1 }),
        update: vi.fn().mockResolvedValue({}),
      },
      conversation: { findUnique: vi.fn().mockImplementation((query) => query.include || query.select?.contact ? conversation : { assigneeId: null }) },
      organizationAiSettings: { findUnique: vi.fn().mockResolvedValue({ enabled: true, globalInstructions: '', model: 'gpt-5.6-luna' }) },
      aiKnowledgeDocument: { findFirst: vi.fn().mockResolvedValue(null) },
      organization: { findUnique: vi.fn().mockResolvedValue(null) },
      quickReply: { findMany: vi.fn().mockResolvedValue([
        {
          id: 'qr-pdf', title: 'Apresentação SGA', aiUsage: 'Quando pedirem apresentação ou portfólio', text: 'Segue a nossa carta de apresentação:',
          mediaAsset: { id: 'asset-1', key: 'org-1/carta.pdf', filename: 'carta.pdf', contentType: 'application/pdf', sizeBytes: 1000 },
        },
        { id: 'qr-site', title: 'Site SGA', aiUsage: 'Quando pedirem o site', text: 'https://controleaguaegas.com.br', mediaAsset: null },
      ]) },
      message: {
        findFirst: vi.fn().mockResolvedValue({ id: 'message-1' }),
        findMany: vi.fn().mockImplementation((query) => query.where?.payload
          ? [{ payload: { source: 'ai_material', aiMaterial: { quickReplyId: 'qr-site', title: 'Site SGA' } } }]
          : [inbound]),
        create: messageCreate,
      },
      chatbotSession: { update: vi.fn().mockResolvedValue({}) },
    };
    const outboundQueue = { add: vi.fn().mockResolvedValue({}) };
    const ai = { generate: vi.fn().mockResolvedValue({
      data: { reply: 'Claro! Vou te mandar nossa apresentação', action: 'continue', confidence: 0.9, proposal: null, materials: ['M1', 'M2'] },
      model: 'gpt-5.6-luna', metrics: {}, sources: [],
    }) };
    const processor = new AiGenerationProcessor(db as never, { add: vi.fn() } as never, outboundQueue as never, { add: vi.fn() } as never, { add: vi.fn() } as never, ai as never);

    await expect(processor.process({ data: { generationId: 'generation-material' } } as never)).resolves.toMatchObject({ payload: { status: 'COMPLETED' } });

    const request = ai.generate.mock.calls[0][0];
    expect(request.system).toContain('- M1: Apresentação SGA. Quando usar: Quando pedirem apresentação ou portfólio');
    expect(request.system).toContain('Já enviados nesta conversa (não envie de novo): Site SGA.');
    expect(request.schema.properties.materials.items.enum).toEqual(['M1']);
    expect(messageCreate).toHaveBeenCalledTimes(2);
    expect(messageCreate.mock.calls[0][0].data).toMatchObject({ type: 'text', text: 'Claro! Vou te mandar nossa apresentação' });
    expect(messageCreate.mock.calls[1][0].data).toMatchObject({
      type: 'document',
      text: 'Segue a nossa carta de apresentação:',
      providerMessageId: 'ai:generation-material:material:qr-pdf',
      payload: expect.objectContaining({
        source: 'ai_material', mediaKey: 'org-1/carta.pdf',
        aiMaterial: expect.objectContaining({ quickReplyId: 'qr-pdf', mediaAssetId: 'asset-1', filename: 'carta.pdf' }),
      }),
    });
    expect(outboundQueue.add.mock.calls[0][2]).not.toHaveProperty('delay');
    expect(outboundQueue.add.mock.calls[1][2]).toMatchObject({ delay: typingDelayMs('Claro! Vou te mandar nossa apresentação') + 1_500 + 4_000 });
  });

  it('notifica somente membros da equipe quando a IA transfere o ticket para atendimento', async () => {
    const findRecipients = vi.fn().mockResolvedValue([{ id: 'user-team-1' }]);
    const createMany = vi.fn().mockResolvedValue({ count: 1 });
    const db = {
      conversation: {
        findUnique: vi.fn().mockResolvedValue({
          id: 'conversation-1',
          organizationId: 'organization-1',
          teamId: 'team-1',
          contact: { name: 'Maria' },
        }),
        update: vi.fn().mockResolvedValue({}),
      },
      conversationEvent: { create: vi.fn().mockResolvedValue({}) },
      chatbotSession: { update: vi.fn().mockResolvedValue({}) },
      user: { findMany: findRecipients },
      notification: { createMany },
      $transaction: vi.fn(async (operations: Array<Promise<unknown>>) => Promise.all(operations)),
    };
    const processor = new AiGenerationProcessor(db as never, {} as never, {} as never, {} as never, {} as never, {} as never);

    await (processor as unknown as { handoff(generation: Record<string, unknown>, reason: string): Promise<void> }).handoff({
      id: 'generation-1',
      organizationId: 'organization-1',
      conversationId: 'conversation-1',
      chatbotSessionId: 'session-1',
    }, 'Transferência solicitada');

    expect(findRecipients).toHaveBeenCalledWith({
      where: {
        organizationId: 'organization-1',
        status: 'ACTIVE',
        teamMemberships: { some: { teamId: 'team-1' } },
      },
      select: { id: true },
    });
    expect(createMany).toHaveBeenCalledWith({ data: [expect.objectContaining({
      userId: 'user-team-1',
      type: 'ai.handoff',
      actionUrl: '/inbox/conversation-1',
    })] });
  });

  it('reconcilia jobs perdidos e recupera uma geração abandonada pelo worker', async () => {
    const updatedAt = new Date('2026-08-17T12:00:00Z');
    const db = { conversationAiGeneration: {
      updateMany: vi.fn().mockResolvedValue({ count: 1 }),
      findMany: vi.fn().mockResolvedValue([{ id: 'generation-3', type: 'SUMMARY', updatedAt }]),
    } };
    const aiQueue = { add: vi.fn().mockResolvedValue({}) };
    const processor = new AiGenerationProcessor(db as never, aiQueue as never, {} as never, {} as never, {} as never, {} as never);

    await expect(processor.reconcilePending()).resolves.toEqual({ scheduled: 1 });
    expect(db.conversationAiGeneration.updateMany).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ status: 'RUNNING' }), data: expect.objectContaining({ status: 'PENDING' }) }));
    expect(aiQueue.add).toHaveBeenCalledWith('generate', { generationId: 'generation-3' }, expect.objectContaining({ jobId: `ai-reconcile-generation-3-${updatedAt.getTime()}`, priority: 3 }));
  });
});

describe('retomada automática da IA', () => {
  const fullDay = { start: '00:00', end: '23:59', days: [0, 1, 2, 3, 4, 5, 6] };
  const businessHours = { start: '09:00', end: '18:00', days: [1, 2, 3, 4, 5] };
  // Quarta-feira 02/12/2026 às 14:00 em São Paulo.
  const now = new Date('2026-12-02T14:00:00-03:00');
  const base = { silent: false, handoff: false, now, timeZone: 'America/Sao_Paulo', window: fullDay, reengagement: null };

  it('cobra uma vez depois de 3h quando a IA espera resposta', () => {
    expect(nextAiFollowUp({ ...base, decision: { mode: 'nudge', at: null, reason: null } }))
      .toEqual({ kind: 'nudge', at: '2026-12-02T20:00:00.000Z', since: now.toISOString() });
  });

  it('desiste depois da cobrança sem resposta', () => {
    expect(nextAiFollowUp({ ...base, reengagement: 'nudge', decision: { mode: 'nudge', at: null, reason: null } }))
      .toMatchObject({ kind: 'give_up', at: '2026-12-02T20:00:00.000Z' });
  });

  it('retoma na data pedida pelo lead, respeitando a janela de envio', () => {
    expect(nextAiFollowUp({ ...base, decision: { mode: 'scheduled', at: '2026-12-09T10:00', reason: 'pediu semana que vem' } }))
      .toEqual({ kind: 'scheduled', at: '2026-12-09T13:00:00.000Z', reason: 'pediu semana que vem', since: now.toISOString() });
    // Sábado fora da janela comercial: vai para segunda às 09h.
    expect(nextAiFollowUp({ ...base, window: businessHours, decision: { mode: 'scheduled', at: '2026-12-05T10:00', reason: null } }))
      .toMatchObject({ kind: 'scheduled', at: '2026-12-07T12:00:00.000Z' });
  });

  it('adia a cobrança que cairia fora da janela de envio', () => {
    // 14h + 3h = 17h, ainda dentro; 17h + 3h = 20h cai fora e vai para quinta às 09h.
    const late = new Date('2026-12-02T17:00:00-03:00');
    expect(nextAiFollowUp({ ...base, now: late, window: businessHours, decision: { mode: 'nudge', at: null, reason: null } }))
      .toMatchObject({ kind: 'nudge', at: '2026-12-03T12:00:00.000Z' });
  });

  it('usa a cobrança padrão quando a data pedida é inválida e não agenda quando a conversa terminou', () => {
    expect(nextAiFollowUp({ ...base, decision: { mode: 'scheduled', at: 'semana que vem', reason: null } })).toMatchObject({ kind: 'nudge' });
    expect(nextAiFollowUp({ ...base, decision: { mode: 'scheduled', at: '2026-12-01T10:00', reason: null } })).toMatchObject({ kind: 'nudge' });
    expect(nextAiFollowUp({ ...base, decision: { mode: 'none', at: null, reason: null } })).toBeNull();
    expect(nextAiFollowUp({ ...base, silent: true, decision: { mode: 'nudge', at: null, reason: null } })).toBeNull();
    expect(nextAiFollowUp({ ...base, handoff: true, decision: { mode: 'nudge', at: null, reason: null } })).toBeNull();
  });

  function chatbotSetup(input: Record<string, unknown>, decision: Record<string, unknown>) {
    vi.stubEnv('AI_ASSISTANT_ENABLED', 'true');
    const startedAt = new Date('2026-12-02T14:00:00.000Z');
    const inbound = {
      id: 'message-1', direction: 'INBOUND', type: 'text', text: 'Agora não dá, me chama semana que vem', transcriptionStatus: null,
      transcriptionText: null, transcriptionError: null, createdAt: startedAt, media: [],
    };
    const generation = {
      id: 'generation-follow-up', organizationId: 'org-1', conversationId: 'conversation-1', chatbotSessionId: 'session-1',
      type: 'CHATBOT_REPLY', status: 'PENDING', sourceLastMessageId: 'message-1',
      input: { nodeId: 'ai-1', nextNodeId: 'handoff-1', turnCount: 2, maxInteractions: 12, minimumConfidence: 65, ...input },
    };
    const conversation = {
      id: 'conversation-1', organizationId: 'org-1', instanceId: 'instance-1', assigneeId: null, teamId: null,
      contact: { id: 'contact-1', name: 'Maria', phone: '+5545999999999', email: null, jobTitle: null, companies: [] },
      chatbotSession: { id: 'session-1', startedAt, context: { aiTurns: 1 } },
    };
    const db = {
      conversationAiGeneration: {
        findUnique: vi.fn().mockImplementation((query) => query.select ? { status: 'RUNNING' } : generation),
        updateMany: vi.fn().mockResolvedValue({ count: 1 }),
        update: vi.fn().mockResolvedValue({}),
      },
      conversation: { findUnique: vi.fn().mockImplementation((query) => query.include || query.select?.contact ? conversation : { assigneeId: null }) },
      organization: { findUnique: vi.fn().mockResolvedValue({ timezone: 'America/Sao_Paulo', campaignSendingWindowStart: '00:00', campaignSendingWindowEnd: '23:59', campaignSendingDays: [0, 1, 2, 3, 4, 5, 6] }) },
      organizationAiSettings: { findUnique: vi.fn().mockResolvedValue({ enabled: true, globalInstructions: '', model: 'gpt-5.6-luna' }) },
      aiKnowledgeDocument: { findFirst: vi.fn().mockResolvedValue(null) },
      quickReply: { findMany: vi.fn().mockResolvedValue([]) },
      message: { findFirst: vi.fn().mockResolvedValue({ id: 'message-1' }), findMany: vi.fn().mockResolvedValue([inbound]), create: vi.fn().mockResolvedValue({}) },
      conversationEvent: { create: vi.fn().mockResolvedValue({}) },
      chatbotSession: { update: vi.fn().mockResolvedValue({}) },
    };
    const ai = { generate: vi.fn().mockResolvedValue({ data: { action: 'continue', confidence: 0.9, proposal: null, materials: [], ...decision }, model: 'gpt-5.6-luna', metrics: {}, sources: [] }) };
    const processor = new AiGenerationProcessor(db as never, { add: vi.fn() } as never, { add: vi.fn().mockResolvedValue({}) } as never, { add: vi.fn() } as never, { add: vi.fn() } as never, ai as never);
    return { db, ai, processor };
  }

  it('agenda a retomada pedida pelo lead na sessão e registra no ticket', async () => {
    const { db, ai, processor } = chatbotSetup({}, {
      reply: 'Claro! Te chamo na semana que vem então',
      followUp: { mode: 'scheduled', at: '2099-12-09T10:00', reason: 'pediu semana que vem' },
    });
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2099-12-02T14:00:00-03:00'));
    try {
      await processor.process({ data: { generationId: 'generation-follow-up' } } as never);
    } finally {
      vi.useRealTimers();
    }

    expect(ai.generate.mock.calls[0][0].system).toContain('Data e hora atuais: quarta-feira, 02/12/2099');
    expect(db.chatbotSession.update).toHaveBeenCalledWith({
      where: { id: 'session-1' },
      data: expect.objectContaining({
        status: 'WAITING',
        wakeAt: new Date('2099-12-09T13:00:00.000Z'),
        context: expect.objectContaining({ aiTurns: 2, aiFollowUp: expect.objectContaining({ kind: 'scheduled', reason: 'pediu semana que vem' }) }),
      }),
    });
    expect(db.conversationEvent.create).toHaveBeenCalledWith({ data: expect.objectContaining({
      type: 'ai_follow_up_scheduled',
      text: 'IA vai retomar a conversa em 09/12/2099, 10:00 (pediu semana que vem)',
    }) });
  });

  it('na cobrança, explica a situação para a IA e agenda a desistência', async () => {
    const { db, ai, processor } = chatbotSetup({ reengagement: { kind: 'nudge', wakeAt: '2026-12-02T17:00:00.000Z' } }, {
      reply: 'Oi! Conseguiu ver minha mensagem?',
      followUp: { mode: 'none', at: null, reason: null },
    });

    await processor.process({ data: { generationId: 'generation-follow-up' } } as never);

    expect(ai.generate.mock.calls[0][0].system).toContain('o cliente não respondeu a sua última mensagem há mais de 3 horas');
    expect(db.message.create).toHaveBeenCalledWith({ data: expect.objectContaining({ text: 'Oi! Conseguiu ver minha mensagem?' }) });
    expect(db.chatbotSession.update).toHaveBeenCalledWith({
      where: { id: 'session-1' },
      data: expect.objectContaining({ context: expect.objectContaining({ aiFollowUp: expect.objectContaining({ kind: 'give_up' }) }) }),
    });
  });
});

describe('várias mensagens por resposta', () => {
  it('calcula o tempo de digitação pelo tamanho, com limites', () => {
    expect(typingDelayMs('Oi')).toBe(1_200);
    expect(typingDelayMs('a'.repeat(100))).toBe(5_100);
    expect(typingDelayMs('a'.repeat(400))).toBe(8_000);
  });

  it('aceita o formato antigo com reply e limita a 3 mensagens', () => {
    expect(chatbotReplyMessages({ reply: ' Olá ' })).toEqual(['Olá']);
    expect(chatbotReplyMessages({ messages: ['A', ' ', 'B', 'C', 'D'] })).toEqual(['A', 'B', 'C']);
  });

  it('envia cada mensagem em sequência com digitação e os materiais depois da última', async () => {
    vi.stubEnv('AI_ASSISTANT_ENABLED', 'true');
    const startedAt = new Date('2026-12-02T14:00:00.000Z');
    const inbound = {
      id: 'message-1', direction: 'INBOUND', type: 'text', text: 'Trabalhamos sim, fazemos tudo em planilha', transcriptionStatus: null,
      transcriptionText: null, transcriptionError: null, createdAt: startedAt, media: [],
    };
    const generation = {
      id: 'generation-parts', organizationId: 'org-1', conversationId: 'conversation-1', chatbotSessionId: 'session-1',
      type: 'CHATBOT_REPLY', status: 'PENDING', sourceLastMessageId: 'message-1',
      input: { nodeId: 'ai-1', nextNodeId: 'handoff-1', turnCount: 1, maxInteractions: 12, minimumConfidence: 65 },
    };
    const conversation = {
      id: 'conversation-1', organizationId: 'org-1', instanceId: 'instance-1', assigneeId: null, teamId: null,
      contact: { id: 'contact-1', name: 'Maria', phone: '+5545999999999', email: null, jobTitle: null, companies: [] },
      chatbotSession: { id: 'session-1', startedAt, context: {} },
    };
    const messageCreate = vi.fn().mockResolvedValue({});
    const db = {
      conversationAiGeneration: {
        findUnique: vi.fn().mockImplementation((query) => query.select ? { status: 'RUNNING' } : generation),
        updateMany: vi.fn().mockResolvedValue({ count: 1 }),
        update: vi.fn().mockResolvedValue({}),
      },
      conversation: { findUnique: vi.fn().mockImplementation((query) => query.include || query.select?.contact ? conversation : { assigneeId: null }) },
      organization: { findUnique: vi.fn().mockResolvedValue(null) },
      organizationAiSettings: { findUnique: vi.fn().mockResolvedValue({ enabled: true, globalInstructions: '', model: 'gpt-5.6-luna' }) },
      aiKnowledgeDocument: { findFirst: vi.fn().mockResolvedValue(null) },
      quickReply: { findMany: vi.fn().mockResolvedValue([
        { id: 'qr-site', title: 'Site SGA', aiUsage: 'Quando quiserem conhecer', text: 'https://controleaguaegas.com.br', mediaAsset: null },
      ]) },
      message: {
        findFirst: vi.fn().mockResolvedValue({ id: 'message-1' }),
        findMany: vi.fn().mockImplementation((query) => query.where?.payload ? [] : [inbound]),
        create: messageCreate,
      },
      chatbotSession: { update: vi.fn().mockResolvedValue({}) },
    };
    const outboundQueue = { add: vi.fn().mockResolvedValue({}) };
    const messages = ['Saquei!', 'No SGA o consumo de cada unidade já sai calculado', 'Hoje as leituras vocês fazem manual ou por app?'];
    const ai = { generate: vi.fn().mockResolvedValue({
      data: { messages, action: 'continue', confidence: 0.9, proposal: null, materials: ['M1'], followUp: { mode: 'nudge', at: null, reason: null } },
      model: 'gpt-5.6-luna', metrics: {}, sources: [],
    }) };
    const processor = new AiGenerationProcessor(db as never, { add: vi.fn() } as never, outboundQueue as never, { add: vi.fn() } as never, { add: vi.fn() } as never, ai as never);

    await processor.process({ data: { generationId: 'generation-parts' } } as never);

    expect(ai.generate.mock.calls[0][0].prompt).toContain('de 1 a 3 mensagens curtas');
    expect(messageCreate.mock.calls.map((call) => call[0].data.text)).toEqual([...messages, 'https://controleaguaegas.com.br']);
    expect(messageCreate.mock.calls.map((call) => call[0].data.providerMessageId)).toEqual([
      'ai:generation-parts', 'ai:generation-parts:part:2', 'ai:generation-parts:part:3', 'ai:generation-parts:material:qr-site:text',
    ]);
    expect(messageCreate.mock.calls[1][0].data.payload).toMatchObject({ part: 2, parts: 3, typingDelayMs: typingDelayMs(messages[1]) });
    const delays = outboundQueue.add.mock.calls.map((call) => call[2].delay ?? 0);
    const second = typingDelayMs(messages[0]) + 1_500;
    const third = second + typingDelayMs(messages[1]) + 1_500;
    const afterReply = third + typingDelayMs(messages[2]) + 1_500;
    expect(delays).toEqual([0, second, third, afterReply + 4_000]);
  });
});

describe('pontuação das mensagens da IA', () => {
  it('remove o ponto final e preserva reticências, interrogação e exclamação', () => {
    expect(withoutTrailingPeriod('Obrigada pelo retorno.')).toBe('Obrigada pelo retorno');
    expect(withoutTrailingPeriod('O SGA calcula o consumo. As contas saem direto. ')).toBe('O SGA calcula o consumo. As contas saem direto');
    expect(withoutTrailingPeriod('Deixa eu ver...')).toBe('Deixa eu ver...');
    expect(withoutTrailingPeriod('Podemos marcar?')).toBe('Podemos marcar?');
    expect(withoutTrailingPeriod('Que bacana!')).toBe('Que bacana!');
    expect(chatbotReplyMessages({ messages: ['Saquei.', 'Hoje vocês usam planilha?'] })).toEqual(['Saquei', 'Hoje vocês usam planilha?']);
    expect(chatbotReplyMessages({ messages: ['.'] })).toEqual([]);
  });
});

describe('messageLine', () => {
  it('mostra à IA o nome e o número do cartão de contato, não só o nome', () => {
    const line = messageLine({
      id: 'm1', direction: 'INBOUND', type: 'contact', text: 'Adroaldo Onibus',
      transcriptionStatus: null, transcriptionText: null, transcriptionError: null,
      createdAt: new Date('2026-12-17T16:05:00Z'), media: [],
      payload: { message: { contactMessage: { vcard: 'BEGIN:VCARD\nVERSION:3.0\nN:Onibus;Adroaldo;;;\nFN:Adroaldo Onibus\nTEL;type=CELL;waid=554699039439:+55 46 9903-9439\nEND:VCARD' } } },
    });
    expect(line).toBe('2026-12-17T16:05:00.000Z | Cliente: [Contato compartilhado: Adroaldo Onibus, +5546999039439]');
  });
});
