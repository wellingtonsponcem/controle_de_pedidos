import pool from './_db';
import {
  createClienteToken,
  ensureContaTables,
  getContaFromRequest,
  hashSenha,
  isClienteAuthConfigured,
  verificarSenha
} from './_cliente_auth';
import {
  limparTexto,
  normalizeCep,
  normalizeMunicipio,
  normalizeTelefoneConta,
  validarSenha
} from './_conta_utils';

/**
 * Área do Cliente — /api/conta
 * (Sem função própria por causa do limite de 12 funções da Vercel Hobby: o vercel.json reescreve
 *  /api/conta → /api/configuracoes?rota=conta, que repassa para este handler.)
 *
 * POST { acao: 'cadastro', nome, telefone, senha, email? }  → cria a conta e já entra
 * POST { acao: 'login', telefone, senha }                   → entra
 * POST { acao: 'senha', senha_atual, senha_nova }           → troca a senha (derruba outras sessões)
 * GET                                                       → dados da conta logada
 * GET  ?pedidos=1                                           → histórico de pedidos da conta
 * PUT  { nome, email, cep, logradouro, numero, complemento, bairro, municipio, referencia }
 */

const MAX_FALHAS = 8;
const JANELA_FALHAS_MS = 15 * 60 * 1000;
// Freio simples contra tentativa de senha (por instância serverless; melhor esforço).
const falhasLogin = new Map<string, { count: number; first: number }>();

function chaveFalha(req: any, telefone: string) {
  const ip = String(req.headers?.['x-forwarded-for'] || req.socket?.remoteAddress || '').split(',')[0].trim();
  return `${ip}|${telefone}`;
}

function bloqueado(chave: string) {
  const info = falhasLogin.get(chave);
  if (!info) return false;
  if (Date.now() - info.first > JANELA_FALHAS_MS) {
    falhasLogin.delete(chave);
    return false;
  }
  return info.count >= MAX_FALHAS;
}

function registrarFalha(chave: string) {
  const info = falhasLogin.get(chave);
  if (!info || Date.now() - info.first > JANELA_FALHAS_MS) {
    falhasLogin.set(chave, { count: 1, first: Date.now() });
  } else {
    info.count += 1;
  }
}

function perfilPublico(conta: any) {
  return {
    id: conta.id,
    nome: conta.nome,
    telefone: conta.telefone,
    email: conta.email || '',
    cep: conta.cep || '',
    logradouro: conta.logradouro || '',
    numero: conta.numero || '',
    complemento: conta.complemento || '',
    bairro: conta.bairro || '',
    municipio: conta.municipio || '',
    referencia: conta.referencia || '',
    created_at: conta.created_at
  };
}

function sessao(conta: any) {
  const { token, expiresAt } = createClienteToken(conta.id, Number(conta.sessao_versao));
  return { token, expiresAt, conta: perfilPublico(conta) };
}

// E-mail é obrigatório: a InfinitePay exige no pagamento online.
function emailValido(value: string | null) {
  return Boolean(value) && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(value));
}

const pausa = () => new Promise((resolve) => setTimeout(resolve, 500));

async function cadastro(req: any, res: any) {
  const body = req.body || {};
  const nome = limparTexto(body.nome, 150);
  const telefone = normalizeTelefoneConta(body.telefone);
  const email = limparTexto(body.email, 150);
  const erroSenha = validarSenha(body.senha);

  if (!nome) return res.status(400).json({ error: 'Informe seu nome.' });
  if (!telefone) return res.status(400).json({ error: 'Informe um WhatsApp válido com DDD.' });
  if (erroSenha) return res.status(400).json({ error: erroSenha });
  if (!emailValido(email)) return res.status(400).json({ error: 'Informe um e-mail válido (a InfinitePay exige no pagamento).' });

  const existe = await pool.query('SELECT 1 FROM contas_clientes WHERE telefone = $1', [telefone]);
  if (existe.rows.length > 0) {
    return res.status(409).json({ error: 'Já existe uma conta com este WhatsApp. Entre com sua senha.' });
  }

  const senhaHash = await hashSenha(body.senha);
  const insert = await pool.query(`
    INSERT INTO contas_clientes (nome, telefone, email, senha_hash, ultimo_login)
    VALUES ($1, $2, $3, $4, NOW())
    RETURNING *
  `, [nome, telefone, email, senhaHash]);

  return res.status(201).json(sessao(insert.rows[0]));
}

async function login(req: any, res: any) {
  const body = req.body || {};
  const telefone = normalizeTelefoneConta(body.telefone);
  const chave = chaveFalha(req, telefone);

  if (bloqueado(chave)) {
    return res.status(429).json({ error: 'Muitas tentativas. Aguarde alguns minutos e tente de novo.' });
  }

  const result = telefone
    ? await pool.query('SELECT * FROM contas_clientes WHERE telefone = $1', [telefone])
    : { rows: [] as any[] };
  const conta = result.rows[0];
  const ok = conta ? await verificarSenha(body.senha, conta.senha_hash) : false;

  if (!ok) {
    registrarFalha(chave);
    await pausa();
    return res.status(401).json({ error: 'WhatsApp ou senha incorretos.' });
  }

  falhasLogin.delete(chave);
  await pool.query('UPDATE contas_clientes SET ultimo_login = NOW() WHERE id = $1', [conta.id]);
  return res.status(200).json(sessao(conta));
}

async function trocarSenha(req: any, res: any, conta: any) {
  const body = req.body || {};
  if (!(await verificarSenha(body.senha_atual, conta.senha_hash))) {
    await pausa();
    return res.status(401).json({ error: 'Senha atual incorreta.' });
  }
  const erroSenha = validarSenha(body.senha_nova);
  if (erroSenha) return res.status(400).json({ error: erroSenha });

  const senhaHash = await hashSenha(body.senha_nova);
  const update = await pool.query(`
    UPDATE contas_clientes
    SET senha_hash = $1, sessao_versao = sessao_versao + 1, updated_at = NOW()
    WHERE id = $2
    RETURNING *
  `, [senhaHash, conta.id]);
  return res.status(200).json(sessao(update.rows[0]));
}

async function atualizarPerfil(req: any, res: any, conta: any) {
  const body = req.body || {};
  const nome = limparTexto(body.nome, 150) || conta.nome;
  const email = limparTexto(body.email, 150);
  if (!emailValido(email)) return res.status(400).json({ error: 'Informe um e-mail válido (a InfinitePay exige no pagamento).' });

  const cepInformado = limparTexto(body.cep, 20);
  const cep = normalizeCep(cepInformado);
  if (cepInformado && !cep) return res.status(400).json({ error: 'CEP inválido (use 8 números).' });

  const municipioInformado = limparTexto(body.municipio, 50);
  const municipio = normalizeMunicipio(municipioInformado);
  if (municipioInformado && !municipio) {
    return res.status(400).json({ error: 'Entregamos só em Vitória, Vila Velha e Serra.' });
  }

  const update = await pool.query(`
    UPDATE contas_clientes
    SET nome = $1, email = $2, cep = $3, logradouro = $4, numero = $5, complemento = $6,
        bairro = $7, municipio = $8, referencia = $9, updated_at = NOW()
    WHERE id = $10
    RETURNING *
  `, [
    nome,
    email,
    cep || null,
    limparTexto(body.logradouro, 200),
    limparTexto(body.numero, 20),
    limparTexto(body.complemento, 100),
    limparTexto(body.bairro, 100),
    municipio,
    limparTexto(body.referencia, 150),
    conta.id
  ]);
  return res.status(200).json({ conta: perfilPublico(update.rows[0]) });
}

async function historicoPedidos(res: any, conta: any) {
  const result = await pool.query(`
    SELECT p.id, p.created_at, p.data_agendada, p.status, p.pago, p.meio_pagamento,
           p.municipio_entrega, p.valor_produtos, p.valor_entrega, p.desconto, p.valor_total,
           COALESCE(
             json_agg(json_build_object(
               'produto_id', ip.produto_id,
               'nome', prod.nome,
               'modelo', prod.modelo,
               'quantidade', ip.quantidade,
               'preco_unitario', ip.preco_unitario,
               'disponivel', prod.ativo
             ) ORDER BY prod.nome) FILTER (WHERE ip.id IS NOT NULL),
             '[]'
           ) AS itens
    FROM pedidos p
    LEFT JOIN itens_pedido ip ON ip.pedido_id = p.id
    LEFT JOIN produtos prod ON prod.id = ip.produto_id
    WHERE p.conta_id = $1
    GROUP BY p.id
    ORDER BY p.created_at DESC
    LIMIT 50
  `, [conta.id]);
  return res.status(200).json(result.rows);
}

export default async function handler(req: any, res: any) {
  res.setHeader('Cache-Control', 'no-store');

  if (!isClienteAuthConfigured()) {
    return res.status(503).json({ error: 'Área do cliente indisponível no momento.' });
  }

  try {
    await ensureContaTables();

    if (req.method === 'POST' && req.body?.acao === 'cadastro') return await cadastro(req, res);
    if (req.method === 'POST' && req.body?.acao === 'login') return await login(req, res);

    const conta = await getContaFromRequest(req);
    if (!conta) {
      return res.status(401).json({ error: 'Sessão expirada. Entre novamente na sua conta.' });
    }

    if (req.method === 'GET') {
      if (req.query?.pedidos) return await historicoPedidos(res, conta);
      return res.status(200).json({ conta: perfilPublico(conta) });
    }
    if (req.method === 'PUT') return await atualizarPerfil(req, res, conta);
    if (req.method === 'POST' && req.body?.acao === 'senha') return await trocarSenha(req, res, conta);

    res.setHeader('Allow', 'GET, POST, PUT');
    return res.status(405).json({ error: 'Método não permitido.' });
  } catch (error: any) {
    if (error?.code === '23505') {
      return res.status(409).json({ error: 'Já existe uma conta com este WhatsApp. Entre com sua senha.' });
    }
    console.error('Erro na área do cliente:', error);
    return res.status(500).json({ error: 'Erro ao processar sua conta. Tente novamente.' });
  }
}
