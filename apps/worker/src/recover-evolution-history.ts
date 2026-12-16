import { prisma } from '@prospecta/database';
import { evolutionMessageDate, evolutionMessageJids, isSynchronizableEvolutionMessage } from './inbound.processor.js';

// Recupera mensagens recebidas enquanto a sessão do WhatsApp estava surda.
// Lê o histórico que a Evolution grava ao parear (DATABASE_SAVE_DATA_HISTORIC)
// e reenvia ao webhook do BZS One as mensagens ainda sem resposta, como se
// tivessem acabado de chegar: o fluxo normal registra a conversa e aciona o chatbot.
//
// Uso: recover-evolution-history.js <instanceKey> <desde ISO> [até ISO] [--apply]
// Sem --apply, apenas lista o que seria reenviado.

type EvolutionRecord = Record<string, any>;

const args = process.argv.slice(2).filter((arg) => !arg.startsWith('--'));
const apply = process.argv.includes('--apply');
const [instanceKey, sinceArg, untilArg] = args;
if (!instanceKey || !sinceArg) {
  throw new Error('Uso: recover-evolution-history <instanceKey> <desde ISO> [até ISO] [--apply]');
}
const since = new Date(sinceArg);
const until = untilArg ? new Date(untilArg) : new Date();
if (Number.isNaN(since.getTime()) || Number.isNaN(until.getTime())) throw new Error('Datas inválidas');

const evolutionUrl = (process.env.EVOLUTION_API_URL || 'http://localhost:8080').replace(/\/$/, '');
const evolutionKey = process.env.EVOLUTION_API_KEY || '';
const apiUrl = (process.env.API_INTERNAL_URL || 'http://api:3000').replace(/\/$/, '');
if (!evolutionKey) throw new Error('EVOLUTION_API_KEY não configurada');

const PAGE_SIZE = 100;

async function fetchWindow() {
  const records: EvolutionRecord[] = [];
  for (let page = 1; ; page += 1) {
    const response = await fetch(`${evolutionUrl}/chat/findMessages/${encodeURIComponent(instanceKey)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', apikey: evolutionKey },
      body: JSON.stringify({
        where: { messageTimestamp: { gte: since.toISOString(), lte: until.toISOString() } },
        page,
        offset: PAGE_SIZE,
      }),
      signal: AbortSignal.timeout(30_000),
    });
    const raw = await response.text();
    if (!response.ok) throw new Error(`Evolution ${response.status}: ${raw.slice(0, 500)}`);
    const result = JSON.parse(raw || '{}');
    const batch = result.messages?.records || [];
    records.push(...batch);
    if (batch.length < PAGE_SIZE || page >= Number(result.messages?.pages || page)) return records;
  }
}

const providerId = (record: EvolutionRecord) => String(record.key?.id || '');
const chatJid = (record: EvolutionRecord) => String(record.key?.remoteJid || '');
const timestampOf = (record: EvolutionRecord) => evolutionMessageDate(record, new Date(0)).getTime();

const instance = await prisma.whatsappInstance.findFirst({ where: { instanceKey, archivedAt: null } });
if (!instance) throw new Error(`Instância ativa não encontrada: ${instanceKey}`);

try {
  const records = (await fetchWindow()).sort((left, right) => timestampOf(left) - timestampOf(right));
  const byChat = new Map<string, EvolutionRecord[]>();
  for (const record of records) {
    const jid = chatJid(record);
    if (!jid) continue;
    byChat.set(jid, [...(byChat.get(jid) || []), record]);
  }

  // Só reenviamos o que chegou depois da última mensagem nossa no chat:
  // se alguém já respondeu pelo celular, a IA não deve responder de novo.
  const pending: EvolutionRecord[] = [];
  let answered = 0;
  for (const chat of byChat.values()) {
    const lastOwn = Math.max(0, ...chat.filter((record) => record.key?.fromMe).map(timestampOf));
    const unanswered = chat.filter((record) => !record.key?.fromMe
      && timestampOf(record) > lastOwn
      && isSynchronizableEvolutionMessage(record, since));
    if (!unanswered.length && chat.some((record) => !record.key?.fromMe)) answered += 1;
    pending.push(...unanswered);
  }

  const known = new Set((await prisma.message.findMany({
    where: { instanceId: instance.id, providerMessageId: { in: pending.map(providerId) } },
    select: { providerMessageId: true },
  })).map((message) => message.providerMessageId));
  const notImported = pending.filter((record) => !known.has(providerId(record)));

  // O histórico da Evolution guarda só o LID, sem o telefone. Reenviar a mensagem de um LID que
  // nenhuma conversa conhece criaria um contato novo sem número: essas ficam para tratar à mão.
  const lidOnly = (record: EvolutionRecord) => {
    const jids = evolutionMessageJids(record);
    return jids.length > 0 && jids.every((jid) => jid.endsWith('@lid'));
  };
  const lids = [...new Set(notImported.filter(lidOnly).flatMap((record) => evolutionMessageJids(record)))];
  const knownLids = new Set((await prisma.conversation.findMany({
    where: { instanceId: instance.id, OR: [{ remoteJid: { in: lids } }, { phoneJid: { in: lids } }] },
    select: { remoteJid: true, phoneJid: true },
  })).flatMap((conversation) => [conversation.remoteJid, conversation.phoneJid]).filter(Boolean));
  const unresolved = notImported.filter((record) => lidOnly(record) && !evolutionMessageJids(record).some((jid) => knownLids.has(jid)));
  const missing = notImported.filter((record) => !unresolved.includes(record));

  console.log(`Janela ${since.toISOString()} → ${until.toISOString()}: ${records.length} mensagem(ns) na Evolution, ${byChat.size} chat(s).`);
  console.log(`Chats já respondidos (ignorados): ${answered}. Mensagens sem resposta: ${pending.length}, já no BZS One: ${pending.length - notImported.length}.`);
  if (unresolved.length) {
    console.log(`Só com LID e sem conversa conhecida (não reenviadas, tratar à mão): ${unresolved.length}.`);
    for (const record of unresolved) {
      console.log(`  ${new Date(timestampOf(record)).toISOString()}  ${chatJid(record)}  ${providerId(record)}`);
    }
  }
  for (const record of missing) {
    const text = String(record.message?.conversation || record.message?.extendedTextMessage?.text || `[${record.messageType}]`);
    console.log(`  ${new Date(timestampOf(record)).toISOString()}  ${chatJid(record)}  ${record.pushName || ''}  ${text.replace(/\s+/g, ' ').slice(0, 60)}`);
  }

  if (!apply) {
    console.log(`Simulação: ${missing.length} mensagem(ns) seriam reenviadas. Rode com --apply para reenviar.`);
  } else {
    let sent = 0;
    for (const record of missing) {
      const response = await fetch(`${apiUrl}/webhooks/evolution`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-prospecta-webhook-secret': process.env.EVOLUTION_WEBHOOK_SECRET || '' },
        body: JSON.stringify({ event: 'messages.upsert', instance: instanceKey, data: record, date_time: new Date().toISOString(), sender: 'recover-evolution-history' }),
        signal: AbortSignal.timeout(30_000),
      });
      if (!response.ok) throw new Error(`Webhook ${response.status}: ${(await response.text()).slice(0, 300)}`);
      sent += 1;
    }
    console.log(`Reenviadas ${sent} mensagem(ns) ao webhook do BZS One.`);
  }
} finally {
  await prisma.$disconnect();
}
