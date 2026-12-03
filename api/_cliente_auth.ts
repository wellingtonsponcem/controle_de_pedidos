import { createHash, createHmac, randomBytes, scrypt as scryptCb, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import pool from './_db';

/**
 * Login da Área do Cliente (catálogo público).
 *
 * - Senhas guardadas com scrypt + salt (nunca em texto).
 * - Sessão = token assinado (HMAC-SHA256) "contaId.versao.expiracao.assinatura", válido por 60 dias.
 * - Trocar a senha incrementa `sessao_versao` e derruba as sessões antigas.
 * - Segredo: CLIENTE_SESSION_SECRET; na falta dele, derivado do segredo do admin.
 *   Sem nenhum dos dois, o login de clientes fica desligado (fail closed).
 */

const scrypt = promisify(scryptCb) as (password: string, salt: Buffer, keylen: number) => Promise<Buffer>;

export const CLIENTE_SESSION_TTL_MS = 60 * 24 * 60 * 60 * 1000;

function getClienteSessionSecret() {
  if (process.env.CLIENTE_SESSION_SECRET) return process.env.CLIENTE_SESSION_SECRET;
  const base = process.env.ADMIN_SESSION_SECRET || process.env.ADMIN_PASSWORD || '';
  return base ? createHash('sha256').update(`bemavi-cliente-session:${base}`).digest('hex') : '';
}

export function isClienteAuthConfigured() {
  return Boolean(getClienteSessionSecret());
}

function sign(payload: string, secret: string) {
  return createHmac('sha256', secret).update(payload).digest('base64url');
}

function safeEqual(a: string, b: string) {
  const ha = createHash('sha256').update(a).digest();
  const hb = createHash('sha256').update(b).digest();
  return timingSafeEqual(ha, hb);
}

export async function hashSenha(senha: string): Promise<string> {
  const salt = randomBytes(16);
  const hash = await scrypt(senha, salt, 64);
  return `scrypt$${salt.toString('base64')}$${hash.toString('base64')}`;
}

export async function verificarSenha(senha: unknown, stored: string | null | undefined): Promise<boolean> {
  if (typeof senha !== 'string' || !senha || !stored) return false;
  const [algo, saltB64, hashB64] = stored.split('$');
  if (algo !== 'scrypt' || !saltB64 || !hashB64) return false;
  const expected = Buffer.from(hashB64, 'base64');
  const actual = await scrypt(senha, Buffer.from(saltB64, 'base64'), expected.length);
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

export function createClienteToken(contaId: string, versao: number, now = Date.now()) {
  const secret = getClienteSessionSecret();
  if (!secret) throw new Error('Login de clientes não configurado.');
  const exp = now + CLIENTE_SESSION_TTL_MS;
  const payload = `${contaId}.${versao}.${exp}`;
  return { token: `${payload}.${sign(payload, secret)}`, expiresAt: exp };
}

/** Valida assinatura e validade. Devolve id + versão (a versão ainda precisa bater com o banco). */
export function parseClienteToken(token: unknown, now = Date.now()) {
  const secret = getClienteSessionSecret();
  if (!secret || typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 4) return null;
  const [contaId, versao, exp, signature] = parts;
  if (!/^[0-9a-f-]{36}$/i.test(contaId) || !/^\d+$/.test(versao) || !/^\d+$/.test(exp)) return null;
  if (Number(exp) <= now) return null;
  if (!safeEqual(signature, sign(`${contaId}.${versao}.${exp}`, secret))) return null;
  return { contaId, versao: Number(versao) };
}

function extractBearer(req: any) {
  const header = req?.headers?.authorization || req?.headers?.Authorization || '';
  const match = /^Bearer\s+(.+)$/i.exec(String(header));
  return match ? match[1].trim() : '';
}

let tablesReady: Promise<void> | null = null;

/** Cria as tabelas da Área do Cliente na primeira chamada (mesmo SQL da migração 20261203000000). */
export function ensureContaTables(): Promise<void> {
  if (!tablesReady) {
    tablesReady = (async () => {
      await pool.query('CREATE EXTENSION IF NOT EXISTS "uuid-ossp"');
      await pool.query(`
        CREATE TABLE IF NOT EXISTS contas_clientes (
          id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
          nome VARCHAR(150) NOT NULL,
          telefone VARCHAR(20) NOT NULL UNIQUE,
          email VARCHAR(150),
          senha_hash TEXT NOT NULL,
          sessao_versao INTEGER NOT NULL DEFAULT 1,
          cep VARCHAR(8),
          logradouro VARCHAR(200),
          numero VARCHAR(20),
          complemento VARCHAR(100),
          bairro VARCHAR(100),
          municipio VARCHAR(50),
          referencia VARCHAR(150),
          ultimo_login TIMESTAMP WITH TIME ZONE,
          created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
          updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
        )
      `);
      await pool.query('ALTER TABLE pedidos ADD COLUMN IF NOT EXISTS conta_id UUID REFERENCES contas_clientes(id) ON DELETE SET NULL');
      await pool.query('CREATE INDEX IF NOT EXISTS idx_pedidos_conta ON pedidos(conta_id)');
    })().catch((err) => {
      tablesReady = null;
      throw err;
    });
  }
  return tablesReady;
}

/** Conta logada da requisição (ou null). Não responde nada: serve para rotas onde o login é opcional. */
export async function getContaFromRequest(req: any) {
  const parsed = parseClienteToken(extractBearer(req));
  if (!parsed) return null;
  await ensureContaTables();
  const result = await pool.query('SELECT * FROM contas_clientes WHERE id = $1', [parsed.contaId]);
  const conta = result.rows[0];
  if (!conta || Number(conta.sessao_versao) !== parsed.versao) return null;
  return conta;
}
