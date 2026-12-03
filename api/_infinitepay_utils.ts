import { withTransaction } from './_db';
import { arredondarMoeda, calcularValorLiquido } from './_financeiro_utils';
import { getSystemConfigValue } from './configuracoes';
import { avisarPagamentoConfirmado } from './_bot_bemavi';

export const INFINITEPAY_CHECKOUT_BASE_URL = 'https://api.checkout.infinitepay.io';
export const PIX_PRODUCT_DISCOUNT_RATE = 0.05;
export const DEFAULT_INFINITEPAY_HANDLE = 'bemavi';

export type InfinitePayMethod = 'PIX' | 'CARD';

export type PricedItemInput = {
  produto_id: string;
  nome: string;
  preco_unitario: number;
  quantidade: number;
};

export type InfinitePayLineItem = {
  description: string;
  quantity: number;
  price: number;
};

export type InfinitePayPricingResult = {
  valorProdutos: number;
  desconto: number;
  valorProdutosComDesconto: number;
  valorEntrega: number;
  valorTotal: number;
  produtosCents: number;
  descontoCents: number;
  entregaCents: number;
  totalCents: number;
  fullTotalCents: number;
  pixDiscountPercent: number;
  infinitePayItems: InfinitePayLineItem[];
};

export function toPositiveQuantity(value: unknown): number {
  const quantity = Number(value);
  if (!Number.isFinite(quantity)) return 0;
  return Math.max(0, Math.floor(quantity));
}

export function normalizePhone(value: unknown): string {
  return String(value || '').replace(/\D/g, '');
}

export function formatPhoneE164(value: unknown): string | undefined {
  const digits = normalizePhone(value);
  if (!digits) return undefined;
  if ((digits.length === 10 || digits.length === 11) && !digits.startsWith('55')) {
    return `+55${digits}`;
  }
  if ((digits.length === 12 || digits.length === 13) && digits.startsWith('55')) {
    return `+${digits}`;
  }
  return undefined;
}

export function emailFromPhone(phone: string): string {
  const digits = normalizePhone(phone) || 'cliente';
  return `${digits}@bemavi.local`;
}

export function normalizeInfinitePayHandle(handle: unknown): string {
  const cleaned = String(handle || '').trim().replace(/^\$+/, '').trim();
  return cleaned || DEFAULT_INFINITEPAY_HANDLE;
}

export async function getInfinitePayConfig() {
  const apiKey = process.env.INFINITEPAY_API_KEY
    || await getSystemConfigValue('INFINITEPAY_API_KEY');
  const rawHandle = process.env.INFINITEPAY_HANDLE
    || await getSystemConfigValue('INFINITEPAY_HANDLE');
  const webhookSecret = process.env.INFINITEPAY_WEBHOOK_SECRET
    || await getSystemConfigValue('INFINITEPAY_WEBHOOK_SECRET');

  return {
    apiKey: apiKey ? String(apiKey).trim() : null,
    handle: normalizeInfinitePayHandle(rawHandle),
    webhookSecret: webhookSecret ? String(webhookSecret).trim() : null
  };
}

/**
 * Calcula valores de produtos, desconto de 5% exclusivo para produtos no Pix
 * (nunca sobre o frete) e monta os itens em centavos para a API da InfinitePay
 * garantindo soma exata em centavos.
 */
export function calculateInfinitePayPricing(
  items: PricedItemInput[],
  valorEntrega: number,
  metodoPagamento: InfinitePayMethod,
  municipioEntrega: string
): InfinitePayPricingResult {
  const valorProdutos = arredondarMoeda(
    items.reduce((acc, item) => acc + (Number(item.preco_unitario) * item.quantidade), 0)
  );
  const entregaNormalizada = arredondarMoeda(Math.max(0, Number(valorEntrega) || 0));
  const desconto = metodoPagamento === 'PIX'
    ? arredondarMoeda(valorProdutos * PIX_PRODUCT_DISCOUNT_RATE)
    : 0;
  const valorProdutosComDesconto = arredondarMoeda(Math.max(0, valorProdutos - desconto));
  const valorTotal = arredondarMoeda(valorProdutosComDesconto + entregaNormalizada);

  const produtosCents = Math.round(valorProdutosComDesconto * 100);
  const descontoCents = Math.round(desconto * 100);
  const entregaCents = Math.round(entregaNormalizada * 100);
  const totalCents = produtosCents + entregaCents;
  const fullTotalCents = Math.round(valorProdutos * 100) + entregaCents;

  // O desconto da InfinitePay incide sobre o total do link (frete incluso). Para descontar
  // só os produtos, convertemos o desconto em R$ num percentual equivalente do total.
  let pixDiscountPercent = 0;
  if (descontoCents > 0 && fullTotalCents > 0) {
    pixDiscountPercent = entregaCents === 0
      ? PIX_PRODUCT_DISCOUNT_RATE * 100
      : Math.round((descontoCents / fullTotalCents) * 10000) / 100;
  }

  // Os itens vão SEMPRE com preço cheio. O desconto do Pix é aplicado pela própria
  // InfinitePay via options.discounts.pix, que só vale quando o cliente paga no Pix.
  // (Se os itens fossem com desconto, o cartão — sempre ligado no link — sairia com o preço do Pix.)
  const infinitePayItems: InfinitePayLineItem[] = [];
  for (const item of items) {
    const unitCents = Math.round(arredondarMoeda(Number(item.preco_unitario)) * 100);
    if (unitCents <= 0 || item.quantidade <= 0) continue;
    infinitePayItems.push({
      description: item.nome,
      quantity: item.quantidade,
      price: unitCents
    });
  }

  if (entregaCents > 0) {
    infinitePayItems.push({
      description: `Taxa de entrega - ${municipioEntrega}`,
      quantity: 1,
      price: entregaCents
    });
  }

  return {
    valorProdutos,
    desconto,
    valorProdutosComDesconto,
    valorEntrega: entregaNormalizada,
    valorTotal,
    produtosCents,
    descontoCents,
    entregaCents,
    totalCents,
    fullTotalCents,
    pixDiscountPercent,
    infinitePayItems
  };
}

export function isInfinitePayPaid(data: any): boolean {
  if (!data || typeof data !== 'object') return false;
  if (data.paid === true) return true;
  const paidAmount = Number(data.paid_amount);
  const amount = Number(data.amount ?? 0);
  return Number.isFinite(paidAmount) && paidAmount > 0 && paidAmount >= amount;
}

export function resolveInfinitePayMeioPagamento(captureMethod: unknown): 'PIX' | 'Crédito' {
  return String(captureMethod || '').trim().toLowerCase() === 'pix' ? 'PIX' : 'Crédito';
}

export async function checkInfinitePayPayment(params: {
  handle: string;
  orderNsu: string;
  transactionNsu?: string | null;
  slug?: string | null;
  apiKey?: string | null;
}) {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json'
  };
  if (params.apiKey) {
    headers['X-Api-Key'] = params.apiKey;
  }

  const body: Record<string, string> = {
    handle: params.handle,
    order_nsu: params.orderNsu
  };
  if (params.transactionNsu) body.transaction_nsu = params.transactionNsu;
  if (params.slug) body.slug = params.slug;

  const response = await fetch(`${INFINITEPAY_CHECKOUT_BASE_URL}/payment_check`, {
    method: 'POST',
    headers,
    body: JSON.stringify(body)
  });

  const data = await response.json().catch(() => null);
  return { ok: response.ok, status: response.status, data };
}

export async function markPedidoAsPaid(pedidoId: string, paymentData: any) {
  let pagouAgora = false;
  const resultado = await withTransaction(async (client) => {
    const pedidoResult = await client.query(`
      SELECT p.*, c.nome as cliente_nome
      FROM pedidos p
      JOIN clientes c ON c.id = p.cliente_id
      WHERE p.id = $1
      FOR UPDATE
    `, [pedidoId]);

    if (pedidoResult.rows.length === 0) return null;
    const pedido = pedidoResult.rows[0];
    if (pedido.pago === true) return pedido;

    const meio = resolveInfinitePayMeioPagamento(paymentData?.capture_method);
    const taxaResult = await client.query(
      'SELECT porcentagem_taxa FROM taxas_maquininha WHERE meio_pagamento = $1',
      [meio]
    );
    const taxa = taxaResult.rows.length > 0 ? Number(taxaResult.rows[0].porcentagem_taxa) : 0;
    // Pedido criado com desconto Pix, mas pago no cartão: o desconto não vale
    // (a InfinitePay cobrou o preço cheio), então o pedido volta ao valor cheio.
    const perdeuDescontoPix = meio !== 'PIX' && Number(pedido.desconto) > 0;
    const valorTotal = perdeuDescontoPix
      ? arredondarMoeda(Number(pedido.valor_produtos) + Number(pedido.valor_entrega || 0))
      : Number(pedido.valor_total);
    const desconto = perdeuDescontoPix ? 0 : Number(pedido.desconto || 0);
    const observacao = perdeuDescontoPix
      ? String(pedido.observacao || '').split('\n').filter(l => !l.startsWith('Desconto Pix')).join('\n')
      : pedido.observacao;
    const valorLiquido = calcularValorLiquido(valorTotal, taxa);

    const updateResult = await client.query(`
      UPDATE pedidos
      SET pago = TRUE,
          data_pagamento = NOW(),
          meio_pagamento = $1,
          valor_liquido = $2,
          valor_total = $4,
          desconto = $5,
          observacao = $6,
          status = CASE WHEN status = 'Rascunho' THEN 'Pendente' ELSE status END,
          updated_at = NOW()
      WHERE id = $3
      RETURNING *
    `, [meio, valorLiquido, pedidoId, valorTotal, desconto, observacao]);

    await client.query('DELETE FROM transacoes_financeiras WHERE pedido_id = $1', [pedidoId]);
    await client.query(`
      INSERT INTO transacoes_financeiras (tipo, valor, data, descricao, categoria, pedido_id)
      VALUES ('Receita', $1, CURRENT_DATE, $2, 'Venda de Pedido', $3)
    `, [
      valorLiquido,
      `Pedido Bemavi - Cliente: ${pedido.cliente_nome} (${meio} InfinitePay - Líquido: R$ ${valorLiquido.toFixed(2)} | Bruto: R$ ${valorTotal.toFixed(2)} | Taxa: ${taxa}%) (Pago Online)`,
      pedidoId
    ]);

    pagouAgora = true;
    return updateResult.rows[0];
  });

  // Aviso no Telegram só depois do COMMIT, e só na primeira confirmação
  // (webhook e consulta do navegador podem chegar os dois).
  if (pagouAgora) await avisarPagamentoConfirmado(pedidoId);
  return resultado;
}

export async function markPedidoAsRefundedOrCanceled(
  pedidoId: string,
  action: 'refunded' | 'canceled'
) {
  return withTransaction(async (client) => {
    const pedidoResult = await client.query(
      'SELECT * FROM pedidos WHERE id = $1 FOR UPDATE',
      [pedidoId]
    );
    if (pedidoResult.rows.length === 0) return null;
    const pedido = pedidoResult.rows[0];

    if (action === 'refunded') {
      await client.query('DELETE FROM transacoes_financeiras WHERE pedido_id = $1', [pedidoId]);
      const nota = 'Pagamento estornado via InfinitePay';
      const observacaoAtual = String(pedido.observacao || '').trim();
      const novaObservacao = observacaoAtual.includes(nota)
        ? observacaoAtual
        : [observacaoAtual, nota].filter(Boolean).join('\n');

      const res = await client.query(`
        UPDATE pedidos
        SET pago = FALSE,
            data_pagamento = NULL,
            valor_liquido = NULL,
            observacao = $1,
            updated_at = NOW()
        WHERE id = $2
        RETURNING *
      `, [novaObservacao, pedidoId]);
      return res.rows[0];
    }

    if (pedido.pago === true) return pedido;

    const nota = 'Checkout cancelado via InfinitePay';
    const observacaoAtual = String(pedido.observacao || '').trim();
    const novaObservacao = observacaoAtual.includes(nota)
      ? observacaoAtual
      : [observacaoAtual, nota].filter(Boolean).join('\n');

    const res = await client.query(`
      UPDATE pedidos
      SET status = 'Cancelado',
          observacao = $1,
          updated_at = NOW()
      WHERE id = $2
      RETURNING *
    `, [novaObservacao, pedidoId]);
    return res.rows[0];
  });
}
