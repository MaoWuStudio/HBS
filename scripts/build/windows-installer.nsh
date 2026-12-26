; SPDX-License-Identifier: MPL-2.0
!ifndef BUILD_UNINSTALLER

; Keep electron-builder's registered install location and /D override. For a new
; installation, use the product filename under the Windows user programs folder.
!define /redef APP_FILENAME "${PRODUCT_FILENAME}"

; NSIS still owns registration and shortcuts. Only the permanent launcher is
; installed at the root. The archive is embedded once, in hbsExtract.
!define APP_BUILD_DIR "${PROJECT_DIR}\build\installer\launcher"
!undef allowToChangeInstallationDirectory
!include "getProcessInfo.nsh"
Var pid
Var hbsTicket
Var hbsSlot
Var hbsRoot
Var hbsStage

!macro hbsEnv NAME VALUE
  System::Call 'kernel32::SetEnvironmentVariableW(w "HBS_SETUP_${NAME}", w "${VALUE}")'
!macroend

!macro hbsWorker ARGS
  ClearErrors
  ExecWait '"$PLUGINSDIR\HbsUpdate.exe" ${ARGS}' $0
  ${If} ${Errors}
    SetErrorLevel 2
    Quit
  ${ElseIf} $0 != 0
    SetErrorLevel $0
    Quit
  ${EndIf}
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
  ReadEnvStr $hbsStage HBS_SETUP_STAGE
  ${If} $hbsStage != ""
    ; The intentionally invalid target stops older packages from performing
    ; a foreground install when a new client asks only for extraction.
    !insertmacro hbsEnv TICKET ""
  ${EndIf}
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
  ${If} ${isUpdated}
    ; A stale registration must never turn a background update into a
    ; fresh installation or invoke an old recursive uninstaller.
    ${If} $perUserInstallationFolder != $INSTDIR
    ${OrIfNot} ${FileExists} "$INSTDIR\${APP_EXECUTABLE_FILENAME}"
    ${OrIfNot} ${FileExists} "$INSTDIR\${UNINSTALL_FILENAME}"
      SetErrorLevel 123
      Quit
    ${EndIf}
  ${EndIf}
  ${If} $hbsStage != ""
    Call hbsExtract
    ; No shutdown check, registration, cache promotion or pointer switch here.
    SetErrorLevel 0
    Quit
  ${EndIf}
!macroend

!macro customCheckAppRunning
  ${If} ${isUpdated}
    ; Legacy clients invoke the installer from their final quit hook. An open
    ; executable will prevent replacement without terminating another process.
  ${ElseIf} $hbsTicket == ""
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
  Call hbsExtract
  !insertmacro hbsWorker "install $hbsSlot"
  StrCpy $0 0
  ${If} $perUserInstallationFolder == $INSTDIR
  ${AndIf} ${FileExists} "$INSTDIR\${UNINSTALL_FILENAME}"
    StrCpy $0 1
  ${EndIf}
  ${If} $0 == 1
  ${OrIf} ${isUpdated}
    ; Includes 1.0.x clients calling the installer with --updated. Keep the
    ; shell registration and return before uninstallOldVersion.
    !insertmacro hbsSignal finishing
    ${IfNot} ${isUpdated}
    ${AndIfNot} ${isNoDesktopShortcut}
      CreateShortCut "$newDesktopLink" "$appExe" "" "$appExe" 0 "" "" "${APP_DESCRIPTION}"
      WinShell::SetLnkAUMI "$newDesktopLink" "${APP_ID}"
    ${EndIf}
    !insertmacro hbsSignal complete
    ${If} ${isForceRun}
      ${StdUtils.ExecShellAsUser} $0 "$appExe" "open" "--updated"
    ${EndIf}
    SetErrorLevel 0
    Quit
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
  Function hbsExtract
    File "/oname=$PLUGINSDIR\HbsUpdate.exe" "${APP_BUILD_DIR}\${APP_EXECUTABLE_FILENAME}"
    File "/oname=$PLUGINSDIR\payload.sha256" "${PROJECT_DIR}\build\installer\payload.sha256"
    !insertmacro hbsEnv GUID "${APP_GUID}"
    !insertmacro hbsWorker "prepare"
    ReadINIStr $hbsSlot "$PLUGINSDIR\stage.ini" "update" "id"
    ${If} $hbsSlot == ""
      SetErrorLevel 123
      Quit
    ${EndIf}
    StrCpy $hbsRoot $INSTDIR
    StrCpy $INSTDIR "$hbsRoot\versions\$hbsSlot"
    ClearErrors
    SetOutPath "$INSTDIR"
    ${If} ${Errors}
      SetErrorLevel 5
      Quit
    ${EndIf}
    SetCompress off
    File "/oname=$PLUGINSDIR\app-64.7z" "${APP_64}"
    !ifdef COMPRESS
      SetCompress "${COMPRESS}"
    !endif
    Nsis7z::Extract "$PLUGINSDIR\app-64.7z"
    !ifmacrodef customFiles_x64
      !insertmacro customFiles_x64
    !endif
    StrCpy $INSTDIR $hbsRoot
    SetOutPath "$INSTDIR"
    !insertmacro hbsWorker "seal $hbsSlot"
  FunctionEnd

  ; The stock directory page is gone. Restore the build flag for
  ; setIsTryToKeepShortcuts so a manual reinstall honors the checkbox.
  !define allowToChangeInstallationDirectory
  LangString HbsShellError ${LANG_ENGLISH} "Could not open HongBaoShu Setup. Check the Windows .NET Framework installation."
  LangString HbsShellError ${LANG_SIMPCHINESE} "无法打开鸿宝书安装器，请检查 Windows .NET Framework 安装。"
  LangString HbsShellError ${LANG_TRADCHINESE} "無法開啟鴻寶書安裝程式，請檢查 Windows .NET Framework 安裝。"
  LangString HbsShellError ${LANG_JAPANESE} "HongBaoShu セットアップを開けませんでした。Windows .NET Framework のインストールを確認してください。"
  LangString HbsShellError ${LANG_KOREAN} "HongBaoShu 설치 관리자를 열 수 없습니다. Windows .NET Framework 설치를 확인하세요."
  LangString HbsShellError ${LANG_FRENCH} "Impossible d'ouvrir le programme d'installation HongBaoShu. Vérifiez l'installation de Windows .NET Framework."
  LangString HbsShellError ${LANG_GERMAN} "HongBaoShu-Setup konnte nicht geöffnet werden. Prüfen Sie die Windows .NET Framework-Installation."
  LangString HbsShellError ${LANG_SPANISHINTERNATIONAL} "No se pudo abrir el instalador de HongBaoShu. Comprueba la instalación de Windows .NET Framework."
  LangString HbsShellError ${LANG_RUSSIAN} "Не удалось открыть установщик HongBaoShu. Проверьте установку Windows .NET Framework."
  LangString HbsShellError ${LANG_PORTUGUESEBR} "Não foi possível abrir o instalador do HongBaoShu. Verifique a instalação do Windows .NET Framework."
  LangString HbsShellError ${LANG_ITALIAN} "Impossibile aprire il programma di installazione di HongBaoShu. Verifica l'installazione di Windows .NET Framework."
  LangString HbsMarkdownDesc ${LANG_ENGLISH} "Markdown Document"
  LangString HbsMarkdownDesc ${LANG_SIMPCHINESE} "Markdown 文档"
  LangString HbsMarkdownDesc ${LANG_TRADCHINESE} "Markdown 文件"
  LangString HbsMarkdownDesc ${LANG_JAPANESE} "Markdown ドキュメント"
  LangString HbsMarkdownDesc ${LANG_KOREAN} "Markdown 문서"
  LangString HbsMarkdownDesc ${LANG_FRENCH} "Document Markdown"
  LangString HbsMarkdownDesc ${LANG_GERMAN} "Markdown-Dokument"
  LangString HbsMarkdownDesc ${LANG_SPANISHINTERNATIONAL} "Documento Markdown"
  LangString HbsMarkdownDesc ${LANG_RUSSIAN} "Документ Markdown"
  LangString HbsMarkdownDesc ${LANG_PORTUGUESEBR} "Documento Markdown"
  LangString HbsMarkdownDesc ${LANG_ITALIAN} "Documento Markdown"
  LangString HbsOpenWithLabel ${LANG_ENGLISH} "Open with HongBaoShu"
  LangString HbsOpenWithLabel ${LANG_SIMPCHINESE} "用鸿宝书打开"
  LangString HbsOpenWithLabel ${LANG_TRADCHINESE} "用鴻寶書開啟"
  LangString HbsOpenWithLabel ${LANG_JAPANESE} "HongBaoShu で開く"
  LangString HbsOpenWithLabel ${LANG_KOREAN} "HongBaoShu(으)로 열기"
  LangString HbsOpenWithLabel ${LANG_FRENCH} "Ouvrir avec HongBaoShu"
  LangString HbsOpenWithLabel ${LANG_GERMAN} "Mit HongBaoShu öffnen"
  LangString HbsOpenWithLabel ${LANG_SPANISHINTERNATIONAL} "Abrir con HongBaoShu"
  LangString HbsOpenWithLabel ${LANG_RUSSIAN} "Открыть в HongBaoShu"
  LangString HbsOpenWithLabel ${LANG_PORTUGUESEBR} "Abrir com HongBaoShu"
  LangString HbsOpenWithLabel ${LANG_ITALIAN} "Apri con HongBaoShu"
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
