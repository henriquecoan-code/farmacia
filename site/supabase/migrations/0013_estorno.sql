-- 0013_estorno.sql — estorno ou contestação (chargeback) de um pagamento já aprovado.
-- Antes: o aviso do Mercado Pago só atualizava pagamento_status, e o pedido continuava "pago", podendo ser
-- separado e entregue sem dinheiro.
-- Agora, quando o pagamento ATUAL do pedido vira refunded ou charged_back:
--   * pedido ainda não entregue ao cliente (pago, separando, pronto_retirada) -> cancelado automaticamente;
--   * pedido já enviado ou entregue -> o status fica, e o painel mostra o alerta (pedido.astro e lista).
-- Estorno parcial (a farmácia devolvendo a diferença depois de tirar um item) continua "approved" no
-- Mercado Pago e não cancela nada.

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
    status            = case
                          when p_status = 'approved' and round(p_valor, 2) = total
                               and status = 'aguardando_pagamento' then 'pago'
                          -- estornado ou contestado antes de chegar ao cliente: cancela
                          when p_status in ('refunded', 'charged_back')
                               and status in ('pago', 'separando', 'pronto_retirada') then 'cancelado'
                          else status end
  where id = p_pedido_id
  returning * into v_ped;

  return jsonb_build_object('status', v_ped.status, 'pagamento_status', v_ped.pagamento_status,
                            'numero', v_ped.numero);
end $$;

revoke all on function public.registrar_pagamento_mp(uuid, text, text, text, numeric, text, integer) from public, anon, authenticated;
grant execute on function public.registrar_pagamento_mp(uuid, text, text, text, numeric, text, integer) to service_role;
