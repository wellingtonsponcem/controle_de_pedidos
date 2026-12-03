import pool, { withTransaction } from './_db';
import { avisarPedidoNovo } from './_bot_bemavi';
import {
  calculateInfinitePayPricing,
  checkInfinitePayPayment,
  emailFromPhone,
  formatPhoneE164,
  getInfinitePayConfig,
  INFINITEPAY_CHECKOUT_BASE_URL,
  InfinitePayMethod,
  InfinitePayPricingResult,
  isInfinitePayPaid,
  markPedidoAsPaid,
  normalizePhone,
  PricedItemInput,
  toPositiveQuantity
} from './_infinitepay_utils';
import { getContaFromRequest } from './_cliente_auth';
import { buildInfinitePayAddress, isMesmoEndereco } from './_conta_utils';

export {
  calculateInfinitePayPricing,
  emailFromPhone,
  formatPhoneE164,
  normalizePhone,
  toPositiveQuantity
};

const MIN_INFINITEPAY_TOTAL_CENTS = 100;

type CheckoutItem = {
  produto_id?: string;
  quantidade?: number;
};

type CreatedPedidoResult = {
  id: string;
  cliente_nome: string;
  cliente_telefone: string;
  cliente_email: string;
  pricing: InfinitePayPricingResult;
};

function resolveBaseUrl(req: any): string {
  const host = req.headers?.['x-forwarded-host'] || req.headers?.host;
  if (!host) return 'https://bemavi.vercel.app';
  const protoHeader = String(req.headers?.['x-forwarded-proto'] || '').split(',')[0].trim();
  const proto = protoHeader || (String(host).includes('localhost') || String(host).startsWith('127.0.0.1') ? 'http' : 'https');
  return `${proto}://${host}`;
}

async function createPublicPedido(
  payload: any,
  normalizedItems: Array<{ produto_id: string; quantidade: number }>,
  metodoPagamento: InfinitePayMethod,
  conta: any | null = null
): Promise<CreatedPedidoResult> {
  const { cliente, pedido } = payload;
  const entrega = pedido?.entrega === 'Retirada' ? 'Retirada' : 'Entrega';
  const municipioEntrega = pedido?.municipio_entrega;

  const faltando = [
    !String(cliente?.nome || '').trim() && 'nome',
    !String(cliente?.telefone || '').trim() && 'WhatsApp',
    !String(pedido?.data_agendada || '').trim() && 'data de entrega',
    !String(municipioEntrega || '').trim() && 'município'
  ].filter(Boolean);

  // A InfinitePay exige e-mail do comprador; sem ele o cliente teria de digitar lá de novo.
  const emailCheckout = String(cliente?.email || '').trim() || String(conta?.email || '').trim();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(emailCheckout)) {
    faltando.push('e-mail (a InfinitePay exige)');
  }

  if (faltando.length > 0) {
    throw Object.assign(new Error(`Preencha: ${faltando.join(', ')}.`), { statusCode: 400 });
  }

  if (entrega === 'Entrega' && !String(pedido.endereco || '').trim()) {
    throw Object.assign(new Error('Endereço é obrigatório para entrega.'), { statusCode: 400 });
  }

  return withTransaction(async (client) => {
    const taxaQuery = await client.query('SELECT valor_taxa FROM taxas_entrega WHERE municipio = $1', [municipioEntrega]);
    if (taxaQuery.rows.length === 0) {
      throw Object.assign(new Error(`Município '${municipioEntrega}' não é atendido pela logística Bemavi.`), { statusCode: 400 });
    }

    const valorEntrega = entrega === 'Entrega' ? Number(taxaQuery.rows[0].valor_taxa) : 0;
    const produtos: PricedItemInput[] = [];

    for (const item of normalizedItems) {
      const prodQuery = await client.query('SELECT nome, preco_base, ativo FROM produtos WHERE id = $1', [item.produto_id]);
      if (prodQuery.rows.length === 0 || !prodQuery.rows[0].ativo) {
        throw Object.assign(new Error('Um dos produtos selecionados não está mais disponível.'), { statusCode: 400 });
      }

      const produto = prodQuery.rows[0];
      produtos.push({
        produto_id: item.produto_id,
        quantidade: item.quantidade,
        nome: produto.nome,
        preco_unitario: Number(produto.preco_base)
      });
    }

    const pricing = calculateInfinitePayPricing(produtos, valorEntrega, metodoPagamento, municipioEntrega);
    // A InfinitePay recusa links com total abaixo de R$ 1,00 ("Total price must be greater than 1").
    if (pricing.totalCents < MIN_INFINITEPAY_TOTAL_CENTS) {
      throw Object.assign(
        new Error('O pagamento online exige pedido de no mínimo R$ 1,00 (já com o desconto Pix). Adicione mais itens ou finalize pelo WhatsApp.'),
        { statusCode: 400 }
      );
    }
    const endereco = String(pedido.endereco || '').trim();
    const observacaoParts = [
      pedido.observacao ? String(pedido.observacao).trim() : null,
      'Origem: catálogo público',
      'Gateway: InfinitePay',
      `Modalidade: ${entrega}`,
      metodoPagamento === 'PIX' && pricing.desconto > 0
        ? `Desconto Pix (5% produtos): -R$ ${pricing.desconto.toFixed(2)}`
        : null,
      entrega === 'Entrega' ? `Endereço informado: ${endereco}` : null
    ].filter(Boolean);

    const emailInformado = String(cliente.email || '').trim() || String(conta?.email || '').trim();
    const clienteEmail = emailInformado.includes('@') ? emailInformado : emailFromPhone(cliente.telefone);

    const clienteCheck = await client.query(
      'SELECT id FROM clientes WHERE telefone = $1 AND nome = $2',
      [cliente.telefone, cliente.nome]
    );

    let clienteId: string;
    if (clienteCheck.rows.length > 0) {
      clienteId = clienteCheck.rows[0].id;
      await client.query(`
        UPDATE clientes
        SET logradouro = $1, numero = $2, complemento = $3, bairro = $4, municipio = $5, email = $6, updated_at = NOW()
        WHERE id = $7
      `, [
        entrega === 'Entrega' ? endereco : 'Retirada',
        'S/N',
        null,
        entrega === 'Entrega' ? 'Não informado' : 'Loja',
        municipioEntrega,
        clienteEmail,
        clienteId
      ]);
    } else {
      const insertClienteRes = await client.query(`
        INSERT INTO clientes (nome, telefone, email, logradouro, numero, complemento, bairro, municipio)
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING id
      `, [
        String(cliente.nome).trim(),
        String(cliente.telefone).trim(),
        clienteEmail,
        entrega === 'Entrega' ? endereco : 'Retirada',
        'S/N',
        null,
        entrega === 'Entrega' ? 'Não informado' : 'Loja',
        municipioEntrega
      ]);
      clienteId = insertClienteRes.rows[0].id;
    }

    const insertPedidoRes = await client.query(`
      INSERT INTO pedidos (
        cliente_id, data_agendada, municipio_entrega, valor_produtos, valor_entrega, valor_total,
        status, recorrente_flag, recorrente_intervalo, observacao, pago, data_pagamento,
        meio_pagamento, valor_liquido, desconto
      )
      VALUES ($1, $2, $3, $4, $5, $6, 'Pendente', FALSE, NULL, $7, FALSE, NULL, NULL, NULL, $8)
      RETURNING *
    `, [
      clienteId,
      pedido.data_agendada,
      municipioEntrega,
      pricing.valorProdutos,
      pricing.valorEntrega,
      pricing.valorTotal,
      observacaoParts.join('\n'),
      pricing.desconto
    ]);

    const pedidoCriado = insertPedidoRes.rows[0];
    if (conta?.id) {
      // Pedido feito logado na Área do Cliente: aparece no histórico da conta.
      await client.query('UPDATE pedidos SET conta_id = $1 WHERE id = $2', [conta.id, pedidoCriado.id]);
    }
    for (const item of produtos) {
      await client.query(
        'INSERT INTO itens_pedido (pedido_id, produto_id, quantidade, preco_unitario) VALUES ($1, $2, $3, $4)',
        [pedidoCriado.id, item.produto_id, item.quantidade, item.preco_unitario]
      );
    }

    return {
      id: pedidoCriado.id,
      cliente_nome: String(cliente.nome).trim(),
      cliente_telefone: String(cliente.telefone).trim(),
      cliente_email: clienteEmail,
      pricing
    };
  });
}

async function deleteUnpaidPedido(pedidoId: string) {
  try {
    await pool.query('DELETE FROM pedidos WHERE id = $1 AND pago = FALSE', [pedidoId]);
  } catch (err) {
    console.warn('Não foi possível limpar pedido pendente após falha na InfinitePay:', err);
  }
}

export default async function handler(req: any, res: any) {
  if (req.method === 'GET') {
    const pedidoId = String(req.query?.pedido_id || req.query?.order_nsu || '').trim();
    const transactionNsu = String(req.query?.transaction_nsu || '').trim() || null;
    const slug = String(req.query?.slug || req.query?.invoice_slug || '').trim() || null;

    if (!pedidoId) {
      return res.status(400).json({ error: 'Informe pedido_id (order_nsu).' });
    }

    try {
      const existing = await pool.query('SELECT id, pago, meio_pagamento FROM pedidos WHERE id = $1', [pedidoId]);
      if (existing.rows.length === 0) {
        return res.status(404).json({ error: 'Pedido não encontrado.' });
      }
      if (existing.rows[0].pago === true) {
        return res.status(200).json({
          pedido_id: pedidoId,
          approved: true,
          status: 'paid',
          meio_pagamento: existing.rows[0].meio_pagamento || ''
        });
      }

      const { apiKey, handle } = await getInfinitePayConfig();
      const check = await checkInfinitePayPayment({
        handle,
        orderNsu: pedidoId,
        transactionNsu,
        slug,
        apiKey
      });

      if (!check.ok) {
        return res.status(200).json({
          pedido_id: pedidoId,
          approved: false,
          status: 'pending'
        });
      }

      const paid = isInfinitePayPaid(check.data);
      if (paid) {
        await markPedidoAsPaid(pedidoId, check.data);
      }

      return res.status(200).json({
        pedido_id: pedidoId,
        approved: paid,
        status: paid ? 'paid' : 'pending',
        capture_method: check.data?.capture_method || '',
        receipt_url: check.data?.receipt_url || ''
      });
    } catch (error: any) {
      console.error('Erro ao consultar pagamento InfinitePay:', error);
      return res.status(500).json({ error: 'Erro ao consultar pagamento InfinitePay.', details: error.message });
    }
  }

  if (req.method !== 'POST') {
    res.setHeader('Allow', 'GET, POST');
    return res.status(405).json({ error: 'Método não permitido.' });
  }

  const { apiKey, handle, webhookSecret } = await getInfinitePayConfig();
  if (!apiKey) {
    return res.status(500).json({
      error: 'API Key da InfinitePay não configurada. Configure em Admin → Configurações ou nas variáveis de ambiente.'
    });
  }

  const { itens, metodo_pagamento } = req.body || {};
  const metodo: InfinitePayMethod | null = metodo_pagamento === 'PIX'
    ? 'PIX'
    : metodo_pagamento === 'CARD'
      ? 'CARD'
      : null;

  if (!metodo) {
    return res.status(400).json({ error: 'Método de pagamento inválido. Informe PIX ou CARD.' });
  }

  if (!Array.isArray(itens) || itens.length === 0) {
    return res.status(400).json({ error: 'Informe itens para gerar o pagamento online.' });
  }

  const normalizedItems = (itens as CheckoutItem[])
    .map(item => ({
      produto_id: String(item.produto_id || ''),
      quantidade: toPositiveQuantity(item.quantidade)
    }))
    .filter(item => item.produto_id && item.quantidade > 0);

  if (normalizedItems.length === 0) {
    return res.status(400).json({ error: 'Nenhum item válido foi enviado para cobrança.' });
  }

  let pedidoCriado: CreatedPedidoResult | null = null;

  // Login é opcional: sem token (ou token inválido) o checkout segue como visitante.
  const conta = await getContaFromRequest(req).catch((err) => {
    console.warn('Não foi possível ler a sessão do cliente no checkout:', err);
    return null;
  });

  try {
    pedidoCriado = await createPublicPedido(req.body, normalizedItems, metodo, conta);

    const baseUrl = resolveBaseUrl(req);
    const redirectUrl = `${baseUrl}/`;
    const webhookUrl = `${baseUrl}/api/infinitepay-webhook${webhookSecret ? `?webhookSecret=${encodeURIComponent(webhookSecret)}` : ''}`;
    const phoneE164 = formatPhoneE164(pedidoCriado.cliente_telefone);

    const customer: Record<string, string> = {
      name: pedidoCriado.cliente_nome
    };
    if (!pedidoCriado.cliente_email.endsWith('@bemavi.local')) {
      customer.email = pedidoCriado.cliente_email;
    }
    if (phoneE164) {
      customer.phone_number = phoneE164;
    }

    // Endereço salvo na conta vai pré-preenchido na tela da InfinitePay
    // (só se o cliente manteve no checkout o mesmo endereço salvo).
    const pedidoBody = req.body?.pedido || {};
    const address = conta && pedidoBody.entrega !== 'Retirada' && isMesmoEndereco(pedidoBody.endereco, conta)
      ? buildInfinitePayAddress(conta, String(pedidoBody.municipio_entrega || ''))
      : undefined;

    const infinitePayPayload: Record<string, any> = {
      handle,
      order_nsu: pedidoCriado.id,
      redirect_url: redirectUrl,
      webhook_url: webhookUrl,
      items: pedidoCriado.pricing.infinitePayItems,
      customer,
      options: {
        // A InfinitePay mantém o cartão sempre ligado; só o Pix pode ser ligado/desligado.
        // Enviar ["pix"] sozinho gera 422 "Invalid checkout link params".
        payment_methods_enabled: metodo === 'PIX' ? ['credit_card', 'pix'] : ['credit_card'],
        single_payment: true,
        // Desconto só no Pix: se o cliente trocar para cartão no link, paga o preço cheio.
        ...(metodo === 'PIX' && pedidoCriado.pricing.pixDiscountPercent > 0
          ? { discounts: { pix: pedidoCriado.pricing.pixDiscountPercent } }
          : {})
      }
    };

    if (address) infinitePayPayload.address = address;

    const createLink = async (payload: Record<string, any>) => {
      const response = await fetch(`${INFINITEPAY_CHECKOUT_BASE_URL}/links`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Api-Key': apiKey
        },
        body: JSON.stringify(payload)
      });
      return { response, data: await response.json().catch(() => null) };
    };

    let { response: linkResponse, data: linkData } = await createLink(infinitePayPayload);
    if ((!linkResponse.ok || !linkData?.url) && address) {
      // Endereço pré-preenchido é só conveniência: se a InfinitePay recusar, tenta sem ele.
      console.warn('InfinitePay recusou o link com endereço; tentando sem endereço:', linkResponse.status, JSON.stringify(linkData));
      const { address: _omit, ...semEndereco } = infinitePayPayload;
      ({ response: linkResponse, data: linkData } = await createLink(semEndereco));
    }

    if (!linkResponse.ok || !linkData?.url) {
      console.error('InfinitePay /links recusou o payload:', linkResponse.status, JSON.stringify(linkData));
      await deleteUnpaidPedido(pedidoCriado.id);
      return res.status(linkResponse.status >= 400 ? linkResponse.status : 502).json({
        error: linkData?.message || linkData?.error || 'Não foi possível gerar o link de pagamento na InfinitePay.',
        details: linkData?.details || null
      });
    }

    await avisarPedidoNovo(pedidoCriado.id);

    return res.status(201).json({
      pedido_id: pedidoCriado.id,
      checkout: {
        id: linkData.slug || pedidoCriado.id,
        externalId: pedidoCriado.id,
        method: metodo,
        gateway: 'INFINITEPAY',
        url: linkData.url,
        amount: pedidoCriado.pricing.totalCents,
        discount: pedidoCriado.pricing.descontoCents,
        deliveryFee: pedidoCriado.pricing.entregaCents
      }
    });
  } catch (error: any) {
    if (pedidoCriado?.id) {
      await deleteUnpaidPedido(pedidoCriado.id);
    }
    console.error('Erro ao criar checkout InfinitePay:', error);
    return res.status(error.statusCode || 500).json({
      error: error.statusCode ? error.message : 'Erro ao criar pagamento InfinitePay.',
      details: error.message
    });
  }
}
