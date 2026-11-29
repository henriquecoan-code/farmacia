-- 0007_varias_fotos.sql — várias fotos por produto, gerenciadas no painel (/admin/produtos/).
-- A coluna produtos.fotos (text[]) já existia; a 1ª foto é a principal (cards, busca, JSON-LD).
-- Cada item é:
--   * uma URL https (fotos enviadas pelo painel ao Storage, bucket "fotos"); ou
--   * "produtos/<EAN>.webp" / "produtos/<EAN>-<n>.webp": foto tirada na farmácia, publicada pelo
--     site em public/produtos (o build completa o caminho com o endereço do site).
-- admin_atualizar_produto passa a recusar listas fora desse formato ou com mais de 8 fotos.

create or replace function public.fotos_validas(p_fotos jsonb) returns boolean
language sql immutable as $$
  select p_fotos is null
      or (jsonb_typeof(p_fotos) = 'array'
          and jsonb_array_length(p_fotos) <= 8
          and not exists (
            select 1 from jsonb_array_elements(p_fotos) f
            where jsonb_typeof(f) <> 'string'
               or length(f #>> '{}') > 500
               or not ((f #>> '{}') ~ '^https://[^\s"<>]+$'
                    or (f #>> '{}') ~ '^produtos/[0-9]+(-[0-9]+)?\.webp$')))
$$;

create or replace function public.admin_atualizar_produto(p_cod_red bigint, p_dados jsonb) returns void
language plpgsql security definer set search_path = public as $$
begin
  if not public.is_equipe() then raise exception 'sem_permissao' using errcode = '42501'; end if;
  if p_dados ? 'fotos' and not public.fotos_validas(p_dados->'fotos') then raise exception 'fotos_invalidas'; end if;
  update public.produtos set
    publicado         = coalesce((p_dados->>'publicado')::boolean, publicado),
    liberado_manual   = coalesce((p_dados->>'liberado_manual')::boolean, liberado_manual),
    destaque          = coalesce((p_dados->>'destaque')::boolean, destaque),
    descricao         = case when p_dados ? 'descricao' then nullif(left(p_dados->>'descricao', 5000), '') else descricao end,
    fotos             = case when p_dados ? 'fotos'
                             then coalesce(array(select jsonb_array_elements_text(p_dados->'fotos')), '{}')
                             else fotos end,
    tipo_venda_manual = case when p_dados ? 'tipo_venda_manual' then p_dados->>'tipo_venda_manual' else tipo_venda_manual end,
    editado_em        = now()
  where cod_red = p_cod_red;
  if not found then raise exception 'produto_inexistente'; end if;
end $$;

revoke all on function public.fotos_validas(jsonb) from public, anon;
grant execute on function public.fotos_validas(jsonb) to authenticated, service_role;
revoke all on function public.admin_atualizar_produto(bigint, jsonb) from public, anon;
grant execute on function public.admin_atualizar_produto(bigint, jsonb) to authenticated;
