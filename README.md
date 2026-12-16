# Farmácia São Benedito

Loja online da Farmácia São Benedito (Lauro Müller - SC).

- **Site:** https://henriquecoan-code.github.io/farmacia/
- **Tecnologia:** [Astro](https://astro.build) (site estático) + [Supabase](https://supabase.com) (Postgres em São Paulo, login, regras de acesso e funções) + busca [Pagefind](https://pagefind.app). O código fica na pasta [`site/`](site/).
- **Dados dos produtos:** vêm do sistema da farmácia (ERP em Postgres, só leitura, por VPN) e são gravados no Supabase por um script que roda no PC da farmácia.
- **Hospedagem:** GitHub Pages, publicado pelo workflow [`site.yml`](.github/workflows/site.yml).

O site antigo (HTML + Firebase) foi removido em 11/2026 e continua disponível no histórico do Git.

## O que o site faz

- **Catálogo:** uma página por produto, seções (Medicamentos, Perfumaria, Suplementos, Saúde), ofertas e busca.
- **O que é vendido:** medicamentos isentos de prescrição e de tarja vermelha comum, perfumaria, suplementos e correlatos. **Controle especial (Portaria 344) e antimicrobianos nunca entram no site**; o filtro fica na leitura do ERP.
- **Conta do cliente:** cadastro com e-mail e senha, endereços, pedidos, exportação dos dados e exclusão da conta (LGPD).
- **Carrinho e pedido:** o preço e o estoque são conferidos de novo no banco, e o total do pedido é calculado no banco (função `criar_pedido`), nunca no navegador. Pagamento na entrega ou retirada, ou pelo site com **cartão de crédito/débito (até 6x sem juros) ou Pix pelo Mercado Pago**: o formulário do Mercado Pago aparece na página do pedido, e o valor cobrado é sempre o total calculado no banco.
- **Painel da equipe (`/admin/`):** fila de pedidos, separação, mudança de situação, impressão e edição dos produtos (publicar, destaque, descrição, foto, tipo de venda) e fotos dos produtos pelo celular (`/admin/fotos/`). Os pedidos também aparecem no FarmaRotina.

## Rodar no computador

```bash
cd site
npm install
npm run build
npm run preview
```

O arquivo `site/.env` (fora do Git) leva só o endereço e a chave pública do Supabase:

```
PUBLIC_SUPABASE_URL=...
PUBLIC_SUPABASE_ANON_KEY=...
```

Sem ele, o site é gerado com produtos de exemplo de `data/products.json`. A busca só funciona depois do `npm run build`.

Testes do banco (regras de acesso, pedido e sync), num Postgres em memória:

```bash
cd site
npm run test:db
```

## Publicação

O workflow **Publicar site** roda os testes, gera o site com os produtos do Supabase e publica no GitHub Pages. Ele dispara:

- a cada push na `main` que mexa em `site/` ou `config/`;
- quando o sync do ERP avisa que o catálogo mudou;
- quando o workflow de fotos termina;
- todo dia às 03:30;
- manualmente, na aba Actions.

Se os testes falharem ou o Supabase não responder, nada é publicado e o site no ar não muda.

## Rotinas no PC da farmácia

Os comandos rodam **da raiz do projeto**, com a VPN ligada quando leem o ERP. As chaves ficam em `C:\Keys\`, nunca no repositório.

| Tarefa | Comando |
|---|---|
| Sincronizar produtos (completo) | `powershell -ExecutionPolicy Bypass -File .\site\scripts\run-sync-erp.ps1` |
| Sincronizar só o estoque | `powershell -ExecutionPolicy Bypass -File .\site\scripts\run-sync-erp.ps1 -Modo estoque` |
| Guardar a senha do ERP (uma vez) | `powershell -ExecutionPolicy Bypass -File .\site\scripts\run-sync-erp.ps1 -GuardarSenha` |
| Agendar os syncs no Windows | `powershell -ExecutionPolicy Bypass -File .\site\scripts\agendar-sync.ps1` |
| Ver a situação dos syncs agendados | `powershell -ExecutionPolicy Bypass -File .\site\scripts\agendar-sync.ps1 -Listar` |
| Aplicar mudanças no banco | `powershell -ExecutionPolicy Bypass -File .\site\scripts\run-aplicar-migrations.ps1` |
| Dar acesso ao painel da equipe | `powershell -ExecutionPolicy Bypass -File .\site\scripts\run-equipe.ps1 -Email pessoa@exemplo.com` |

**Syncs automáticos:** a tarefa **Sync automatico** (Agendador de Tarefas, pasta **Farmacia**) confere a cada 2 minutos, sem janela e enquanto o usuário estiver logado no Windows, se está na hora de sincronizar. Os horários são mudados no painel, aba **Configurações**, sem mexer no computador. O padrão é o estoque a cada 2 horas (das 07:30 às 22:00) e a sincronização completa 1x por dia (22:30). O log fica em `%LOCALAPPDATA%\FarmaciaSync\logs`.

**Sincronizar agora:** no painel, aba **Produtos**, aparece embaixo do título o horário da última sincronização e o botão **Sincronizar**. Ele pede ao computador da farmácia um sync completo, que começa em até 2 minutos (tarefa "Sync automatico"); se algo mudou, o site é republicado em seguida.

**Monitoramento:** com o arquivo `C:\Keys\healthchecks.json` (um endereço do [healthchecks.io](https://healthchecks.io) para `sync-estoque` e outro para `sync-completo`) e o secret `HEALTHCHECK_SITE` no GitHub, cada execução avisa o painel, que manda e-mail se algo falhar ou deixar de rodar.

**Fotos de produtos pelo celular:** no painel, aba **Fotos** (`/admin/fotos/`, de preferência no Chrome do Android): bipe o código de barras (ou busque pelo nome), fotografe, confira e publique. O fundo é retirado no próprio celular (no primeiro uso baixa uns 20 MB) e a foto vai direto para o produto, trocando a principal ou somando mais uma. Na loja, ela aparece na próxima publicação do site. Controlados e antimicrobianos não aparecem, porque não vão para o site.

**Fotos em lote (modo antigo, continua valendo):** envie para a pasta `fotos-entrada/` duas fotos por produto, em sequência (o produto e depois o código de barras). O workflow **Fotos de produtos** trata as imagens e as liga ao produto pelo código de barras.

## Pagamento online (Mercado Pago)

Configuração, uma vez só:

1. **Aplicação no Mercado Pago:** em [mercadopago.com.br/developers](https://www.mercadopago.com.br/developers/panel/app), *Criar aplicação* → tipo **Pagamentos on-line** → produto **Checkout Transparente / Checkout Bricks**.
2. **Credenciais de teste** (depois, as de produção):
   - **Public Key:** é pública. Vai em `site/.env` como `PUBLIC_MP_PUBLIC_KEY=...` e no GitHub em *Settings → Secrets and variables → Actions → Variables* como `MP_PUBLIC_KEY`.
   - **Access Token:** é secreto e fica só em `C:\Keys\mercadopago.json`.
3. **Webhook:** na aplicação, *Webhooks → Configurar notificações*:
   - URL `https://ytcqzpasqydnbhxmrkrc.supabase.co/functions/v1/mp-webhook`, evento **Pagamentos**;
   - copie a **assinatura secreta** para o mesmo `mercadopago.json`.
4. **Supabase:**
   - token pessoal (*Account → Access Tokens*) em `C:\Keys\supabase-access-token.txt`;
   - chave secreta do projeto (*Project Settings → API Keys*, `sb_secret_...`) em `C:\Keys\supabase-secret-key.txt`.
5. **Parcelamento sem juros:** no painel do Mercado Pago, configure até 6x sem juros (custo da farmácia). Cadastre também uma **chave Pix** na conta.
6. **Banco e funções:**
   - aplique a migration: `powershell -ExecutionPolicy Bypass -File .\site\scripts\run-aplicar-migrations.ps1`;
   - publique as funções: `powershell -ExecutionPolicy Bypass -File .\site\scripts\run-funcoes.ps1`.

`C:\Keys\mercadopago.json`:

```json
{ "access_token": "TEST-...", "webhook_secret": "..." }
```

Para testar, use os [cartões de teste do Mercado Pago](https://www.mercadopago.com.br/developers/pt/docs/checkout-bricks/additional-content/your-integrations/test/cards) (nome do titular `APRO` aprova, `OTHE` recusa). Para ir para produção, troque a Public Key e o Access Token pelos de produção e rode `run-funcoes.ps1` de novo.

## Documentação

- [docs/CODEBASE_MAP.md](docs/CODEBASE_MAP.md): arquitetura, rotas, banco, armadilhas e guia de tarefas.
- [CLAUDE.md](CLAUDE.md): regras do projeto.
