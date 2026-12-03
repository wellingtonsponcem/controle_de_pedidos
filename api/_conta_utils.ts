/**
 * Funções puras da Área do Cliente (sem banco), para poder testar isoladamente.
 */

export const MUNICIPIOS_ATENDIDOS = ['Vitória', 'Vila Velha', 'Serra'] as const;
export const SENHA_MIN_LENGTH = 6;

export type EnderecoConta = {
  cep?: string | null;
  logradouro?: string | null;
  numero?: string | null;
  complemento?: string | null;
  bairro?: string | null;
  municipio?: string | null;
  referencia?: string | null;
};

/** Telefone só com dígitos, sem o 55 do Brasil (ex.: 27999998888). Vazio se inválido. */
export function normalizeTelefoneConta(value: unknown): string {
  let digits = String(value || '').replace(/\D/g, '');
  if ((digits.length === 12 || digits.length === 13) && digits.startsWith('55')) {
    digits = digits.slice(2);
  }
  return digits.length === 10 || digits.length === 11 ? digits : '';
}

export function normalizeCep(value: unknown): string {
  const digits = String(value || '').replace(/\D/g, '');
  return digits.length === 8 ? digits : '';
}

export function validarSenha(senha: unknown): string | null {
  if (typeof senha !== 'string' || senha.length < SENHA_MIN_LENGTH) {
    return `A senha precisa ter pelo menos ${SENHA_MIN_LENGTH} caracteres.`;
  }
  if (senha.length > 128) return 'Senha longa demais.';
  return null;
}

export function limparTexto(value: unknown, max: number): string | null {
  const text = String(value ?? '').replace(/\s+/g, ' ').trim();
  return text ? text.slice(0, max) : null;
}

export function normalizeMunicipio(value: unknown): string | null {
  const text = String(value || '').trim();
  return (MUNICIPIOS_ATENDIDOS as readonly string[]).includes(text) ? text : null;
}

/** Endereço completo em uma linha, no mesmo formato que o catálogo preenche no checkout. */
export function formatEnderecoConta(e: EnderecoConta): string {
  if (!e?.logradouro) return '';
  const linha = [
    `${e.logradouro}${e.numero ? `, ${e.numero}` : ''}`,
    e.complemento || null,
    e.bairro || null,
    e.cep ? `CEP ${String(e.cep).replace(/^(\d{5})(\d{3})$/, '$1-$2')}` : null
  ].filter(Boolean).join(' - ');
  return e.referencia ? `${linha} (Ref.: ${e.referencia})` : linha;
}

function normalizeComparable(value: string) {
  return value.normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/\s+/g, ' ').trim().toLowerCase();
}

/** O endereço digitado no checkout é o mesmo salvo na conta? */
export function isMesmoEndereco(digitado: unknown, salvo: EnderecoConta): boolean {
  const formatado = formatEnderecoConta(salvo);
  if (!formatado) return false;
  return normalizeComparable(String(digitado || '')) === normalizeComparable(formatado);
}

/**
 * Endereço no formato do objeto `address` do link da InfinitePay (pré-preenche a tela de pagamento).
 * Só devolve algo quando o endereço salvo está completo.
 */
export function buildInfinitePayAddress(e: EnderecoConta, municipioEntrega: string) {
  const cep = normalizeCep(e?.cep);
  if (!cep || !e?.logradouro || !e?.numero || !e?.bairro) return undefined;
  const address: Record<string, string> = {
    cep,
    street: String(e.logradouro),
    number: String(e.numero),
    neighborhood: String(e.bairro),
    city: municipioEntrega || String(e.municipio || ''),
    state: 'ES'
  };
  if (e.complemento) address.complement = String(e.complemento);
  return address;
}
