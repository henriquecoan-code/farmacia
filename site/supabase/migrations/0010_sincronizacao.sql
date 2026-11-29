-- 0010_sincronizacao.sql — registro das sincronizações ERP -> site e o botão "Sincronizar agora".
-- O sync roda no PC da farmácia (precisa da rede do ERP). O painel não fala com esse PC: ele grava um
-- pedido em sync_pedidos, e a tarefa "Sync sob demanda" do PC (a cada 2 min) pega o pedido e roda o
-- sync completo. Cada execução (agendada, manual ou pelo terminal) fica em sync_execucoes.

create table public.sync_execucoes (
  id          bigserial primary key,
  modo        text not null check (modo in ('completo', 'estoque')),
  origem      text not null default 'terminal' check (origem in ('agendado', 'manual', 'terminal')),
  inicio      timestamptz not null default now(),
  fim         timestamptz,
  ok          boolean,                -- null = em andamento
  lidos       integer,
  novos       integer,
  alterados   integer,
  zerados     integer,
  site_disparado boolean not null default false,
  erro        text
);
create index sync_execucoes_inicio_idx on public.sync_execucoes (inicio desc);

create table public.sync_pedidos (
  id           bigserial primary key,
  pedido_por   uuid default auth.uid(),
  pedido_em    timestamptz not null default now(),
  iniciado_em  timestamptz,
  concluido_em timestamptz,
  execucao_id  bigint references public.sync_execucoes(id) on delete set null,
  status       text not null default 'pendente' check (status in ('pendente', 'sincronizando', 'concluido', 'erro'))
);
create index sync_pedidos_pendentes_idx on public.sync_pedidos (pedido_em) where status = 'pendente';

alter table public.sync_execucoes enable row level security;
alter table public.sync_pedidos   enable row level security;
revoke all on public.sync_execucoes, public.sync_pedidos from anon, authenticated;
grant select on public.sync_execucoes, public.sync_pedidos to authenticated;
grant all on public.sync_execucoes, public.sync_pedidos to service_role;
grant usage on sequence public.sync_execucoes_id_seq, public.sync_pedidos_id_seq to service_role;
create policy sync_exec_equipe on public.sync_execucoes for select to authenticated using (public.is_equipe());
create policy sync_ped_equipe  on public.sync_pedidos   for select to authenticated using (public.is_equipe());

-- Botão do painel: pede uma sincronização completa. Se já houver uma pendente ou rodando, devolve a mesma
-- (apertar várias vezes não enfileira várias).
create or replace function public.pedir_sincronizacao() returns jsonb
language plpgsql security definer set search_path = public as $$
declare v public.sync_pedidos;
begin
  if not public.is_equipe() then raise exception 'sem_permissao' using errcode = '42501'; end if;
  select * into v from public.sync_pedidos
   where status = 'pendente' or (status = 'sincronizando' and iniciado_em > now() - interval '30 minutes')
   order by id desc limit 1;
  if not found then
    insert into public.sync_pedidos default values returning * into v;
  end if;
  return to_jsonb(v);
end $$;
revoke all on function public.pedir_sincronizacao() from public, anon;
grant execute on function public.pedir_sincronizacao() to authenticated;

-- Usada pelo PC da farmácia (conexão do banco, sem RLS): pega o pedido pendente mais antigo, se houver.
-- Pedidos "sincronizando" há mais de 30 min (PC desligou no meio) viram erro.
create or replace function public.pegar_pedido_sync() returns bigint
language plpgsql security definer set search_path = public as $$
declare v_id bigint;
begin
  update public.sync_pedidos set status = 'erro', concluido_em = now()
   where status = 'sincronizando' and iniciado_em < now() - interval '30 minutes';
  update public.sync_pedidos set status = 'sincronizando', iniciado_em = now()
   where id = (select id from public.sync_pedidos where status = 'pendente'
               order by pedido_em limit 1 for update skip locked)
  returning id into v_id;
  -- todos os outros pendentes são atendidos pela mesma execução
  if v_id is not null then
    update public.sync_pedidos set status = 'sincronizando', iniciado_em = now() where status = 'pendente';
  end if;
  return v_id;
end $$;
revoke all on function public.pegar_pedido_sync() from public, anon, authenticated;
grant execute on function public.pegar_pedido_sync() to service_role;
