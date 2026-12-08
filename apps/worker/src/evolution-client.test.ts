import { createServer } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { EvolutionClient } from './evolution-client.js';

let server: ReturnType<typeof createServer>;
let requests: Array<{ url: string; apiKey?: string; body: Record<string, unknown> }> = [];

type SimulatedRequestBody = Record<string, unknown> & {
  where?: { key?: { id?: string } };
};

function simulatedResponse(url: string | undefined, parsedBody: SimulatedRequestBody) {
  if (url?.includes('getBase64FromMediaMessage')) {
    return { mediaType: 'stickerMessage', mimetype: 'image/webp', fileName: 'figurinha.webp', base64: 'UklGRg==' };
  }
  if (url?.includes('findMessages')) {
    return {
      messages: {
        total: 1,
        records: [{
          key: { id: parsedBody.where?.key?.id || 'document-caption-1' },
          message: { documentMessage: { caption: 'Legenda recuperada' } },
        }],
      },
    };
  }
  if (url?.includes('whatsappNumbers')) {
    return { numbers: [{ number: '5511999999999', exists: true }] };
  }
  return { key: { id: `simulated-${requests.length}` } };
}

beforeAll(async () => {
  server = createServer((request, response) => {
    if (request.method === 'GET' && request.url === '/audio-gravado.webm') {
      response.setHeader('content-type', 'audio/webm');
      response.end(Buffer.from('webm-audio'));
      return;
    }
    let body = '';
    request.on('data', (chunk) => { body += chunk; });
    request.on('end', () => {
      const parsedBody = JSON.parse(body) as SimulatedRequestBody;
      requests.push({ url: request.url || '', apiKey: request.headers.apikey as string, body: parsedBody });
      response.setHeader('content-type', 'application/json');
      response.end(JSON.stringify(simulatedResponse(request.url, parsedBody)));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Simulador não iniciou');
  process.env.EVOLUTION_API_URL = `http://127.0.0.1:${address.port}`;
  process.env.EVOLUTION_API_KEY = 'test-key';
});

afterAll(async () => new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve())));

describe('contrato de envio Evolution', () => {
  it('envia texto no endpoint e formato esperados', async () => {
    const result = await new EvolutionClient().send('comercial', { number: '+5511999999999', type: 'text', text: 'Olá' });
    expect(result.key.id).toBe('simulated-1');
    expect(requests[0]).toMatchObject({ url: '/message/sendText/comercial', apiKey: 'test-key', body: { number: '5511999999999', text: 'Olá', linkPreview: true } });
  });

  it('fica online só enquanto mostra "digitando…" antes do texto, com limite de 10 s', async () => {
    const before = requests.length;
    await new EvolutionClient().send('comercial', { number: '+5511999999999', type: 'text', text: 'Saquei!', typingDelayMs: 2_400 });
    expect(requests.slice(before)).toMatchObject([
      { url: '/instance/setPresence/comercial', body: { presence: 'available' } },
      { url: '/message/sendText/comercial', body: { text: 'Saquei!', delay: 2_400 } },
      { url: '/instance/setPresence/comercial', body: { presence: 'unavailable' } },
    ]);
    await new EvolutionClient().send('comercial', { number: '+5511999999999', type: 'text', text: 'Longa', typingDelayMs: 60_000 });
    expect(requests.at(-2)).toMatchObject({ body: { delay: 10_000 } });
    requests.splice(before);
  });

  it('mantém online até a última mensagem com digitação terminar quando há envios simultâneos', async () => {
    const before = requests.length;
    const client = new EvolutionClient();
    await Promise.all([
      client.send('comercial', { number: '+5511999999999', type: 'text', text: 'Primeira', typingDelayMs: 1_500 }),
      client.send('comercial', { number: '+5511888888888', type: 'text', text: 'Segunda', typingDelayMs: 1_500 }),
    ]);
    const presences = requests.slice(before).filter((request) => request.url.includes('setPresence')).map((request) => request.body.presence);
    expect(presences).toEqual(['available', 'unavailable']);
    requests.splice(before);
  });

  it('não muda a presença em envios sem digitação', async () => {
    const before = requests.length;
    await new EvolutionClient().send('comercial', { number: '+5511999999999', type: 'text', text: 'Sem pausa' });
    expect(requests.slice(before).map((request) => request.url)).toEqual(['/message/sendText/comercial']);
    requests.splice(before);
  });

  it('solicita a prévia rica ao enviar uma URL', async () => {
    await new EvolutionClient().send('comercial', {
      number: '+5511999999999',
      type: 'text',
      text: 'Conheça https://www.bzs.com.br/sistemas/controle-agua-gas',
    });

    expect(requests[1]).toMatchObject({
      url: '/message/sendText/comercial',
      body: {
        number: '5511999999999',
        text: 'Conheça https://www.bzs.com.br/sistemas/controle-agua-gas',
        linkPreview: true,
      },
    });
  });

  it('envia mídia usando URL temporária', async () => {
    await new EvolutionClient().send('comercial', { number: '+5511999999999', type: 'image', text: 'Legenda', mediaUrl: 'http://minio.local/arquivo-assinado' });
    expect(requests[2]).toMatchObject({ url: '/message/sendMedia/comercial', body: { number: '5511999999999', mediatype: 'image', media: 'http://minio.local/arquivo-assinado', caption: 'Legenda' } });
    expect(requests[2].body).not.toHaveProperty('fileName');
    expect(requests[2].body).not.toHaveProperty('mimetype');
  });

  it('preserva o endereço LID aprendido nos eventos do WhatsApp', async () => {
    await new EvolutionClient().send('comercial', { number: '83953759293475@lid', type: 'text', text: 'Teste' });
    expect(requests[3]).toMatchObject({ url: '/message/sendText/comercial', body: { number: '83953759293475@lid', text: 'Teste' } });
  });

  it('envia a mensagem citada ao responder', async () => {
    await new EvolutionClient().send('comercial', {
      number: '+5511999999999',
      type: 'text',
      text: 'Minha resposta',
      quoted: {
        key: { remoteJid: '5511999999999@s.whatsapp.net', fromMe: false, id: 'original-1' },
        message: { conversation: 'Mensagem original' },
      },
    });
    expect(requests[4]).toMatchObject({
      url: '/message/sendText/comercial',
      body: {
        number: '5511999999999',
        text: 'Minha resposta',
        quoted: {
          key: { remoteJid: '5511999999999@s.whatsapp.net', fromMe: false, id: 'original-1' },
          message: { conversation: 'Mensagem original' },
        },
      },
    });
  });

  it('baixa a figurinha pelo endpoint de mídia da Evolution', async () => {
    const result = await new EvolutionClient().getMedia('comercial', { key: { id: 'sticker-1' }, messageType: 'stickerMessage', message: { stickerMessage: {} } });

    expect(result).toMatchObject({ mimetype: 'image/webp', fileName: 'figurinha.webp', base64: 'UklGRg==' });
    expect(requests[5]).toMatchObject({
      url: '/chat/getBase64FromMediaMessage/comercial',
      apiKey: 'test-key',
      body: { message: { key: { id: 'sticker-1' }, messageType: 'stickerMessage', message: { stickerMessage: {} } } },
    });
  });

  it('consulta mensagens armazenadas para recuperar legendas omitidas do webhook', async () => {
    const result = await new EvolutionClient().findMessages('comercial', '83953759293475@lid');

    expect(result).toEqual([{ key: { id: 'document-caption-1' }, message: { documentMessage: { caption: 'Legenda recuperada' } } }]);
    expect(requests[6]).toMatchObject({
      url: '/chat/findMessages/comercial',
      apiKey: 'test-key',
      body: { where: { key: { remoteJid: '83953759293475@lid' } }, page: 1, offset: 50 },
    });
  });

  it('consulta as mensagens recentes da instância sem depender de um contato', async () => {
    await new EvolutionClient().findMessages('comercial');

    expect(requests[7]).toMatchObject({
      url: '/chat/findMessages/comercial',
      apiKey: 'test-key',
      body: { where: {}, page: 1, offset: 50 },
    });
  });

  it('envia áudio como mensagem de voz pelo endpoint dedicado', async () => {
    await new EvolutionClient().send('comercial', {
      number: '+5511999999999',
      type: 'audio',
      mediaUrl: `${process.env.EVOLUTION_API_URL}/audio-gravado.webm`,
      quoted: {
        key: { remoteJid: '5511999999999@s.whatsapp.net', fromMe: false, id: 'audio-original-1' },
        message: { conversation: 'Mensagem original' },
      },
    });

    expect(requests[8]).toMatchObject({
      url: '/message/sendWhatsAppAudio/comercial',
      body: {
        number: '5511999999999',
        audio: Buffer.from('webm-audio').toString('base64'),
        delay: 0,
        quoted: {
          key: { remoteJid: '5511999999999@s.whatsapp.net', fromMe: false, id: 'audio-original-1' },
          message: { conversation: 'Mensagem original' },
        },
      },
    });
  });

  it('envia o áudio já lido do armazenamento sem depender de uma URL de rede', async () => {
    const audio = Buffer.from('audio-direto-do-minio').toString('base64');

    await new EvolutionClient().send('comercial', {
      number: '+5511999999999',
      type: 'audio',
      mediaBase64: audio,
    });

    expect(requests[9]).toMatchObject({
      url: '/message/sendWhatsAppAudio/comercial',
      body: {
        number: '5511999999999',
        audio,
        delay: 0,
      },
    });
  });

  it('verifica quais destinatários realmente possuem WhatsApp', async () => {
    const result = await new EvolutionClient().checkWhatsappNumbers('comercial', ['+55 11 99999-9999', '+55 11 98888-8888']);

    expect(requests[10]).toMatchObject({
      url: '/chat/whatsappNumbers/comercial',
      apiKey: 'test-key',
      body: { numbers: ['5511999999999', '5511988888888'] },
    });
    expect(result).toEqual([
      { number: '5511999999999', exists: true },
      { number: '5511988888888', exists: false },
    ]);
  });

  it('busca uma mensagem exata para recuperar o JID LID preservado pela Evolution', async () => {
    const result = await new EvolutionClient().findMessage('comercial', 'edit-envelope-1');

    expect(result).toMatchObject({ key: { id: 'edit-envelope-1' } });
    expect(requests[11]).toMatchObject({
      url: '/chat/findMessages/comercial',
      apiKey: 'test-key',
      body: { where: { key: { id: 'edit-envelope-1' } }, page: 1, offset: 5 },
    });
  });

  it('envia nome e MIME originais no contrato de documento', async () => {
    const requestIndex = requests.length;

    await new EvolutionClient().send('comercial', {
      number: '+5511999999999',
      type: 'document',
      text: 'Segue a proposta',
      mediaUrl: 'http://minio.local/arquivo-assinado',
      fileName: 'Proposta comercial.pdf',
      mimeType: 'application/pdf',
    });

    expect(requests[requestIndex]).toMatchObject({
      url: '/message/sendMedia/comercial',
      body: {
        number: '5511999999999',
        mediatype: 'document',
        media: 'http://minio.local/arquivo-assinado',
        caption: 'Segue a proposta',
        fileName: 'Proposta comercial.pdf',
        mimetype: 'application/pdf',
      },
    });
  });
});
