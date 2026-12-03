import {
  buildInfinitePayAddress,
  formatEnderecoConta,
  isMesmoEndereco,
  normalizeCep,
  normalizeMunicipio,
  normalizeTelefoneConta,
  validarSenha
} from '../api/_conta_utils';
import {
  createClienteToken,
  hashSenha,
  parseClienteToken,
  verificarSenha
} from '../api/_cliente_auth';

jest.mock('../api/_db', () => ({ __esModule: true, default: { query: jest.fn() } }));

const ID = '3f1c2b9e-1111-4a2b-8c3d-123456789abc';
const endereco = {
  cep: '29055000',
  logradouro: 'Rua das Palmeiras',
  numero: '120',
  complemento: 'Apto 301',
  bairro: 'Praia do Canto',
  municipio: 'Vitória',
  referencia: 'Portão verde'
};

describe('Área do Cliente - utilitários', () => {
  test('normaliza telefone com ou sem 55 e máscara', () => {
    expect(normalizeTelefoneConta('(27) 9 9276-0190')).toBe('27992760190');
    expect(normalizeTelefoneConta('+55 27 99276-0190')).toBe('27992760190');
    expect(normalizeTelefoneConta('123')).toBe('');
  });

  test('CEP, município e senha', () => {
    expect(normalizeCep('29055-000')).toBe('29055000');
    expect(normalizeCep('2905')).toBe('');
    expect(normalizeMunicipio('Vila Velha')).toBe('Vila Velha');
    expect(normalizeMunicipio('Cariacica')).toBeNull();
    expect(validarSenha('12345')).not.toBeNull();
    expect(validarSenha('123456')).toBeNull();
  });

  test('formata endereço e reconhece o mesmo endereço digitado', () => {
    const linha = formatEnderecoConta(endereco);
    expect(linha).toBe('Rua das Palmeiras, 120 - Apto 301 - Praia do Canto - CEP 29055-000 (Ref.: Portão verde)');
    expect(isMesmoEndereco(`  ${linha.toUpperCase()} `, endereco)).toBe(true);
    expect(isMesmoEndereco('Outra rua, 10', endereco)).toBe(false);
    expect(isMesmoEndereco('', { logradouro: '' })).toBe(false);
  });

  test('monta o address da InfinitePay só com endereço completo', () => {
    expect(buildInfinitePayAddress(endereco, 'Vitória')).toEqual({
      cep: '29055000',
      street: 'Rua das Palmeiras',
      number: '120',
      neighborhood: 'Praia do Canto',
      city: 'Vitória',
      state: 'ES',
      complement: 'Apto 301'
    });
    expect(buildInfinitePayAddress({ ...endereco, cep: '' }, 'Vitória')).toBeUndefined();
  });
});

describe('Área do Cliente - senha e sessão', () => {
  const OLD_ENV = process.env;
  beforeEach(() => {
    process.env = { ...OLD_ENV, CLIENTE_SESSION_SECRET: 'segredo-de-teste' };
  });
  afterAll(() => {
    process.env = OLD_ENV;
  });

  test('hash de senha confere só com a senha certa', async () => {
    const hash = await hashSenha('minhaSenha1');
    expect(hash.startsWith('scrypt$')).toBe(true);
    expect(await verificarSenha('minhaSenha1', hash)).toBe(true);
    expect(await verificarSenha('outra', hash)).toBe(false);
    expect(await verificarSenha('minhaSenha1', 'lixo')).toBe(false);
  });

  test('token válido, adulterado e expirado', () => {
    const now = Date.now();
    const { token } = createClienteToken(ID, 2, now);
    expect(parseClienteToken(token, now)).toEqual({ contaId: ID, versao: 2 });

    const [id, , exp, sig] = token.split('.');
    expect(parseClienteToken(`${id}.3.${exp}.${sig}`, now)).toBeNull();
    expect(parseClienteToken(token, now + 61 * 24 * 60 * 60 * 1000)).toBeNull();
    expect(parseClienteToken('abc', now)).toBeNull();
  });

  test('sem segredo configurado, login fica desligado', () => {
    process.env = { ...OLD_ENV };
    delete process.env.CLIENTE_SESSION_SECRET;
    delete process.env.ADMIN_SESSION_SECRET;
    delete process.env.ADMIN_PASSWORD;
    expect(() => createClienteToken(ID, 1)).toThrow();
    expect(parseClienteToken('x.1.2.3')).toBeNull();
  });
});
