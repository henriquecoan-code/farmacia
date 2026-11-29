# Publica as Edge Functions do pagamento (Mercado Pago) no Supabase e grava os segredos delas.
# Uso (na raiz do projeto):
#   powershell -ExecutionPolicy Bypass -File .\site\scripts\run-funcoes.ps1            # segredos + funções
#   powershell -ExecutionPolicy Bypass -File .\site\scripts\run-funcoes.ps1 -SoFuncoes # só republica o código
#
# Arquivos em C:\Keys (nunca no repositório):
#   supabase-access-token.txt  token pessoal do Supabase (Account > Access Tokens), para a CLI publicar
#   supabase-secret-key.txt    chave secreta do projeto (sb_secret_..., Project Settings > API Keys)
#   mercadopago.json           { "access_token": "TEST-... ou APP_USR-...", "webhook_secret": "..." }
# A chave pública do Supabase vem de site\.env (PUBLIC_SUPABASE_ANON_KEY).
param([switch]$SoFuncoes)
$ErrorActionPreference = "Stop"
$projeto = "ytcqzpasqydnbhxmrkrc"
$cli = "supabase@2.122.1"
$raiz = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path   # pasta site/

function Ler([string]$arq) {
  if (-not (Test-Path $arq)) { Write-Error "Falta $arq (veja o cabeçalho deste script)."; exit 1 }
  return (Get-Content $arq -Raw).Trim()
}

$env:SUPABASE_ACCESS_TOKEN = Ler "C:\Keys\supabase-access-token.txt"
Push-Location $raiz
try {
  if (-not $SoFuncoes) {
    $mp = Ler "C:\Keys\mercadopago.json" | ConvertFrom-Json
    if (-not $mp.access_token -or -not $mp.webhook_secret) { Write-Error "mercadopago.json precisa de access_token e webhook_secret."; exit 1 }
    $publica = (Select-String -Path ".env" -Pattern '^PUBLIC_SUPABASE_ANON_KEY=(.+)$').Matches.Groups[1].Value.Trim()
    if (-not $publica) { Write-Error "Não achei PUBLIC_SUPABASE_ANON_KEY em site\.env."; exit 1 }
    # Arquivo temporário com os segredos (apagado no fim); assim eles não aparecem na linha de comando
    $tmp = Join-Path $env:TEMP ("segredos-" + [guid]::NewGuid().ToString("N") + ".env")
    @(
      "MP_ACCESS_TOKEN=$($mp.access_token)",
      "MP_WEBHOOK_SECRET=$($mp.webhook_secret)",
      "SB_SECRET_KEY=$(Ler 'C:\Keys\supabase-secret-key.txt')",
      "SB_PUBLISHABLE_KEY=$publica",
      "SITE_ORIGENS=https://henriquecoan-code.github.io,http://localhost:4321"
    ) | Set-Content -Path $tmp -Encoding ASCII
    try {
      npx --yes $cli secrets set --project-ref $projeto --env-file $tmp
      if ($LASTEXITCODE -ne 0) { Write-Error "Falha ao gravar os segredos."; exit 1 }
    } finally { Remove-Item $tmp -Force -ErrorAction SilentlyContinue }
    Write-Host "Segredos gravados." -ForegroundColor Green
  }

  # A verificação de login é feita dentro de mp-pagar (getUser); mp-webhook é chamada pelo Mercado Pago
  foreach ($f in "mp-pagar", "mp-webhook") {
    npx --yes $cli functions deploy $f --project-ref $projeto --no-verify-jwt --use-api
    if ($LASTEXITCODE -ne 0) { Write-Error "Falha ao publicar $f."; exit 1 }
  }
  Write-Host ""
  Write-Host "Funções publicadas. Endereço do webhook para o painel do Mercado Pago:" -ForegroundColor Green
  Write-Host "  https://$projeto.supabase.co/functions/v1/mp-webhook"
} finally {
  Pop-Location
}
