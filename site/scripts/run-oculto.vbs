' Roda o sync do ERP sem abrir janela. Usado pela tarefa agendada (ver agendar-sync.ps1).
'   wscript.exe run-oculto.vbs automatico         (o banco decide: botão do painel ou horários da aba Configurações)
'   wscript.exe run-oculto.vbs estoque | completo (força um modo)
' Espera o sync terminar e devolve o codigo dele, para o Agendador de Tarefas mostrar se deu certo.
Set fso = CreateObject("Scripting.FileSystemObject")
pasta = fso.GetParentFolderName(WScript.ScriptFullName)
modo = "automatico"
If WScript.Arguments.Count > 0 Then modo = WScript.Arguments(0)
If modo = "automatico" Then
  extra = " -Automatico"
ElseIf modo = "estoque" Or modo = "completo" Then
  extra = " -Modo " & modo & " -Agendado"
Else
  WScript.Quit 2
End If
cmd = "powershell.exe -NoProfile -ExecutionPolicy Bypass -File """ & pasta & "\run-sync-erp.ps1""" & extra
WScript.Quit CreateObject("WScript.Shell").Run(cmd, 0, True)
