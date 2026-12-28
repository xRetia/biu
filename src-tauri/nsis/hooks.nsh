; 许可协议页强制勾选：未勾选复选框时“下一步”不可用
; 本文件在模板中先于页面区被 include，MUI 在展开 MUI_PAGE_LICENSE 时读取这些定义
!define MUI_LICENSEPAGE_CHECKBOX
!define MUI_LICENSEPAGE_CHECKBOX_TEXT "我已阅读并同意上述开源声明与使用限制"

!macro NSIS_HOOK_POSTINSTALL
  WriteRegStr HKCU "Software\Classes\biu" "" "URL:Biu Protocol"
  WriteRegStr HKCU "Software\Classes\biu" "URL Protocol" ""
  WriteRegStr HKCU "Software\Classes\biu\DefaultIcon" "" "$INSTDIR\Biu.exe,0"
  WriteRegStr HKCU "Software\Classes\biu\shell\open\command" "" '"$INSTDIR\Biu.exe" "%1"'
!macroend

!macro NSIS_HOOK_POSTUNINSTALL
  DeleteRegKey HKCU "Software\Classes\biu"
!macroend
