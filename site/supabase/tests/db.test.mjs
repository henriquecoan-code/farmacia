// Testes do banco (schema + RLS + RPCs) num Postgres em memória (PGlite), sem Docker.
// Simula o mínimo do Supabase: roles anon/authenticated/service_role, auth.users e auth.uid().
// Rodar: npm run test:db  (dentro de site/)
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import { PGlite } from '@electric-sql/pglite';

const MIGRATIONS = new URL('../migrations/', import.meta.url);
const SHIM = `
  create role anon nologin; create role authenticated nologin; create role service_role nologin bypassrls;
  create schema auth;
  grant usage on schema auth to anon, authenticated, service_role;
  grant usage on schema public to anon, authenticated, service_role;
  create table auth.users (
    id uuid primary key default gen_random_uuid(), email text, created_at timestamptz default now(),
    raw_user_meta_data jsonb default '{}'
  );
  create function auth.uid() returns uuid language sql stable as
    $$ select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $$;
  grant execute on function auth.uid() to anon, authenticated, service_role;
  -- privilégios padrão do Supabase (a migration 0002 revoga e devolve só o necessário)
  alter default privileges in schema public grant all on tables to anon, authenticated, service_role;
  alter default privileges in schema public grant all on sequences to anon, authenticated, service_role;
  alter default privileges in schema public grant all on functions to anon, authenticated, service_role;
`;

let db;
const U = {}; // usuários: a, b, equipe

async function as(role, uid, fn) {
  await db.exec(`reset role; select set_config('request.jwt.claim.sub', '${uid || ''}', false); set role ${role};`);
  try { return await fn(); } finally { await db.exec('reset role;'); }
}
const rows = async (sql, params) => (await db.query(sql, params)).rows;
async function rejects(promise, re) {
  await assert.rejects(promise, (e) => { assert.match(String(e.message), re); return true; });
}

before(async () => {
  db = new PGlite();
  await db.exec(SHIM);
  const files = (await readdir(MIGRATIONS)).filter((f) => f.endsWith('.sql')).sort();
  for (const f of files) await db.exec(await readFile(new URL(f, MIGRATIONS), 'utf8'));
  // service_role: privilégios como no Supabase
  await db.exec('grant all on all tables in schema public to service_role; grant all on all sequences in schema public to service_role;');

  for (const k of ['a', 'b', 'equipe']) {
    const [{ id }] = await rows(
      `insert into auth.users (email, raw_user_meta_data) values ($1, $2) returning id`,
      [`${k}@teste.local`, JSON.stringify({ nome: `Cliente ${k}`, aceite_politica_versao: '2026-11' })]);
    U[k] = id;
  }
  await db.exec(`insert into public.admins (user_id, papel) values ('${U.equipe}', 'admin')`);
  await db.exec(`
    insert into public.produtos (cod_red, slug, nome, categoria, preco_maximo, preco, estoque, tipo_venda, pendente) values
      (1, 'dipirona-1', 'Dipirona 500mg', 'medicamentos', 10, 8.50, 10, 'mip', false),
      (2, 'losartana-2', 'Losartana 50mg', 'genericos', 20, 15.00, 5, 'prescricao', false),
      (3, 'bloqueado-3', 'Taxa entrega', 'medicamentos', 5, 5, 99, 'mip', true),
      (4, 'sem-estoque-4', 'Vitamina C', 'suplementos', 30, 25, 0, 'mip', false),
      (5, 'oculto-5', 'Protetor', 'dermocosmeticos', 50, 40, 3, 'mip', false);
    update public.produtos set publicado = false where cod_red = 5;
    update public.produtos set destaque = true where cod_red in (1, 2);
  `);
  await as('authenticated', U.a, () => db.exec(`
    insert into public.enderecos (user_id, cep, logradouro, numero, bairro, cidade, uf)
    values ('${U.a}', '88000-000', 'Rua A', '10', 'Centro', 'Cidade', 'SC')`));
});

test('perfil é criado no cadastro com o aceite da política', async () => {
  const [p] = await rows(`select nome, aceite_politica_versao, aceite_politica_em from public.perfis where user_id = $1`, [U.a]);
  assert.equal(p.nome, 'Cliente a');
  assert.equal(p.aceite_politica_versao, '2026-11');
  assert.ok(p.aceite_politica_em);
});

test('anônimo vê só produtos visíveis, sem campos internos', async () => {
  const r = await as('anon', null, () => rows('select * from public.produtos_publicos order by cod_red'));
  assert.deepEqual(r.map((x) => Number(x.cod_red)), [1, 2]);
  assert.ok(!('motivos_bloqueio' in r[0]) && !('pendente' in r[0]));
  // RDC 96: prescrição nunca sai como destaque
  assert.equal(r.find((x) => Number(x.cod_red) === 2).destaque, false);
  assert.equal(r.find((x) => Number(x.cod_red) === 1).destaque, true);
  await rejects(as('anon', null, () => rows('select * from public.produtos')), /permission denied/);
});

test('cliente não lê a tabela crua de produtos nem altera produto', async () => {
  const r = await as('authenticated', U.a, () => rows('select * from public.produtos'));
  assert.equal(r.length, 0);
  await rejects(as('authenticated', U.a, () => db.exec(`update public.produtos set preco = 0.01`)), /permission denied/);
  await rejects(as('authenticated', U.a, () => rows(`select public.admin_atualizar_produto(1, '{"destaque":false}')`)), /sem_permissao/);
});

test('criar_pedido calcula o total no servidor e ignora o preço do navegador', async () => {
  const [{ r }] = await as('authenticated', U.a, async () => {
    const [{ id }] = await rows(`select id from public.enderecos limit 1`);
    return rows(`select public.criar_pedido($1, 'padrao', 'pix', $2) as r`,
      [JSON.stringify([{ cod_red: 1, quantidade: 2, preco: 0.01 }]), id]);
  });
  assert.equal(Number(r.subtotal), 17);
  assert.equal(Number(r.frete), 9.9);
  assert.equal(Number(r.total), 26.9);
  const [p] = await rows(`select status, total, cliente_email, endereco from public.pedidos where id = $1`, [r.id]);
  assert.equal(p.status, 'aguardando_pagamento');
  assert.equal(p.cliente_email, 'a@teste.local');
  assert.equal(p.endereco.cidade, 'Cidade');
});

test('criar_pedido recusa produto oculto, bloqueado, sem estoque ou acima do estoque', async () => {
  const call = (itens) => as('authenticated', U.a, () =>
    rows(`select public.criar_pedido($1, 'retirada', 'na_entrega')`, [JSON.stringify(itens)]));
  await rejects(call([{ cod_red: 3, quantidade: 1 }]), /produto_indisponivel/);
  await rejects(call([{ cod_red: 4, quantidade: 1 }]), /produto_indisponivel/);
  await rejects(call([{ cod_red: 5, quantidade: 1 }]), /produto_indisponivel/);
  await rejects(call([{ cod_red: 1, quantidade: 11 }]), /estoque_insuficiente/);
  await rejects(call([]), /carrinho_vazio/);
  await rejects(as('anon', null, () => rows(`select public.criar_pedido('[{"cod_red":1,"quantidade":1}]', 'retirada', 'pix')`)), /permission denied/);
});

test('item de prescrição entra sem declaração e o pedido fica marcado (0005)', async () => {
  const itens = JSON.stringify([{ cod_red: 2, quantidade: 1 }]);
  const [{ r }] = await as('authenticated', U.a, () =>
    rows(`select public.criar_pedido($1, 'retirada', 'pix') as r`, [itens]));
  assert.equal(r.tem_prescricao, true);
  assert.equal(Number(r.frete), 0);
});

test('endereço de outro cliente e parcelas inválidas são recusados', async () => {
  const [{ id }] = await rows(`select id from public.enderecos where user_id = $1`, [U.a]);
  const itens = JSON.stringify([{ cod_red: 1, quantidade: 1 }]);
  await rejects(as('authenticated', U.b, () => rows(`select public.criar_pedido($1, 'padrao', 'pix', $2)`, [itens, id])), /endereco_invalido/);
  await rejects(as('authenticated', U.a, () => rows(`select public.criar_pedido($1, 'retirada', 'pix', null, 2)`, [itens])), /parcelas_invalidas/);
  await rejects(as('authenticated', U.a, () => rows(`select public.criar_pedido($1, 'retirada', 'cartao_online', null, 2)`, [itens])), /parcela_abaixo_minimo/);
});

test('cliente só vê os próprios pedidos e não altera status', async () => {
  const doA = await as('authenticated', U.a, () => rows('select id from public.pedidos'));
  const doB = await as('authenticated', U.b, () => rows('select id from public.pedidos'));
  assert.ok(doA.length >= 2);
  assert.equal(doB.length, 0);
  await rejects(as('authenticated', U.a, () => db.exec(`update public.pedidos set status = 'pago'`)), /permission denied/);
  await rejects(as('authenticated', U.a, () => rows(`select public.admin_mudar_status($1, 'pago')`, [doA[0].id])), /sem_permissao/);
  const enderecosB = await as('authenticated', U.b, () => rows('select * from public.enderecos'));
  assert.equal(enderecosB.length, 0);
});

test('equipe vê todos os pedidos e segue o fluxo de status', async () => {
  const todos = await as('authenticated', U.equipe, () => rows('select id, status from public.pedidos order by numero'));
  assert.ok(todos.length >= 2);
  const id = todos[0].id;
  await as('authenticated', U.equipe, () => rows(`select public.admin_mudar_status($1, 'pago')`, [id]));
  await rejects(as('authenticated', U.equipe, () => rows(`select public.admin_mudar_status($1, 'entregue')`, [id])), /transicao_invalida/);
  const log = await rows(`select de, para from public.pedido_status_log where pedido_id = $1 order by id`, [id]);
  assert.deepEqual(log.map((l) => l.para), ['aguardando_pagamento', 'pago']);
});

test('equipe edita só campos editoriais', async () => {
  await as('authenticated', U.equipe, () =>
    rows(`select public.admin_atualizar_produto(3, '{"liberado_manual": true, "descricao": "ok"}')`));
  const vis = await as('anon', null, () => rows('select cod_red from public.produtos_publicos where cod_red = 3'));
  assert.equal(vis.length, 1);
});

test('resumo de pedidos só para a equipe (0006)', async () => {
  const [{ r }] = await as('authenticated', U.equipe, () => rows('select public.admin_resumo_pedidos() as r'));
  assert.ok(Object.values(r).reduce((a, b) => a + b, 0) >= 2);
  const [{ r: rc }] = await as('authenticated', U.a, () => rows('select public.admin_resumo_pedidos() as r'));
  assert.equal(rc, null);
  await rejects(as('anon', null, () => rows('select public.admin_resumo_pedidos()')), /permission denied/);
});

test('equipe oculta produto, corrige tipo e o destaque de prescrição não aparece', async () => {
  await as('authenticated', U.equipe, () =>
    rows(`select public.admin_atualizar_produto(1, '{"tipo_venda_manual": "prescricao", "destaque": true}')`));
  let [v] = await as('anon', null, () => rows('select tipo_venda, destaque from public.produtos_publicos where cod_red = 1'));
  assert.deepEqual(v, { tipo_venda: 'prescricao', destaque: false });
  await as('authenticated', U.equipe, () =>
    rows(`select public.admin_atualizar_produto(1, '{"tipo_venda_manual": null, "publicado": false}')`));
  const oculto = await as('anon', null, () => rows('select 1 from public.produtos_publicos where cod_red = 1'));
  assert.equal(oculto.length, 0);
  await as('authenticated', U.equipe, () => rows(`select public.admin_atualizar_produto(1, '{"publicado": true}')`));
});

test('pagamento do Mercado Pago: só a service_role grava, e só valor igual ao total marca pago (0008)', async () => {
  const [{ r: ped }] = await as('authenticated', U.a, () => rows(
    `select public.criar_pedido('[{"cod_red": 1, "quantidade": 2}]', 'retirada', 'cartao_online') as r`));
  const reg = (valor, status = 'approved', pid = 'mp-1', metodo = 'cartao_online', parcelas = 3) =>
    rows('select public.registrar_pagamento_mp($1, $2, $3, $4, $5, $6, $7) as r', [ped.id, pid, status, 'accredited', valor, metodo, parcelas]);

  // cliente e equipe não chamam direto (só a Edge Function, com a service_role)
  await rejects(as('authenticated', U.a, () => reg(ped.total)), /permission denied/);
  await rejects(as('authenticated', U.equipe, () => reg(ped.total)), /permission denied/);

  // valor diferente do total: grava o status, mas não marca pago
  await as('service_role', null, () => reg(Number(ped.total) - 1, 'approved', 'mp-errado'));
  let [p] = await rows('select status, pago_em, mp_payment_id from public.pedidos where id = $1', [ped.id]);
  assert.equal(p.status, 'aguardando_pagamento');
  assert.equal(p.pago_em, null);

  // recusado e depois aprovado (2ª tentativa), com o valor certo
  await as('service_role', null, () => reg(ped.total, 'rejected', 'mp-2'));
  const [{ r }] = await as('service_role', null, () => reg(ped.total, 'approved', 'mp-3', 'cartao_online', 3));
  assert.equal(r.status, 'pago');
  [p] = await rows('select status, parcelas, pagamento_status, pago_em from public.pedidos where id = $1', [ped.id]);
  assert.equal(p.parcelas, 3);
  assert.ok(p.pago_em);

  // webhook atrasado de um pagamento antigo não desfaz o aprovado; o mesmo aviso repetido é aceito
  const [{ r: velho }] = await as('service_role', null, () => reg(ped.total, 'rejected', 'mp-2'));
  assert.equal(velho.ignorado, true);
  await as('service_role', null, () => reg(ped.total, 'approved', 'mp-3'));
  [p] = await rows('select status, mp_payment_id from public.pedidos where id = $1', [ped.id]);
  assert.deepEqual(p, { status: 'pago', mp_payment_id: 'mp-3' });

  // pedido pago online não é cancelado pelo cliente
  await rejects(as('authenticated', U.a, () => rows('select public.cancelar_meu_pedido($1)', [ped.id])), /nao_pode_cancelar/);

  // regra de parcelas: até 6x, parcela mínima de R$ 30
  const parc = async (v) => (await rows('select public.parcelas_permitidas($1) as n', [v]))[0].n;
  assert.equal(await parc(25), 1);
  assert.equal(await parc(95), 3);
  assert.equal(await parc(1000), 6);
});

test('estorno ou chargeback de pagamento aprovado cancela o pedido que ainda não chegou ao cliente (0013)', async () => {
  const pagoOnline = async (pid) => {
    const [{ r: ped }] = await as('authenticated', U.b, () => rows(
      `select public.criar_pedido('[{"cod_red": 1, "quantidade": 1}]', 'retirada', 'pix') as r`));
    await as('service_role', null, () => rows('select public.registrar_pagamento_mp($1, $2, $3, $4, $5, $6, $7)',
      [ped.id, pid, 'approved', 'accredited', ped.total, 'pix', 1]));
    return ped;
  };
  const aviso = (ped, pid, status) => as('service_role', null, () => rows(
    'select public.registrar_pagamento_mp($1, $2, $3, $4, $5, $6, $7) as r', [ped.id, pid, status, status, ped.total, 'pix', 1]));
  const situacao = async (ped) => (await rows('select status, pagamento_status from public.pedidos where id = $1', [ped.id]))[0];

  // pago -> estornado: cancela
  const p1 = await pagoOnline('mp-est-1');
  const [{ r }] = await aviso(p1, 'mp-est-1', 'refunded');
  assert.equal(r.status, 'cancelado');
  assert.deepEqual(await situacao(p1), { status: 'cancelado', pagamento_status: 'refunded' });
  const [log] = await rows(`select de, para from public.pedido_status_log where pedido_id = $1 order by id desc limit 1`, [p1.id]);
  assert.deepEqual(log, { de: 'pago', para: 'cancelado' });

  // separando -> chargeback: cancela
  const p2 = await pagoOnline('mp-est-2');
  await as('authenticated', U.equipe, () => rows(`select public.admin_mudar_status($1, 'separando')`, [p2.id]));
  await aviso(p2, 'mp-est-2', 'charged_back');
  assert.equal((await situacao(p2)).status, 'cancelado');

  // já entregue: o status fica (o painel mostra o alerta)
  const p3 = await pagoOnline('mp-est-3');
  await db.exec(`update public.pedidos set status = 'entregue' where id = '${p3.id}'`);
  await aviso(p3, 'mp-est-3', 'refunded');
  assert.deepEqual(await situacao(p3), { status: 'entregue', pagamento_status: 'refunded' });

  // estorno de um pagamento ANTIGO (não o atual) não mexe no pedido
  const p4 = await pagoOnline('mp-est-4');
  const [{ r: velho }] = await aviso(p4, 'mp-est-antigo', 'refunded');
  assert.equal(velho.ignorado, true);
  assert.deepEqual(await situacao(p4), { status: 'pago', pagamento_status: 'approved' });
});

test('equipe grava várias fotos em ordem, e a lista é validada (0007)', async () => {
  const fotos = ['produtos/7891234567895.webp', 'https://exemplo.supabase.co/storage/v1/object/public/fotos/produtos/4-1.webp', 'produtos/7891234567895-2.webp'];
  await as('authenticated', U.equipe, () =>
    rows('select public.admin_atualizar_produto(4, $1::jsonb)', [JSON.stringify({ fotos })]));
  const [p] = await rows('select fotos from public.produtos where cod_red = 4');
  assert.deepEqual(p.fotos, fotos);

  const ruins = [
    { fotos: Array.from({ length: 9 }, (_, i) => `produtos/1-${i + 1}.webp`) }, // mais de 8
    { fotos: ['javascript:alert(1)'] },
    { fotos: ['http://sem-https.com/a.webp'] },
    { fotos: ['../segredo.webp'] },
    { fotos: [1] },
    { fotos: 'produtos/1.webp' },
  ];
  for (const d of ruins) {
    await rejects(as('authenticated', U.equipe, () =>
      rows('select public.admin_atualizar_produto(4, $1::jsonb)', [JSON.stringify(d)])), /fotos_invalidas/);
  }
  // lista vazia apaga as fotos (o site volta a usar a foto da farmácia pelo EAN, se houver)
  await as('authenticated', U.equipe, () => rows(`select public.admin_atualizar_produto(4, '{"fotos": []}')`));
  const [vazio] = await rows('select fotos from public.produtos where cod_red = 4');
  assert.deepEqual(vazio.fotos, []);
  // cliente continua sem permissão
  await rejects(as('authenticated', U.a, () =>
    rows(`select public.admin_atualizar_produto(4, '{"fotos": []}')`)), /sem_permissao/);
});

test('equipe troca, muda quantidade e tira itens do pedido; total recalculado no banco (0009)', async () => {
  const [{ r: ped }] = await as('authenticated', U.b, () => rows(
    `select public.criar_pedido('[{"cod_red": 1, "quantidade": 2}, {"cod_red": 2, "quantidade": 1}]', 'retirada', 'na_entrega') as r`));
  assert.equal(Number(ped.total), 32);
  const alt = (args, uid = U.equipe) => as('authenticated', uid, () =>
    rows('select public.admin_alterar_item($1, $2, $3, $4, $5) as r', [ped.id, ...args]));

  // cliente não altera
  await rejects(alt([1, null, 1, null], U.b), /sem_permissao/);

  // troca a losartana (2) pela vitamina C (4), que está com estoque 0 no site (conferência achou)
  const [{ r: t }] = await alt([2, 4, 1, 'outra marca']);
  assert.equal(t.tipo, 'troca');
  assert.equal(Number(t.total), 42);
  let itens = await rows('select cod_red, quantidade, preco_unit from public.pedido_itens where pedido_id = $1 order by cod_red', [ped.id]);
  assert.deepEqual(itens.map((i) => [Number(i.cod_red), i.quantidade, Number(i.preco_unit)]), [[1, 2, 8.5], [4, 1, 25]]);
  let [p] = await rows('select subtotal, total, tem_prescricao from public.pedidos where id = $1', [ped.id]);
  assert.equal(Number(p.total), 42);
  assert.equal(p.tem_prescricao, false); // a losartana (prescrição) saiu

  // não troca por produto bloqueado, já presente ou inexistente
  await db.exec('update public.produtos set liberado_manual = false where cod_red = 3');
  await rejects(alt([4, 3, 1, null]), /produto_bloqueado/);
  await rejects(alt([4, 1, 1, null]), /item_duplicado/);
  await rejects(alt([4, 999, 1, null]), /produto_inexistente/);

  // quantidade (mantém o preço do pedido) e remoção; o último item não sai
  await alt([1, null, 1, null]);
  await rejects(alt([1, null, 1, null]), /sem_alteracao/);
  await alt([4, null, 0, null]);
  await rejects(alt([1, null, 0, null]), /pedido_sem_itens/);
  [p] = await rows('select subtotal, total from public.pedidos where id = $1', [ped.id]);
  assert.equal(Number(p.total), 8.5);

  // o cliente vê o registro das alterações; outro cliente não
  const log = await as('authenticated', U.b, () => rows('select tipo, nome_de, nome_para, motivo from public.pedido_alteracoes where pedido_id = $1 order by id', [ped.id]));
  assert.deepEqual(log.map((l) => l.tipo), ['troca', 'quantidade', 'remocao']);
  assert.equal(log[0].motivo, 'outra marca');
  const alheio = await as('authenticated', U.a, () => rows('select * from public.pedido_alteracoes where pedido_id = $1', [ped.id]));
  assert.equal(alheio.length, 0);

  // pagamento online aprovado: não passa do valor pago
  const [{ r: on }] = await as('authenticated', U.b, () => rows(
    `select public.criar_pedido('[{"cod_red": 1, "quantidade": 1}]', 'retirada', 'cartao_online') as r`));
  await as('service_role', null, () => rows('select public.registrar_pagamento_mp($1, $2, $3, $4, $5, $6, $7)',
    [on.id, 'mp-alt', 'approved', 'accredited', on.total, 'cartao_online', 1]));
  await rejects(as('authenticated', U.equipe, () => rows('select public.admin_alterar_item($1, 1, 2, 1)', [on.id])), /total_acima_do_pago/);

  // pedido entregue ou cancelado não muda
  await db.exec(`update public.pedidos set status = 'cancelado' where id = '${ped.id}'`);
  await rejects(alt([1, null, 2, null]), /pedido_nao_editavel/);
  await db.exec(`update public.pedidos set status = 'cancelado' where id = '${on.id}'`);
});

test('LGPD: exportar e excluir conta anonimiza pedidos', async () => {
  const [{ d }] = await as('authenticated', U.a, () => rows('select public.exportar_meus_dados() as d'));
  assert.equal(d.conta.email, 'a@teste.local');
  assert.ok(d.pedidos.length >= 2 && d.enderecos.length === 1);

  // pedido pago impede a exclusão
  await rejects(as('authenticated', U.a, () => rows('select public.excluir_minha_conta()')), /pedido_em_andamento/);
  await db.exec(`update public.pedidos set status = 'entregue' where user_id = '${U.a}' and status = 'pago'`);
  await as('authenticated', U.a, () => rows('select public.excluir_minha_conta()'));

  const [u] = await rows('select count(*)::int n from auth.users where id = $1', [U.a]);
  assert.equal(u.n, 0);
  const peds = await rows(`select user_id, cliente_email, endereco, anonimizado from public.pedidos where cliente_nome is null`);
  assert.ok(peds.length >= 2);
  for (const p of peds) {
    assert.equal(p.user_id, null);
    assert.equal(p.cliente_email, null);
    assert.equal(p.anonimizado, true);
    if (p.endereco) assert.deepEqual(Object.keys(p.endereco).sort(), ['cidade', 'uf']);
  }
});

test('botão Sincronizar: só a equipe pede, sem duplicar, e o PC pega o pedido (0010)', async () => {
  await rejects(as('authenticated', U.a, () => rows('select public.pedir_sincronizacao()')), /sem_permissao/);
  await rejects(as('anon', null, () => rows('select public.pedir_sincronizacao()')), /permission denied/);

  const [{ r: p1 }] = await as('authenticated', U.equipe, () => rows('select public.pedir_sincronizacao() as r'));
  const [{ r: p2 }] = await as('authenticated', U.equipe, () => rows('select public.pedir_sincronizacao() as r'));
  assert.equal(p1.status, 'pendente');
  assert.equal(p2.id, p1.id); // apertar de novo não cria outro pedido

  // cliente não vê; equipe vê
  assert.equal((await as('authenticated', U.a, () => rows('select * from public.sync_pedidos'))).length, 0);
  assert.equal((await as('authenticated', U.equipe, () => rows('select * from public.sync_pedidos'))).length, 1);

  // só o PC (service_role) pega o pedido; a 2ª chamada não acha mais nada
  await rejects(as('authenticated', U.equipe, () => rows('select public.pegar_pedido_sync()')), /permission denied/);
  const [{ id }] = await as('service_role', null, () => rows('select public.pegar_pedido_sync() as id'));
  assert.equal(Number(id), Number(p1.id));
  const [{ id: nada }] = await as('service_role', null, () => rows('select public.pegar_pedido_sync() as id'));
  assert.equal(nada, null);

  // enquanto sincroniza, o botão devolve o mesmo pedido
  const [{ r: p3 }] = await as('authenticated', U.equipe, () => rows('select public.pedir_sincronizacao() as r'));
  assert.equal(p3.id, p1.id);
  assert.equal(p3.status, 'sincronizando');
});

test('horários do sync configuráveis e decisão do que rodar (0011)', async () => {
  const decide = async (quando) => (await as('service_role', null, () =>
    rows('select public.decidir_sync($1::timestamptz) as r', [quando])))[0].r;
  const exec = (modo, inicio, origem = 'agendado') => db.exec(
    `insert into public.sync_execucoes (modo, origem, inicio, fim, ok) values ('${modo}', '${origem}', '${inicio}', '${inicio}', true)`);
  await db.exec('delete from public.sync_execucoes; delete from public.sync_pedidos;');

  // só administrador muda; valores inválidos são recusados
  await rejects(as('authenticated', U.a, () => rows(`select public.admin_salvar_config_sync('{"estoque_intervalo_min": 30}')`)), /sem_permissao/);
  await rejects(as('authenticated', U.equipe, () => rows(`select public.admin_salvar_config_sync('{"estoque_inicio": "23:00", "estoque_fim": "08:00"}')`)), /config_sync_invalida/);
  await rejects(as('authenticated', U.equipe, () => rows(`select public.admin_salvar_config_sync('{"estoque_intervalo_min": 5}')`)), /config_sync_invalida/);
  const [{ r: cfg }] = await as('authenticated', U.equipe, () => rows(
    `select public.admin_salvar_config_sync('{"estoque_intervalo_min": 120, "estoque_inicio": "07:30", "estoque_fim": "22:00", "completo_hora": "22:30"}') as r`));
  assert.equal(cfg.estoque_intervalo_min, 120);

  // 06:00 (Brasília = 09:00 UTC): fora da janela do estoque e antes do completo
  assert.equal(await decide('2026-12-01T09:00:00Z'), null);
  // 08:00: estoque nunca rodou -> estoque
  assert.deepEqual(await decide('2026-12-01T11:00:00Z'), { modo: 'estoque', origem: 'agendado' });
  await exec('estoque', '2026-12-01T11:00:00Z');
  // 09:00: rodou há 1 h (intervalo de 2 h) -> nada; 10:00 -> estoque de novo
  assert.equal(await decide('2026-12-01T12:00:00Z'), null);
  assert.deepEqual(await decide('2026-12-01T13:00:00Z'), { modo: 'estoque', origem: 'agendado' });
  await exec('estoque', '2026-12-01T13:00:00Z');
  // 22:40: passou das 22:30 e o completo de hoje não rodou -> completo; depois de rodar, nada
  assert.deepEqual(await decide('2026-12-02T01:40:00Z'), { modo: 'completo', origem: 'agendado' });
  await exec('completo', '2026-12-02T01:40:00Z');
  assert.equal(await decide('2026-12-02T01:50:00Z'), null);
  // botão do painel tem prioridade a qualquer hora
  await as('authenticated', U.equipe, () => rows('select public.pedir_sincronizacao()'));
  assert.deepEqual(await decide('2026-12-02T04:00:00Z'), { modo: 'completo', origem: 'manual' });
  // estoque desligado
  await as('authenticated', U.equipe, () => rows(`select public.admin_salvar_config_sync('{"estoque_ativo": false}')`));
  assert.equal(await decide('2026-12-02T15:00:00Z'), null);
  // cliente não lê a configuração
  assert.equal((await as('authenticated', U.a, () => rows('select * from public.config_sync'))).length, 0);
});

test('revisão dos produtos de uma sincronização: só a equipe vê e marca (0012)', async () => {
  const [{ id }] = await rows(`insert into public.sync_execucoes (modo, origem, fim, ok, novos, alterados) values ('completo', 'agendado', now(), true, 1, 1) returning id`);
  await db.exec(`insert into public.sync_execucao_itens (execucao_id, cod_red, tipo, campos, antes, depois) values
    (${id}, 1, 'alterado', '{preco}', '{"preco": 9}', '{"preco": 8.5}'),
    (${id}, 2, 'novo', '{}', null, '{"nome": "Losartana 50mg"}')`);
  assert.equal((await as('authenticated', U.a, () => rows('select * from public.sync_execucao_itens'))).length, 0);
  assert.equal((await as('authenticated', U.equipe, () => rows('select * from public.sync_execucao_itens where execucao_id = $1', [id]))).length, 2);
  await rejects(as('authenticated', U.a, () => rows('select public.admin_revisar_sync($1, null)', [id])), /sem_permissao/);

  const [{ n }] = await as('authenticated', U.equipe, () => rows('select public.admin_revisar_sync($1, $2) as n', [id, [1]]));
  assert.equal(n, 1);
  let marcados = await rows('select cod_red from public.sync_execucao_itens where execucao_id = $1 and revisado_em is not null', [id]);
  assert.deepEqual(marcados.map((x) => Number(x.cod_red)), [1]);
  await as('authenticated', U.equipe, () => rows('select public.admin_revisar_sync($1, null)', [id])); // todos
  await as('authenticated', U.equipe, () => rows('select public.admin_revisar_sync($1, $2, false)', [id, [2]])); // desmarca
  marcados = await rows('select cod_red from public.sync_execucao_itens where execucao_id = $1 and revisado_em is not null order by 1', [id]);
  assert.deepEqual(marcados.map((x) => Number(x.cod_red)), [1]);
});
