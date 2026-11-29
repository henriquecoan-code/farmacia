-- 0012_revisao_sync.sql — produtos de cada sincronização completa e a revisão feita pela equipe.
-- O sync completo grava aqui cada produto novo, alterado ou que saiu do ERP (estoque zerado), com o que
-- mudou (antes/depois). No painel, os números da sincronização ("13 novos, 19 alterados") abrem a lista
-- para revisar: conferir os dados, adicionar fotos e descrição, e marcar como revisado.

create table public.sync_execucao_itens (
  execucao_id  bigint not null references public.sync_execucoes(id) on delete cascade,
  cod_red      bigint not null,
  tipo         text not null check (tipo in ('novo', 'alterado', 'zerado')),
  campos       text[] not null default '{}',   -- colunas que mudaram (alterado/zerado)
  antes        jsonb,                          -- valores antigos só dessas colunas
  depois       jsonb,                          -- valores novos só dessas colunas (novo: o produto todo)
  revisado_em  timestamptz,
  revisado_por uuid,
  primary key (execucao_id, cod_red)
);
create index sync_itens_cod_idx on public.sync_execucao_itens (cod_red);
create index sync_itens_pendentes_idx on public.sync_execucao_itens (execucao_id)
  where revisado_em is null and tipo in ('novo', 'alterado');

alter table public.sync_execucao_itens enable row level security;
revoke all on public.sync_execucao_itens from anon, authenticated;
grant select on public.sync_execucao_itens to authenticated;
grant all on public.sync_execucao_itens to service_role;
create policy sync_itens_equipe on public.sync_execucao_itens for select to authenticated using (public.is_equipe());

-- Marca (ou desmarca) produtos de uma sincronização como revisados.
-- p_cod_reds null = todos os da sincronização.
create or replace function public.admin_revisar_sync(p_execucao_id bigint, p_cod_reds bigint[], p_revisado boolean default true)
returns integer
language plpgsql security definer set search_path = public as $$
declare n integer;
begin
  if not public.is_equipe() then raise exception 'sem_permissao' using errcode = '42501'; end if;
  update public.sync_execucao_itens set
    revisado_em  = case when p_revisado then coalesce(revisado_em, now()) else null end,
    revisado_por = case when p_revisado then coalesce(revisado_por, auth.uid()) else null end
  where execucao_id = p_execucao_id and (p_cod_reds is null or cod_red = any(p_cod_reds));
  get diagnostics n = row_count;
  return n;
end $$;
revoke all on function public.admin_revisar_sync(bigint, bigint[], boolean) from public, anon;
grant execute on function public.admin_revisar_sync(bigint, bigint[], boolean) to authenticated;
