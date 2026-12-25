; Tether Windows Installer (NSIS v3 · MUI2 · Unicode · LZMA Solid)
; Builds dist\Tether-Setup-1.2.5.exe with embedded Logo 01 icon, Start Menu & Desktop shortcuts,
; per-user zero-UAC install, Add/Remove Programs registration, and clean upgrade/uninstall.

Unicode True
SetCompressor /SOLID lzma

!include "MUI2.nsh"
!include "FileFunc.nsh"

!define APP_NAME        "Tether"
!define APP_PUBLISHER   "Tether"
!define APP_VERSION     "1.3.0"
!define APP_EXE         "tether.exe"
!define APP_UNINST_KEY  "Software\Microsoft\Windows\CurrentVersion\Uninstall\Tether"
!define APP_DESC        "Post-Quantum P2P E2EE File Transfer & Live Workspace"

Name "${APP_NAME} ${APP_VERSION}"
OutFile "..\dist\Tether-Setup-${APP_VERSION}.exe"
InstallDir "$LOCALAPPDATA\Programs\${APP_NAME}"
InstallDirRegKey HKCU "${APP_UNINST_KEY}" "InstallLocation"
RequestExecutionLevel user
BrandingText "${APP_NAME} ${APP_VERSION} - Post-Quantum P2P E2EE"

; Version Information embedded on the Setup executable itself
VIProductVersion "1.3.0.0"
VIAddVersionKey "ProductName"     "${APP_NAME}"
VIAddVersionKey "FileDescription" "${APP_NAME} Setup - ${APP_DESC}"
VIAddVersionKey "CompanyName"     "${APP_PUBLISHER}"
VIAddVersionKey "FileVersion"     "${APP_VERSION}.0"
VIAddVersionKey "ProductVersion"  "${APP_VERSION}"
VIAddVersionKey "LegalCopyright"  "MIT License"

; Modern UI 2 Icons & Wizard Config
!define MUI_ICON "tether.ico"
!define MUI_UNICON "tether.ico"
!define MUI_ABORTWARNING
!define MUI_FINISHPAGE_RUN "$INSTDIR\${APP_EXE}"
!define MUI_FINISHPAGE_RUN_PARAMETERS "--app"
!define MUI_FINISHPAGE_RUN_TEXT "Launch ${APP_NAME} now"

; Installer Pages
!insertmacro MUI_PAGE_WELCOME
!insertmacro MUI_PAGE_COMPONENTS
!insertmacro MUI_PAGE_DIRECTORY
!insertmacro MUI_PAGE_INSTFILES
!insertmacro MUI_PAGE_FINISH

; Uninstaller Pages
!insertmacro MUI_UNPAGE_CONFIRM
!insertmacro MUI_UNPAGE_INSTFILES

; Languages (Vietnamese & English)
!insertmacro MUI_LANGUAGE "Vietnamese"
!insertmacro MUI_LANGUAGE "English"

Section "${APP_NAME} (Core App)" SecCore
  SectionIn RO

  ; Gracefully stop any existing Tether instance so upgrades never fail on locked exe
  nsExec::ExecToStack 'taskkill /F /IM ${APP_EXE}'
  Pop $0
  Pop $1
  Sleep 250

  SetOutPath "$INSTDIR"
  Delete "$INSTDIR\${APP_EXE}.old"
  Rename "$INSTDIR\${APP_EXE}" "$INSTDIR\${APP_EXE}.old"
  File "..\tether.exe"
  File "tether.ico"
  File "..\README.md"
  SetOutPath "$INSTDIR\docs\screenshots"
  File "..\docs\screenshots\*.png"
  SetOutPath "$INSTDIR"

  ; Start Menu shortcuts
  CreateDirectory "$SMPROGRAMS\${APP_NAME}"
  CreateShortCut "$SMPROGRAMS\${APP_NAME}\${APP_NAME}.lnk" \
    "$INSTDIR\${APP_EXE}" "--app" "$INSTDIR\tether.ico" 0 SW_SHOWNORMAL "" "${APP_DESC}"
  CreateShortCut "$SMPROGRAMS\${APP_NAME}\${APP_NAME} (Browser).lnk" \
    "$INSTDIR\${APP_EXE}" "--open" "$INSTDIR\tether.ico" 0 SW_SHOWMINIMIZED "" "Open ${APP_NAME} in default browser"
  CreateShortCut "$SMPROGRAMS\${APP_NAME}\Uninstall ${APP_NAME}.lnk" \
    "$INSTDIR\Uninstall.exe" "" "$INSTDIR\tether.ico" 0

  ; Write Uninstaller & Windows Installed Apps registration
  WriteUninstaller "$INSTDIR\Uninstall.exe"
  ${GetSize} "$INSTDIR" "/S=0K" $0 $1 $2
  IntFmt $0 "0x%08X" $0

  WriteRegStr   HKCU "${APP_UNINST_KEY}" "DisplayName"     "${APP_NAME}"
  WriteRegStr   HKCU "${APP_UNINST_KEY}" "DisplayVersion"  "${APP_VERSION}"
  WriteRegStr   HKCU "${APP_UNINST_KEY}" "Publisher"       "${APP_PUBLISHER}"
  WriteRegStr   HKCU "${APP_UNINST_KEY}" "DisplayIcon"     "$INSTDIR\tether.ico"
  WriteRegStr   HKCU "${APP_UNINST_KEY}" "InstallLocation" "$INSTDIR"
  WriteRegStr   HKCU "${APP_UNINST_KEY}" "UninstallString" '"$INSTDIR\Uninstall.exe"'
  WriteRegStr   HKCU "${APP_UNINST_KEY}" "QuietUninstallString" '"$INSTDIR\Uninstall.exe" /S'
  WriteRegDWORD HKCU "${APP_UNINST_KEY}" "NoModify"        1
  WriteRegDWORD HKCU "${APP_UNINST_KEY}" "NoRepair"        1
  WriteRegDWORD HKCU "${APP_UNINST_KEY}" "EstimatedSize"   $0
SectionEnd

Section "Desktop Shortcut" SecDesktop
  CreateShortCut "$DESKTOP\${APP_NAME}.lnk" \
    "$INSTDIR\${APP_EXE}" "--app" "$INSTDIR\tether.ico" 0 SW_SHOWNORMAL "" "${APP_DESC}"
SectionEnd

Section /o "Start ${APP_NAME} with Windows (Background Server)" SecAutostart
  WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "${APP_NAME}" '"$INSTDIR\${APP_EXE}"'
SectionEnd

Section /o "Admin Remote Control Service (UAC & Lock Screen)" SecService
  nsExec::ExecToStack '"$INSTDIR\${APP_EXE}" --install-service'
  Pop $0
  Pop $1
SectionEnd

; Component descriptions
!insertmacro MUI_FUNCTION_DESCRIPTION_BEGIN
  !insertmacro MUI_DESCRIPTION_TEXT ${SecCore} "Install ${APP_NAME} single-binary P2P E2EE app, icon, and Start Menu shortcuts."
  !insertmacro MUI_DESCRIPTION_TEXT ${SecDesktop} "Create a ${APP_NAME} shortcut on your Desktop."
  !insertmacro MUI_DESCRIPTION_TEXT ${SecAutostart} "Automatically start the local ${APP_NAME} server when signing in to Windows."
  !insertmacro MUI_DESCRIPTION_TEXT ${SecService} "Install the optional TetherService Windows service (prompts UAC) for controlling Admin/UAC windows and the Lock Screen."
!insertmacro MUI_FUNCTION_DESCRIPTION_END

Section "Uninstall"
  nsExec::ExecToStack '"$INSTDIR\${APP_EXE}" --uninstall-service'
  Pop $0
  Pop $1
  nsExec::ExecToStack 'taskkill /F /IM ${APP_EXE}'
  Pop $0
  Pop $1
  Sleep 250

  Delete "$DESKTOP\${APP_NAME}.lnk"
  Delete "$SMPROGRAMS\${APP_NAME}\${APP_NAME}.lnk"
  Delete "$SMPROGRAMS\${APP_NAME}\${APP_NAME} (Browser).lnk"
  Delete "$SMPROGRAMS\${APP_NAME}\Uninstall ${APP_NAME}.lnk"
  RMDir  "$SMPROGRAMS\${APP_NAME}"

  Delete "$INSTDIR\${APP_EXE}"
  Delete "$INSTDIR\tether.ico"
  Delete "$INSTDIR\README.md"
  Delete "$INSTDIR\docs\screenshots\desktop.png"
  Delete "$INSTDIR\docs\screenshots\mobile-room.png"
  Delete "$INSTDIR\docs\screenshots\mobile-chat.png"
  Delete "$INSTDIR\docs\screenshots\mobile-preview.png"
  Delete "$INSTDIR\docs\screenshots\meeting.png"
  RMDir "$INSTDIR\docs\screenshots"
  RMDir "$INSTDIR\docs"
  Delete "$INSTDIR\Uninstall.exe"
  RMDir  "$INSTDIR"

  DeleteRegKey   HKCU "${APP_UNINST_KEY}"
  DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "${APP_NAME}"
SectionEnd
