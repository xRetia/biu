!macro NSIS_HOOK_POSTINSTALL
  WriteRegStr HKCU "Software\Classes\biu" "" "URL:Biu Protocol"
  WriteRegStr HKCU "Software\Classes\biu" "URL Protocol" ""
  WriteRegStr HKCU "Software\Classes\biu\DefaultIcon" "" "$INSTDIR\Biu.exe,0"
  WriteRegStr HKCU "Software\Classes\biu\shell\open\command" "" '"$INSTDIR\Biu.exe" "%1"'
!macroend

!macro NSIS_HOOK_POSTUNINSTALL
  DeleteRegKey HKCU "Software\Classes\biu"
!macroend
