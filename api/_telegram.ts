// Cliente da API de Bots do Telegram + cadastro dos chats autorizados do bot Bemavi.
import pool from './_db';

const TELEGRAM_API = 'https://api.telegram.org';

export function botToken() {
  return process.env.TELEGRAM_BOT_TOKEN || '';
}

export async function chamarTelegram(metodo: string, payload: Record<string, any> = {}) {
  const token = botToken();
  if (!token) throw new Error('TELEGRAM_BOT_TOKEN não configurado.');
  const res = await fetch(`${TELEGRAM_API}/bot${token}/${metodo}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload)
  });
  const json: any = await res.json().catch(() => ({}));
  if (!res.ok || !json.ok) {
    throw Object.assign(new Error(json?.description || res.statusText || 'Erro no Telegram'), {
      description: json?.description || ''
    });
  }
  return json.result;
}

type Teclado = Array<Array<{ text: string; callback_data: string }>>;

// HTML é mais previsível que Markdown com nomes de clientes/produtos (*, _ etc.).
export function esc(texto: unknown) {
  return String(texto ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

export async function enviarMensagem(chatId: number | string, texto: string, teclado?: Teclado) {
  const payload: Record<string, any> = {
    chat_id: chatId,
    text: texto.slice(0, 4000),
    parse_mode: 'HTML',
    disable_web_page_preview: true
  };
  if (teclado) payload.reply_markup = { inline_keyboard: teclado };
  return chamarTelegram('sendMessage', payload);
}

export async function editarMensagem(chatId: number | string, messageId: number, texto: string, teclado?: Teclado) {
  const payload: Record<string, any> = {
    chat_id: chatId,
    message_id: messageId,
    text: texto.slice(0, 4000),
    parse_mode: 'HTML'
  };
  if (teclado) payload.reply_markup = { inline_keyboard: teclado };
  try {
    return await chamarTelegram('editMessageText', payload);
  } catch (err: any) {
    if (/not modified/i.test(err?.description || '')) return null;
    throw err;
  }
}

export async function responderCallback(callbackId: string, texto?: string) {
  try {
    await chamarTelegram('answerCallbackQuery', { callback_query_id: callbackId, ...(texto ? { text: texto } : {}) });
  } catch {
    /* só tira o "carregando" do botão */
  }
}

export async function apagarMensagem(chatId: number | string, messageId: number) {
  try {
    await chamarTelegram('deleteMessage', { chat_id: chatId, message_id: messageId });
  } catch {
    /* sem permissão ou já apagada */
  }
}

export async function digitando(chatId: number | string) {
  try {
    await chamarTelegram('sendChatAction', { chat_id: chatId, action: 'typing' });
  } catch {
    /* opcional */
  }
}

export async function baixarArquivo(fileId: string) {
  const info = await chamarTelegram('getFile', { file_id: fileId });
  if (!info?.file_path) throw new Error('Arquivo não encontrado no Telegram.');
  const res = await fetch(`${TELEGRAM_API}/file/bot${botToken()}/${info.file_path}`);
  if (!res.ok) throw new Error('Falha ao baixar o arquivo do Telegram.');
  const buffer = Buffer.from(await res.arrayBuffer());
  const ext = String(info.file_path).split('.').pop()?.toLowerCase() || '';
  const mimes: Record<string, string> = {
    jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp', pdf: 'application/pdf'
  };
  return { base64: buffer.toString('base64'), mimeType: mimes[ext] || 'image/jpeg', tamanho: buffer.length };
}

// ---------------------------------------------------------------------------
// Chats autorizados e pendências (confirmação por botão)
// ---------------------------------------------------------------------------

let tabelasProntas = false;

export async function garantirTabelasBot() {
  if (tabelasProntas) return;
  await pool.query(`
    CREATE TABLE IF NOT EXISTS telegram_chats (
      chat_id BIGINT PRIMARY KEY,
      user_id BIGINT,
      nome VARCHAR(150),
      ativo BOOLEAN NOT NULL DEFAULT TRUE,
      created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
    )
  `);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS telegram_pendencias (
      id BIGSERIAL PRIMARY KEY,
      chat_id BIGINT NOT NULL,
      tipo VARCHAR(40) NOT NULL,
      payload JSONB NOT NULL,
      created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
    )
  `);
  tabelasProntas = true;
}

export async function chatAutorizado(chatId: number) {
  await garantirTabelasBot();
  const r = await pool.query('SELECT 1 FROM telegram_chats WHERE chat_id = $1 AND ativo = TRUE', [chatId]);
  return r.rows.length > 0;
}

export async function autorizarChat(chatId: number, userId: number | null, nome: string) {
  await garantirTabelasBot();
  await pool.query(`
    INSERT INTO telegram_chats (chat_id, user_id, nome, ativo)
    VALUES ($1, $2, $3, TRUE)
    ON CONFLICT (chat_id) DO UPDATE SET ativo = TRUE, nome = EXCLUDED.nome, user_id = EXCLUDED.user_id
  `, [chatId, userId, nome.slice(0, 150)]);
}

export async function desautorizarChat(chatId: number) {
  await garantirTabelasBot();
  await pool.query('UPDATE telegram_chats SET ativo = FALSE WHERE chat_id = $1', [chatId]);
}

export async function criarPendencia(chatId: number, tipo: string, payload: any) {
  await garantirTabelasBot();
  // Limpa pendências velhas para a tabela não crescer.
  await pool.query("DELETE FROM telegram_pendencias WHERE created_at < NOW() - INTERVAL '3 days'");
  const r = await pool.query(
    'INSERT INTO telegram_pendencias (chat_id, tipo, payload) VALUES ($1, $2, $3) RETURNING id',
    [chatId, tipo, JSON.stringify(payload)]
  );
  return String(r.rows[0].id);
}

export async function tomarPendencia(id: string, chatId: number) {
  await garantirTabelasBot();
  const r = await pool.query(
    'DELETE FROM telegram_pendencias WHERE id = $1 AND chat_id = $2 RETURNING tipo, payload',
    [id, chatId]
  );
  return r.rows[0] || null;
}

/**
 * Avisa todos os chats autorizados. Nunca lança erro: um aviso que falha
 * não pode derrubar o pagamento/pedido que o disparou.
 */
export async function avisarEquipe(texto: string, teclado?: Teclado) {
  if (!botToken()) return;
  try {
    await garantirTabelasBot();
    const r = await pool.query('SELECT chat_id FROM telegram_chats WHERE ativo = TRUE');
    await Promise.all(r.rows.map((row: any) =>
      enviarMensagem(row.chat_id, texto, teclado).catch((err) =>
        console.warn('[bot] aviso não entregue para', row.chat_id, err?.message)
      )
    ));
  } catch (err: any) {
    console.warn('[bot] falha ao avisar a equipe:', err?.message);
  }
}
