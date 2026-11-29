-- 0009_alterar_itens.sql — a equipe altera os itens de um pedido na conferência:
--   * troca um produto por outro (ex.: outra marca do mesmo princípio ativo);
--   * muda a quantidade (ex.: o estoque do site estava errado);
--   * tira um item.
-- O total continua calculado no banco. Toda alteração fica registrada em pedido_alteracoes, que o
-- cliente também vê na página do pedido. O aviso ao cliente (WhatsApp) é feito pela equipe, fora do banco.

create table public.pedido_alteracoes (
  id              bigserial primary key,
  pedido_id       uuid not null references public.pedidos(id) on delete cascade,
  tipo            text not null check (tipo in ('troca', 'quantidade', 'remocao')),
  cod_red_de      bigint,
  nome_de         text,
  quantidade_de   integer,
  cod_red_para    bigint,
  nome_para       text,
  quantidade_para integer,
  total_de        numeric(10,2) not null,   -- total do pedido antes
  total_para      numeric(10,2) not null,   -- total do pedido depois
  motivo          text,
  por             uuid,
  em              timestamptz not null default now()
);
create index pedido_alteracoes_pedido_idx on public.pedido_alteracoes (pedido_id, id);

alter table public.pedido_alteracoes enable row level security;
revoke all on public.pedido_alteracoes from anon, authenticated;
grant select on public.pedido_alteracoes to authenticated;
grant all on public.pedido_alteracoes to service_role;
create policy alteracoes_le on public.pedido_alteracoes for select to authenticated
  using (exists (select 1 from public.pedidos p where p.id = pedido_id
                 and (p.user_id = auth.uid() or public.is_equipe())));

-- p_novo_cod_red: produto que entra no lugar (null = mesmo produto)
-- p_quantidade:   nova quantidade (null = mantém; 0 = tira o item)
create or replace function public.admin_alterar_item(
  p_pedido_id    uuid,
  p_cod_red      bigint,
  p_novo_cod_red bigint  default null,
  p_quantidade   integer default null,
  p_motivo       text    default null
) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  v_ped     public.pedidos;
  v_item    public.pedido_itens;
  v_prod    public.produtos;
  v_qtd     integer;
  v_tipo    text;
  v_pago    numeric(10,2);
  v_sub     numeric(10,2);
  v_total   numeric(10,2);
  v_presc   boolean;
begin
  if not public.is_equipe() then raise exception 'sem_permissao' using errcode = '42501'; end if;

  select * into v_ped from public.pedidos where id = p_pedido_id for update;
  if not found then raise exception 'pedido_inexistente'; end if;
  if v_ped.status not in ('aguardando_pagamento', 'pago', 'separando') then
    raise exception 'pedido_nao_editavel';
  end if;

  select * into v_item from public.pedido_itens where pedido_id = p_pedido_id and cod_red = p_cod_red;
  if not found then raise exception 'item_inexistente'; end if;

  v_qtd := coalesce(p_quantidade, v_item.quantidade);
  if v_qtd < 0 or v_qtd > 999 then raise exception 'quantidade_invalida'; end if;

  if p_novo_cod_red is not null and p_novo_cod_red <> p_cod_red then
    if v_qtd < 1 then raise exception 'quantidade_invalida'; end if;
    -- Tabela crua: o estoque do site pode estar errado, então não exige estoque nem publicação.
    -- Controlados e antimicrobianos nunca chegam a esta tabela (filtro do sync).
    select * into v_prod from public.produtos where cod_red = p_novo_cod_red;
    if not found then raise exception 'produto_inexistente'; end if;
    if v_prod.pendente and not v_prod.liberado_manual then raise exception 'produto_bloqueado'; end if;
    if exists (select 1 from public.pedido_itens where pedido_id = p_pedido_id and cod_red = p_novo_cod_red) then
      raise exception 'item_duplicado:%', p_novo_cod_red;
    end if;
    delete from public.pedido_itens where pedido_id = p_pedido_id and cod_red = p_cod_red;
    insert into public.pedido_itens (pedido_id, cod_red, nome, tipo_venda, quantidade, preco_unit, total)
    values (p_pedido_id, v_prod.cod_red, v_prod.nome, coalesce(v_prod.tipo_venda_manual, v_prod.tipo_venda),
            v_qtd, v_prod.preco, round(v_prod.preco * v_qtd, 2));
    v_tipo := 'troca';
  elsif v_qtd = 0 then
    if (select count(*) from public.pedido_itens where pedido_id = p_pedido_id) <= 1 then
      raise exception 'pedido_sem_itens';
    end if;
    delete from public.pedido_itens where pedido_id = p_pedido_id and cod_red = p_cod_red;
    v_tipo := 'remocao';
  elsif v_qtd <> v_item.quantidade then
    -- mantém o preço unitário do pedido
    update public.pedido_itens set quantidade = v_qtd, total = round(preco_unit * v_qtd, 2)
     where pedido_id = p_pedido_id and cod_red = p_cod_red;
    v_tipo := 'quantidade';
  else
    raise exception 'sem_alteracao';
  end if;

  select coalesce(sum(total), 0), coalesce(bool_or(tipo_venda = 'prescricao'), false)
    into v_sub, v_presc from public.pedido_itens where pedido_id = p_pedido_id;
  v_total := v_sub + v_ped.frete;

  -- Pagamento online aprovado: o total não pode passar do valor que o cliente já pagou
  -- (o valor pago é o total antes da 1ª alteração). Diminuir pode: a diferença é estornada à parte.
  if v_ped.pagamento <> 'na_entrega' and coalesce(v_ped.pagamento_status, '') in ('approved', 'authorized', 'in_process') then
    select coalesce((select a.total_de from public.pedido_alteracoes a where a.pedido_id = p_pedido_id order by a.id limit 1),
                    v_ped.total) into v_pago;
    if v_total > v_pago then raise exception 'total_acima_do_pago:%', v_pago; end if;
  end if;

  update public.pedidos set subtotal = v_sub, total = v_total, tem_prescricao = v_presc
   where id = p_pedido_id;

  insert into public.pedido_alteracoes (pedido_id, tipo, cod_red_de, nome_de, quantidade_de,
    cod_red_para, nome_para, quantidade_para, total_de, total_para, motivo, por)
  values (p_pedido_id, v_tipo, v_item.cod_red, v_item.nome, v_item.quantidade,
    case when v_tipo = 'remocao' then null when v_tipo = 'troca' then v_prod.cod_red else v_item.cod_red end,
    case when v_tipo = 'remocao' then null when v_tipo = 'troca' then v_prod.nome else v_item.nome end,
    case when v_tipo = 'remocao' then 0 else v_qtd end,
    v_ped.total, v_total, nullif(left(trim(p_motivo), 300), ''), auth.uid());

  return jsonb_build_object('tipo', v_tipo, 'subtotal', v_sub, 'frete', v_ped.frete,
                            'total', v_total, 'total_anterior', v_ped.total);
end $$;

revoke all on function public.admin_alterar_item(uuid, bigint, bigint, integer, text) from public, anon;
grant execute on function public.admin_alterar_item(uuid, bigint, bigint, integer, text) to authenticated;
