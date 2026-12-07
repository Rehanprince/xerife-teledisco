; Instala o WinFsp junto com o Xerife TeleDisco (necessário para a unidade sem limite de tamanho).
; Só instala se ainda não existir. O Windows pede permissão de administrador para o WinFsp.
!macro customInstall
  IfFileExists "$PROGRAMFILES32\WinFsp\bin\winfsp-x64.dll" teledisco_winfsp_ok 0
  IfFileExists "$PROGRAMFILES64\WinFsp\bin\winfsp-x64.dll" teledisco_winfsp_ok 0
  IfFileExists "$INSTDIR\resources\vendor\winfsp.msi" 0 teledisco_winfsp_ok
    DetailPrint "Instalando o WinFsp (componente da unidade de disco)..."
    ExecWait '"$SYSDIR\msiexec.exe" /i "$INSTDIR\resources\vendor\winfsp.msi" /passive /norestart' $0
    DetailPrint "WinFsp: código $0"
  teledisco_winfsp_ok:
!macroend
