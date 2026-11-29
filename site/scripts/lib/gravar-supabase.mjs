// Grava os produtos vindos do ERP no Postgres do Supabase, mexendo só no que mudou.
// `db` é qualquer cliente com query(sql, params) -> { rows } (pg.Client ou PGlite nos testes).
// Campos editoriais (publicado, liberado_manual, descricao, destaque, fotos, tipo_venda_manual) nunca são tocados.

const COLS_ERP = ['slug', 'nome', 'dcb', 'laboratorio', 'ean', 'categoria', 'cod_grupo',
  'preco_maximo', 'preco', 'estoque', 'tipo_venda', 'pendente', 'motivos_bloqueio'];

const RECORDSET = `cod_red bigint, slug text, nome text, dcb text, laboratorio text, ean text, categoria text,
  cod_grupo integer, preco_maximo numeric, preco numeric, estoque integer, tipo_venda text,
  pendente boolean, motivos_bloqueio text[]`;

// Colunas do ERP como jsonb (para registrar o que mudou em cada produto)
const jsonCols = (alias) => `jsonb_build_object(${COLS_ERP.map((c) => `'${c}', ${alias}.${c}`).join(', ')})`;
const igual = (a, b) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

/** Só as chaves que mudaram entre dois objetos: { campos, antes, depois }. */
export function diferencas(velho, novo) {
  const campos = Object.keys(novo ?? {}).filter((k) => !igual(velho?.[k], novo[k]));
  return {
    campos,
    antes: Object.fromEntries(campos.map((k) => [k, velho?.[k] ?? null])),
    depois: Object.fromEntries(campos.map((k) => [k, novo[k]])),
  };
}

/**
 * Sync completo: insere novos, atualiza alterados e (opcional) zera o estoque de quem saiu do ERP.
 * `itens` lista cada produto mexido (tipo novo/alterado/zerado, com o que mudou), para a revisão no painel.
 * @returns {{novos:number, alterados:number, zerados:number, visibilidadeMudou:number,
 *            itens: {cod_red:number, tipo:string, campos:string[], antes:object|null, depois:object}[]}}
 */
export async function aplicarCompleto(db, produtos, { zerarAusentes = true } = {}) {
  const json = JSON.stringify(produtos);
  // "visível" aqui = tem estoque e não está pendente (ignora edição manual, que não muda no sync)
  const sql = `
    with entrada as (
      select * from jsonb_to_recordset($1::jsonb) as x(${RECORDSET})
    ),
    antes as (
      select p.cod_red, (p.estoque > 0 and not p.pendente) as vis, ${jsonCols('p')} as velho
      from public.produtos p join entrada e using (cod_red)
    ),
    up as (
      insert into public.produtos as p (cod_red, ${COLS_ERP.join(', ')}, erp_atualizado_em)
      select cod_red, ${COLS_ERP.join(', ')}, now() from entrada
      on conflict (cod_red) do update set
        ${COLS_ERP.map((c) => `${c} = excluded.${c}`).join(',\n        ')},
        erp_atualizado_em = now()
      where (${COLS_ERP.map((c) => `p.${c}`).join(', ')})
        is distinct from (${COLS_ERP.map((c) => `excluded.${c}`).join(', ')})
      returning p.cod_red, (xmax = 0) as novo, (p.estoque > 0 and not p.pendente) as vis, ${jsonCols('p')} as atual
    )
    select up.cod_red, up.novo, up.atual, antes.velho,
           (up.novo and up.vis or (not up.novo and antes.vis is distinct from up.vis)) as vis_mudou
    from up left join antes using (cod_red)`;
  const linhas = (await db.query(sql, [json])).rows;

  const itens = linhas.map((l) => (l.novo
    ? { cod_red: Number(l.cod_red), tipo: 'novo', campos: [], antes: null, depois: l.atual }
    : { cod_red: Number(l.cod_red), tipo: 'alterado', ...diferencas(l.velho, l.atual) }));

  let zeradosVisiveis = 0;
  if (zerarAusentes) {
    const ids = produtos.map((p) => p.cod_red);
    const z = (await db.query(`
      with alvo as (select cod_red, estoque from public.produtos where estoque <> 0 and not (cod_red = any($1::bigint[])))
      update public.produtos p set estoque = 0, erp_atualizado_em = now()
      from alvo a where p.cod_red = a.cod_red
      returning p.cod_red, a.estoque as antigo, (not p.pendente) as era_vis`, [ids])).rows;
    zeradosVisiveis = z.filter((x) => x.era_vis).length;
    for (const x of z) {
      itens.push({ cod_red: Number(x.cod_red), tipo: 'zerado', campos: ['estoque'], antes: { estoque: x.antigo }, depois: { estoque: 0 } });
    }
  }
  return {
    novos: itens.filter((i) => i.tipo === 'novo').length,
    alterados: itens.filter((i) => i.tipo === 'alterado').length,
    zerados: itens.filter((i) => i.tipo === 'zerado').length,
    visibilidadeMudou: linhas.filter((l) => l.vis_mudou).length + zeradosVisiveis,
    itens,
  };
}

/**
 * Sync de estoque: só a coluna estoque dos produtos que já existem.
 * @param itens [{cod_red, estoque}]
 */
export async function aplicarEstoque(db, itens, { zerarAusentes = true } = {}) {
  const json = JSON.stringify(itens.map((i) => ({ cod_red: i.cod_red, estoque: Math.max(0, Math.trunc(Number(i.estoque) || 0)) })));
  const rows = (await db.query(`
    with entrada as (select * from jsonb_to_recordset($1::jsonb) as x(cod_red bigint, estoque integer)),
    alvo as (
      select p.cod_red, p.estoque as antigo, e.estoque as novo, p.pendente
      from public.produtos p join entrada e using (cod_red)
      where p.estoque is distinct from e.estoque
    )
    update public.produtos p set estoque = a.novo, erp_atualizado_em = now()
    from alvo a where p.cod_red = a.cod_red
    returning ((a.antigo > 0) <> (a.novo > 0) and not a.pendente) as vis_mudou`, [json])).rows;

  let zerados = 0;
  let zeradosVisiveis = 0;
  if (zerarAusentes) {
    const z = (await db.query(`
      update public.produtos p set estoque = 0, erp_atualizado_em = now()
      where p.estoque <> 0 and not (p.cod_red = any($1::bigint[]))
      returning (not p.pendente) as era_vis`, [itens.map((i) => i.cod_red)])).rows;
    zerados = z.length;
    zeradosVisiveis = z.filter((x) => x.era_vis).length;
  }
  return {
    alterados: rows.length,
    zerados,
    visibilidadeMudou: rows.filter((r) => r.vis_mudou).length + zeradosVisiveis,
  };
}
