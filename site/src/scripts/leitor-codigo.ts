// Câmera do celular e leitura do código de barras (mesmo mecanismo da contagem de estoque do FarmaRotina).
// Usa o BarcodeDetector do Chrome no Android; onde ele não existe ou não lê EAN, entra o zxing-wasm.
import zxingUrl from 'zxing-wasm/reader/zxing_reader.wasm?url';

/** EAN/GTIN sem zeros à esquerda (GTIN-14 "0789..." = EAN-13 "789..."). */
export const normalizarEan = (s: unknown) => String(s ?? '').replace(/\D/g, '').replace(/^0+/, '');

type Lido = { codigo: string; x: number; y: number }; // centro do código, em pixels do vídeo
export type Leitor = (video: HTMLVideoElement) => Promise<Lido[]>;

async function leitorDoCelular(): Promise<Leitor | null> {
  try {
    const BD = (window as any).BarcodeDetector;
    const formatos: string[] = await BD.getSupportedFormats();
    if (!formatos.includes('ean_13')) return null;
    const d = new BD({ formats: ['ean_13', 'ean_8', 'upc_a', 'upc_e'].filter((f) => formatos.includes(f)) });
    return async (video) => (await d.detect(video)).map((c: any) => ({
      codigo: normalizarEan(c.rawValue), x: c.boundingBox.x + c.boundingBox.width / 2, y: c.boundingBox.y + c.boundingBox.height / 2,
    }));
  } catch { return null; }
}

async function leitorReserva(): Promise<Leitor> {
  const { readBarcodes, prepareZXingModule } = await import('zxing-wasm/reader');
  await prepareZXingModule({ overrides: { locateFile: (f: string, prefixo: string) => (f.endsWith('.wasm') ? zxingUrl : prefixo + f) }, fireImmediately: true });
  const c = document.createElement('canvas');
  const ctx = c.getContext('2d', { willReadFrequently: true })!;
  return async (video) => {
    const escala = Math.min(1, 1280 / Math.max(video.videoWidth, video.videoHeight));
    c.width = Math.round(video.videoWidth * escala);
    c.height = Math.round(video.videoHeight * escala);
    ctx.drawImage(video, 0, 0, c.width, c.height);
    const lidos = await readBarcodes(ctx.getImageData(0, 0, c.width, c.height), { formats: ['EAN13', 'EAN8', 'UPCA', 'UPCE'], maxNumberOfSymbols: 4 });
    return lidos.filter((r) => r.isValid).map((r) => {
      const p = [r.position.topLeft, r.position.topRight, r.position.bottomLeft, r.position.bottomRight];
      return { codigo: normalizarEan(r.text), x: p.reduce((s, q) => s + q.x, 0) / 4 / escala, y: p.reduce((s, q) => s + q.y, 0) / 4 / escala };
    });
  };
}

/** Lê os quadros do vídeo e chama aoLer com o código mais perto do centro. Devolve a função que para. */
export function lerCodigos(video: HTMLVideoElement, ativo: () => boolean, aoLer: (codigo: string) => void, aoFalhar: (e: unknown) => void): () => void {
  let vivo = true;
  (async () => {
    let reserva = false;
    let falhas = 0;
    let leitor = await leitorDoCelular();
    if (!leitor) { leitor = await leitorReserva(); reserva = true; }
    while (vivo) {
      if (ativo() && !document.hidden && video.readyState >= 2) {
        try {
          const meioX = video.videoWidth / 2, meioY = video.videoHeight / 2, lado = Math.min(video.videoWidth, video.videoHeight);
          // a tela mostra só o quadrado do meio do vídeo: código fora dele não vale
          const visiveis = (await leitor(video)).filter((l) => l.codigo && Math.abs(l.x - meioX) < lado / 2 && Math.abs(l.y - meioY) < lado / 2);
          visiveis.sort((a, b) => Math.hypot(a.x - meioX, a.y - meioY) - Math.hypot(b.x - meioX, b.y - meioY));
          falhas = 0;
          if (visiveis.length && vivo && ativo()) aoLer(visiveis[0].codigo);
        } catch (e) {
          if (++falhas >= 10) {
            if (reserva) throw e;
            leitor = await leitorReserva();
            reserva = true;
            falhas = 0;
          }
        }
      }
      await new Promise((r) => setTimeout(r, 120));
    }
  })().catch((e) => { if (vivo) aoFalhar(e); });
  return () => { vivo = false; };
}

/** Abre a câmera de trás na maior qualidade que o aparelho aceitar. */
export async function abrirCamera(): Promise<MediaStream> {
  if (!navigator.mediaDevices?.getUserMedia) throw Object.assign(new Error(''), { name: 'SemCamera' });
  const tentativas: (MediaTrackConstraints | boolean)[] = [
    { facingMode: 'environment', width: { ideal: 1920 }, height: { ideal: 1080 } }, { facingMode: 'environment' }, true];
  for (const [i, v] of tentativas.entries()) {
    try { return await navigator.mediaDevices.getUserMedia({ video: v, audio: false }); } catch (e: any) {
      if (['NotAllowedError', 'SecurityError', 'NotFoundError'].includes(e.name) || i === tentativas.length - 1) throw e;
    }
  }
  throw new Error('sem câmera');
}

/** Motivo da falha da câmera, em português. */
export const erroCamera = (e: any): string => ({
  NotAllowedError: 'A câmera está bloqueada para este site. Toque no cadeado ao lado do endereço → Permissões → Câmera → Permitir, e tente de novo.',
  NotFoundError: 'Não achei nenhuma câmera neste aparelho.',
  NotReadableError: 'A câmera está sendo usada por outro aplicativo. Feche-o e tente de novo.',
  SemCamera: 'Este navegador não dá acesso à câmera. Abra no Chrome.',
} as Record<string, string>)[e?.name] ?? `Não consegui abrir a câmera (${e?.name ?? 'erro'}: ${e?.message ?? ''}).`;
