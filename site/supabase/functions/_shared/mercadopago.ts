// Regras do pagamento pelo Mercado Pago, sem dependências: usadas pelas Edge Functions (Deno) e
// testadas no Node (supabase/tests/mercadopago.test.mjs).

export const MP_API = 'https://api.mercadopago.com';

export type Metodo = 'pix' | 'cartao_online';

export interface PedidoParaPagar {
  id: string;
  numero: number;
  status: string;
  pagamento: string;
  total: number | string;
  cliente_email: string | null;
  pagamento_status: string | null;
}

/** Dados que o Payment Brick entrega no onSubmit (formData). Só o que o servidor usa. */
export interface DadosBrick {
  token?: string;
  issuer_id?: string | number;
  payment_method_id?: string;
  installments?: number;
  payer?: { email?: string; identification?: { type?: string; number?: string } };
}

export class ErroPagamento extends Error {
  codigo: string;
  http: number;
  constructor(codigo: string, http = 400) { super(codigo); this.codigo = codigo; this.http = http; }
}

/** Pix ou cartão, a partir do método escolhido no formulário. */
export const metodoDe = (d: DadosBrick): Metodo => (d.payment_method_id === 'pix' ? 'pix' : 'cartao_online');

/** Confere se o pedido pode ser pago online agora. */
export function conferirPedido(p: PedidoParaPagar | null): void {
  if (!p) throw new ErroPagamento('pedido_inexistente', 404);
  if (p.status !== 'aguardando_pagamento') throw new ErroPagamento('pedido_nao_aguarda_pagamento', 409);
  if (!['pix', 'cartao_online'].includes(p.pagamento)) throw new ErroPagamento('pedido_paga_na_entrega', 409);
  if (p.pagamento_status === 'approved') throw new ErroPagamento('pedido_ja_pago', 409);
}

/**
 * Monta o corpo do POST /v1/payments. O valor vem SEMPRE do pedido no banco.
 * maxParcelas: resultado de parcelas_permitidas(total) no banco.
 */
export function montarCobranca(p: PedidoParaPagar, d: DadosBrick, maxParcelas: number, notificacao: string, agora = new Date()) {
  const valor = Math.round(Number(p.total) * 100) / 100;
  if (!(valor > 0)) throw new ErroPagamento('valor_invalido');
  const email = (d.payer?.email || p.cliente_email || '').trim();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new ErroPagamento('email_invalido');
  const ident = d.payer?.identification?.number
    ? { identification: { type: d.payer.identification.type || 'CPF', number: String(d.payer.identification.number).replace(/\D/g, '') } }
    : {};
  const comum = {
    transaction_amount: valor,
    description: `Pedido ${p.numero} - Farmácia São Benedito`,
    external_reference: p.id,
    notification_url: notificacao,
    statement_descriptor: 'SAO BENEDITO',
    metadata: { pedido_id: p.id, numero: p.numero },
  };

  if (metodoDe(d) === 'pix') {
    // QR Code vale 30 minutos
    const expira = new Date(agora.getTime() + 30 * 60_000).toISOString().replace('Z', '-00:00');
    return { ...comum, payment_method_id: 'pix', date_of_expiration: expira, payer: { email, ...ident } };
  }

  if (!d.token || !d.payment_method_id) throw new ErroPagamento('cartao_incompleto');
  const parcelas = Math.trunc(Number(d.installments) || 1);
  if (parcelas < 1 || parcelas > maxParcelas) throw new ErroPagamento('parcelas_invalidas');
  return {
    ...comum,
    token: d.token,
    payment_method_id: d.payment_method_id,
    ...(d.issuer_id ? { issuer_id: Number(d.issuer_id) || d.issuer_id } : {}),
    installments: parcelas,
    payer: { email, ...ident },
  };
}

/** O que a página do pedido precisa saber do pagamento (inclui o QR do Pix). */
export function resumoPagamento(mp: any) {
  const pix = mp?.point_of_interaction?.transaction_data;
  return {
    id: String(mp?.id ?? ''),
    status: mp?.status ?? null,
    detalhe: mp?.status_detail ?? null,
    metodo: mp?.payment_method_id === 'pix' ? 'pix' : 'cartao_online',
    parcelas: mp?.installments ?? 1,
    pix: pix?.qr_code ? { copia_e_cola: pix.qr_code, qr_base64: pix.qr_code_base64 ?? null, expira_em: mp?.date_of_expiration ?? null } : null,
  };
}

/** Argumentos de registrar_pagamento_mp a partir do pagamento lido na API do Mercado Pago. */
export function argsRegistro(mp: any) {
  const r = resumoPagamento(mp);
  return {
    p_pedido_id: String(mp?.external_reference ?? ''),
    p_payment_id: r.id,
    p_status: r.status ?? 'desconhecido',
    p_detalhe: r.detalhe ?? '',
    p_valor: Number(mp?.transaction_amount ?? 0),
    p_metodo: r.metodo,
    p_parcelas: Number(r.parcelas) || 1,
  };
}

const hex = (buf: ArrayBuffer) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');

/**
 * Confere a assinatura do webhook (cabeçalho x-signature: "ts=...,v1=...").
 * Manifesto do Mercado Pago: "id:<data.id>;request-id:<x-request-id>;ts:<ts>;" com HMAC-SHA256 e a chave
 * secreta do webhook. data.id em minúsculas quando for alfanumérico.
 */
export async function assinaturaValida(xSignature: string | null, xRequestId: string | null, dataId: string | null, segredo: string,
  agoraMs = Date.now(), toleranciaMs = 10 * 60_000): Promise<boolean> {
  if (!xSignature || !dataId || !segredo) return false;
  const partes = Object.fromEntries(xSignature.split(',').map((s) => s.trim().split('=', 2)).filter((x) => x.length === 2));
  const ts = partes.ts;
  const v1 = partes.v1;
  if (!ts || !v1) return false;
  // ts vem em segundos ou milissegundos; recusa aviso muito antigo (reenvio malicioso)
  const tsMs = ts.length > 11 ? Number(ts) : Number(ts) * 1000;
  if (!Number.isFinite(tsMs) || Math.abs(agoraMs - tsMs) > toleranciaMs) return false;
  const id = /^[a-z0-9]+$/i.test(dataId) ? dataId.toLowerCase() : dataId;
  let manifesto = `id:${id};`;
  if (xRequestId) manifesto += `request-id:${xRequestId};`;
  manifesto += `ts:${ts};`;
  const chave = await crypto.subtle.importKey('raw', new TextEncoder().encode(segredo), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const esperado = hex(await crypto.subtle.sign('HMAC', chave, new TextEncoder().encode(manifesto)));
  if (esperado.length !== v1.length) return false;
  let dif = 0;
  for (let i = 0; i < esperado.length; i++) dif |= esperado.charCodeAt(i) ^ v1.charCodeAt(i);
  return dif === 0;
}

export const json = (dados: unknown, status = 200, extra: Record<string, string> = {}) =>
  new Response(JSON.stringify(dados), { status, headers: { 'content-type': 'application/json; charset=utf-8', ...extra } });
