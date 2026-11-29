// Edge Function mp-pagar: cobra um pedido no Mercado Pago (cartão ou Pix).
// Chamada pela página do pedido (Payment Brick) com o login do cliente:
//   POST { pedido_id, chave, dados }   Authorization: Bearer <token da sessão>
// O valor é lido do pedido no banco; o número do cartão nunca passa por aqui (só o token do Mercado Pago).
// Segredos (supabase secrets): MP_ACCESS_TOKEN, SB_SECRET_KEY, SB_PUBLISHABLE_KEY. Ver run-funcoes.ps1.
import { createClient } from 'npm:@supabase/supabase-js@2.119.2';
import {
  MP_API, ErroPagamento, conferirPedido, montarCobranca, resumoPagamento, argsRegistro, json, type DadosBrick,
} from '../_shared/mercadopago.ts';

const URL_SB = Deno.env.get('SUPABASE_URL')!;
const PUBLICA = Deno.env.get('SB_PUBLISHABLE_KEY') ?? Deno.env.get('SUPABASE_ANON_KEY')!;
const SECRETA = Deno.env.get('SB_SECRET_KEY') ?? Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;
const MP_TOKEN = Deno.env.get('MP_ACCESS_TOKEN')!;
const NOTIFICACAO = `${URL_SB}/functions/v1/mp-webhook`;
// Só o site pode chamar a função pelo navegador
const ORIGENS = (Deno.env.get('SITE_ORIGENS') ?? 'https://henriquecoan-code.github.io,http://localhost:4321').split(',');

function cors(req: Request) {
  const origem = req.headers.get('origin') ?? '';
  return {
    'access-control-allow-origin': ORIGENS.includes(origem) ? origem : ORIGENS[0],
    'access-control-allow-headers': 'authorization, apikey, content-type, x-client-info',
    'access-control-allow-methods': 'POST, OPTIONS',
    vary: 'origin',
  };
}

Deno.serve(async (req) => {
  const h = cors(req);
  if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: h });
  if (req.method !== 'POST') return json({ erro: 'metodo' }, 405, h);
  try {
    if (!MP_TOKEN || !SECRETA) throw new ErroPagamento('pagamento_nao_configurado', 503);
    const jwt = (req.headers.get('authorization') ?? '').replace(/^Bearer\s+/i, '');
    if (!jwt) throw new ErroPagamento('login_necessario', 401);

    // Cliente com a sessão da pessoa: o RLS garante que ela só lê o próprio pedido
    const doCliente = createClient(URL_SB, PUBLICA, {
      global: { headers: { Authorization: `Bearer ${jwt}` } }, auth: { persistSession: false },
    });
    const { data: u, error: eu } = await doCliente.auth.getUser(jwt);
    if (eu || !u?.user) throw new ErroPagamento('login_necessario', 401);

    const corpo = await req.json().catch(() => ({}));
    const pedidoId = String(corpo?.pedido_id ?? '');
    const chave = String(corpo?.chave ?? '').slice(0, 64);
    const dados: DadosBrick = corpo?.dados ?? {};
    if (!/^[0-9a-f-]{36}$/i.test(pedidoId) || !/^[\w-]{8,64}$/.test(chave)) throw new ErroPagamento('requisicao_invalida');

    const { data: pedido } = await doCliente.from('pedidos')
      .select('id, numero, status, pagamento, total, cliente_email, pagamento_status')
      .eq('id', pedidoId).maybeSingle();
    conferirPedido(pedido);

    const { data: maxParcelas, error: ep } = await doCliente.rpc('parcelas_permitidas', { p_total: pedido!.total });
    if (ep) throw ep;
    const cobranca = montarCobranca(pedido!, dados, Number(maxParcelas) || 1, NOTIFICACAO);

    const r = await fetch(`${MP_API}/v1/payments`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${MP_TOKEN}`,
        'Content-Type': 'application/json',
        // a mesma tentativa repetida (rede instável) não cobra duas vezes
        'X-Idempotency-Key': `${pedidoId}-${chave}`,
      },
      body: JSON.stringify(cobranca),
    });
    const mp = await r.json().catch(() => ({}));
    if (!r.ok || !mp?.id) {
      console.error('mercadopago', r.status, JSON.stringify(mp).slice(0, 500));
      throw new ErroPagamento(mp?.cause?.[0]?.code ? `mp_${mp.cause[0].code}` : 'mp_recusou', 502);
    }

    // Grava o resultado (o webhook confirma de novo depois, lendo da API)
    const servico = createClient(URL_SB, SECRETA, { auth: { persistSession: false } });
    const { data: reg, error: er } = await servico.rpc('registrar_pagamento_mp', argsRegistro(mp));
    if (er) throw er;

    return json({ pagamento: resumoPagamento(mp), pedido: reg }, 200, h);
  } catch (e) {
    const codigo = e instanceof ErroPagamento ? e.codigo : 'erro_interno';
    const http = e instanceof ErroPagamento ? e.http : 500;
    if (http >= 500) console.error('mp-pagar', e);
    return json({ erro: codigo }, http, h);
  }
});
