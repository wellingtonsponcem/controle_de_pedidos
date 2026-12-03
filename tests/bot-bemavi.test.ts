import {
  dataBrasilia,
  dataCurta,
  descricaoTransacao,
  interpretarComando,
  normalizarDespesa,
  textoDespesa
} from '../api/_bot_bemavi';
import { limparJson } from '../api/_ia';

describe('Bot Bemavi - utilidades', () => {
  test('dataBrasilia usa o fuso de São Paulo (23h30 de Brasília ainda é o mesmo dia)', () => {
    // 2026-12-04 02:30 UTC = 2026-12-03 23:30 em Brasília
    expect(dataBrasilia(0, new Date('2026-12-04T02:30:00Z'))).toBe('2026-12-03');
    expect(dataBrasilia(1, new Date('2026-12-04T02:30:00Z'))).toBe('2026-12-04');
    expect(dataCurta('2026-12-03')).toBe('03/12');
  });

  test('interpretarComando entende comandos e atalhos sem IA', () => {
    const hoje = '2026-12-03';
    const amanha = '2026-12-04';
    expect(interpretarComando('/hoje', hoje, amanha)).toEqual({ acao: 'pedidos', data: hoje });
    expect(interpretarComando('/amanha', hoje, amanha)).toEqual({ acao: 'pedidos', data: amanha });
    expect(interpretarComando('/pedidos amanhã', hoje, amanha)).toEqual({ acao: 'pedidos', data: amanha });
    expect(interpretarComando('/producao@BemaviBot amanha', hoje, amanha)).toEqual({ acao: 'producao', inicio: amanha, fim: amanha });
    expect(interpretarComando('Pedidos de amanhã?', hoje, amanha)).toEqual({ acao: 'pedidos', data: amanha });
    expect(interpretarComando('/entrar minha senha', hoje, amanha)).toEqual({ acao: 'entrar', senha: 'minha senha' });
    expect(interpretarComando('/resumo', hoje, amanha)).toEqual({ acao: 'resumo' });
    expect(interpretarComando('gastei 50 em farinha', hoje, amanha)).toEqual({ acao: 'texto', texto: 'gastei 50 em farinha' });
  });

  test('normalizarDespesa valida valor, data futura e categoria', () => {
    const hoje = '2026-12-03';
    expect(normalizarDespesa({ valor: 0 }, hoje)).toBeNull();
    expect(normalizarDespesa({ valor: 'abc' }, hoje)).toBeNull();

    const d = normalizarDespesa({
      valor: '85,9',
      data: '2027-01-01',
      fornecedor: 'Atacadão',
      descricao: 'Farinha e ovos',
      categoria: 'insumos',
      itens: [{ nome: 'Farinha de trigo', quantidade: 5, unidade: 'kg', valor: 25.5 }, { nome: ' ' }]
    }, hoje)!;
    expect(d.valor).toBe(85.9);
    expect(d.data).toBe(hoje); // data no futuro vira hoje
    expect(d.categoria).toBe('Insumos');
    expect(d.itens).toHaveLength(1);

    const outra = normalizarDespesa({ valor: 10, categoria: 'Inexistente' }, hoje)!;
    expect(outra.categoria).toBe('Insumos');
    expect(outra.descricao).toBe('Compra');
  });

  test('descrição da transação cabe na coluna (250) e o texto escapa HTML', () => {
    const d = normalizarDespesa({ valor: 10, fornecedor: 'A&B <Loja>', descricao: 'x'.repeat(300) }, '2026-12-03')!;
    expect(descricaoTransacao(d, 'Jeane').length).toBeLessThanOrEqual(250);
    expect(textoDespesa(d)).toContain('A&amp;B &lt;Loja&gt;');
  });

  test('limparJson tolera blocos de código e texto em volta', () => {
    expect(limparJson('```json\n{"a":1}\n```')).toEqual({ a: 1 });
    expect(limparJson('<think>hm</think> resposta: {"acao":"ajuda"} fim')).toEqual({ acao: 'ajuda' });
  });
});
