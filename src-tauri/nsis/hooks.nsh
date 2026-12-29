; BiuMusic DUILIB 皮肤化安装器插件路径（TAURIDIR 在本文件 include 前已定义）
!addplugindir "${TAURIDIR}\nsis\plugins"

!macro NSIS_HOOK_POSTINSTALL
  WriteRegStr HKCU "Software\Classes\biu" "" "URL:Biu Protocol"
  WriteRegStr HKCU "Software\Classes\biu" "URL Protocol" ""
  WriteRegStr HKCU "Software\Classes\biu\DefaultIcon" "" "$INSTDIR\Biu.exe,0"
  WriteRegStr HKCU "Software\Classes\biu\shell\open\command" "" '"$INSTDIR\Biu.exe" "%1"'
!macroend

!macro NSIS_HOOK_POSTUNINSTALL
  DeleteRegKey HKCU "Software\Classes\biu"
!macroend
