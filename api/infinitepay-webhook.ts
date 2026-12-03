import {
  checkInfinitePayPayment,
  getInfinitePayConfig,
  isInfinitePayPaid,
  markPedidoAsPaid,
  markPedidoAsRefundedOrCanceled
} from './_infinitepay_utils';

export { markPedidoAsPaid };

export default async function handler(req: any, res: any) {
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return res.status(405).json({ error: 'Método não permitido.' });
  }

  try {
    const { apiKey, handle, webhookSecret } = await getInfinitePayConfig();
    const receivedSecret = String(req.query?.webhookSecret || '').trim();

    if (webhookSecret && receivedSecret !== webhookSecret) {
      return res.status(401).json({ error: 'Unauthorized' });
    }

    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const orderNsu = String(body.order_nsu || body.orderNsu || '').trim();
    const transactionNsu = String(body.transaction_nsu || body.transactionNsu || '').trim() || null;
    const slug = String(body.invoice_slug || body.slug || '').trim() || null;
    const event = String(body.event || body.status || '').trim().toLowerCase();

    if (!orderNsu) {
      return res.status(200).json({ ok: true, ignored: true });
    }

    if (event === 'created' || event === 'payment_failed') {
      return res.status(200).json({ ok: true, event, ignored: true });
    }

    const check = await checkInfinitePayPayment({
      handle,
      orderNsu,
      transactionNsu,
      slug,
      apiKey
    });

    if (check.ok && isInfinitePayPaid(check.data)) {
      await markPedidoAsPaid(orderNsu, {
        ...body,
        ...(check.data || {})
      });
      return res.status(200).json({ ok: true, status: 'paid' });
    }

    if (event === 'refunded' && check.ok && !isInfinitePayPaid(check.data)) {
      await markPedidoAsRefundedOrCanceled(orderNsu, 'refunded');
      return res.status(200).json({ ok: true, status: 'refunded' });
    }

    if (event === 'canceled' && check.ok && !isInfinitePayPaid(check.data)) {
      await markPedidoAsRefundedOrCanceled(orderNsu, 'canceled');
      return res.status(200).json({ ok: true, status: 'canceled' });
    }

    return res.status(200).json({ ok: true, verified: check.ok, paid: false });
  } catch (error: any) {
    console.error('Erro no webhook InfinitePay:', error);
    return res.status(500).json({ error: 'Erro interno ao processar webhook InfinitePay.', details: error.message });
  }
}
