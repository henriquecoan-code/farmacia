# Cria no Agendador de Tarefas do Windows (pasta \Farmacia\) a tarefa que mantem o site atualizado:
#   Sync automatico   a cada 2 min pergunta ao banco o que fazer (decidir_sync):
#                     - alguem apertou "Sincronizar" no painel  -> sync completo;
#                     - horarios da aba Configuracoes do painel -> estoque (ex.: a cada 2 h) e completo (1x por dia).
#                     Sem nada a fazer, sai na hora. Mudar os horarios no painel vale sem mexer aqui.
# Uso (na raiz do projeto, no PC da farmacia, com o usuario que vai ficar logado):
#   powershell -ExecutionPolicy Bypass -File .\site\scripts\agendar-sync.ps1            # cria ou atualiza
#   powershell -ExecutionPolicy Bypass -File .\site\scripts\agendar-sync.ps1 -Listar    # mostra a situacao
#   powershell -ExecutionPolicy Bypass -File .\site\scripts\agendar-sync.ps1 -Remover   # apaga a tarefa
# Antes, uma vez: run-sync-erp.ps1 -GuardarSenha (a tarefa nao pergunta a senha do ERP).
# A tarefa roda com o usuario logado, sem janela. Para ver: taskschd.msc > Farmacia.
param(
  [switch]$Listar,
  [switch]$Remover
)
$ErrorActionPreference = "Stop"
$pasta = "\Farmacia\"
$tarefa = "Sync automatico"
$antigas = @("Sync estoque", "Sync completo", "Sync sob demanda")   # versoes anteriores, substituidas por esta
$vbs = Join-Path $PSScriptRoot "run-oculto.vbs"
$raiz = (Resolve-Path (Join-Path $PSScriptRoot "..\..")).Path
$pastaLogs = Join-Path $env:LOCALAPPDATA "FarmaciaSync\logs"

function Mostrar {
  $t = Get-ScheduledTask -TaskPath $pasta -TaskName $tarefa -ErrorAction SilentlyContinue
  if (-not $t) { Write-Host "  $tarefa nao existe"; return }
  $i = $t | Get-ScheduledTaskInfo
  $res = if ($i.LastTaskResult -eq 0) { "ok" } elseif ($i.LastTaskResult -eq 267011) { "ainda nao rodou" } else { "ERRO (codigo $($i.LastTaskResult))" }
  Write-Host ("  {0}  {1}  ultima verificacao: {2:dd/MM HH:mm} ({3})  proxima: {4:dd/MM HH:mm}" -f $tarefa, $t.State, $i.LastRunTime, $res, $i.NextRunTime)
  Write-Host "  Horarios: painel do site > Configuracoes. Ultimas sincronizacoes: painel > Produtos ou Configuracoes."
  Write-Host "  Logs: $pastaLogs"
}

function RemoverAntigas {
  foreach ($nome in $antigas) {
    if (Get-ScheduledTask -TaskPath $pasta -TaskName $nome -ErrorAction SilentlyContinue) {
      Unregister-ScheduledTask -TaskPath $pasta -TaskName $nome -Confirm:$false
      Write-Host "Removida a tarefa antiga: $nome"
    }
  }
}

if ($Listar) { Mostrar; exit 0 }

if ($Remover) {
  RemoverAntigas
  if (Get-ScheduledTask -TaskPath $pasta -TaskName $tarefa -ErrorAction SilentlyContinue) {
    Unregister-ScheduledTask -TaskPath $pasta -TaskName $tarefa -Confirm:$false
    Write-Host "Removida: $tarefa"
  }
  exit 0
}

# --- conferencias antes de agendar ---
if (-not (Get-Command node -ErrorAction SilentlyContinue)) { Write-Error "Node.js nao encontrado. Instale em https://nodejs.org (versao LTS)."; exit 1 }
if (-not (Test-Path (Join-Path $raiz "site\node_modules\pg"))) { Write-Error "Dependencias nao instaladas. Rode: cd site ; npm install"; exit 1 }
if (-not (Test-Path "C:\Keys\supabase-db-url.txt")) { Write-Error "Falta C:\Keys\supabase-db-url.txt (conexao do Supabase)."; exit 1 }
if (-not (Test-Path "C:\Keys\erp-senha.dpapi")) {
  Write-Error "Senha do ERP ainda nao guardada. Rode antes: powershell -ExecutionPolicy Bypass -File .\site\scripts\run-sync-erp.ps1 -GuardarSenha"
  exit 1
}
if (-not (Test-Path "C:\Keys\github-dispatch-token.txt")) { Write-Warning "Sem C:\Keys\github-dispatch-token.txt: o sync nao vai avisar o site quando o catalogo mudar (ele ainda se atualiza todo dia as 03:30)." }
if (-not (Test-Path "C:\Keys\healthchecks.json")) { Write-Warning "Sem C:\Keys\healthchecks.json: as execucoes nao serao avisadas ao healthchecks.io." }

RemoverAntigas

$usuario = "$env:USERDOMAIN\$env:USERNAME"
$principal = New-ScheduledTaskPrincipal -UserId $usuario -LogonType Interactive -RunLevel Limited
# Nunca duas ao mesmo tempo; mata se travar
$config = New-ScheduledTaskSettingsSet -MultipleInstances IgnoreNew -ExecutionTimeLimit (New-TimeSpan -Minutes 20) `
  -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries
$acao = New-ScheduledTaskAction -Execute "$env:SystemRoot\System32\wscript.exe" -Argument ('"{0}" automatico' -f $vbs) -WorkingDirectory $raiz

# A cada 2 minutos, o dia todo (e também logo que o usuario entra no Windows)
$hoje = [datetime]::Today
$gatilho = New-ScheduledTaskTrigger -Daily -At $hoje
$rep = New-ScheduledTaskTrigger -Once -At $hoje -RepetitionInterval (New-TimeSpan -Minutes 2) -RepetitionDuration (New-TimeSpan -Hours 23 -Minutes 59)
$gatilho.Repetition = $rep.Repetition
$aoEntrar = New-ScheduledTaskTrigger -AtLogOn -User $usuario

Register-ScheduledTask -TaskPath $pasta -TaskName $tarefa -Action $acao -Trigger @($gatilho, $aoEntrar) -Principal $principal -Settings $config `
  -Description "Farmacia Sao Benedito: a cada 2 min pergunta ao site se ha sincronizacao a fazer (botao do painel ou horarios da aba Configuracoes). Script: site\scripts\run-sync-erp.ps1 -Automatico" -Force | Out-Null

Write-Host "Tarefa criada para o usuario $usuario (roda enquanto ele estiver logado):"
Mostrar
Write-Host ""
Write-Host "Para testar agora:  Start-ScheduledTask -TaskPath '$pasta' -TaskName '$tarefa'"
