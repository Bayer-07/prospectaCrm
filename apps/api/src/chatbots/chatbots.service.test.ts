import { describe, expect, it, vi } from 'vitest';
import { ChatbotsService } from './chatbots.service.js';

const service = new ChatbotsService({} as never);

describe('validação do mapa do chatbot', () => {
  it('aceita o pré-atendimento por IA quando a saída transfere para um humano', () => {
    expect(() => service.validateShape({
      nodes: [
        { id: 'start', type: 'trigger' },
        { id: 'ai', type: 'ai_conversation', data: { objective: 'Qualificar o contato', maxInteractions: 6, minimumConfidence: 65 } },
        { id: 'handoff', type: 'handoff' },
      ],
      edges: [{ source: 'start', target: 'ai' }, { source: 'ai', target: 'handoff' }],
    }, true)).not.toThrow();
  });

  it('aceita instruções específicas do bloco de IA até 20.000 caracteres', () => {
    const graph = (instructions: string) => ({
      nodes: [
        { id: 'start', type: 'trigger' },
        { id: 'ai', type: 'ai_conversation', data: { objective: 'Qualificar', instructions, maxInteractions: 6, minimumConfidence: 65 } },
        { id: 'handoff', type: 'handoff' },
      ],
      edges: [{ source: 'start', target: 'ai' }, { source: 'ai', target: 'handoff' }],
    });
    expect(() => service.validateShape(graph('a'.repeat(20_000)), true)).not.toThrow();
    expect(() => service.validateShape(graph('a'.repeat(20_001)), true)).toThrow('O campo instruções específicas do bloco');
  });

  it('aceita Atendimento por IA, Atribuir fila e Transferir em sequência', () => {
    expect(() => service.validateShape({
      nodes: [
        { id: 'start', type: 'trigger' },
        { id: 'ai', type: 'ai_conversation', data: { objective: 'Qualificar', maxInteractions: 6, minimumConfidence: 65 } },
        { id: 'queue', type: 'assign_queue', data: { teamId: 'team-1' } },
        { id: 'handoff', type: 'handoff' },
      ],
      edges: [{ source: 'start', target: 'ai' }, { source: 'ai', target: 'queue' }, { source: 'queue', target: 'handoff' }],
    }, true)).not.toThrow();
  });

  it('aceita configurar o intervalo de atraso do bloco de IA', () => {
    expect(() => service.validateShape({
      nodes: [
        { id: 'start', type: 'trigger' },
        { id: 'ai', type: 'ai_conversation', data: { objective: 'Qualificar', maxInteractions: 6, minimumConfidence: 65, responseDelayMinSeconds: 35, responseDelayMaxSeconds: 40 } },
        { id: 'handoff', type: 'handoff' },
      ],
      edges: [{ source: 'start', target: 'ai' }, { source: 'ai', target: 'handoff' }],
    }, true)).not.toThrow();
  });

  it('bloqueia intervalo de atraso inválido no bloco de IA', () => {
    expect(() => service.validateShape({
      nodes: [
        { id: 'start', type: 'trigger' },
        { id: 'ai', type: 'ai_conversation', data: { objective: 'Qualificar', maxInteractions: 6, minimumConfidence: 65, responseDelayMinSeconds: 40, responseDelayMaxSeconds: 35 } },
        { id: 'handoff', type: 'handoff' },
      ],
      edges: [{ source: 'start', target: 'ai' }, { source: 'ai', target: 'handoff' }],
    }, true)).toThrow(/atraso da resposta/);
  });

  it('exige uma fila no novo bloco', () => {
    expect(() => service.validateShape({
      nodes: [{ id: 'start', type: 'trigger' }, { id: 'queue', type: 'assign_queue', data: {} }, { id: 'handoff', type: 'handoff' }],
      edges: [{ source: 'start', target: 'queue' }, { source: 'queue', target: 'handoff' }],
    }, true)).toThrow(/Selecione a fila/);
  });

  it('bloqueia um bloco de IA que não conduz diretamente à transferência', () => {
    expect(() => service.validateShape({
      nodes: [
        { id: 'start', type: 'trigger' },
        { id: 'ai', type: 'ai_conversation', data: { objective: 'Qualificar', maxInteractions: 6, minimumConfidence: 65 } },
        { id: 'end', type: 'end' },
      ],
      edges: [{ source: 'start', target: 'ai' }, { source: 'ai', target: 'end' }],
    }, true)).toThrow(/diretamente para Transferir/);
  });

  it('aceita um fluxo completo com pergunta e condição', () => {
    expect(() => service.validateShape({
      nodes: [
        { id: 'start', type: 'trigger' },
        { id: 'question', type: 'question', data: { text: 'Qual é o CNPJ?', responseVariable: 'cnpj' } },
        { id: 'condition', type: 'condition', data: { operator: 'equals', value: '1' } },
        { id: 'handoff', type: 'handoff' },
        { id: 'end', type: 'end' },
      ],
      edges: [
        { source: 'start', target: 'question' },
        { source: 'question', target: 'condition' },
        { source: 'condition', sourceHandle: 'true', target: 'handoff' },
        { source: 'condition', sourceHandle: 'false', target: 'end' },
      ],
    }, true)).not.toThrow();
  });

  it('bloqueia condição sem os dois caminhos', () => {
    expect(() => service.validateShape({
      nodes: [{ id: 'start', type: 'trigger' }, { id: 'condition', type: 'condition', data: { value: 'sim' } }, { id: 'end', type: 'end' }],
      edges: [{ source: 'start', target: 'condition' }, { source: 'condition', sourceHandle: 'true', target: 'end' }],
    }, true)).toThrow(/saídas/);
  });

  it('bloqueia nome inválido ou reservado para a variável da pergunta', () => {
    const graphWithVariable = (responseVariable: string) => ({
      nodes: [
        { id: 'start', type: 'trigger' },
        { id: 'question', type: 'question', data: { text: 'Qual é o CNPJ?', responseVariable } },
        { id: 'end', type: 'end' },
      ],
      edges: [{ source: 'start', target: 'question' }, { source: 'question', target: 'end' }],
    });
    expect(() => service.validateShape(graphWithVariable('cnpj empresa'), true)).toThrow(/nome de variável/);
    expect(() => service.validateShape(graphWithVariable('nome'), true)).toThrow(/nome de variável/);
  });

  it('permite repetir uma pergunta quando a resposta é inválida', () => {
    expect(() => service.validateShape({
      nodes: [
        { id: 'start', type: 'trigger' },
        { id: 'question', type: 'question', data: { text: 'Digite 1' } },
        { id: 'condition', type: 'condition', data: { value: '1' } },
        { id: 'end', type: 'end' },
      ],
      edges: [
        { source: 'start', target: 'question' },
        { source: 'question', target: 'condition' },
        { source: 'condition', sourceHandle: 'true', target: 'end' },
        { source: 'condition', sourceHandle: 'false', target: 'question' },
      ],
    }, true)).not.toThrow();
  });

  it('aceita uma espera em segundos e permite ciclos assíncronos por ela', () => {
    expect(() => service.validateShape({
      nodes: [
        { id: 'start', type: 'trigger' },
        { id: 'message', type: 'message', data: { text: 'Ainda estou por aqui' } },
        { id: 'wait', type: 'wait', data: { seconds: 30 } },
        { id: 'condition', type: 'condition', data: { value: 'continuar' } },
        { id: 'end', type: 'end' },
      ],
      edges: [
        { source: 'start', target: 'wait' },
        { source: 'wait', target: 'message' },
        { source: 'message', target: 'condition' },
        { source: 'condition', sourceHandle: 'true', target: 'wait' },
        { source: 'condition', sourceHandle: 'false', target: 'end' },
      ],
    }, true)).not.toThrow();
  });

  it('bloqueia uma espera com duração inválida', () => {
    expect(() => service.validateShape({
      nodes: [
        { id: 'start', type: 'trigger' },
        { id: 'wait', type: 'wait', data: { seconds: 0 } },
        { id: 'end', type: 'end' },
      ],
      edges: [{ source: 'start', target: 'wait' }, { source: 'wait', target: 'end' }],
    }, true)).toThrow(/tempo de espera válido/);
  });

  it('aceita requisição HTTP com rotas por status e body', () => {
    expect(() => service.validateShape({
      nodes: [
        { id: 'start', type: 'trigger' },
        { id: 'http', type: 'http_request', data: {
          method: 'POST', url: 'https://api.exemplo.com/clientes/{{telefone}}', headers: '{"Content-Type":"application/json"}',
          body: '{"nome":"{{nome}}"}', variableName: 'resposta', timeoutSeconds: 15,
          responseRoutes: [
            { id: 'success', label: 'Sucesso', path: 'status', operator: 'between', value: '200,299' },
            { id: 'adult', label: 'Maior de idade', path: 'body.idade', operator: 'greater_than', value: '17' },
          ],
        } },
        { id: 'success-end', type: 'end' },
        { id: 'adult-end', type: 'end' },
        { id: 'fallback-end', type: 'end' },
      ],
      edges: [
        { source: 'start', target: 'http' },
        { source: 'http', sourceHandle: 'success', target: 'success-end' },
        { source: 'http', sourceHandle: 'adult', target: 'adult-end' },
        { source: 'http', sourceHandle: 'default', target: 'fallback-end' },
      ],
    }, true)).not.toThrow();
  });

  it('exige conexão para cada rota HTTP e para a saída padrão', () => {
    expect(() => service.validateShape({
      nodes: [
        { id: 'start', type: 'trigger' },
        { id: 'http', type: 'http_request', data: {
          method: 'GET', url: 'https://api.exemplo.com', headers: '{}', variableName: 'resposta', timeoutSeconds: 15,
          responseRoutes: [{ id: 'success', label: 'Sucesso', path: 'status', operator: 'equals', value: '200' }],
        } },
        { id: 'end', type: 'end' },
      ],
      edges: [{ source: 'start', target: 'http' }, { source: 'http', sourceHandle: 'success', target: 'end' }],
    }, true)).toThrow(/saída padrão/);
  });

  it('bloqueia ciclos que enviariam mensagens sem aguardar o contato', () => {
    expect(() => service.validateShape({
      nodes: [
        { id: 'start', type: 'trigger' },
        { id: 'message', type: 'message', data: { text: 'Oi' } },
        { id: 'condition', type: 'condition', data: { value: 'sim' } },
        { id: 'end', type: 'end' },
      ],
      edges: [
        { source: 'start', target: 'message' },
        { source: 'message', target: 'condition' },
        { source: 'condition', sourceHandle: 'true', target: 'message' },
        { source: 'condition', sourceHandle: 'false', target: 'end' },
      ],
    }, true)).toThrow(/bloco de pergunta/);
  });
});

describe('exclusão de chatbot', () => {
  it('arquiva o chatbot, interrompe sessões ativas e preserva o histórico', async () => {
    const updateSessions = vi.fn().mockResolvedValue({ count: 2 });
    const updateChatbot = vi.fn().mockResolvedValue({ id: 'chatbot-1', status: 'ARCHIVED' });
    const audit = vi.fn().mockResolvedValue({});
    const db = {
      chatbot: {
        findFirst: vi.fn().mockResolvedValue({
          id: 'chatbot-1', instanceId: 'instance-1', status: 'PUBLISHED', publishedVersion: 1, versions: [],
        }),
        update: updateChatbot,
      },
      chatbotSession: { updateMany: updateSessions },
      auditLog: { create: audit },
      $transaction: vi.fn().mockResolvedValue([]),
    };
    const chatbotService = new ChatbotsService(db as never);
    const auth = {
      type: 'session' as const,
      organizationId: 'organization-1',
      userId: 'user-1',
      name: 'Gabriel',
      permissions: [{ resource: '*', action: '*', scope: 'ALL' as const }],
    };

    await expect(chatbotService.remove(auth, 'chatbot-1')).resolves.toEqual({ id: 'chatbot-1', status: 'ARCHIVED' });
    expect(updateSessions).toHaveBeenCalledWith({
      where: { chatbotId: 'chatbot-1', status: { in: ['ACTIVE', 'WAITING'] } },
      data: { status: 'STOPPED', wakeAt: null, stopReason: 'Chatbot excluído', completedAt: expect.any(Date) },
    });
    expect(updateChatbot).toHaveBeenCalledWith({ where: { id: 'chatbot-1' }, data: { status: 'ARCHIVED', isInstanceDefault: false } });
    expect(audit).toHaveBeenCalledWith({ data: expect.objectContaining({
      action: 'chatbot.deleted', entityType: 'Chatbot', entityId: 'chatbot-1',
    }) });
  });
});

describe('vários chatbots no mesmo número', () => {
  const auth = {
    type: 'session' as const,
    organizationId: 'organization-1',
    userId: 'user-1',
    name: 'Gabriel',
    permissions: [{ resource: '*', action: '*', scope: 'ALL' as const }],
  };

  function setup(chatbot: Record<string, unknown>, currentDefault: { id: string } | null) {
    const update = vi.fn().mockImplementation(async ({ data }) => ({ id: 'chatbot-ste', ...data }));
    const updateMany = vi.fn().mockResolvedValue({ count: 1 });
    const db = {
      chatbot: {
        findFirst: vi.fn().mockImplementation(async (query) => (query.where.isInstanceDefault ? currentDefault : chatbot)),
        update,
        updateMany,
      },
      chatbotSession: { updateMany: vi.fn().mockResolvedValue({ count: 0 }) },
      auditLog: { create: vi.fn().mockResolvedValue({}) },
      $transaction: vi.fn(async (operations: Array<Promise<unknown>>) => Promise.all(operations)),
    };
    return { service: new ChatbotsService(db as never), db, update, updateMany };
  }

  it('ativar um chatbot não pausa os outros do número e não tira o padrão existente', async () => {
    const { service, update, updateMany } = setup({ id: 'chatbot-ste', instanceId: 'instance-1', status: 'PAUSED', publishedVersion: 1, versions: [] }, { id: 'chatbot-sga' });

    await service.setStatus(auth, 'chatbot-ste', 'PUBLISHED');

    expect(updateMany).not.toHaveBeenCalled();
    expect(update).toHaveBeenCalledWith({ where: { id: 'chatbot-ste' }, data: { status: 'PUBLISHED' } });
  });

  it('o primeiro chatbot ativo do número vira o padrão', async () => {
    const { service, update } = setup({ id: 'chatbot-ste', instanceId: 'instance-1', status: 'PAUSED', publishedVersion: 1, versions: [] }, null);

    await service.setStatus(auth, 'chatbot-ste', 'PUBLISHED');

    expect(update).toHaveBeenCalledWith({ where: { id: 'chatbot-ste' }, data: { status: 'PUBLISHED', isInstanceDefault: true } });
  });

  it('pausar tira o chatbot do padrão do número', async () => {
    const { service, update } = setup({ id: 'chatbot-sga', instanceId: 'instance-1', status: 'PUBLISHED', publishedVersion: 3, versions: [] }, null);

    await service.setStatus(auth, 'chatbot-sga', 'PAUSED');

    expect(update).toHaveBeenCalledWith({ where: { id: 'chatbot-sga' }, data: { status: 'PAUSED', isInstanceDefault: false } });
  });

  it('troca o padrão do número somente para um chatbot ativo', async () => {
    const active = setup({ id: 'chatbot-ste', instanceId: 'instance-1', status: 'PUBLISHED', publishedVersion: 1, versions: [] }, { id: 'chatbot-sga' });
    vi.spyOn(active.service, 'get').mockResolvedValue({ id: 'chatbot-ste' } as never);

    await active.service.setInstanceDefault(auth, 'chatbot-ste');

    expect(active.updateMany).toHaveBeenCalledWith({
      where: { instanceId: 'instance-1', isInstanceDefault: true, id: { not: 'chatbot-ste' } },
      data: { isInstanceDefault: false },
    });
    expect(active.update).toHaveBeenCalledWith({ where: { id: 'chatbot-ste' }, data: { isInstanceDefault: true } });

    const draft = setup({ id: 'chatbot-novo', instanceId: 'instance-1', status: 'DRAFT', publishedVersion: null, versions: [] }, null);
    await expect(draft.service.setInstanceDefault(auth, 'chatbot-novo')).rejects.toThrow('Ative o chatbot');
  });
});

describe('criação de chatbot via API Key', () => {
  it('usa um usuário ativo da organização como autor técnico', async () => {
    const create = vi.fn().mockResolvedValue({ id: 'chatbot-1' });
    const service = new ChatbotsService({
      user: { findFirst: vi.fn().mockResolvedValue({ id: 'user-1' }) },
      whatsappInstance: { findFirst: vi.fn().mockResolvedValue({ id: 'instance-1' }) },
      chatbot: { create },
    } as never);
    const auth = {
      type: 'apiKey' as const,
      organizationId: 'organization-1',
      name: 'MCP',
      permissions: [
        { resource: 'workflows', action: 'read', scope: 'ALL' as const },
        { resource: 'workflows', action: 'write', scope: 'ALL' as const },
      ],
      apiScopes: ['workflows:read', 'workflows:write'],
    };

    await service.create(auth, {
      name: 'Atendimento',
      instanceId: 'instance-1',
      responseProvider: 'RULES',
      graph: { nodes: [{ id: 'start', type: 'trigger' }], edges: [] },
    });

    expect(create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ createdById: 'user-1' }),
    }));
  });
});
