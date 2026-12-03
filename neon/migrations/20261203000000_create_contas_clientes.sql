-- Área do Cliente: contas com login (WhatsApp + senha), endereço salvo e vínculo com pedidos.
-- Obs.: a API também cria isto sozinha na primeira chamada (ensureContaTables em api/_cliente_auth.ts).

CREATE EXTENSION IF NOT EXISTS "uuid-ossp";

CREATE TABLE IF NOT EXISTS contas_clientes (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    nome VARCHAR(150) NOT NULL,
    telefone VARCHAR(20) NOT NULL UNIQUE, -- só dígitos, com DDD, sem 55
    email VARCHAR(150),
    senha_hash TEXT NOT NULL,             -- scrypt$salt$hash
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
);

ALTER TABLE pedidos ADD COLUMN IF NOT EXISTS conta_id UUID REFERENCES contas_clientes(id) ON DELETE SET NULL;
CREATE INDEX IF NOT EXISTS idx_pedidos_conta ON pedidos(conta_id);
