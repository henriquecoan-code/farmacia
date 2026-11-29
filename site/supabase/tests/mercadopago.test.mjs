// Regras do Mercado Pago usadas pelas Edge Functions (supabase/functions/_shared/mercadopago.ts).
// O Node 22+ lê o .ts direto (remove os tipos). Rodar: npm run test:db (dentro de site/)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import {
  conferirPedido, montarCobranca, argsRegistro, resumoPagamento, assinaturaValida, ErroPagamento,
} from '../functions/_shared/mercadopago.ts';

const pedido = { id: '0b0e1c3a-1111-4222-8333-944455556666', numero: 1050, status: 'aguardando_pagamento',
  pagamento: 'cartao_online', total: '180.00', cliente_email: 'cliente@exemplo.com', pagamento_status: null };
const URL_AVISO = 'https://x.supabase.co/functions/v1/mp-webhook';
const codigo = (fn) => { try { fn(); } catch (e) { return e instanceof ErroPagamento ? e.codigo : e.message; } return null; };

test('só pedido aguardando pagamento online pode ser cobrado', () => {
  assert.equal(codigo(() => conferirPedido(pedido)), null);
  assert.equal(codigo(() => conferirPedido(null)), 'pedido_inexistente');
  assert.equal(codigo(() => conferirPedido({ ...pedido, status: 'pago' })), 'pedido_nao_aguarda_pagamento');
  assert.equal(codigo(() => conferirPedido({ ...pedido, pagamento: 'na_entrega' })), 'pedido_paga_na_entrega');
  assert.equal(codigo(() => conferirPedido({ ...pedido, pagamento_status: 'approved' })), 'pedido_ja_pago');
});

test('cobrança de cartão usa o total do banco e respeita o limite de parcelas', () => {
  const dados = { token: 'tok', payment_method_id: 'visa', issuer_id: '25', installments: 6,
    payer: { email: 'outro@exemplo.com', identification: { type: 'CPF', number: '123.456.789-09' } },
    transaction_amount: 1 }; // valor vindo do navegador é ignorado
  const c = montarCobranca(pedido, dados, 6, URL_AVISO);
  assert.equal(c.transaction_amount, 180);
  assert.equal(c.installments, 6);
  assert.equal(c.external_reference, pedido.id);
  assert.equal(c.notification_url, URL_AVISO);
  assert.deepEqual(c.payer, { email: 'outro@exemplo.com', identification: { type: 'CPF', number: '12345678909' } });
  assert.equal(codigo(() => montarCobranca(pedido, { ...dados, installments: 7 }, 6, URL_AVISO)), 'parcelas_invalidas');
  assert.equal(codigo(() => montarCobranca(pedido, { ...dados, installments: 4 }, 3, URL_AVISO)), 'parcelas_invalidas');
  assert.equal(codigo(() => montarCobranca(pedido, { ...dados, token: undefined }, 6, URL_AVISO)), 'cartao_incompleto');
});

test('cobrança Pix expira em 30 minutos e usa o e-mail do pedido se o formulário não mandar', () => {
  const agora = new Date('2026-11-29T15:00:00Z');
  const c = montarCobranca(pedido, { payment_method_id: 'pix' }, 6, URL_AVISO, agora);
  assert.equal(c.payment_method_id, 'pix');
  assert.equal(c.date_of_expiration, '2026-11-29T15:30:00.000-00:00');
  assert.equal(c.payer.email, 'cliente@exemplo.com');
  assert.equal(c.installments, undefined);
});

test('resultado do Mercado Pago vira os argumentos de registrar_pagamento_mp', () => {
  const mp = { id: 123, status: 'approved', status_detail: 'accredited', transaction_amount: 180, installments: 3,
    payment_method_id: 'master', external_reference: pedido.id };
  assert.deepEqual(argsRegistro(mp), { p_pedido_id: pedido.id, p_payment_id: '123', p_status: 'approved',
    p_detalhe: 'accredited', p_valor: 180, p_metodo: 'cartao_online', p_parcelas: 3 });
  const pix = resumoPagamento({ id: 9, status: 'pending', payment_method_id: 'pix', date_of_expiration: 'x',
    point_of_interaction: { transaction_data: { qr_code: '000201...', qr_code_base64: 'iVBOR' } } });
  assert.deepEqual(pix.pix, { copia_e_cola: '000201...', qr_base64: 'iVBOR', expira_em: 'x' });
  assert.equal(pix.metodo, 'pix');
});

test('assinatura do webhook: aceita a válida e recusa alterada, sem cabeçalho ou antiga', async () => {
  const segredo = 'segredo-de-teste';
  const agora = 1_764_428_400_000;
  const ts = String(agora / 1000);
  const v1 = createHmac('sha256', segredo).update(`id:123456;request-id:req-1;ts:${ts};`).digest('hex');
  const cab = `ts=${ts},v1=${v1}`;
  assert.equal(await assinaturaValida(cab, 'req-1', '123456', segredo, agora), true);
  assert.equal(await assinaturaValida(cab, 'req-2', '123456', segredo, agora), false);
  assert.equal(await assinaturaValida(cab, 'req-1', '999999', segredo, agora), false);
  assert.equal(await assinaturaValida(cab, 'req-1', '123456', 'outro-segredo', agora), false);
  assert.equal(await assinaturaValida(null, 'req-1', '123456', segredo, agora), false);
  assert.equal(await assinaturaValida(cab, 'req-1', '123456', segredo, agora + 60 * 60_000), false);
});
