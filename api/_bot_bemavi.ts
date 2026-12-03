// Lógica do bot Bemavi no Telegram: pedidos, produção, resumo financeiro e
// comprovantes de compra que viram despesa (com os itens guardados para o
// futuro controle de estoque).
import pool, { withTransaction } from './_db';
import { gerarJson, ParteIA } from './_ia';
import {
  apagarMensagem,
  autorizarChat,
  avisarEquipe,
  baixarArquivo,
  chatAutorizado,
  criarPendencia,
  desautorizarChat,
  digitando,
  editarMensagem,
  enviarMensagem,
  esc,
  responderCallback,
  tomarPendencia
} from './_telegram';
import { verifyAdminPassword } from './_auth';

const FUSO = 'America/Sao_Paulo';
export const CATEGORIAS_DESPESA = ['Insumos', 'Embalagens', 'Transporte', 'Utilidades', 'Equipamentos', 'Marketing', 'Outros'];

// ---------------------------------------------------------------------------
// Utilidades puras (testadas em tests/bot-bemavi.test.ts)
// ---------------------------------------------------------------------------

export function dataBrasilia(deslocamentoDias = 0, agora = new Date()) {
  const d = new Date(agora.getTime() + deslocamentoDias * 86400000);
  return new Intl.DateTimeFormat('en-CA', { timeZone: FUSO, year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);
}

export function dataCurta(iso: string) {
  const [, m, d] = String(iso).slice(0, 10).split('-');
  return d && m ? `${d}/${m}` : String(iso);
}

export function brl(valor: unknown) {
  return Number(valor || 0).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });
}

export type Comando =
  | { acao: 'start' | 'ajuda' | 'sair' | 'resumo' | 'pendentes' }
  | { acao: 'entrar'; senha: string }
  | { acao: 'pedidos'; data: string }
  | { acao: 'producao'; inicio: string; fim: string }
  | { acao: 'texto'; texto: string };

/** Entende comandos e atalhos sem gastar IA. Texto livre vira { acao: 'texto' }. */
export function interpretarComando(textoBruto: string, hoje = dataBrasilia(), amanha = dataBrasilia(1)): Comando {
  const texto = String(textoBruto || '').trim();
  const [cmdBruto, ...resto] = texto.split(/\s+/);
  const cmd = cmdBruto.toLowerCase().replace(/@\w+$/, '');
  const arg = resto.join(' ').toLowerCase();
  const normal = texto.toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '');
  const diaDoArg = /amanh/.test(arg) ? amanha : hoje;

  switch (cmd) {
    case '/start': return { acao: 'start' };
    case '/ajuda': case '/help': return { acao: 'ajuda' };
    case '/entrar': return { acao: 'entrar', senha: resto.join(' ') };
    case '/sair': return { acao: 'sair' };
    case '/hoje': return { acao: 'pedidos', data: hoje };
    case '/amanha': return { acao: 'pedidos', data: amanha };
    case '/pedidos': return { acao: 'pedidos', data: diaDoArg };
    case '/producao': case '/lista':
      return /semana/.test(arg)
        ? { acao: 'producao', inicio: hoje, fim: dataBrasilia(7) }
        : { acao: 'producao', inicio: diaDoArg, fim: diaDoArg };
    case '/resumo': return { acao: 'resumo' };
    case '/pendentes': return { acao: 'pendentes' };
  }

  if (/^(pedidos? (de )?)?hoje\??$/.test(normal)) return { acao: 'pedidos', data: hoje };
  if (/^(pedidos? (de )?)?amanha\??$/.test(normal)) return { acao: 'pedidos', data: amanha };
  if (/^(ajuda|menu|oi|ola)\??$/.test(normal)) return { acao: 'ajuda' };
  return { acao: 'texto', texto };
}

export type DespesaNormalizada = {
  valor: number;
  data: string;
  fornecedor: string;
  descricao: string;
  categoria: string;
  itens: Array<{ nome: string; quantidade: number | null; unidade: string | null; valor: number | null }>;
};

/** Valida a despesa vinda da IA. Retorna null se não houver valor positivo. */
export function normalizarDespesa(bruta: any, hoje = dataBrasilia()): DespesaNormalizada | null {
  const valor = Math.round(Number(String(bruta?.valor ?? '').replace(',', '.')) * 100) / 100;
  if (!Number.isFinite(valor) || valor <= 0) return null;
  const data = /^\d{4}-\d{2}-\d{2}$/.test(String(bruta?.data || '')) && String(bruta.data) <= hoje
    ? String(bruta.data)
    : hoje;
  const categoria = CATEGORIAS_DESPESA.find((c) => c.toLowerCase() === String(bruta?.categoria || '').toLowerCase()) || 'Insumos';
  const itens = Array.isArray(bruta?.itens)
    ? bruta.itens
      .filter((i: any) => String(i?.nome || '').trim())
      .slice(0, 60)
      .map((i: any) => ({
        nome: String(i.nome).trim().slice(0, 120),
        quantidade: Number.isFinite(Number(i.quantidade)) && Number(i.quantidade) > 0 ? Number(i.quantidade) : null,
        unidade: i.unidade ? String(i.unidade).trim().slice(0, 20) : null,
        valor: Number.isFinite(Number(i.valor)) && Number(i.valor) > 0 ? Math.round(Number(i.valor) * 100) / 100 : null
      }))
    : [];
  return {
    valor,
    data,
    fornecedor: String(bruta?.fornecedor || '').trim().slice(0, 80),
    descricao: String(bruta?.descricao || '').trim().slice(0, 120) || 'Compra',
    categoria,
    itens
  };
}

export function textoDespesa(d: DespesaNormalizada) {
  const linhas = [
    '🧾 <b>Lançar esta despesa?</b>',
    `Valor: <b>${brl(d.valor)}</b>`,
    `Data: ${dataCurta(d.data)}`,
    d.fornecedor ? `Fornecedor: ${esc(d.fornecedor)}` : null,
    `Descrição: ${esc(d.descricao)}`,
    `Categoria: ${esc(d.categoria)}`
  ].filter(Boolean) as string[];
  if (d.itens.length) {
    linhas.push('', '<b>Itens</b>');
    for (const i of d.itens.slice(0, 25)) {
      const qtd = i.quantidade ? `${i.quantidade}${i.unidade ? ' ' + esc(i.unidade) : ''} ` : '';
      linhas.push(`• ${qtd}${esc(i.nome)}${i.valor ? ' — ' + brl(i.valor) : ''}`);
    }
    if (d.itens.length > 25) linhas.push(`… e mais ${d.itens.length - 25} itens`);
  }
  return linhas.join('\n');
}

export function descricaoTransacao(d: DespesaNormalizada, autor: string) {
  const base = [d.fornecedor, d.descricao].filter(Boolean).join(' — ');
  return `${base} (Telegram: ${autor})`.slice(0, 250);
}

export const AJUDA = [
  '🥖 <b>Bot Bemavi</b>',
  '',
  '<b>Pedidos</b>',
  '/hoje — entregas e retiradas de hoje',
  '/amanha — pedidos de amanhã',
  '/pendentes — pedidos ainda não pagos',
  '',
  '<b>Produção</b>',
  '/producao — o que produzir hoje (/producao amanha · /producao semana)',
  '',
  '<b>Financeiro</b>',
  '/resumo — vendas, despesas e lucro do mês',
  '📸 Mande a <b>foto do comprovante</b> ou escreva "gastei 85 no atacadão em farinha" e eu lanço como despesa.',
  '',
  'Aviso automático quando um pagamento online é confirmado, e um resumo todo dia às 7h.'
].join('\n');

// ---------------------------------------------------------------------------
// Consultas ao banco
// ---------------------------------------------------------------------------

const DIA_SQL = `(p.data_agendada AT TIME ZONE '${FUSO}')::date`;

export async function textoPedidosDoDia(data: string) {
  const r = await pool.query(`
    SELECT p.id, c.nome, c.telefone, p.valor_total, p.pago, p.status, p.observacao,
           STRING_AGG(ip.quantidade || 'x ' || pr.nome, ', ' ORDER BY pr.nome) AS itens
    FROM pedidos p
    JOIN clientes c ON c.id = p.cliente_id
    LEFT JOIN itens_pedido ip ON ip.pedido_id = p.id
    LEFT JOIN produtos pr ON pr.id = ip.produto_id
    WHERE ${DIA_SQL} = $1::date AND p.status NOT IN ('Cancelado', 'Rascunho')
    GROUP BY p.id, c.nome, c.telefone
    ORDER BY p.data_agendada, c.nome
  `, [data]);

  if (!r.rows.length) return `📅 <b>${dataCurta(data)}</b>: nenhum pedido.`;
  const total = r.rows.reduce((acc: number, p: any) => acc + Number(p.valor_total), 0);
  const linhas = [`📅 <b>Pedidos de ${dataCurta(data)}</b> — ${r.rows.length} pedido(s), ${brl(total)}`, ''];
  for (const p of r.rows) {
    const retirada = /Modalidade: Retirada/.test(String(p.observacao || ''));
    linhas.push(
      `${p.pago ? '✅' : '⏳'} <b>${esc(p.nome)}</b> · ${brl(p.valor_total)} · ${retirada ? '🏠 Retirada' : '🚚 Entrega'}${p.status === 'Entregue' ? ' · entregue' : ''}`,
      `   ${esc(p.itens || 'sem itens')}`
    );
  }
  linhas.push('', '✅ pago · ⏳ aguardando pagamento');
  return linhas.join('\n');
}

export async function textoProducao(inicio: string, fim: string) {
  const r = await pool.query(`
    SELECT pr.nome, SUM(ip.quantidade)::int AS quantidade, COUNT(DISTINCT p.id)::int AS pedidos
    FROM pedidos p
    JOIN itens_pedido ip ON ip.pedido_id = p.id
    JOIN produtos pr ON pr.id = ip.produto_id
    WHERE ${DIA_SQL} BETWEEN $1::date AND $2::date
      AND p.status NOT IN ('Cancelado', 'Rascunho', 'Entregue')
    GROUP BY pr.nome
    ORDER BY quantidade DESC, pr.nome
  `, [inicio, fim]);

  const periodo = inicio === fim ? dataCurta(inicio) : `${dataCurta(inicio)} a ${dataCurta(fim)}`;
  if (!r.rows.length) return `🧑‍🍳 <b>Produção ${periodo}</b>: nada a produzir.`;
  const linhas = [`🧑‍🍳 <b>Produção ${periodo}</b>`, ''];
  for (const item of r.rows) linhas.push(`• <b>${item.quantidade}x</b> ${esc(item.nome)}`);
  return linhas.join('\n');
}

export async function textoPendentes() {
  const r = await pool.query(`
    SELECT c.nome, c.telefone, p.valor_total, (p.data_agendada AT TIME ZONE '${FUSO}')::date::text AS dia
    FROM pedidos p
    JOIN clientes c ON c.id = p.cliente_id
    WHERE p.pago = FALSE AND p.status NOT IN ('Cancelado', 'Rascunho', 'Entregue')
      AND ${DIA_SQL} >= $1::date
    ORDER BY p.data_agendada
    LIMIT 30
  `, [dataBrasilia()]);
  if (!r.rows.length) return '💸 Nenhum pedido aguardando pagamento.';
  const linhas = ['💸 <b>Aguardando pagamento</b>', ''];
  for (const p of r.rows) {
    const fone = String(p.telefone || '').replace(/\D/g, '');
    const wa = fone ? ` · <a href="https://wa.me/55${fone.replace(/^55/, '')}">WhatsApp</a>` : '';
    linhas.push(`• ${dataCurta(p.dia)} — <b>${esc(p.nome)}</b> ${brl(p.valor_total)}${wa}`);
  }
  return linhas.join('\n');
}

export async function textoResumoMes() {
  const hoje = dataBrasilia();
  const inicioMes = `${hoje.slice(0, 7)}-01`;
  const fin = await pool.query(`
    SELECT
      COALESCE(SUM(CASE WHEN tipo = 'Receita' THEN valor END), 0) AS receitas,
      COALESCE(SUM(CASE WHEN tipo = 'Despesa' THEN valor END), 0) AS despesas
    FROM transacoes_financeiras
    WHERE data BETWEEN $1::date AND $2::date
  `, [inicioMes, hoje]);
  const cats = await pool.query(`
    SELECT categoria, SUM(valor) AS total
    FROM transacoes_financeiras
    WHERE tipo = 'Despesa' AND data BETWEEN $1::date AND $2::date
    GROUP BY categoria ORDER BY total DESC LIMIT 5
  `, [inicioMes, hoje]);
  const ped = await pool.query(`
    SELECT COUNT(*)::int AS qtd, COALESCE(SUM(valor_total), 0) AS total
    FROM pedidos p
    WHERE ${DIA_SQL} BETWEEN $1::date AND ($1::date + INTERVAL '1 month' - INTERVAL '1 day')
      AND status NOT IN ('Cancelado', 'Rascunho')
  `, [inicioMes]);

  const receitas = Number(fin.rows[0].receitas);
  const despesas = Number(fin.rows[0].despesas);
  const qtd = ped.rows[0].qtd;
  const linhas = [
    `📊 <b>Resumo de ${dataCurta(inicioMes).slice(3)}/${hoje.slice(0, 4)}</b> (até ${dataCurta(hoje)})`,
    '',
    `Recebido: <b>${brl(receitas)}</b>`,
    `Despesas: <b>${brl(despesas)}</b>`,
    `Resultado: <b>${brl(receitas - despesas)}</b>`,
    '',
    `Pedidos agendados no mês: ${qtd} (${brl(ped.rows[0].total)})${qtd ? ` · ticket médio ${brl(Number(ped.rows[0].total) / qtd)}` : ''}`
  ];
  if (cats.rows.length) {
    linhas.push('', '<b>Maiores despesas</b>');
    for (const c of cats.rows) linhas.push(`• ${esc(c.categoria)}: ${brl(c.total)}`);
  }
  return linhas.join('\n');
}

export async function textoBomDia() {
  const hoje = dataBrasilia();
  const partes = [
    '☀️ <b>Bom dia, equipe Bemavi!</b>',
    await textoPedidosDoDia(hoje),
    await textoProducao(dataBrasilia(1), dataBrasilia(1)).then((t) => t.replace('Produção', 'Produção para amanhã,')),
    await textoPendentes()
  ];
  return partes.join('\n\n');
}

// ---------------------------------------------------------------------------
// Avisos disparados pelo sistema
// ---------------------------------------------------------------------------

async function detalhesPedido(pedidoId: string) {
  const r = await pool.query(`
    SELECT c.nome, p.valor_total, p.meio_pagamento, p.observacao,
           (p.data_agendada AT TIME ZONE '${FUSO}')::date::text AS dia,
           STRING_AGG(ip.quantidade || 'x ' || pr.nome, ', ' ORDER BY pr.nome) AS itens
    FROM pedidos p
    JOIN clientes c ON c.id = p.cliente_id
    LEFT JOIN itens_pedido ip ON ip.pedido_id = p.id
    LEFT JOIN produtos pr ON pr.id = ip.produto_id
    WHERE p.id = $1
    GROUP BY p.id, c.nome
  `, [pedidoId]);
  return r.rows[0] || null;
}

function linhasPedido(p: any) {
  const retirada = /Modalidade: Retirada/.test(String(p.observacao || ''));
  return [
    `Cliente: <b>${esc(p.nome)}</b>`,
    `Valor: <b>${brl(p.valor_total)}</b>${p.meio_pagamento ? ` (${esc(p.meio_pagamento)})` : ''}`,
    `${retirada ? '🏠 Retirada' : '🚚 Entrega'}: ${dataCurta(p.dia)}`,
    `Itens: ${esc(p.itens || '-')}`
  ].join('\n');
}

export async function avisarPagamentoConfirmado(pedidoId: string) {
  try {
    const p = await detalhesPedido(pedidoId);
    if (p) await avisarEquipe(`💰 <b>Pagamento confirmado!</b>\n${linhasPedido(p)}`);
  } catch (err: any) {
    console.warn('[bot] aviso de pagamento falhou:', err?.message);
  }
}

export async function avisarPedidoNovo(pedidoId: string) {
  try {
    const p = await detalhesPedido(pedidoId);
    if (p) await avisarEquipe(`🛒 <b>Novo pedido no site</b> (aguardando pagamento)\n${linhasPedido(p)}`);
  } catch (err: any) {
    console.warn('[bot] aviso de pedido novo falhou:', err?.message);
  }
}

// ---------------------------------------------------------------------------
// IA: texto livre e foto de comprovante
// ---------------------------------------------------------------------------

const SCHEMA_IA = {
  type: 'object',
  properties: {
    acao: { type: 'string', enum: ['registrar_despesa', 'pedidos', 'producao', 'resumo', 'pendentes', 'ajuda', 'conversa'] },
    data: { type: 'string', description: 'YYYY-MM-DD da consulta (pedidos/produção), se citada' },
    resposta: { type: 'string', description: 'Resposta curta em português quando acao=conversa' },
    despesa: {
      type: 'object',
      properties: {
        valor: { type: 'number' },
        data: { type: 'string', description: 'YYYY-MM-DD da compra' },
        fornecedor: { type: 'string' },
        descricao: { type: 'string', description: 'Resumo curto, ex: "Farinha, ovos e leite"' },
        categoria: { type: 'string', enum: CATEGORIAS_DESPESA },
        itens: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              nome: { type: 'string' },
              quantidade: { type: 'number' },
              unidade: { type: 'string', description: 'kg, g, L, ml, un, pct, cx...' },
              valor: { type: 'number', description: 'valor total do item em reais' }
            },
            required: ['nome']
          }
        }
      }
    }
  },
  required: ['acao']
};

function promptSistema(hoje: string) {
  return [
    'Você é o assistente da Bemavi, uma padaria artesanal (pães, chocotones e sobremesas) em Serra/ES.',
    `Hoje é ${hoje} (America/Sao_Paulo).`,
    'A equipe manda mensagens ou fotos. Classifique em "acao":',
    '- registrar_despesa: compra/gasto (texto como "gastei 50 em farinha" OU foto de cupom fiscal, nota, comprovante Pix/cartão). Preencha "despesa" com valor TOTAL pago, data da compra, fornecedor (loja), descrição curta, categoria e a lista de itens do cupom (nome, quantidade, unidade, valor).',
    '  Categorias: Insumos (ingredientes), Embalagens (caixas, sacolas, fitas), Transporte (combustível, entregas), Utilidades (gás, luz, água, internet), Equipamentos, Marketing, Outros.',
    '- pedidos: quer ver pedidos/entregas de um dia (preencha data).',
    '- producao: quer saber o que produzir / lista de produção (preencha data).',
    '- resumo: faturamento, lucro, despesas do mês.',
    '- pendentes: pedidos não pagos.',
    '- ajuda: pede o menu.',
    '- conversa: qualquer outra coisa; responda em "resposta" de forma curta e útil.',
    'Em fotos, leia o valor total pago com atenção (não confunda com troco ou subtotal). Nunca invente valores.'
  ].join('\n');
}

async function tratarComIA(chatId: number, partes: ParteIA[], autor: string) {
  await digitando(chatId);
  const hoje = dataBrasilia();
  let r: any;
  try {
    r = await gerarJson(promptSistema(hoje), SCHEMA_IA, partes);
  } catch (err: any) {
    console.warn('[bot] IA falhou:', err?.message);
    await enviarMensagem(chatId, `⚠️ Não consegui entender agora (${esc(String(err?.message || '').slice(0, 160))}).\nUse /ajuda para ver os comandos.`);
    return;
  }

  const data = /^\d{4}-\d{2}-\d{2}$/.test(String(r?.data || '')) ? String(r.data) : hoje;
  switch (r?.acao) {
    case 'registrar_despesa': {
      const despesa = normalizarDespesa(r.despesa, hoje);
      if (!despesa) {
        await enviarMensagem(chatId, '🤔 Não achei o valor da compra. Mande de novo com o valor, ex: "gastei 85,90 no atacadão em farinha".');
        return;
      }
      const id = await criarPendencia(chatId, 'despesa', { despesa, autor });
      await enviarMensagem(chatId, textoDespesa(despesa), [[
        { text: '✅ Lançar', callback_data: `desp:ok:${id}` },
        { text: '❌ Cancelar', callback_data: `desp:no:${id}` }
      ]]);
      return;
    }
    case 'pedidos': await enviarMensagem(chatId, await textoPedidosDoDia(data)); return;
    case 'producao': await enviarMensagem(chatId, await textoProducao(data, data)); return;
    case 'resumo': await enviarMensagem(chatId, await textoResumoMes()); return;
    case 'pendentes': await enviarMensagem(chatId, await textoPendentes()); return;
    case 'ajuda': await enviarMensagem(chatId, AJUDA); return;
    default:
      await enviarMensagem(chatId, esc(r?.resposta || 'Não entendi. Use /ajuda para ver o que eu sei fazer.'));
  }
}

async function lancarDespesa(despesa: DespesaNormalizada, autor: string) {
  return withTransaction(async (client) => {
    await client.query(`
      CREATE TABLE IF NOT EXISTS compras_itens (
        id BIGSERIAL PRIMARY KEY,
        transacao_id UUID REFERENCES transacoes_financeiras(id) ON DELETE CASCADE,
        data DATE NOT NULL,
        fornecedor VARCHAR(80),
        nome VARCHAR(120) NOT NULL,
        quantidade NUMERIC(12, 3),
        unidade VARCHAR(20),
        valor NUMERIC(10, 2),
        created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
      )
    `);
    const t = await client.query(`
      INSERT INTO transacoes_financeiras (tipo, valor, data, descricao, categoria)
      VALUES ('Despesa', $1, $2, $3, $4) RETURNING id
    `, [despesa.valor, despesa.data, descricaoTransacao(despesa, autor), despesa.categoria]);
    const transacaoId = t.rows[0].id;
    for (const item of despesa.itens) {
      await client.query(`
        INSERT INTO compras_itens (transacao_id, data, fornecedor, nome, quantidade, unidade, valor)
        VALUES ($1, $2, $3, $4, $5, $6, $7)
      `, [transacaoId, despesa.data, despesa.fornecedor || null, item.nome, item.quantidade, item.unidade, item.valor]);
    }
    return transacaoId;
  });
}

// ---------------------------------------------------------------------------
// Entrada do webhook
// ---------------------------------------------------------------------------

export async function processarUpdate(update: any) {
  if (update?.callback_query) return processarCallback(update.callback_query);

  const msg = update?.message;
  if (!msg?.chat?.id) return;
  // Só conversas privadas: em grupo qualquer membro poderia ver dados de clientes.
  if (msg.chat.type !== 'private') return;

  const chatId = Number(msg.chat.id);
  const autor = [msg.from?.first_name, msg.from?.last_name].filter(Boolean).join(' ') || 'Equipe';
  const texto = String(msg.text || msg.caption || '');
  const cmd = interpretarComando(texto);

  if (cmd.acao === 'entrar') {
    // Apaga a mensagem com a senha da conversa.
    await apagarMensagem(chatId, msg.message_id);
    if (!verifyAdminPassword(cmd.senha.trim())) {
      await new Promise((r) => setTimeout(r, 800));
      await enviarMensagem(chatId, '🔒 Senha incorreta. Use /entrar seguido da senha do painel admin.');
      return;
    }
    await autorizarChat(chatId, msg.from?.id ?? null, autor);
    await enviarMensagem(chatId, `✅ Pronto, ${esc(autor)}! Você vai receber os avisos da Bemavi.\n\n${AJUDA}`);
    return;
  }

  if (!(await chatAutorizado(chatId))) {
    await enviarMensagem(chatId, '🥖 Olá! Este é o bot interno da Bemavi.\nPara usar, envie: <code>/entrar SENHA_DO_PAINEL</code>');
    return;
  }

  switch (cmd.acao) {
    case 'start': case 'ajuda': await enviarMensagem(chatId, AJUDA); return;
    case 'sair':
      await desautorizarChat(chatId);
      await enviarMensagem(chatId, '👋 Você não vai mais receber avisos. Para voltar: /entrar SENHA');
      return;
    case 'pedidos': await enviarMensagem(chatId, await textoPedidosDoDia(cmd.data)); return;
    case 'producao': await enviarMensagem(chatId, await textoProducao(cmd.inicio, cmd.fim)); return;
    case 'resumo': await enviarMensagem(chatId, await textoResumoMes()); return;
    case 'pendentes': await enviarMensagem(chatId, await textoPendentes()); return;
  }

  // Foto ou PDF de comprovante (com ou sem legenda), ou texto livre.
  const foto = Array.isArray(msg.photo) && msg.photo.length ? msg.photo[msg.photo.length - 1] : null;
  const doc = msg.document && /^(image\/|application\/pdf)/.test(String(msg.document.mime_type || '')) ? msg.document : null;
  if (foto || doc) {
    await digitando(chatId);
    const arquivo = await baixarArquivo((foto || doc).file_id);
    if (doc?.mime_type) arquivo.mimeType = doc.mime_type;
    const partes: ParteIA[] = [{ inlineData: { mimeType: arquivo.mimeType, data: arquivo.base64 } }];
    partes.push({ text: texto ? `Legenda enviada: ${texto}` : 'Comprovante de compra enviado pela equipe.' });
    await tratarComIA(chatId, partes, autor);
    return;
  }

  if (texto.trim()) {
    await tratarComIA(chatId, [{ text: texto }], autor);
    return;
  }

  await enviarMensagem(chatId, 'Mande texto ou foto. Use /ajuda para ver os comandos.');
}

async function processarCallback(cb: any) {
  const chatId = Number(cb?.message?.chat?.id);
  const messageId = Number(cb?.message?.message_id);
  const [tipo, decisao, id] = String(cb?.data || '').split(':');
  if (!chatId || !(await chatAutorizado(chatId))) {
    await responderCallback(cb.id, 'Sem acesso.');
    return;
  }

  if (tipo === 'desp') {
    const pend = await tomarPendencia(id, chatId);
    if (!pend) {
      await responderCallback(cb.id, 'Já resolvido.');
      return;
    }
    const { despesa, autor } = pend.payload as { despesa: DespesaNormalizada; autor: string };
    if (decisao !== 'ok') {
      await responderCallback(cb.id, 'Cancelado');
      await editarMensagem(chatId, messageId, `${textoDespesa(despesa).replace('Lançar esta despesa?', 'Despesa descartada')}\n\n❌ Não lançada.`);
      return;
    }
    await lancarDespesa(despesa, autor);
    await responderCallback(cb.id, 'Lançada!');
    await editarMensagem(
      chatId,
      messageId,
      `${textoDespesa(despesa).replace('Lançar esta despesa?', 'Despesa lançada')}\n\n✅ Entrou no financeiro como <b>${esc(despesa.categoria)}</b>.`
    );
    return;
  }

  await responderCallback(cb.id);
}
