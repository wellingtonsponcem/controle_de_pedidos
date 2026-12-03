import { timingSafeEqual } from 'crypto';
import { requireCronOrAdmin } from './_auth';
import { processarUpdate, textoBomDia } from './_bot_bemavi';
import { avisarEquipe } from './_telegram';

function segredoValido(req: any) {
  const esperado = process.env.TELEGRAM_SECRET_TOKEN || '';
  const recebido = String(req.headers?.['x-telegram-bot-api-secret-token'] || '');
  if (!esperado || recebido.length !== esperado.length) return false;
  return timingSafeEqual(Buffer.from(recebido), Buffer.from(esperado));
}

/**
 * /api/telegram
 * - POST: webhook do Telegram (validado pelo header secreto).
 * - GET ?acao=bom-dia: resumo diário para a equipe (Vercel Cron com CRON_SECRET, ou admin).
 */
export default async function handler(req: any, res: any) {
  if (req.method === 'POST') {
    if (!segredoValido(req)) return res.status(401).json({ error: 'Não autorizado.' });
    try {
      await processarUpdate(req.body);
    } catch (err: any) {
      // Sempre 200: se responder erro o Telegram reenvia a mesma mensagem em loop.
      console.error('[bot] erro ao processar update:', err?.message || err);
    }
    return res.status(200).json({ ok: true });
  }

  if (req.method === 'GET' && req.query?.acao === 'bom-dia') {
    if (!requireCronOrAdmin(req, res)) return;
    await avisarEquipe(await textoBomDia());
    return res.status(200).json({ ok: true });
  }

  res.setHeader('Allow', 'GET, POST');
  return res.status(405).json({ error: 'Método não permitido.' });
}
