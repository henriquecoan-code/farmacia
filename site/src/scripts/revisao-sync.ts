// Janela de revisão de uma sincronização completa: lista os produtos novos, alterados e que saíram do ERP
// (tabela sync_execucao_itens, migration 0012), com o que mudou, a foto e o que falta (foto, descrição),
// e deixa marcar como revisado. Usada nas abas Produtos e Configurações do painel.
import type { SupabaseClient } from '@supabase/supabase-js';
import { brl, esc, dataHora, mensagemErro, BASE } from './sessao';
import { urlFoto } from '../lib/url';

export type Aba = 'novo' | 'dados' | 'estoque' | 'zerado';
export interface OpcoesRevisao {
  sb: SupabaseClient;
  execucaoId: number;
  aba?: Aba;
  fotosFarmacia: Record<string, string>;
  /** Abre a janela de fotos na própria página (aba Produtos). Sem ela, "Fotos" abre a aba Produtos em nova guia. */
  abrirFotos?: (cod: number) => Promise<void> | void;
  abrirDescricao?: (cod: number) => Promise<void> | void;
  /** Avisada quando a revisão muda (para atualizar contadores na página). */
  aoMudar?: () => void;
}

const ROTULO: Record<string, string> = {
  nome: 'Nome', preco: 'Preço', preco_maximo: 'Preço cheio', estoque: 'Estoque', ean: 'Código de barras',
  laboratorio: 'Marca', categoria: 'Categoria', tipo_venda: 'Tipo de venda', pendente: 'Bloqueio',
  motivos_bloqueio: 'Motivo do bloqueio', dcb: 'Princípio ativo', cod_grupo: 'Grupo', slug: 'Endereço',
};
const ABAS: { id: Aba; nome: string }[] = [
  { id: 'novo', nome: 'Novos' },
  { id: 'dados', nome: 'Preço e dados' },
  { id: 'estoque', nome: 'Só estoque' },
  { id: 'zerado', nome: 'Saíram do sistema' },
];
/** Em qual aba fica o item: alteração só de estoque vai para "Só estoque". */
export const abaDe = (i: { tipo: string; campos?: string[] }): Aba => (i.tipo === 'novo' ? 'novo' : i.tipo === 'zerado' ? 'zerado'
  : (i.campos ?? []).every((c) => c === 'estoque') ? 'estoque' : 'dados');

function valor(campo: string, v: any): string {
  if (v === null || v === undefined || v === '') return '—';
  if (campo === 'preco' || campo === 'preco_maximo') return brl(Number(v));
  if (campo === 'pendente') return v ? 'bloqueado' : 'liberado';
  if (campo === 'tipo_venda') return v === 'mip' ? 'MIP' : 'prescrição';
  if (Array.isArray(v)) return v.join(', ') || '—';
  return String(v);
}

// ---------- estado da janela (uma só por página)
let dlg: HTMLDialogElement | null = null;
let o: OpcoesRevisao | null = null;
let aba: Aba = 'novo';
let itens: any[] = [];
const prod = new Map<number, any>();

const $ = <T extends HTMLElement = HTMLElement>(s: string) => dlg!.querySelector<T>(s)!;
const msg = (t: string, ok = false) => { const m = $('[data-r-msg]'); m.hidden = !t; m.textContent = t; m.className = `rev-msg${ok ? ' rev-msg--ok' : ''}`; };

function fotoDe(p: any): string | null {
  if (p?.fotos?.length) return urlFoto(p.fotos[0]);
  const f = String(p?.ean ?? '').split(',').map((e) => e.replace(/\D/g, '').replace(/^0+/, '')).map((e) => o!.fotosFarmacia[e]).find(Boolean);
  return f ? urlFoto(f) : null;
}

function criarJanela(): HTMLDialogElement {
  const d = document.createElement('dialog');
  d.className = 'rev-dlg';
  d.setAttribute('aria-labelledby', 'rev-titulo');
  d.innerHTML = `<div class="rev-in">
    <div class="rev-cab">
      <div><h2 id="rev-titulo" data-r-titulo>Revisão da sincronização</h2><p class="rev-nota" data-r-sub></p></div>
      <button type="button" class="rev-fechar" data-r-fechar aria-label="Fechar">×</button>
    </div>
    <div class="rev-abas" role="tablist" data-r-abas></div>
    <div class="rev-barra">
      <label class="rev-check"><input type="checkbox" data-r-pendentes /> <span>Só os não revisados</span></label>
      <button type="button" class="rev-btn" data-r-todos>Marcar todos desta aba como revisados</button>
      <button type="button" class="rev-btn" data-r-atualizar>Atualizar</button>
    </div>
    <p class="rev-msg" data-r-msg hidden></p>
    <ul class="rev-lista" data-r-lista></ul>
  </div>`;
  document.body.append(d);

  d.addEventListener('click', async (ev) => {
    const alvo = ev.target as HTMLElement;
    if (alvo === d || alvo.closest('[data-r-fechar]')) { d.close(); return; }
    const a = alvo.closest<HTMLElement>('[data-r-aba]');
    if (a) { aba = a.dataset.rAba as Aba; desenhar(); return; }
    if (alvo.closest('[data-r-atualizar]')) { prod.clear(); await carregar(); return; }
    if (alvo.closest('[data-r-todos]')) {
      const cods = itens.filter((i) => abaDe(i) === aba && !i.revisado_em).map((i) => Number(i.cod_red));
      if (cods.length && await revisar(cods, true)) { msg(`${cods.length} produto(s) marcados como revisados.`, true); desenhar(); }
      return;
    }
    const f = alvo.closest<HTMLElement>('[data-r-fotos]');
    if (f) {
      const cod = Number(f.dataset.rFotos);
      if (o?.abrirFotos) await o.abrirFotos(cod);
      else window.open(`${BASE}/admin/produtos/?cod=${cod}&abrir=fotos`, '_blank', 'noopener');
      return;
    }
    const ds = alvo.closest<HTMLElement>('[data-r-desc]');
    if (ds) {
      const cod = Number(ds.dataset.rDesc);
      if (o?.abrirDescricao) await o.abrirDescricao(cod);
      else window.open(`${BASE}/admin/produtos/?cod=${cod}&abrir=descricao`, '_blank', 'noopener');
    }
  });
  d.addEventListener('change', async (ev) => {
    const el = ev.target as HTMLInputElement;
    if (el.matches('[data-r-pendentes]')) { desenhar(); return; }
    if (el.dataset.rRevisar) {
      el.disabled = true;
      if (await revisar([Number(el.dataset.rRevisar)], el.checked)) desenhar();
      else { el.checked = !el.checked; el.disabled = false; }
    }
  });
  return d;
}

async function carregar() {
  if (!o) return;
  msg('');
  $('[data-r-lista]').innerHTML = '<li class="rev-vazio">Carregando…</li>';
  const [{ data: ex }, { data, error }] = await Promise.all([
    o.sb.from('sync_execucoes').select('*').eq('id', o.execucaoId).maybeSingle(),
    o.sb.from('sync_execucao_itens').select('*').eq('execucao_id', o.execucaoId).limit(10000),
  ]);
  if (error) { $('[data-r-lista]').innerHTML = `<li class="rev-vazio">${esc(mensagemErro(error))} (a migration 0012 foi aplicada?)</li>`; return; }
  itens = data ?? [];
  $('[data-r-titulo]').textContent = ex ? `Sincronização de ${dataHora(ex.inicio)}` : 'Revisão da sincronização';
  // dados atuais dos produtos (foto, descrição, situação na loja)
  const cods = [...new Set(itens.map((i) => Number(i.cod_red)))].filter((c) => !prod.has(c));
  for (let k = 0; k < cods.length; k += 200) {
    const { data: ps } = await o.sb.from('produtos')
      .select('cod_red, nome, laboratorio, ean, fotos, descricao, preco, estoque, publicado, pendente, liberado_manual, motivos_bloqueio, tipo_venda, tipo_venda_manual')
      .in('cod_red', cods.slice(k, k + 200));
    for (const p of ps ?? []) prod.set(Number(p.cod_red), p);
  }
  desenhar();
}

function desenhar() {
  const daAba = (a: Aba) => itens.filter((i) => abaDe(i) === a);
  const paraRevisar = itens.filter((i) => i.tipo !== 'zerado');
  $('[data-r-sub]').textContent = itens.length
    ? `${paraRevisar.filter((i) => i.revisado_em).length} de ${paraRevisar.length} revisados. Confira os dados, adicione fotos e descrição aos novos e marque como revisado.`
    : 'Esta sincronização não tem a lista de produtos (só as feitas depois desta atualização do painel guardam a lista).';
  $('[data-r-abas]').innerHTML = ABAS.map((a) => {
    const lista = daAba(a.id);
    const pend = a.id === 'zerado' ? 0 : lista.filter((i) => !i.revisado_em).length;
    return `<button type="button" role="tab" class="rev-aba${a.id === aba ? ' rev-aba--sel' : ''}" aria-selected="${a.id === aba}" data-r-aba="${a.id}">
      ${a.nome} <b>${lista.length}</b>${pend ? `<span class="rev-pend" title="não revisados">${pend}</span>` : ''}</button>`;
  }).join('');
  let lista = daAba(aba);
  if ($<HTMLInputElement>('[data-r-pendentes]').checked) lista = lista.filter((i) => !i.revisado_em);
  const nome = (i: any) => String(prod.get(Number(i.cod_red))?.nome ?? i.depois?.nome ?? '');
  lista.sort((a, b) => Number(!!a.revisado_em) - Number(!!b.revisado_em) || nome(a).localeCompare(nome(b), 'pt-BR'));
  $<HTMLButtonElement>('[data-r-todos]').hidden = aba === 'zerado' || !lista.some((i) => !i.revisado_em);
  const MAX = 300;
  $('[data-r-lista]').innerHTML = lista.length
    ? lista.slice(0, MAX).map(linha).join('') + (lista.length > MAX ? `<li class="rev-vazio">Mostrando ${MAX} de ${lista.length}. Marque "Só os não revisados" para ir avançando.</li>` : '')
    : '<li class="rev-vazio">Nada aqui.</li>';
}

function linha(i: any) {
  const cod = Number(i.cod_red);
  const p = prod.get(cod) ?? {};
  const foto = fotoDe(p);
  const nome = p.nome ?? i.depois?.nome ?? `Produto ${cod}`;
  const mudancas = i.tipo === 'novo'
    ? `<span>Novo · ${esc(valor('preco', p.preco ?? i.depois?.preco))} · estoque ${esc(valor('estoque', p.estoque ?? i.depois?.estoque))}</span>`
    : (i.campos ?? []).map((c: string) => `<span>${esc(ROTULO[c] ?? c)}: ${esc(valor(c, i.antes?.[c]))} → <b>${esc(valor(c, i.depois?.[c]))}</b></span>`).join('');
  const tipo = p.tipo_venda_manual ?? p.tipo_venda;
  const chips = [
    !foto && '<span class="rev-chip rev-chip--alerta">sem foto</span>',
    i.tipo === 'novo' && !p.descricao && '<span class="rev-chip">sem descrição</span>',
    p.publicado === false && '<span class="rev-chip">oculto na loja</span>',
    p.pendente && !p.liberado_manual && `<span class="rev-chip rev-chip--alerta" title="${esc((p.motivos_bloqueio ?? []).join(', '))}">bloqueado</span>`,
    tipo === 'prescricao' && '<span class="rev-chip">prescrição</span>',
  ].filter(Boolean).join('');
  return `<li class="rev-item${i.revisado_em ? ' rev-item--ok' : ''}">
    ${i.tipo === 'zerado' ? '<span class="rev-sel"></span>'
      : `<label class="rev-sel" title="Revisado"><input type="checkbox" data-r-revisar="${cod}" ${i.revisado_em ? 'checked' : ''} aria-label="Revisado: ${esc(nome)}" /></label>`}
    ${foto ? `<img class="rev-foto" src="${esc(foto)}" alt="" width="52" height="52" loading="lazy" />` : '<span class="rev-foto rev-foto--vazia" aria-hidden="true">sem foto</span>'}
    <div class="rev-txt">
      <strong>${esc(nome)}</strong>
      <small>cód. ${cod}${p.laboratorio ? ` · ${esc(p.laboratorio)}` : ''}</small>
      <div class="rev-mud">${mudancas}</div>
      ${chips ? `<div class="rev-chips">${chips}</div>` : ''}
    </div>
    <div class="rev-acoes">
      <button type="button" class="rev-btn" data-r-fotos="${cod}">Fotos</button>
      ${i.tipo === 'novo' ? `<button type="button" class="rev-btn" data-r-desc="${cod}">Descrição</button>` : ''}
    </div>
  </li>`;
}

async function revisar(cods: number[] | null, sim: boolean): Promise<boolean> {
  if (!o) return false;
  const { error } = await o.sb.rpc('admin_revisar_sync', { p_execucao_id: o.execucaoId, p_cod_reds: cods, p_revisado: sim });
  if (error) { msg(mensagemErro(error)); return false; }
  const agora = new Date().toISOString();
  for (const i of itens) if (!cods || cods.includes(Number(i.cod_red))) i.revisado_em = sim ? (i.revisado_em ?? agora) : null;
  o.aoMudar?.();
  return true;
}

/** Abre a janela de revisão de uma sincronização. */
export async function abrirRevisao(opcoes: OpcoesRevisao) {
  dlg ??= criarJanela();
  if (o?.execucaoId !== opcoes.execucaoId) prod.clear();
  o = opcoes;
  aba = opcoes.aba ?? 'novo';
  $<HTMLInputElement>('[data-r-pendentes]').checked = false;
  if (!dlg.open) dlg.showModal();
  await carregar();
}

/** Recarrega a janela aberta (ex.: depois de salvar fotos de um produto). */
export async function atualizarRevisao() {
  if (dlg?.open) { prod.clear(); await carregar(); }
}

/** Botões "13 novos · 19 alterados" de uma execução, que abrem a revisão na aba certa. */
export function linksResultado(e: any): string {
  const partes: string[] = [];
  const b = (n: number, txt: string, a: Aba) => `<button type="button" class="rev-link" data-revisao="${e.id}" data-revisao-aba="${a}">${n} ${txt}</button>`;
  if (e.novos) partes.push(b(e.novos, e.novos === 1 ? 'novo' : 'novos', 'novo'));
  if (e.alterados) partes.push(b(e.alterados, e.alterados === 1 ? 'alterado' : 'alterados', 'dados'));
  if (e.zerados) partes.push(`${e.zerados} sem estoque`);
  return partes.join(', ') || 'nada mudou';
}
