Target {{installer_target}}
Unicode {{unicode}}
; Off: the DuiLib skin (nsNiuniuSkin) uses fixed pixel coordinates and has no
; runtime DPI scaling, so declare the installer DPI-unaware and let Windows
; virtualize/scale the whole window on high-DPI displays. An explicit `false`
; also stops the skin plugin's SetProcessDPIAware call from switching the
; process to system-DPI aware, which would leave the UI tiny on such displays.
ManifestDPIAware false

!if "{{compression}}" == "none"
  SetCompress off
!else
  ; Set the compression algorithm. We default to LZMA.
  SetCompressor /SOLID "{{compression}}"
!endif

; Keep above !include to stay ahead of any plugin command
; see https://github.com/tauri-apps/tauri/pull/15422#discussion_r3289239624
{{#if signed_plugins_path}}
!addplugindir "{{signed_plugins_path}}"
{{else}}
{{#each additional_plugins_paths}}
!addplugindir "{{this}}"
{{/each}}
{{/if}}

!include MUI2.nsh
!include FileFunc.nsh
!include x64.nsh
!include WordFunc.nsh
!include "FileAssociation.nsh"
!include "Win\COM.nsh"
!include "Win\Propkey.nsh"
!include "Win\RestartManager.nsh"
!include "StrFunc.nsh"
${StrCase}
${StrLoc}

; The tauri directory, i.e. the one holding `tauri.conf.json`. Defined here
; rather than with the other defines below because the installer hooks are
; included on the next line and a hook can only use what is already defined,
; and pointing at a file kept next to the config is what a hook needs it for:
;   !define MUI_UNICON "${TAURIDIR}\nsis\uninstall.ico"
{{#if tauri_dir}}
!define TAURIDIR "{{tauri_dir}}"
{{/if}}

{{#if installer_hooks}}
!include "{{installer_hooks}}"
{{/if}}

!define MANUFACTURER "{{manufacturer}}"
!define PRODUCTNAME "{{product_name}}"
!define VERSION "{{version}}"
!define VERSIONWITHBUILD "{{version_with_build}}"
!define HOMEPAGE "{{homepage}}"
!define INSTALLMODE "{{install_mode}}"
!define LICENSE "{{license}}"
!define INSTALLERICON "{{installer_icon}}"
!define SIDEBARIMAGE "{{sidebar_image}}"
!define HEADERIMAGE "{{header_image}}"
!define UNINSTALLERICON "{{uninstaller_icon}}"
!define UNINSTALLERHEADERIMAGE "{{uninstaller_header_image}}"
!define MAINBINARYNAME "{{main_binary_name}}"
!define MAINBINARYSRCPATH "{{main_binary_path}}"
!define BUNDLEID "{{bundle_id}}"
!define COPYRIGHT "{{copyright}}"
!define OUTFILE "{{out_file}}"
!define ARCH "{{arch}}"
!define ALLOWDOWNGRADES "{{allow_downgrades}}"
!define DISPLAYLANGUAGESELECTOR "{{display_language_selector}}"
!define INSTALLWEBVIEW2MODE "{{install_webview2_mode}}"
!define WEBVIEW2INSTALLERARGS "{{webview2_installer_args}}"
!define WEBVIEW2BOOTSTRAPPERPATH "{{webview2_bootstrapper_path}}"
!define WEBVIEW2INSTALLERPATH "{{webview2_installer_path}}"
!define MINIMUMWEBVIEW2VERSION "{{minimum_webview2_version}}"
!define WINDOWSUNINSTKEY "Software\Microsoft\Windows\CurrentVersion\Uninstall"
!define UNINSTKEY "${WINDOWSUNINSTKEY}\${PRODUCTNAME}"
!define MANUKEY "Software\${MANUFACTURER}"
!define MANUPRODUCTKEY "${MANUKEY}\${PRODUCTNAME}"
!define UNINSTALLERSIGNCOMMAND "{{uninstaller_sign_cmd}}"
!define ESTIMATEDSIZE "{{estimated_size}}"
!define STARTMENUFOLDER "{{start_menu_folder}}"

# additional plugins
;
; Keep above the includes below, they use plugin commands
!addplugindir "${ADDITIONALPLUGINSPATH}"

; Command line arguments without the executable path
Var InstallerArgs

; Command line flags, set to 1 when the flag was passed to the installer
Var PassiveMode    ; /P
Var UpdateMode     ; /UPDATE
Var NoShortcutMode ; /NS

; Start menu folder picked in the start menu page,
; also used by the uninstaller to find the shortcut to delete
Var AppStartMenuFolder

; Uninstall registry key of a previous WiX installation,
; empty when we are not migrating away from WiX
Var WixUninstallKey

; Install directory of a previous installation, read from the registry
Var PreviousInstallDir

; Main binary name of a previous installation, read from the registry.
; We used to use the product name as main binary name,
; so this is not necessarily `${MAINBINARYNAME}.exe`
Var OldMainBinaryName

; Install directory passed with `/D=`, empty if there is none.
; Kept because `MULTIUSER_INIT` overwrites $INSTDIR when install mode is `both`
Var CmdLineInstallDir

; Version of a previous installation, empty if there is none
Var ExistingVersion

; How ${VERSION} compares to the version of a previous installation,
; 0 if equal, 1 if we are upgrading and -1 if we are downgrading
Var VersionCompareResult

; Shortcut choices made on the DuiLib home page ("0" = unchecked). Declared
; here because BiuInstallProceed reads them before the skin glue at the end
; of this file.
Var BiuDesktopShortcut
Var BiuStartMenuShortcut

; Macros and variables only, with no instructions and no dependency on installer
; state, so that they stay safe to include from anywhere in a template
!include "console.nsh"
!include "context.nsh"
!include "dpi.nsh"
!include "process.nsh"
!include "shell.nsh"

; Functions built on top of the macros above
!include "shortcuts.nsh"

Name "${PRODUCTNAME}"
BrandingText "${COPYRIGHT}"
OutFile "${OUTFILE}"

; We don't actually use this value as default install path,
; it's just for nsis to append the product name folder in the directory selector
; https://nsis.sourceforge.io/Reference/InstallDir
!define PLACEHOLDER_INSTALL_DIR "placeholder\${PRODUCTNAME}"
InstallDir "${PLACEHOLDER_INSTALL_DIR}"

VIProductVersion "${VERSIONWITHBUILD}"
VIAddVersionKey "ProductName" "${PRODUCTNAME}"
VIAddVersionKey "FileDescription" "${PRODUCTNAME}"
VIAddVersionKey "LegalCopyright" "${COPYRIGHT}"
VIAddVersionKey "FileVersion" "${VERSION}"
VIAddVersionKey "ProductVersion" "${VERSION}"

; Uninstaller signing command
!if "${UNINSTALLERSIGNCOMMAND}" != ""
  !uninstfinalize '${UNINSTALLERSIGNCOMMAND}'
!endif

; Handle install mode, `perUser`, `perMachine` or `both`
!if "${INSTALLMODE}" == "perMachine"
  RequestExecutionLevel admin
!endif

!if "${INSTALLMODE}" == "currentUser"
  RequestExecutionLevel user
!endif

!if "${INSTALLMODE}" == "both"
  !define MULTIUSER_MUI
  !define MULTIUSER_INSTALLMODE_INSTDIR "${PRODUCTNAME}"
  !define MULTIUSER_INSTALLMODE_COMMANDLINE
  !if "${ARCH}" == "x64"
    !define MULTIUSER_USE_PROGRAMFILES64
  !else if "${ARCH}" == "arm64"
    !define MULTIUSER_USE_PROGRAMFILES64
  !endif
  !define MULTIUSER_INSTALLMODE_DEFAULT_REGISTRY_KEY "${UNINSTKEY}"
  !define MULTIUSER_INSTALLMODE_DEFAULT_REGISTRY_VALUENAME "CurrentUser"
  !define MULTIUSER_INSTALLMODEPAGE_SHOWUSERNAME
  !define MULTIUSER_INSTALLMODE_FUNCTION SetMultiUserInstallLocation
  !define MULTIUSER_EXECUTIONLEVEL Highest
  !include MultiUser.nsh
!endif

; Installer icon, unless an installer hook already defined one
!if "${INSTALLERICON}" != ""
  !ifndef MUI_ICON
    !define MUI_ICON "${INSTALLERICON}"
  !endif
!endif

; Installer sidebar image
!if "${SIDEBARIMAGE}" != ""
  !define MUI_WELCOMEFINISHPAGE_BITMAP "${SIDEBARIMAGE}"
!endif

; Enable header images for installer and uninstaller pages when either image is configured.
!if "${HEADERIMAGE}" != ""
  !define MUI_HEADERIMAGE
!else if "${UNINSTALLERHEADERIMAGE}" != ""
  !define MUI_HEADERIMAGE
!endif

; Installer header image
!if "${HEADERIMAGE}" != ""
  !define MUI_HEADERIMAGE_BITMAP "${HEADERIMAGE}"
!endif

; Uninstaller header image
!if "${UNINSTALLERHEADERIMAGE}" != ""
  !define MUI_HEADERIMAGE_UNBITMAP "${UNINSTALLERHEADERIMAGE}"
!endif

; Uninstaller icon, unless an installer hook already defined one
!if "${UNINSTALLERICON}" != ""
  !ifndef MUI_UNICON
    !define MUI_UNICON "${UNINSTALLERICON}"
  !endif
!endif

; Define registry key to store installer language
!define MUI_LANGDLL_REGISTRY_ROOT "HKCU"
!define MUI_LANGDLL_REGISTRY_KEY "${MANUPRODUCTKEY}"
!define MUI_LANGDLL_REGISTRY_VALUENAME "Installer Language"

; Installer and uninstaller pages replaced by the Duilib skin (see glue at the end of this file)
; Keep Tauri's page helper includes for their shared variables and FindWixInstall function
!include "pages\reinstall.nsh"
!include "pages\uninstall-confirm.nsh"

Function RunMainBinary
  nsis_tauri_utils::RunAsUser "$INSTDIR\${MAINBINARYNAME}.exe" ""
FunctionEnd

;Languages
; PageReinstall reads the misspelled `choowHowToInstall` as a fallback, and makensis warns
; about a language string that is read but never set, so default it to an empty string for
; every language. This runs before the language files are included, so a custom language
; file that only defines the old spelling overrides the default and the fallback shows its
; text. `0` as the language id means the language inserted right above.
; TODO: remove the `choowHowToInstall` fallback in a future major version
{{#each languages}}
!insertmacro MUI_LANGUAGE "{{this}}"
LangString choowHowToInstall 0 ""
{{/each}}
!insertmacro MUI_RESERVEFILE_LANGDLL
{{#each language_files}}
  !include "{{this}}"
{{/each}}

Function .onInit
  ${GetParameters} $InstallerArgs
  ${GetOptions} $InstallerArgs "/P" $PassiveMode
  ${IfNot} ${Errors}
    StrCpy $PassiveMode 1
  ${EndIf}

  ${GetOptions} $InstallerArgs "/NS" $NoShortcutMode
  ${IfNot} ${Errors}
    StrCpy $NoShortcutMode 1
  ${EndIf}

  ${GetOptions} $InstallerArgs "/UPDATE" $UpdateMode
  ${IfNot} ${Errors}
    StrCpy $UpdateMode 1
  ${EndIf}

  !if "${DISPLAYLANGUAGESELECTOR}" == "true"
    !insertmacro MUI_LANGDLL_DISPLAY
  !endif

  !insertmacro SetContext

  ${If} $INSTDIR != "${PLACEHOLDER_INSTALL_DIR}"
    ; Remember the install dir passed with `/D=`,
    ; `MULTIUSER_INIT` overwrites $INSTDIR when install mode is `both`
    StrCpy $CmdLineInstallDir $INSTDIR
  ${Else}
    ; Set default install location
    !if "${INSTALLMODE}" == "perMachine"
      ${If} ${RunningX64}
        !if "${ARCH}" == "x64"
          StrCpy $INSTDIR "$PROGRAMFILES64\${PRODUCTNAME}"
        !else if "${ARCH}" == "arm64"
          StrCpy $INSTDIR "$PROGRAMFILES64\${PRODUCTNAME}"
        !else
          StrCpy $INSTDIR "$PROGRAMFILES32\${PRODUCTNAME}"
        !endif
      ${Else}
        StrCpy $INSTDIR "$PROGRAMFILES\${PRODUCTNAME}"
      ${EndIf}
    !else if "${INSTALLMODE}" == "currentUser"
      StrCpy $INSTDIR "$LOCALAPPDATA\${PRODUCTNAME}"
    !endif

    Call RestorePreviousInstallLocation
  ${EndIf}


  !if "${INSTALLMODE}" == "both"
    !insertmacro MULTIUSER_INIT
  !endif

  ; Abort downgrades if they are disabled, in the modes that skip the reinstall page choice:
  ; silent, passive and update
  !if "${ALLOWDOWNGRADES}" == "false"
  ${If} ${Silent}
  ${OrIf} $PassiveMode = 1
  ${OrIf} $UpdateMode = 1
    ; Compare with the same installation the reinstall page would: a WiX one first
    Call FindWixInstall
    ${If} $WixSearchResult != ""
      ReadRegStr $ExistingVersion HKLM "$WixSearchResult" "DisplayVersion"
    ${Else}
      ReadRegStr $ExistingVersion SHCTX "${UNINSTKEY}" "DisplayVersion"
    ${EndIf}
    nsis_tauri_utils::SemverCompare "${VERSION}" $ExistingVersion
    Pop $VersionCompareResult
    ; If downgrading
    ${If} $VersionCompareResult = -1
      ${If} ${Silent}
        !insertmacro WriteErrorToConsole "$(silentDowngrades)"
      ${Else}
        MessageBox MB_ICONSTOP "$(silentDowngrades)"
      ${EndIf}
      Abort
    ${EndIf}
  ${EndIf}
  !endif
FunctionEnd

; Sections run in the order they are declared,
; so this has to stay above `Section Install`
!include "${TAURIDIR}\nsis\webview2.nsh"

Section WebView2
  Call BiuWebView2Check
SectionEnd

; Size of the installation in KB and the amount of files and directories
; it contains, only the size is used but `${GetSize}` needs all three
Var InstalledSize
Var InstalledFileCount
Var InstalledDirCount

Function BiuInstall
  ${If} ${Silent}
  ${OrIf} $PassiveMode = 1
    Call BiuInstallProceed
  ${EndIf}
FunctionEnd
Function BiuInstallProceed
  SetOutPath $INSTDIR

  !ifmacrodef NSIS_HOOK_PREINSTALL
    !insertmacro NSIS_HOOK_PREINSTALL
  !endif

  !insertmacro CheckIfAppIsRunning "$INSTDIR\${MAINBINARYNAME}.exe" "${PRODUCTNAME}"

  ; Copy main executable
  File "${MAINBINARYSRCPATH}"

  ; Copy resources
  {{#each resources_dirs}}
    CreateDirectory "$INSTDIR\\{{this}}"
  {{/each}}
  {{#each resources}}
    File /a "/oname={{this.[1]}}" "{{no-escape @key}}"
  {{/each}}

  ; Copy external binaries
  {{#each binaries}}
    File /a "/oname={{this}}" "{{no-escape @key}}"
  {{/each}}

  ; Create file associations
  {{#each file_associations as |association| ~}}
    {{#each association.ext as |ext| ~}}
      {{#with (association-description association.description ext) as |description| ~}}
         !insertmacro APP_ASSOCIATE "{{ext}}" "{{or association.name ext}}" "{{description}}" "$\"$INSTDIR\${MAINBINARYNAME}.exe$\",0" "Open with ${PRODUCTNAME}" "$\"$INSTDIR\${MAINBINARYNAME}.exe$\" $\"%1$\""
      {{/with}}
    {{/each}}
  {{/each}}

  ; Register deep links
  {{#each deep_link_protocols as |protocol| ~}}
    WriteRegStr SHCTX "Software\Classes\\{{protocol}}" "URL Protocol" ""
    WriteRegStr SHCTX "Software\Classes\\{{protocol}}" "" "URL:${BUNDLEID} protocol"
    WriteRegStr SHCTX "Software\Classes\\{{protocol}}\DefaultIcon" "" "$\"$INSTDIR\${MAINBINARYNAME}.exe$\",0"
    WriteRegStr SHCTX "Software\Classes\\{{protocol}}\shell\open\command" "" "$\"$INSTDIR\${MAINBINARYNAME}.exe$\" $\"%1$\""
  {{/each}}

  ; Create uninstaller
  WriteUninstaller "$INSTDIR\uninstall.exe"

  ; Save $INSTDIR in registry for future installations
  WriteRegStr SHCTX "${MANUPRODUCTKEY}" "" $INSTDIR

  !if "${INSTALLMODE}" == "both"
    ; Save install mode to be selected by default for the next installation such as updating
    ; or when uninstalling
    WriteRegStr SHCTX "${UNINSTKEY}" $MultiUser.InstallMode 1
  !endif

  ; Remove old main binary if it doesn't match new main binary name
  ReadRegStr $OldMainBinaryName SHCTX "${UNINSTKEY}" "MainBinaryName"
  ${If} $OldMainBinaryName != ""
  ${AndIf} $OldMainBinaryName != "${MAINBINARYNAME}.exe"
    Delete "$INSTDIR\$OldMainBinaryName"
  ${EndIf}

  ; Save current MAINBINARYNAME for future updates
  WriteRegStr SHCTX "${UNINSTKEY}" "MainBinaryName" "${MAINBINARYNAME}.exe"

  ; Registry information for add/remove programs
  WriteRegStr SHCTX "${UNINSTKEY}" "DisplayName" "${PRODUCTNAME}"
  WriteRegStr SHCTX "${UNINSTKEY}" "DisplayIcon" "$\"$INSTDIR\${MAINBINARYNAME}.exe$\""
  WriteRegStr SHCTX "${UNINSTKEY}" "DisplayVersion" "${VERSION}"
  WriteRegStr SHCTX "${UNINSTKEY}" "Publisher" "${MANUFACTURER}"
  WriteRegStr SHCTX "${UNINSTKEY}" "InstallLocation" "$\"$INSTDIR$\""
  WriteRegStr SHCTX "${UNINSTKEY}" "UninstallString" "$\"$INSTDIR\uninstall.exe$\""
  WriteRegDWORD SHCTX "${UNINSTKEY}" "NoModify" "1"
  WriteRegDWORD SHCTX "${UNINSTKEY}" "NoRepair" "1"

  ${GetSize} "$INSTDIR" "/M=uninstall.exe /S=0K /G=0" $InstalledSize $InstalledFileCount $InstalledDirCount
  IntOp $InstalledSize $InstalledSize + ${ESTIMATEDSIZE}
  IntFmt $InstalledSize "0x%08X" $InstalledSize
  WriteRegDWORD SHCTX "${UNINSTKEY}" "EstimatedSize" "$InstalledSize"

  !if "${HOMEPAGE}" != ""
    WriteRegStr SHCTX "${UNINSTKEY}" "URLInfoAbout" "${HOMEPAGE}"
    WriteRegStr SHCTX "${UNINSTKEY}" "URLUpdateInfo" "${HOMEPAGE}"
    WriteRegStr SHCTX "${UNINSTKEY}" "HelpLink" "${HOMEPAGE}"
  !endif

  ; Skin page picks which shortcuts to create; passive/silent installs leave
  ; the variables empty and keep the default of creating both.
  ${If} $BiuStartMenuShortcut != "0"
    Call CreateOrUpdateStartMenuShortcut
  ${EndIf}

  ${If} $BiuDesktopShortcut != "0"
    Call CreateOrUpdateDesktopShortcut
  ${EndIf}

  !ifmacrodef NSIS_HOOK_POSTINSTALL
    !insertmacro NSIS_HOOK_POSTINSTALL
  !endif

  ; Auto close this page for passive mode
  ${If} $PassiveMode = 1
    SetAutoClose true
  ${EndIf}
FunctionEnd

; Arguments passed with the `/ARGS` flag,
; forwarded to the app when it is started by the installer
Var LaunchArgs

Function .onInstSuccess
  ; Check for `/R` flag only in silent and passive installers because
  ; GUI installer has a toggle for the user to (re)start the app
  ${If} $PassiveMode = 1
  ${OrIf} ${Silent}
    ${GetParameters} $InstallerArgs
    ${GetOptions} $InstallerArgs "/R" $LaunchArgs
    ${IfNot} ${Errors}
      ${GetOptions} $InstallerArgs "/ARGS" $LaunchArgs
      nsis_tauri_utils::RunAsUser "$INSTDIR\${MAINBINARYNAME}.exe" "$LaunchArgs"
    ${EndIf}
  ${EndIf}
FunctionEnd

Function un.onInit
  !insertmacro SetContext

  !if "${INSTALLMODE}" == "both"
    !insertmacro MULTIUSER_UNINIT
  !endif

  !insertmacro MUI_UNGETLANGUAGE

  ${un.GetParameters} $InstallerArgs
  ${GetOptions} $InstallerArgs "/P" $PassiveMode
  ${IfNot} ${Errors}
    StrCpy $PassiveMode 1
  ${EndIf}

  ${GetOptions} $InstallerArgs "/UPDATE" $UpdateMode
  ${IfNot} ${Errors}
    StrCpy $UpdateMode 1
  ${EndIf}

  ; Delete app data without user interaction (e.g. in silent or passive mode),
  ; also pre-checks the `Delete app data` check box in interactive mode
  ${GetOptions} $InstallerArgs "/DELETEAPPDATA" $DeleteAppDataCheckboxState
  ${IfNot} ${Errors}
    StrCpy $DeleteAppDataCheckboxState 1
  ${EndIf}
FunctionEnd

{{#if deep_link_protocols}}
; Command a deep link protocol is registered to open,
; used to check whether the protocol belongs to this app
Var DeepLinkCommand
{{/if}}

Function un.BiuUninstall
  ${If} ${Silent}
  ${OrIf} $PassiveMode = 1
    Call un.BiuUninstallProceed
  ${EndIf}
FunctionEnd
Function un.BiuUninstallProceed

  !ifmacrodef NSIS_HOOK_PREUNINSTALL
    !insertmacro NSIS_HOOK_PREUNINSTALL
  !endif

  !insertmacro CheckIfAppIsRunning "$INSTDIR\${MAINBINARYNAME}.exe" "${PRODUCTNAME}"

  ; Delete the app directory and its content from disk
  ; Copy main executable
  Delete "$INSTDIR\${MAINBINARYNAME}.exe"

  ; Delete resources
  {{#each resources}}
    Delete "$INSTDIR\\{{this.[1]}}"
  {{/each}}

  ; Delete external binaries
  {{#each binaries}}
    Delete "$INSTDIR\\{{this}}"
  {{/each}}

  ; Delete app associations
  {{#each file_associations as |association| ~}}
    {{#each association.ext as |ext| ~}}
      !insertmacro APP_UNASSOCIATE "{{ext}}" "{{or association.name ext}}"
    {{/each}}
  {{/each}}

  ; Delete deep links
  {{#each deep_link_protocols as |protocol| ~}}
    ReadRegStr $DeepLinkCommand SHCTX "Software\Classes\\{{protocol}}\shell\open\command" ""
    ${If} $DeepLinkCommand == "$\"$INSTDIR\${MAINBINARYNAME}.exe$\" $\"%1$\""
      DeleteRegKey SHCTX "Software\Classes\\{{protocol}}"
    ${EndIf}
  {{/each}}


  ; Delete uninstaller
  Delete "$INSTDIR\uninstall.exe"

  {{#each resources_ancestors}}
  RMDir /REBOOTOK "$INSTDIR\\{{this}}"
  {{/each}}
  RMDir "$INSTDIR"

  ; Remove shortcuts if not updating
  ${If} $UpdateMode <> 1
    !insertmacro DeleteAppUserModelId

    ; Remove start menu shortcut
    StrCpy $AppStartMenuFolder ""
    !insertmacro IsShortcutTarget "$SMPROGRAMS\$AppStartMenuFolder\${PRODUCTNAME}.lnk" "$INSTDIR\${MAINBINARYNAME}.exe"
    Pop $ShortcutTargetMatches
    ${If} $ShortcutTargetMatches = 1
      !insertmacro UnpinShortcut "$SMPROGRAMS\$AppStartMenuFolder\${PRODUCTNAME}.lnk"
      Delete "$SMPROGRAMS\$AppStartMenuFolder\${PRODUCTNAME}.lnk"
      RMDir "$SMPROGRAMS\$AppStartMenuFolder"
    ${EndIf}
    !insertmacro IsShortcutTarget "$SMPROGRAMS\${PRODUCTNAME}.lnk" "$INSTDIR\${MAINBINARYNAME}.exe"
    Pop $ShortcutTargetMatches
    ${If} $ShortcutTargetMatches = 1
      !insertmacro UnpinShortcut "$SMPROGRAMS\${PRODUCTNAME}.lnk"
      Delete "$SMPROGRAMS\${PRODUCTNAME}.lnk"
    ${EndIf}

    ; Remove desktop shortcuts
    !insertmacro IsShortcutTarget "$DESKTOP\${PRODUCTNAME}.lnk" "$INSTDIR\${MAINBINARYNAME}.exe"
    Pop $ShortcutTargetMatches
    ${If} $ShortcutTargetMatches = 1
      !insertmacro UnpinShortcut "$DESKTOP\${PRODUCTNAME}.lnk"
      Delete "$DESKTOP\${PRODUCTNAME}.lnk"
    ${EndIf}
  ${EndIf}

  ; Remove registry information for add/remove programs
  !if "${INSTALLMODE}" == "both"
    DeleteRegKey SHCTX "${UNINSTKEY}"
  !else if "${INSTALLMODE}" == "perMachine"
    DeleteRegKey HKLM "${UNINSTKEY}"
  !else
    DeleteRegKey HKCU "${UNINSTKEY}"
  !endif

  ; Removes the Autostart entry for ${PRODUCTNAME} from the HKCU Run key if it exists.
  ; This ensures the program does not launch automatically after uninstallation if it exists.
  ; If it doesn't exist, it does nothing.
  ; We do this when not updating (to preserve the registry value on updates)
  ${If} $UpdateMode <> 1
    DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "${PRODUCTNAME}"
  ${EndIf}

  ; Delete app data if the checkbox is selected
  ; and if not updating
  ${If} $DeleteAppDataCheckboxState = 1
  ${AndIf} $UpdateMode <> 1
    ; Clear the install location $INSTDIR from registry
    DeleteRegKey SHCTX "${MANUPRODUCTKEY}"
    DeleteRegKey /ifempty SHCTX "${MANUKEY}"

    ; Clear the install language from registry
    DeleteRegValue HKCU "${MANUPRODUCTKEY}" "Installer Language"
    DeleteRegKey /ifempty HKCU "${MANUPRODUCTKEY}"
    DeleteRegKey /ifempty HKCU "${MANUKEY}"

    SetShellVarContext current
    RmDir /r "$APPDATA\${BUNDLEID}"
    RmDir /r "$LOCALAPPDATA\${BUNDLEID}"
  ${EndIf}

  !ifmacrodef NSIS_HOOK_POSTUNINSTALL
    !insertmacro NSIS_HOOK_POSTUNINSTALL
  !endif

  ; Auto close if passive mode or updating
  ${If} $PassiveMode = 1
  ${OrIf} $UpdateMode = 1
    SetAutoClose true
  ${EndIf}
FunctionEnd

!if "${INSTALLMODE}" == "both"
Function SetMultiUserInstallLocation
  ; MultiUser defaults to the installer's Program Files folder. Use the app's
  ; architecture when a native x64 installer contains a 32-bit application.
  !if "${ARCH}" == "x86"
    ${If} $MultiUser.InstallMode == "AllUsers"
      StrCpy $INSTDIR "$PROGRAMFILES32\${PRODUCTNAME}"
    ${EndIf}
  !endif

  Call RestorePreviousInstallLocation
FunctionEnd
!endif

Function RestorePreviousInstallLocation
  ; Install dir passed with `/D=` takes precedence
  ${If} $CmdLineInstallDir != ""
    StrCpy $INSTDIR $CmdLineInstallDir
    Return
  ${EndIf}

  Call GetPreviousInstallLocation
  StrCmp $PreviousInstallDir "" +2 0
    StrCpy $INSTDIR $PreviousInstallDir
FunctionEnd

Function GetPreviousInstallLocation
  ; The registered uninstaller path does not depend on the publisher, which may
  ; have changed since the previous installation. Strip its surrounding quotes.
  ReadRegStr $PreviousInstallDir SHCTX "${UNINSTKEY}" "UninstallString"
  StrCpy $PreviousInstallDir $PreviousInstallDir -1 1
  ${GetParent} $PreviousInstallDir $PreviousInstallDir
FunctionEnd

Function Skip
  Abort
FunctionEnd

Function SkipIfPassive
  ${IfThen} $PassiveMode = 1  ${|} Abort ${|}
FunctionEnd
Function un.SkipIfPassive
  ${IfThen} $PassiveMode = 1  ${|} Abort ${|}
FunctionEnd

Section Install
  Call BiuInstall
SectionEnd
Section "Uninstall"
  Call un.BiuUninstall
SectionEnd

; ===================== BiuMusic DUILIB skin glue =====================
!addplugindir "${TAURIDIR}\nsis\plugins"

Page custom DUIPage
UninstPage custom un.DUIPage

Var hDlg
Var BiuDuiState
Var BiuOpenSourceText

Function BiuResetInstallButton
  nsNiuniuSkin::GetControlAttribute $hDlg "chkAgree" "selected"
  Pop $0
  ${If} $0 = "1"
    nsNiuniuSkin::SetControlAttribute $hDlg "btnInstall" "enabled" "true"
  ${Else}
    nsNiuniuSkin::SetControlAttribute $hDlg "btnInstall" "enabled" "false"
  ${EndIf}
FunctionEnd

Function DUIPage
  StrCpy $BiuDuiState 0
  InitPluginsDir
  SetOutPath $PLUGINSDIR
  File /oname=skin.zip "${TAURIDIR}\nsis\skin.zip"
  File "${TAURIDIR}\nsis\licence.rtf"
  File /oname=logo.ico "${INSTALLERICON}"
  nsNiuniuSkin::InitSkinPage "$PLUGINSDIR\" "licence.rtf"
  Pop $hDlg
  nsNiuniuSkin::SetWindowTile $hDlg "${PRODUCTNAME} 安装程序"
  nsNiuniuSkin::ShowPageItem $hDlg "wizardTab" 0
  nsNiuniuSkin::SetControlAttribute $hDlg "editDir" "text" "$INSTDIR"
  nsNiuniuSkin::SetControlAttribute $hDlg "licensename" "text" "《BiuMusic 用户协议与开源声明》"
  Call BindUIControls
  Call BiuResetInstallButton
  nsNiuniuSkin::ShowPage 0
FunctionEnd

Function BindUIControls
  GetFunctionAddress $0 OnExitDui
  nsNiuniuSkin::BindCallBack $hDlg "btnClose" $0
  nsNiuniuSkin::BindCallBack $hDlg "syscommandclose" $0
  GetFunctionAddress $0 OnBtnSelectDirDui
  nsNiuniuSkin::BindCallBack $hDlg "btnSelectDir" $0
  GetFunctionAddress $0 OnBtnInstallDui
  nsNiuniuSkin::BindCallBack $hDlg "btnInstall" $0
  GetFunctionAddress $0 OnBtnRunDui
  nsNiuniuSkin::BindCallBack $hDlg "btnRun" $0
  GetFunctionAddress $0 OnBtnAgreementDui
  nsNiuniuSkin::BindCallBack $hDlg "btnAgreement" $0
  GetFunctionAddress $0 OnBtnAgreeDui
  nsNiuniuSkin::BindCallBack $hDlg "btnAgree" $0
  GetFunctionAddress $0 OnBtnOpenSourceDui
  nsNiuniuSkin::BindCallBack $hDlg "btnOpenSource" $0
  GetFunctionAddress $0 OnBtnOpenSourceCloseDui
  nsNiuniuSkin::BindCallBack $hDlg "btnOpenSourceClose" $0
  GetFunctionAddress $0 OnChkAgreeDui
  nsNiuniuSkin::BindCallBack $hDlg "chkAgree" $0
FunctionEnd

Function OnBtnSelectDirDui
  nsNiuniuSkin::SelectInstallDirEx $hDlg "请选择安装路径"
  Pop $0
  ${Unless} "$0" == ""
    nsNiuniuSkin::SetControlAttribute $hDlg "editDir" "text" "$0"
  ${EndUnless}
FunctionEnd

Function OnBtnAgreementDui
  nsNiuniuSkin::SetControlAttribute $hDlg "licenseshow" "visible" "true"
FunctionEnd

Function OnBtnAgreeDui
  nsNiuniuSkin::SetControlAttribute $hDlg "licenseshow" "visible" "false"
FunctionEnd

Function OnBtnOpenSourceDui
  StrCpy $BiuOpenSourceText "BiuMusic 是基于哔哩哔哩公开接口的开源第三方音乐播放器，与哔哩哔哩官方无关联，仅供学习与个人非商业使用。$\r$\n来源：https://github.com/wood3n/biu（基于该项目延续开发）$\r$\n仓库：https://github.com/biumuisc/biumusic$\r$\n主许可：PolyForm Noncommercial License 1.0.0$\r$\n许可链接：https://polyformproject.org/licenses/noncommercial/1.0.0$\r$\nRequired Notice: Copyright (c) 2022-2025 wood3n$\r$\n其他组件：biuroom（一起听服务端）GNU AGPL v3.0，见 biuroom/LICENSE；FFmpeg 遵循自带许可，见 src-tauri/resources/ffmpeg-libs/LICENSE；鸣谢 SocialSisterYi/bilibili-API-collect（CC-BY-NC 4.0）。$\r$\n完整条款见《BiuMusic 用户协议与开源声明》与项目仓库 LICENSE。"
  nsNiuniuSkin::SetControlAttribute $hDlg "editOpenSource" "text" "$BiuOpenSourceText"
  nsNiuniuSkin::SetControlAttribute $hDlg "opensourceshow" "visible" "true"
FunctionEnd

Function OnBtnOpenSourceCloseDui
  nsNiuniuSkin::SetControlAttribute $hDlg "opensourceshow" "visible" "false"
FunctionEnd

Function OnChkAgreeDui
  ; The skin plugin fires this callback before it flips the checkbox, so the
  ; value read here is the state before the click: "0" means the box is about
  ; to become checked and the install button should become enabled.
  nsNiuniuSkin::GetControlAttribute $hDlg "chkAgree" "selected"
  Pop $0
  ${If} $0 = "1"
    nsNiuniuSkin::SetControlAttribute $hDlg "btnInstall" "enabled" "false"
  ${Else}
    nsNiuniuSkin::SetControlAttribute $hDlg "btnInstall" "enabled" "true"
  ${EndIf}
FunctionEnd

Function BiuInstallWorker
  Call BiuInstallProceed
  ; Even when copying finishes instantly, keep the installing page up for one
  ; full carousel round (4 slides x 3000ms in installingpage.xml). Running the
  ; sleep on the worker thread keeps the UI thread pumping so the slides animate.
  Sleep 12000
FunctionEnd

Function OnBtnInstallDui
  nsNiuniuSkin::GetControlAttribute $hDlg "chkAgree" "selected"
  Pop $0
  ${If} $0 <> "1"
    Return
  ${EndIf}

  ; Ensure WebView2 runtime is available (the instfiles page is not shown in skin mode)
  Call BiuWebView2Check

  nsNiuniuSkin::GetControlAttribute $hDlg "editDir" "text"
  Pop $0
  ${If} "$0" == ""
    Return
  ${EndIf}
  StrCpy $INSTDIR "$0"

  nsNiuniuSkin::GetControlAttribute $hDlg "chkDesktop" "selected"
  Pop $BiuDesktopShortcut
  nsNiuniuSkin::GetControlAttribute $hDlg "chkStartMenu" "selected"
  Pop $BiuStartMenuShortcut

  nsNiuniuSkin::SetWindowSize $hDlg 570 440
  nsNiuniuSkin::SetControlAttribute $hDlg "btnClose" "enabled" "false"
  nsNiuniuSkin::ShowPageItem $hDlg "wizardTab" 1
  nsNiuniuSkin::SetControlAttribute $hDlg "slrProgress" "min" "0"
  nsNiuniuSkin::SetControlAttribute $hDlg "slrProgress" "max" "100"
  nsNiuniuSkin::SetControlAttribute $hDlg "slrProgress" "value" "10"
  nsNiuniuSkin::SetControlAttribute $hDlg "progress_pos" "text" "10%"

  ; Run installation on a background worker thread so the carousel keeps animating
  GetFunctionAddress $0 BiuInstallWorker
  BgWorker::CallAndWait

  nsNiuniuSkin::SetControlAttribute $hDlg "slrProgress" "value" "100"
  nsNiuniuSkin::SetControlAttribute $hDlg "progress_pos" "text" "100%"
  nsNiuniuSkin::SetControlAttribute $hDlg "btnClose" "enabled" "true"
  StrCpy $BiuDuiState 1
  ; The installing page is 570x440 (570x380 3:2 carousel + 60px progress
  ; footer); the finish page goes back to the 480x430 layout.
  nsNiuniuSkin::SetWindowSize $hDlg 480 430
  nsNiuniuSkin::ShowPageItem $hDlg "wizardTab" 2
FunctionEnd

Function OnBtnRunDui
  Call RunMainBinary
  Call BiuDuiFinishExit
FunctionEnd

Function OnExitDui
  Call BiuDuiFinishExit
FunctionEnd

Function BiuDuiFinishExit
  SetOutPath "$TEMP"
  ExecShell "open" "cmd.exe" '/c ping -n 2 127.0.0.1 >nul & rmdir /s /q "$PLUGINSDIR"' SW_HIDE
  nsNiuniuSkin::ExitDUISetup
FunctionEnd

; ---------------- uninstaller ----------------
Function un.DUIPage
  InitPluginsDir
  SetOutPath $PLUGINSDIR
  File /oname=skin.zip "${TAURIDIR}\nsis\skin.zip"
  File /oname=logo.ico "${UNINSTALLERICON}"
  nsNiuniuSkin::InitSkinPage "$PLUGINSDIR\" ""
  Pop $hDlg
  nsNiuniuSkin::SetWindowTile $hDlg "${PRODUCTNAME} 卸载程序"
  nsNiuniuSkin::ShowPageItem $hDlg "wizardTab" 3
  nsNiuniuSkin::SetWindowSize $hDlg 480 430
  ${If} $DeleteAppDataCheckboxState = 1
    nsNiuniuSkin::SetControlAttribute $hDlg "chkbox_userdata" "selected" "true"
  ${EndIf}
  GetFunctionAddress $0 un.ExitDui
  nsNiuniuSkin::BindCallBack $hDlg "btnClose" $0
  nsNiuniuSkin::BindCallBack $hDlg "syscommandclose" $0
  nsNiuniuSkin::BindCallBack $hDlg "btnUninstCancel" $0
  nsNiuniuSkin::BindCallBack $hDlg "btnUninstalled" $0
  GetFunctionAddress $0 un.OnBtnUninstallDui
  nsNiuniuSkin::BindCallBack $hDlg "btnUnInstall" $0
  nsNiuniuSkin::ShowPage 0
FunctionEnd

Function un.BiuUninstallWorker
  Call un.BiuUninstallProceed
FunctionEnd

Function un.OnBtnUninstallDui
  nsNiuniuSkin::GetControlAttribute $hDlg "chkbox_userdata" "selected"
  Pop $DeleteAppDataCheckboxState
  nsNiuniuSkin::SetControlAttribute $hDlg "btnClose" "enabled" "false"
  nsNiuniuSkin::ShowPageItem $hDlg "wizardTab" 4
  nsNiuniuSkin::SetControlAttribute $hDlg "slrUnInstProgress" "min" "0"
  nsNiuniuSkin::SetControlAttribute $hDlg "slrUnInstProgress" "max" "100"
  nsNiuniuSkin::SetControlAttribute $hDlg "slrUnInstProgress" "value" "30"
  nsNiuniuSkin::SetControlAttribute $hDlg "un_progress_pos" "text" "30%"
  GetFunctionAddress $0 un.BiuUninstallWorker
  BgWorker::CallAndWait
  nsNiuniuSkin::SetControlAttribute $hDlg "slrUnInstProgress" "value" "100"
  nsNiuniuSkin::SetControlAttribute $hDlg "un_progress_pos" "text" "100%"
  nsNiuniuSkin::SetControlAttribute $hDlg "btnClose" "enabled" "true"
  nsNiuniuSkin::ShowPageItem $hDlg "wizardTab" 5
FunctionEnd

Function un.ExitDui
  SetOutPath "$TEMP"
  ExecShell "open" "cmd.exe" '/c ping -n 2 127.0.0.1 >nul & rmdir /s /q "$PLUGINSDIR" & rmdir /s /q "$EXEDIR" & del /q "$EXEDIR\..\Un.exe"' SW_HIDE
  nsNiuniuSkin::ExitDUISetup
FunctionEnd
