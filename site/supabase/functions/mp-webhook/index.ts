// Edge Function mp-webhook: avisos do Mercado Pago sobre pagamentos (aprovado, recusado, estornado…).
// Publicada sem verificação de JWT (quem chama é o Mercado Pago). Segurança:
//   1. confere a assinatura x-signature com MP_WEBHOOK_SECRET;
//   2. nunca confia no corpo: relê o pagamento na API do Mercado Pago;
//   3. registrar_pagamento_mp só marca 'pago' se o valor for igual ao total do pedido.
// Todo aviso fica em pagamentos_eventos (auditoria).
import { createClient } from 'npm:@supabase/supabase-js@2.119.2';
import { MP_API, assinaturaValida, argsRegistro, json } from '../_shared/mercadopago.ts';

const URL_SB = Deno.env.get('SUPABASE_URL')!;
const SECRETA = Deno.env.get('SB_SECRET_KEY') ?? Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;
const MP_TOKEN = Deno.env.get('MP_ACCESS_TOKEN')!;
const SEGREDO = Deno.env.get('MP_WEBHOOK_SECRET')!;

Deno.serve(async (req) => {
  if (req.method !== 'POST') return json({ ok: true });
  const url = new URL(req.url);
  const corpo = await req.json().catch(() => ({}));
  const tipo = url.searchParams.get('type') ?? corpo?.type ?? '';
  const dataId = url.searchParams.get('data.id') ?? (corpo?.data?.id != null ? String(corpo.data.id) : null);

  const valida = await assinaturaValida(req.headers.get('x-signature'), req.headers.get('x-request-id'), dataId, SEGREDO);
  if (!valida) {
    console.warn('mp-webhook: assinatura inválida', dataId);
    return json({ erro: 'assinatura' }, 401);
  }

  const servico = createClient(URL_SB, SECRETA, { auth: { persistSession: false } });
  await servico.from('pagamentos_eventos').insert({ provedor: 'mercadopago', referencia: dataId, payload: { tipo, corpo } });

  // Só interessa pagamento; o resto (merchant_order etc.) é registrado e ignorado
  if (tipo !== 'payment' || !dataId || !/^\d+$/.test(dataId)) return json({ ok: true });

  const r = await fetch(`${MP_API}/v1/payments/${dataId}`, { headers: { Authorization: `Bearer ${MP_TOKEN}` } });
  if (!r.ok) {
    console.error('mp-webhook: não consegui ler o pagamento', dataId, r.status);
    return json({ erro: 'consulta' }, 502); // o Mercado Pago tenta de novo
  }
  const mp = await r.json();
  const args = argsRegistro(mp);
  if (!/^[0-9a-f-]{36}$/i.test(args.p_pedido_id)) return json({ ok: true, ignorado: 'sem pedido' });

  const { data, error } = await servico.rpc('registrar_pagamento_mp', args);
  if (error) {
    console.error('mp-webhook: registrar_pagamento_mp', error.message);
    return json({ erro: 'registro' }, error.message.includes('pedido_inexistente') ? 200 : 500);
  }
  return json({ ok: true, pedido: data });
});
