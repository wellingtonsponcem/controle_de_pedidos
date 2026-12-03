import * as fc from 'fast-check';
import {
  calculateInfinitePayPricing,
  emailFromPhone,
  formatPhoneE164,
  normalizeInfinitePayHandle,
  normalizePhone,
  toPositiveQuantity,
  isInfinitePayPaid,
  resolveInfinitePayMeioPagamento
} from '../api/_infinitepay_utils';
import { arredondarMoeda } from '../api/_financeiro_utils';

describe('Módulo InfinitePay Checkout - Validação Unitária e Baseada em Propriedades', () => {
  describe('toPositiveQuantity() - Conversão e Sanitização de Quantidades', () => {
    test('Propriedade: O valor retornado é sempre um número inteiro maior ou igual a zero', () => {
      fc.assert(
        fc.property(
          fc.oneof(
            fc.integer(),
            fc.float(),
            fc.double(),
            fc.string(),
            fc.boolean(),
            fc.constant(null),
            fc.constant(undefined)
          ),
          (input) => {
            const qty = toPositiveQuantity(input);
            expect(typeof qty).toBe('number');
            expect(Number.isInteger(qty)).toBe(true);
            expect(qty).toBeGreaterThanOrEqual(0);
          }
        ),
        { numRuns: 500 }
      );
    });
  });

  describe('normalizePhone() & formatPhoneE164()', () => {
    test('Propriedade: normalizePhone retorna apenas dígitos numéricos', () => {
      fc.assert(
        fc.property(fc.string(), (input) => {
          const normalized = normalizePhone(input);
          expect(/^[0-9]*$/.test(normalized)).toBe(true);
          expect(normalized.length).toBeLessThanOrEqual(input.length);
        }),
        { numRuns: 500 }
      );
    });

    test('Formata telefones brasileiros para padrão E.164', () => {
      expect(formatPhoneE164('(27) 9 9276-0190')).toBe('+5527992760190');
      expect(formatPhoneE164('5527992760190')).toBe('+5527992760190');
      expect(formatPhoneE164('123')).toBeUndefined();
    });
  });

  describe('emailFromPhone() e normalizeInfinitePayHandle()', () => {
    test('Propriedade: e-mail gerado termina sempre com @bemavi.local', () => {
      fc.assert(
        fc.property(fc.string(), (phone) => {
          const email = emailFromPhone(phone);
          expect(email.endsWith('@bemavi.local')).toBe(true);
        }),
        { numRuns: 500 }
      );
    });

    test('Remove $ e espaços da InfiniteTag mantendo bemavi como padrão', () => {
      expect(normalizeInfinitePayHandle('$bemavi')).toBe('bemavi');
      expect(normalizeInfinitePayHandle('  $$bemavi  ')).toBe('bemavi');
      expect(normalizeInfinitePayHandle('')).toBe('bemavi');
      expect(normalizeInfinitePayHandle(null)).toBe('bemavi');
    });
  });

  describe('calculateInfinitePayPricing() - Regra de 5% OFF no Pix apenas nos produtos (nunca no frete)', () => {
    const itemArbitrary = fc.record({
      produto_id: fc.uuid(),
      nome: fc.string({ minLength: 1, maxLength: 40 }),
      preco_unitario: fc.integer({ min: 100, max: 50000 }).map(c => c / 100),
      quantidade: fc.integer({ min: 1, max: 20 })
    });

    test('Exemplo concreto: R$ 100,00 em produtos + R$ 10,00 de frete no Pix gera R$ 5,00 de desconto e total R$ 105,00', () => {
      const pricing = calculateInfinitePayPricing(
        [{ produto_id: 'p1', nome: 'Pão Caseiro', preco_unitario: 50, quantidade: 2 }],
        10,
        'PIX',
        'Vitória'
      );

      expect(pricing.valorProdutos).toBe(100);
      expect(pricing.desconto).toBe(5);
      expect(pricing.valorEntrega).toBe(10);
      expect(pricing.valorTotal).toBe(105);
      expect(pricing.totalCents).toBe(10500);

      // Itens vão com preço cheio; o desconto do Pix vai em options.discounts.pix
      const sumCents = pricing.infinitePayItems.reduce((acc, i) => acc + i.quantity * i.price, 0);
      expect(sumCents).toBe(11000);
      expect(pricing.fullTotalCents).toBe(11000);
      expect(pricing.pixDiscountPercent).toBe(4.55);
      const freteItem = pricing.infinitePayItems.find(i => i.description.startsWith('Taxa de entrega'));
      expect(freteItem?.price).toBe(1000);
    });

    test('Exemplo concreto: quantidade ímpar com centavos quebrados (2x R$ 13,50 + frete R$ 12,00) mantém soma exata em centavos', () => {
      const pricing = calculateInfinitePayPricing(
        [{ produto_id: 'p1', nome: 'Pão Integral', preco_unitario: 13.5, quantidade: 2 }],
        12,
        'PIX',
        'Serra'
      );

      expect(pricing.valorProdutos).toBe(27);
      expect(pricing.desconto).toBe(1.35);
      expect(pricing.valorProdutosComDesconto).toBe(25.65);
      expect(pricing.valorTotal).toBe(37.65);
      expect(pricing.totalCents).toBe(3765);

      const sumCents = pricing.infinitePayItems.reduce((acc, i) => acc + i.quantity * i.price, 0);
      expect(sumCents).toBe(3900);
      expect(pricing.fullTotalCents).toBe(3900);
    });

    test('Propriedade (PIX): 5% de desconto aplica-se exclusivamente aos produtos, nunca ao frete, e soma dos itens InfinitePay bate exatamente em centavos', () => {
      fc.assert(
        fc.property(
          fc.array(itemArbitrary, { minLength: 1, maxLength: 8 }),
          fc.integer({ min: 0, max: 10000 }).map(c => c / 100),
          (items, frete) => {
            const pricing = calculateInfinitePayPricing(items, frete, 'PIX', 'Vitória');
            const expectedProducts = arredondarMoeda(
              items.reduce((acc, i) => acc + i.preco_unitario * i.quantidade, 0)
            );
            const expectedDiscount = arredondarMoeda(expectedProducts * 0.05);
            const expectedTotal = arredondarMoeda(expectedProducts - expectedDiscount + frete);

            expect(pricing.valorProdutos).toBe(expectedProducts);
            expect(pricing.desconto).toBe(expectedDiscount);
            expect(pricing.valorEntrega).toBe(frete);
            expect(pricing.valorTotal).toBe(expectedTotal);
            expect(pricing.totalCents).toBe(Math.round(expectedTotal * 100));

            const sumInfinitePayCents = pricing.infinitePayItems.reduce(
              (acc, line) => acc + line.quantity * line.price,
              0
            );
            // Itens sempre com preço cheio (o cartão não pode herdar o desconto do Pix)
            expect(sumInfinitePayCents).toBe(pricing.fullTotalCents);

            // O percentual enviado à InfinitePay reproduz o desconto só dos produtos (±1 centavo por 0,01%)
            if (pricing.descontoCents > 0) {
              expect(pricing.pixDiscountPercent).toBeGreaterThan(0);
              // pode passar um pouco de 5% quando o desconto em centavos arredonda para cima
              expect(pricing.pixDiscountPercent).toBeLessThanOrEqual(5.1);
              const descontoAplicado = pricing.fullTotalCents * pricing.pixDiscountPercent / 100;
              expect(Math.abs(descontoAplicado - pricing.descontoCents)).toBeLessThanOrEqual(pricing.fullTotalCents * 0.00005 + 1);
              if (frete === 0) expect(pricing.pixDiscountPercent).toBe(5);
            }

            // Invariante: frete nunca recebe desconto
            const pricingSemFrete = calculateInfinitePayPricing(items, 0, 'PIX', 'Vitória');
            expect(pricing.desconto).toBe(pricingSemFrete.desconto);
          }
        ),
        { numRuns: 500 }
      );
    });

    test('Propriedade (CARD): sem desconto e soma exata em centavos', () => {
      fc.assert(
        fc.property(
          fc.array(itemArbitrary, { minLength: 1, maxLength: 8 }),
          fc.integer({ min: 0, max: 10000 }).map(c => c / 100),
          (items, frete) => {
            const pricing = calculateInfinitePayPricing(items, frete, 'CARD', 'Vila Velha');
            const expectedProducts = arredondarMoeda(
              items.reduce((acc, i) => acc + i.preco_unitario * i.quantidade, 0)
            );
            const expectedTotal = arredondarMoeda(expectedProducts + frete);

            expect(pricing.desconto).toBe(0);
            expect(pricing.valorTotal).toBe(expectedTotal);

            const sumInfinitePayCents = pricing.infinitePayItems.reduce(
              (acc, line) => acc + line.quantity * line.price,
              0
            );
            expect(sumInfinitePayCents).toBe(pricing.totalCents);
            expect(pricing.pixDiscountPercent).toBe(0);
          }
        ),
        { numRuns: 500 }
      );
    });

    test('Itens do link são idênticos no Pix e no cartão (preço cheio)', () => {
      const items = [{ produto_id: 'p1', nome: 'Chocotone', preco_unitario: 100, quantidade: 1 }];
      const pix = calculateInfinitePayPricing(items, 0, 'PIX', 'Serra');
      const card = calculateInfinitePayPricing(items, 0, 'CARD', 'Serra');
      expect(pix.infinitePayItems).toEqual(card.infinitePayItems);
      expect(pix.valorTotal).toBe(95);
      expect(pix.pixDiscountPercent).toBe(5);
    });
  });

  describe('isInfinitePayPaid() e resolveInfinitePayMeioPagamento()', () => {
    test('Identifica pagamento aprovado via flag paid ou paid_amount', () => {
      expect(isInfinitePayPaid({ paid: true })).toBe(true);
      expect(isInfinitePayPaid({ amount: 5000, paid_amount: 5000 })).toBe(true);
      expect(isInfinitePayPaid({ amount: 5000, paid_amount: 0 })).toBe(false);
      expect(isInfinitePayPaid(null)).toBe(false);
    });

    test('Mapeia capture_method para valores válidos no banco Bemavi', () => {
      expect(resolveInfinitePayMeioPagamento('pix')).toBe('PIX');
      expect(resolveInfinitePayMeioPagamento('PIX')).toBe('PIX');
      expect(resolveInfinitePayMeioPagamento('credit_card')).toBe('Crédito');
      expect(resolveInfinitePayMeioPagamento(undefined)).toBe('Crédito');
    });
  });
});
