// Pagamento online na página do pedido: formulário do Mercado Pago (Payment Brick) com cartão de
// crédito/débito e Pix. O número do cartão é digitado no componente do Mercado Pago e vira um token;
// a cobrança é feita pela Edge Function mp-pagar, com o valor lido do banco.
import { cliente } from './sessao';

const CHAVE_PUBLICA = import.meta.env.PUBLIC_MP_PUBLIC_KEY as string | undefined;
const URL_FUNCAO = `${import.meta.env.PUBLIC_SUPABASE_URL}/functions/v1/mp-pagar`;
const SDK = 'https://sdk.mercadopago.com/js/v2';

export const pagamentoOnlineAtivo = () => !!CHAVE_PUBLICA;

export interface ResultadoPagamento {
  id: string;
  status: string | null;
  detalhe: string | null;
  metodo: 'pix' | 'cartao_online';
  parcelas: number;
  pix: { copia_e_cola: string; qr_base64: string | null; expira_em: string | null } | null;
}

/** Motivo de recusa do cartão em português (status_detail do Mercado Pago). */
export function motivoRecusa(detalhe: string | null): string {
  const m: Record<string, string> = {
    cc_rejected_insufficient_amount: 'O cartão não tem limite suficiente.',
    cc_rejected_bad_filled_security_code: 'O código de segurança (CVV) está incorreto.',
    cc_rejected_bad_filled_date: 'A data de validade está incorreta.',
    cc_rejected_bad_filled_card_number: 'O número do cartão está incorreto.',
    cc_rejected_bad_filled_other: 'Confira os dados do cartão.',
    cc_rejected_call_for_authorize: 'O banco pediu autorização: ligue para o banco e tente de novo.',
    cc_rejected_card_disabled: 'O cartão está bloqueado ou inativo. Fale com o banco.',
    cc_rejected_duplicated_payment: 'Já existe um pagamento igual a este. Confira seus pedidos.',
    cc_rejected_high_risk: 'O pagamento foi recusado por segurança. Tente outro cartão ou o Pix.',
    cc_rejected_max_attempts: 'Limite de tentativas atingido. Use outro cartão ou o Pix.',
    cc_rejected_blacklist: 'O pagamento não pôde ser processado. Tente outro cartão ou o Pix.',
  };
  return m[detalhe ?? ''] ?? 'O pagamento não foi aprovado. Confira os dados ou tente outro cartão ou o Pix.';
}

let sdk: Promise<any> | null = null;
function carregarSdk(): Promise<any> {
  sdk ??= new Promise((ok, erro) => {
    if ((window as any).MercadoPago) return ok((window as any).MercadoPago);
    const s = Object.assign(document.createElement('script'), { src: SDK, async: true });
    s.onload = () => ok((window as any).MercadoPago);
    s.onerror = () => { sdk = null; erro(new Error('Não foi possível carregar o Mercado Pago. Confira a internet e recarregue a página.')); };
    document.head.append(s);
  });
  return sdk;
}

/** Chama a Edge Function mp-pagar com a sessão do cliente. */
async function cobrar(pedidoId: string, chave: string, dados: unknown): Promise<ResultadoPagamento> {
  const sb = cliente();
  const { data } = await sb.auth.getSession();
  const token = data.session?.access_token;
  if (!token) throw new Error('login_necessario');
  const r = await fetch(URL_FUNCAO, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${token}`,
      apikey: import.meta.env.PUBLIC_SUPABASE_ANON_KEY,
    },
    body: JSON.stringify({ pedido_id: pedidoId, chave, dados }),
  });
  const corpo = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(corpo?.erro || `erro_${r.status}`);
  return corpo.pagamento as ResultadoPagamento;
}

interface Opcoes {
  container: HTMLElement;      // onde o formulário aparece (precisa ter id)
  pedidoId: string;
  total: number;
  email: string | null;
  maxParcelas: number;
  aoResultado: (r: ResultadoPagamento) => void;
  aoErro: (e: Error) => void;
}

let controle: any = null;

/** Monta (ou remonta) o formulário de pagamento do Mercado Pago. */
export async function montarFormulario(o: Opcoes) {
  if (!CHAVE_PUBLICA) throw new Error('pagamento_nao_configurado');
  const MercadoPago = await carregarSdk();
  const mp = new MercadoPago(CHAVE_PUBLICA, { locale: 'pt-BR' });
  try { await controle?.unmount?.(); } catch { /* já desmontado */ }
  o.container.innerHTML = '';
  controle = await mp.bricks().create('payment', o.container.id, {
    initialization: { amount: o.total, ...(o.email ? { payer: { email: o.email } } : {}) },
    customization: {
      paymentMethods: { creditCard: 'all', debitCard: 'all', bankTransfer: ['pix'], maxInstallments: o.maxParcelas },
      visual: { style: { theme: 'default' } },
    },
    callbacks: {
      onReady: () => {},
      onError: (e: any) => console.warn('Mercado Pago', e),
      onSubmit: ({ formData }: any) => {
        // Uma chave por envio: se a rede falhar e o formulário reenviar, o Mercado Pago não cobra duas vezes
        const chave = crypto.randomUUID();
        return cobrar(o.pedidoId, chave, formData)
          .then((r) => o.aoResultado(r))
          .catch((e) => { o.aoErro(e); throw e; });
      },
    },
  });
}

export async function desmontarFormulario() {
  try { await controle?.unmount?.(); } catch { /* já desmontado */ }
  controle = null;
}
