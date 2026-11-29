-- 0008_mercadopago.sql — pagamento online pelo Mercado Pago (cartão de crédito/débito e Pix).
-- Fluxo:
--   1. o cliente cria o pedido (criar_pedido) com pagamento 'cartao_online' ou 'pix'; ele nasce
--      'aguardando_pagamento' e NÃO entra na fila da equipe como novo;
--   2. na página do pedido, o formulário do Mercado Pago (Payment Brick) gera o token do cartão ou
--      escolhe Pix; a Edge Function mp-pagar cobra o valor lido do banco (nunca o do navegador);
--   3. o resultado (na hora e depois pelo webhook mp-webhook, que reconsulta o pagamento na API)
--      é gravado aqui por registrar_pagamento_mp, que só a service_role (Edge Functions) executa.
-- Parcelamento: até 6x sem juros (a taxa é da farmácia; configurar também no painel do Mercado Pago),
-- parcela mínima de R$ 30,00.

update public.config_loja set parcelas_max = 6, parcela_minima = 30.00;
alter table public.config_loja alter column parcelas_max set default 6;

-- Detalhe do último retorno do Mercado Pago (ex.: cc_rejected_insufficient_amount), para a equipe e o cliente
alter table public.pedidos add column if not exists pagamento_detalhe text;

-- Maior número de parcelas permitido para um valor (regra única, usada também pela Edge Function)
create or replace function public.parcelas_permitidas(p_total numeric) returns integer
language sql stable security definer set search_path = public as $$
  select greatest(1, least(c.parcelas_max, floor(p_total / nullif(c.parcela_minima, 0))::integer))
  from public.config_loja c
$$;
grant execute on function public.parcelas_permitidas(numeric) to anon, authenticated, service_role;

-- Grava o resultado de um pagamento do Mercado Pago no pedido. Idempotente: o mesmo pagamento pode
-- chegar várias vezes (resposta da cobrança + webhooks).
--   p_status: status do Mercado Pago (approved, pending, in_process, authorized, rejected, cancelled,
--             refunded, charged_back)
--   p_valor:  transaction_amount informado pela API. Só marca 'pago' se for igual ao total do pedido.
-- Devolve o pedido resumido (status, pagamento_status, numero).
create or replace function public.registrar_pagamento_mp(
  p_pedido_id   uuid,
  p_payment_id  text,
  p_status      text,
  p_detalhe     text,
  p_valor       numeric,
  p_metodo      text,      -- 'pix' ou 'cartao_online'
  p_parcelas    integer default 1
) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  v_ped public.pedidos;
begin
  select * into v_ped from public.pedidos where id = p_pedido_id for update;
  if not found then raise exception 'pedido_inexistente'; end if;
  if p_metodo not in ('pix', 'cartao_online') then raise exception 'pagamento_invalido'; end if;

  -- Pagamento de outro pedido com o mesmo id do Mercado Pago: nunca deveria acontecer
  if exists (select 1 from public.pedidos where mp_payment_id = p_payment_id and id <> p_pedido_id) then
    raise exception 'pagamento_de_outro_pedido';
  end if;

  -- Um pagamento antigo (ex.: recusado) não sobrescreve outro já aprovado
  if v_ped.status <> 'aguardando_pagamento' and v_ped.mp_payment_id is not null
     and v_ped.mp_payment_id <> p_payment_id then
    return jsonb_build_object('status', v_ped.status, 'pagamento_status', v_ped.pagamento_status,
                              'numero', v_ped.numero, 'ignorado', true);
  end if;

  update public.pedidos set
    mp_payment_id     = p_payment_id,
    pagamento_status  = left(p_status, 40),
    pagamento_detalhe = left(p_detalhe, 120),
    pagamento         = case when status = 'aguardando_pagamento' then p_metodo else pagamento end,
    parcelas          = case when status = 'aguardando_pagamento' and p_metodo = 'cartao_online'
                             then greatest(1, least(coalesce(p_parcelas, 1), 12)) else parcelas end,
    pago_em           = case when p_status = 'approved' and round(p_valor, 2) = total and pago_em is null
                             then now() else pago_em end,
    status            = case when p_status = 'approved' and round(p_valor, 2) = total
                                  and status = 'aguardando_pagamento'
                             then 'pago' else status end
  where id = p_pedido_id
  returning * into v_ped;

  return jsonb_build_object('status', v_ped.status, 'pagamento_status', v_ped.pagamento_status,
                            'numero', v_ped.numero);
end $$;

revoke all on function public.registrar_pagamento_mp(uuid, text, text, text, numeric, text, integer) from public, anon, authenticated;
grant execute on function public.registrar_pagamento_mp(uuid, text, text, text, numeric, text, integer) to service_role;

-- O cliente não cancela pelo site um pedido cujo pagamento online já foi aprovado ou está em análise
-- (o estorno é feito pela farmácia no painel do Mercado Pago).
create or replace function public.cancelar_meu_pedido(p_pedido_id uuid) returns void
language plpgsql security definer set search_path = public as $$
begin
  update public.pedidos set status = 'cancelado'
   where id = p_pedido_id and user_id = auth.uid() and status = 'aguardando_pagamento'
     and coalesce(pagamento_status, '') not in ('approved', 'authorized', 'in_process');
  if not found then raise exception 'nao_pode_cancelar'; end if;
end $$;
revoke all on function public.cancelar_meu_pedido(uuid) from public, anon;
grant execute on function public.cancelar_meu_pedido(uuid) to authenticated;
