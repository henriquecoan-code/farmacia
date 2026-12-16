// Tira o fundo da foto do produto no próprio navegador e monta a foto padrão da loja:
// 800×800, fundo branco, produto centralizado ocupando 82% (as mesmas medidas de scripts/fotos-produtos.mjs).
//
// IA: U²-Net-P (public/ia/u2netp.onnx, 4,6 MB, licença Apache 2.0) rodando no onnxruntime-web (MIT).
// A IA do script (@imgly/background-removal-node) é AGPL e não pode vir para o navegador.
// Nada sai do aparelho nesta etapa. O modelo e o motor são baixados uma vez e ficam no cache do navegador.
import type { InferenceSession, Tensor } from 'onnxruntime-web';
import wasmUrl from 'onnxruntime-web/ort-wasm-simd-threaded.wasm?url';
import { u } from '../lib/url';

export const LADO = 800;
const OCUPACAO = 0.82;
const T = 320; // a IA trabalha em 320×320
const MEDIA = [0.485, 0.456, 0.406];
const DESVIO = [0.229, 0.224, 0.225];

type Ort = typeof import('onnxruntime-web/wasm');
type Caixa = { x: number; y: number; w: number; h: number };

let carga: Promise<{ ort: Ort; ia: InferenceSession }> | null = null;

/** Baixa o motor e o modelo. Chamar cedo deixa a primeira foto mais rápida. */
export function prepararIa() {
  carga ??= (async () => {
    const ort = await import('onnxruntime-web/wasm');
    ort.env.wasm.wasmPaths = { wasm: wasmUrl };
    ort.env.wasm.numThreads = 1; // mais de 1 exige cabeçalhos que o GitHub Pages não manda
    const ia = await ort.InferenceSession.create(u('/ia/u2netp.onnx'), { executionProviders: ['wasm'] });
    return { ort, ia };
  })().catch((e) => { carga = null; throw e; });
  return carga;
}

export const novaTela = (w: number, h: number) => Object.assign(document.createElement('canvas'), { width: Math.round(w), height: Math.round(h) });

/** Máscara T×T (0 a 1) do produto dentro de uma área da foto. */
async function mascara(foto: HTMLCanvasElement, a: Caixa): Promise<Float32Array> {
  const { ort, ia } = await prepararIa();
  const c = novaTela(T, T);
  const ctx = c.getContext('2d', { willReadFrequently: true })!;
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(foto, a.x, a.y, a.w, a.h, 0, 0, T, T);
  const px = ctx.getImageData(0, 0, T, T).data;
  const entrada = new Float32Array(3 * T * T);
  for (let i = 0; i < T * T; i++) {
    for (let k = 0; k < 3; k++) entrada[k * T * T + i] = (px[i * 4 + k] / 255 - MEDIA[k]) / DESVIO[k];
  }
  const saida = await ia.run({ [ia.inputNames[0]]: new ort.Tensor('float32', entrada, [1, 3, T, T]) as Tensor });
  const m = saida[ia.outputNames[0]].data as Float32Array;
  let min = Infinity, max = -Infinity;
  for (const v of m) { if (v < min) min = v; if (v > max) max = v; }
  return m.map((v) => (v - min) / (max - min || 1));
}

/** Fica só com o maior pedaço (e os que tiverem pelo menos 8% dele): tira sobras soltas do fundo. */
export function limparSobras(m: Float32Array, lado = T, corte = 0.5): Float32Array {
  const grupo = new Int32Array(lado * lado);
  const tamanhos = [0];
  const pilha: number[] = [];
  for (let i = 0; i < m.length; i++) {
    if (grupo[i] || m[i] < corte) continue;
    const g = tamanhos.length;
    let n = 0;
    pilha.push(i);
    grupo[i] = g;
    while (pilha.length) {
      const p = pilha.pop()!;
      n++;
      const x = p % lado;
      for (const v of [p - lado, p + lado, x ? p - 1 : -1, x < lado - 1 ? p + 1 : -1]) {
        if (v >= 0 && v < m.length && !grupo[v] && m[v] >= corte) { grupo[v] = g; pilha.push(v); }
      }
    }
    tamanhos.push(n);
  }
  const maior = Math.max(...tamanhos);
  const fica = tamanhos.map((n, g) => g > 0 && n >= maior * 0.08);
  // Borda suave (abaixo do corte) só vale perto de um pedaço que ficou
  return m.map((v, i) => {
    if (grupo[i]) return fica[grupo[i]] ? v : 0;
    const x = i % lado, y = (i - x) / lado;
    for (let dy = -2; dy <= 2; dy++) {
      for (let dx = -2; dx <= 2; dx++) {
        const nx = x + dx, ny = y + dy;
        if (nx >= 0 && ny >= 0 && nx < lado && ny < lado && fica[grupo[ny * lado + nx]]) return v;
      }
    }
    return 0;
  });
}

/** Retângulo do produto na máscara, em pixels da máscara; null se a IA não achou nada. */
export function limites(m: Float32Array, lado = T, corte = 0.5): Caixa | null {
  let x0 = lado, y0 = lado, x1 = -1, y1 = -1;
  for (let i = 0; i < m.length; i++) {
    if (m[i] < corte) continue;
    const x = i % lado, y = (i - x) / lado;
    if (x < x0) x0 = x; if (x > x1) x1 = x;
    if (y < y0) y0 = y; if (y > y1) y1 = y;
  }
  return x1 < 0 ? null : { x: x0, y: y0, w: x1 - x0 + 1, h: y1 - y0 + 1 };
}

const naFoto = (c: Caixa, a: Caixa): Caixa => ({ x: a.x + (c.x * a.w) / T, y: a.y + (c.y * a.h) / T, w: (c.w * a.w) / T, h: (c.h * a.h) / T });

/** Aplica a máscara na área da foto, com o contorno um pouco mais firme que o da IA. */
function recortar(foto: HTMLCanvasElement, a: Caixa, m: Float32Array): HTMLCanvasElement {
  const molde = novaTela(T, T);
  const mctx = molde.getContext('2d')!;
  const img = mctx.createImageData(T, T);
  for (let i = 0; i < m.length; i++) {
    const v = Math.min(1, Math.max(0, (m[i] - 0.3) / 0.4));
    img.data[i * 4 + 3] = Math.round(v * v * (3 - 2 * v) * 255);
  }
  mctx.putImageData(img, 0, 0);
  const c = novaTela(a.w, a.h);
  const ctx = c.getContext('2d')!;
  ctx.drawImage(foto, a.x, a.y, a.w, a.h, 0, 0, c.width, c.height);
  ctx.globalCompositeOperation = 'destination-in';
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(molde, 0, 0, c.width, c.height);
  return c;
}

/** Centraliza um pedaço da imagem no quadrado branco da loja. */
function montar(origem: HTMLCanvasElement, r: Caixa, ocupacao: number): HTMLCanvasElement {
  const c = novaTela(LADO, LADO);
  const ctx = c.getContext('2d')!;
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, LADO, LADO);
  const escala = (LADO * ocupacao) / Math.max(r.w, r.h);
  const w = r.w * escala, h = r.h * escala;
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(origem, r.x, r.y, r.w, r.h, (LADO - w) / 2, (LADO - h) / 2, w, h);
  return c;
}

/** Foto da loja sem mexer no fundo (quando a IA não acerta). */
export const comFundo = (foto: HTMLCanvasElement) => montar(foto, { x: 0, y: 0, w: foto.width, h: foto.height }, 1);

/** Foto da loja com o fundo branco. cortado = o produto encosta na borda da foto. Lança erro se a IA não encontrar o produto. */
export async function tirarFundo(foto: HTMLCanvasElement): Promise<{ foto: HTMLCanvasElement; cortado: boolean }> {
  const tudo: Caixa = { x: 0, y: 0, w: foto.width, h: foto.height };
  let area = tudo;
  let m = limparSobras(await mascara(foto, tudo));
  let achou = limites(m);
  if (!achou) throw new Error('A IA não encontrou o produto na foto. Aproxime e deixe só ele no quadro.');

  const cortado = achou.x <= 1 || achou.y <= 1 || achou.x + achou.w >= T - 1 || achou.y + achou.h >= T - 1;

  // 2ª passada só na região do produto: o contorno sai mais fino. Vale se concordar com a 1ª (a IA às vezes
  // se perde quando o produto ocupa o quadro inteiro).
  const r = naFoto(achou, tudo);
  const folga = Math.max(r.w, r.h) * 0.12;
  const perto: Caixa = { x: Math.max(0, r.x - folga), y: Math.max(0, r.y - folga), w: 0, h: 0 };
  perto.w = Math.min(foto.width, r.x + r.w + folga) - perto.x;
  perto.h = Math.min(foto.height, r.y + r.h + folga) - perto.y;
  if (perto.w * perto.h < tudo.w * tudo.h * 0.8) {
    const m2 = limparSobras(await mascara(foto, perto));
    if (concordam(m, tudo, m2, perto)) { m = m2; area = perto; achou = limites(m2)!; }
  }
  const c = recortar(foto, area, m);
  const p = { x: (achou.x * c.width) / T, y: (achou.y * c.height) / T, w: (achou.w * c.width) / T, h: (achou.h * c.height) / T };
  return { foto: montar(c, p, OCUPACAO), cortado };
}

/** As duas máscaras marcam quase a mesma coisa? (interseção ÷ união de pelo menos 88%) */
function concordam(m1: Float32Array, a1: Caixa, m2: Float32Array, a2: Caixa): boolean {
  let e = 0, ou = 0;
  for (let y = 0; y < T; y += 2) {
    for (let x = 0; x < T; x += 2) {
      const fx = a2.x + ((x + 0.5) * a2.w) / T, fy = a2.y + ((y + 0.5) * a2.h) / T;
      const x1 = Math.min(T - 1, Math.floor(((fx - a1.x) * T) / a1.w)), y1 = Math.min(T - 1, Math.floor(((fy - a1.y) * T) / a1.h));
      const a = m1[y1 * T + x1] >= 0.5, b = m2[y * T + x] >= 0.5;
      if (a && b) e++;
      if (a || b) ou++;
    }
  }
  return ou > 0 && e / ou >= 0.88;
}

/** Gira a foto pronta 90° para a direita. */
export function girar(foto: HTMLCanvasElement): HTMLCanvasElement {
  const c = novaTela(foto.height, foto.width);
  const ctx = c.getContext('2d')!;
  ctx.translate(c.width, 0);
  ctx.rotate(Math.PI / 2);
  ctx.drawImage(foto, 0, 0);
  return c;
}

export const paraWebp = (c: HTMLCanvasElement) => new Promise<Blob>((ok, erro) =>
  c.toBlob((b) => (b ? ok(b) : erro(new Error('Não consegui converter a imagem.'))), 'image/webp', 0.82));
