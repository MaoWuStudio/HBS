; SPDX-License-Identifier: MPL-2.0
!ifndef BUILD_UNINSTALLER

; Keep electron-builder's registered install location and /D override. For a new
; installation, use the product filename under the Windows user programs folder.
!define /redef APP_FILENAME "${PRODUCT_FILENAME}"

; Interactive setup runs before electron-builder acquires its installer mutex.
; The shell launches this same package with /S, keeping electron-builder as the
; only writer of application files, uninstall metadata and shortcuts.
!undef allowToChangeInstallationDirectory
!include "getProcessInfo.nsh"
Var pid
Var hbsTicket

!macro hbsEnv NAME VALUE
  System::Call 'kernel32::SetEnvironmentVariableW(w "HBS_SETUP_${NAME}", w "${VALUE}")'
!macroend

!macro preInit
  !insertmacro check64BitAndSetRegView
  !insertmacro setInstallModePerUser
  InitPluginsDir
  File "/oname=$PLUGINSDIR\HbsSetup.exe" "${PROJECT_DIR}\build\installer\HbsSetup.exe"
  !insertmacro hbsEnv PACKAGE "$EXEPATH"
  !insertmacro hbsEnv BRAND "${PRODUCT_FILENAME}"
  !insertmacro hbsEnv VERSION "${VERSION}"
  !insertmacro hbsEnv PREVIOUS "$perUserInstallationFolder"
  !insertmacro hbsEnv DIRECTORY "$INSTDIR"
  !insertmacro hbsEnv LANGUAGE "$LANGUAGE"
  !ifdef APP_64_UNPACKED_SIZE
    !insertmacro hbsEnv SIZE "${APP_64_UNPACKED_SIZE}"
  !endif
  ${IfNot} ${Silent}
  ${AndIfNot} ${isUpdated}
    ${If} ${isNoDesktopShortcut}
      !insertmacro hbsEnv SHORTCUT "0"
    ${Else}
      !insertmacro hbsEnv SHORTCUT "1"
    ${EndIf}
    ClearErrors
    ExecWait '"$PLUGINSDIR\HbsSetup.exe"' $0
    ${If} ${Errors}
      MessageBox MB_ICONSTOP|MB_OK "$(HbsShellError)"
      SetErrorLevel 2
    ${ElseIf} $0 == 10
      ReadRegStr $1 HKCU "${INSTALL_REGISTRY_KEY}" InstallLocation
      ${If} $1 != ""
        ${StdUtils.ExecShellAsUser} $0 "$1\${APP_EXECUTABLE_FILENAME}" "open" ""
      ${EndIf}
      SetErrorLevel 0
    ${Else}
      SetErrorLevel $0
    ${EndIf}
    Quit
  ${EndIf}
!macroend

!macro customInit
  StrCpy $hasPerMachineInstallation "0"
  !insertmacro setInstallModePerUser
  ReadEnvStr $hbsTicket HBS_SETUP_TICKET
  ${If} $hbsTicket != ""
    ClearErrors
    ReadEnvStr $INSTDIR HBS_SETUP_TARGET
    ${If} ${Errors}
      SetErrorLevel 123
      Quit
    ${EndIf}
  ${EndIf}
  !insertmacro hbsEnv DIRECTORY "$INSTDIR"
  ; Revalidate the actual destination under the installer mutex. This includes
  ; unattended upgrades, which do not traverse the interactive directory page.
  ClearErrors
  ExecWait '"$PLUGINSDIR\HbsSetup.exe" --check' $0
  ${If} ${Errors}
    SetErrorLevel 2
    Quit
  ${ElseIf} $0 != 0
    SetErrorLevel $0
    Quit
  ${EndIf}
!macroend

!macro customCheckAppRunning
  ${If} $hbsTicket == ""
    ; Preserve the updater's normal shutdown and retry protocol.
    !insertmacro IS_POWERSHELL_AVAILABLE
    !insertmacro _CHECK_APP_RUNNING
  ${Else}
    ; Interactive /S must never silently accept the stock force-close dialog.
    ${nsProcess::FindProcess} "${APP_EXECUTABLE_FILENAME}" $0
    ${If} $0 == 0
      SetErrorLevel 32
      Quit
    ${EndIf}
  ${EndIf}
!macroend

!macro hbsSignal STAGE
  ${If} $hbsTicket != ""
    System::Call 'kernel32::OpenEventW(i 2, i 0, w "$hbsTicket-${STAGE}") p.r0'
    ${If} $0 != 0
      System::Call 'kernel32::SetEvent(p r0)'
      System::Call 'kernel32::CloseHandle(p r0)'
    ${EndIf}
  ${EndIf}
!macroend

!macro customInstallMode
  StrCpy $isForceCurrentInstall "1"
!macroend

!macro customHeader
  ; The stock directory page is gone. Restore the build flag for
  ; setIsTryToKeepShortcuts so a manual reinstall honors the checkbox.
  !define allowToChangeInstallationDirectory
  LangString HbsShellError ${LANG_ENGLISH} "Could not open HongBaoShu Setup. Check the Windows .NET Framework installation."
  LangString HbsShellError ${LANG_SIMPCHINESE} "无法打开鸿宝书安装器，请检查 Windows .NET Framework 安装。"
  LangString HbsMarkdownDesc ${LANG_ENGLISH} "Markdown Document"
  LangString HbsMarkdownDesc ${LANG_SIMPCHINESE} "Markdown 文档"
  LangString HbsOpenWithLabel ${LANG_ENGLISH} "Open with HongBaoShu"
  LangString HbsOpenWithLabel ${LANG_SIMPCHINESE} "用鸿宝书打开"
!macroend

!macro customInstall
  !insertmacro hbsSignal finishing
  ; Register HongBaoShu in Markdown "Open with" (OpenWithProgids) without clobbering user default apps.
  WriteRegStr SHELL_CONTEXT "Software\Classes\HongBaoShu.Markdown" "" "$(HbsMarkdownDesc)"
  WriteRegStr SHELL_CONTEXT "Software\Classes\HongBaoShu.Markdown" "FriendlyTypeName" "$(HbsMarkdownDesc)"
  WriteRegStr SHELL_CONTEXT "Software\Classes\HongBaoShu.Markdown" "AppUserModelID" "${APP_ID}"
  WriteRegStr SHELL_CONTEXT "Software\Classes\HongBaoShu.Markdown\DefaultIcon" "" "$appExe,0"
  WriteRegStr SHELL_CONTEXT "Software\Classes\HongBaoShu.Markdown\shell" "" "open"
  WriteRegStr SHELL_CONTEXT "Software\Classes\HongBaoShu.Markdown\shell\open" "" "$(HbsOpenWithLabel)"
  WriteRegStr SHELL_CONTEXT "Software\Classes\HongBaoShu.Markdown\shell\open" "Icon" "$appExe"
  WriteRegStr SHELL_CONTEXT "Software\Classes\HongBaoShu.Markdown\shell\open\command" "" "$\"$appExe$\" -- $\"%1$\""

  WriteRegStr SHELL_CONTEXT "Software\Classes\Applications\${APP_EXECUTABLE_FILENAME}" "FriendlyAppName" "${PRODUCT_NAME}"
  WriteRegStr SHELL_CONTEXT "Software\Classes\Applications\${APP_EXECUTABLE_FILENAME}" "AppUserModelID" "${APP_ID}"
  WriteRegStr SHELL_CONTEXT "Software\Classes\Applications\${APP_EXECUTABLE_FILENAME}\DefaultIcon" "" "$appExe,0"
  WriteRegStr SHELL_CONTEXT "Software\Classes\Applications\${APP_EXECUTABLE_FILENAME}\shell\open\command" "" "$\"$appExe$\" -- $\"%1$\""

  WriteRegStr SHELL_CONTEXT "Software\Classes\Applications\${APP_EXECUTABLE_FILENAME}\SupportedTypes" ".md" ""
  WriteRegStr SHELL_CONTEXT "Software\Classes\Applications\${APP_EXECUTABLE_FILENAME}\SupportedTypes" ".markdown" ""
  WriteRegStr SHELL_CONTEXT "Software\Classes\Applications\${APP_EXECUTABLE_FILENAME}\SupportedTypes" ".mdown" ""
  WriteRegStr SHELL_CONTEXT "Software\Classes\Applications\${APP_EXECUTABLE_FILENAME}\SupportedTypes" ".mkd" ""
  WriteRegStr SHELL_CONTEXT "Software\Classes\Applications\${APP_EXECUTABLE_FILENAME}\SupportedTypes" ".mdx" ""

  WriteRegNone SHELL_CONTEXT "Software\Classes\.md\OpenWithProgids" "HongBaoShu.Markdown"
  WriteRegNone SHELL_CONTEXT "Software\Classes\.markdown\OpenWithProgids" "HongBaoShu.Markdown"
  WriteRegNone SHELL_CONTEXT "Software\Classes\.mdown\OpenWithProgids" "HongBaoShu.Markdown"
  WriteRegNone SHELL_CONTEXT "Software\Classes\.mkd\OpenWithProgids" "HongBaoShu.Markdown"
  WriteRegNone SHELL_CONTEXT "Software\Classes\.mdx\OpenWithProgids" "HongBaoShu.Markdown"

  System::Call 'shell32::SHChangeNotify(i, i, i, i) v (0x08000000, 0, 0, 0)'
  ReadRegStr $1 HKCU "${INSTALL_REGISTRY_KEY}" InstallLocation
  ${If} $1 != $INSTDIR
  ${OrIfNot} ${FileExists} "$appExe"
  ${OrIfNot} ${FileExists} "$INSTDIR\${UNINSTALL_FILENAME}"
    SetErrorLevel 2
    Quit
  ${EndIf}
  !insertmacro hbsSignal complete
!macroend

!else

!macro customUnInstall
  ${IfNot} ${isUpdated}
    DeleteRegValue SHELL_CONTEXT "Software\Classes\.md\OpenWithProgids" "HongBaoShu.Markdown"
    DeleteRegValue SHELL_CONTEXT "Software\Classes\.markdown\OpenWithProgids" "HongBaoShu.Markdown"
    DeleteRegValue SHELL_CONTEXT "Software\Classes\.mdown\OpenWithProgids" "HongBaoShu.Markdown"
    DeleteRegValue SHELL_CONTEXT "Software\Classes\.mkd\OpenWithProgids" "HongBaoShu.Markdown"
    DeleteRegValue SHELL_CONTEXT "Software\Classes\.mdx\OpenWithProgids" "HongBaoShu.Markdown"
    DeleteRegKey SHELL_CONTEXT "Software\Classes\HongBaoShu.Markdown"
    DeleteRegKey SHELL_CONTEXT "Software\Classes\Applications\${APP_EXECUTABLE_FILENAME}"

    DeleteRegValue HKCU "Software\Classes\.md\OpenWithProgids" "HongBaoShu.Markdown"
    DeleteRegValue HKCU "Software\Classes\.markdown\OpenWithProgids" "HongBaoShu.Markdown"
    DeleteRegValue HKCU "Software\Classes\.mdown\OpenWithProgids" "HongBaoShu.Markdown"
    DeleteRegValue HKCU "Software\Classes\.mkd\OpenWithProgids" "HongBaoShu.Markdown"
    DeleteRegValue HKCU "Software\Classes\.mdx\OpenWithProgids" "HongBaoShu.Markdown"
    DeleteRegKey HKCU "Software\Classes\HongBaoShu.Markdown"
    DeleteRegKey HKCU "Software\Classes\Applications\${APP_EXECUTABLE_FILENAME}"
  ${EndIf}
!macroend

!endif
