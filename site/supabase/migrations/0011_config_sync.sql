-- 0011_config_sync.sql — horários da sincronização ERP -> site configuráveis no painel (/admin/configuracoes/).
-- O PC da farmácia tem UMA tarefa ("Sync automatico", a cada 2 min) que pergunta ao banco o que fazer
-- (decidir_sync). Assim, mudar os horários no painel vale na hora, sem mexer no Agendador de Tarefas.
-- Horários no fuso de Brasília.

create table public.config_sync (
  id                    boolean primary key default true check (id),
  estoque_ativo         boolean not null default true,
  estoque_intervalo_min integer not null default 120 check (estoque_intervalo_min between 15 and 1440),
  estoque_inicio        time    not null default '07:30',
  estoque_fim           time    not null default '22:00',
  completo_ativo        boolean not null default true,
  completo_hora         time    not null default '22:30',
  atualizado_em         timestamptz not null default now(),
  atualizado_por        uuid,
  check (estoque_fim > estoque_inicio)
);
insert into public.config_sync default values;

alter table public.config_sync enable row level security;
revoke all on public.config_sync from anon, authenticated;
grant select on public.config_sync to authenticated;
grant all on public.config_sync to service_role;
create policy config_sync_equipe on public.config_sync for select to authenticated using (public.is_equipe());

-- Painel: só administradores mudam os horários
create or replace function public.admin_salvar_config_sync(p jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare v public.config_sync;
begin
  if not public.is_admin() then raise exception 'sem_permissao' using errcode = '42501'; end if;
  update public.config_sync set
    estoque_ativo         = coalesce((p->>'estoque_ativo')::boolean, estoque_ativo),
    estoque_intervalo_min = coalesce((p->>'estoque_intervalo_min')::integer, estoque_intervalo_min),
    estoque_inicio        = coalesce((p->>'estoque_inicio')::time, estoque_inicio),
    estoque_fim           = coalesce((p->>'estoque_fim')::time, estoque_fim),
    completo_ativo        = coalesce((p->>'completo_ativo')::boolean, completo_ativo),
    completo_hora         = coalesce((p->>'completo_hora')::time, completo_hora),
    atualizado_em         = now(),
    atualizado_por        = auth.uid()
  returning * into v;
  return to_jsonb(v);
exception
  when check_violation then raise exception 'config_sync_invalida';
  when invalid_datetime_format or datetime_field_overflow or invalid_text_representation then raise exception 'config_sync_invalida';
end $$;
revoke all on function public.admin_salvar_config_sync(jsonb) from public, anon;
grant execute on function public.admin_salvar_config_sync(jsonb) to authenticated;

-- PC da farmácia (a cada 2 min): o que rodar agora?
--   1. alguém apertou "Sincronizar" no painel  -> completo, origem manual (pega o pedido);
--   2. já passou do horário do completo de hoje e ele ainda não rodou -> completo (se o PC estava desligado,
--      roda assim que ligar, no mesmo dia);
--   3. dentro da janela do estoque e a última sincronização (estoque ou completo) tem mais que o intervalo
--      -> estoque.
-- Devolve {"modo": ..., "origem": ...} ou null. p_agora existe para os testes.
create or replace function public.decidir_sync(p_agora timestamptz default now()) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  c        public.config_sync;
  v_local  timestamp := p_agora at time zone 'America/Sao_Paulo';
  v_hora   time := v_local::time;
  v_slot   timestamptz;
  v_ultima timestamptz;
begin
  if public.pegar_pedido_sync() is not null then
    return jsonb_build_object('modo', 'completo', 'origem', 'manual');
  end if;

  -- outra sincronização rodando agora (começou há menos de 30 min e não terminou): espera
  if exists (select 1 from public.sync_execucoes where fim is null and inicio > p_agora - interval '30 minutes') then
    return null;
  end if;

  select * into c from public.config_sync;

  if c.completo_ativo and v_hora >= c.completo_hora then
    v_slot := (v_local::date + c.completo_hora) at time zone 'America/Sao_Paulo';
    if not exists (select 1 from public.sync_execucoes where modo = 'completo' and inicio >= v_slot) then
      return jsonb_build_object('modo', 'completo', 'origem', 'agendado');
    end if;
  end if;

  if c.estoque_ativo and v_hora >= c.estoque_inicio and v_hora <= c.estoque_fim then
    -- conta também as que falharam: com o ERP fora do ar, tenta de novo só no próximo intervalo
    select max(inicio) into v_ultima from public.sync_execucoes;
    -- 1 min de folga, porque a tarefa do PC roda de 2 em 2 min
    if v_ultima is null or v_ultima <= p_agora - make_interval(mins => c.estoque_intervalo_min - 1) then
      return jsonb_build_object('modo', 'estoque', 'origem', 'agendado');
    end if;
  end if;

  return null;
end $$;
revoke all on function public.decidir_sync(timestamptz) from public, anon, authenticated;
grant execute on function public.decidir_sync(timestamptz) to service_role;
