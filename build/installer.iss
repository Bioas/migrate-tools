; Nipa Ops Console — Windows installer (Inno Setup 6)
; build: npm run build:installer   (ต้อง npm run build:exe ก่อน)
#ifndef AppVersion
  #define AppVersion "1.0.0"
#endif

[Setup]
AppId={{6C1D2B7E-4F3A-4E0B-9A55-2D7B0C8E41A3}
AppName=Nipa Ops Console
AppVersion={#AppVersion}
AppPublisher=Nipa Ops
; ติดตั้งแบบ per-user — ไม่ต้องใช้สิทธิ์ admin และ .env ข้าง .exe แก้ไขได้
PrivilegesRequired=lowest
PrivilegesRequiredOverridesAllowed=dialog
DefaultDirName={autopf}\Nipa Ops Console
DefaultGroupName=Nipa Ops Console
DisableProgramGroupPage=yes
OutputDir=..\dist
OutputBaseFilename=NipaOpsConsole-Setup-{#AppVersion}
SetupIconFile=..\public\app-icon.ico
UninstallDisplayIcon={app}\NipaOpsConsole.exe
Compression=lzma2/max
SolidCompression=yes
WizardStyle=modern
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
CloseApplications=yes
RestartApplications=no

[Tasks]
Name: "desktopicon"; Description: "{cm:CreateDesktopIcon}"; GroupDescription: "{cm:AdditionalIcons}"

[Files]
Source: "..\dist\NipaOpsConsole.exe"; DestDir: "{app}"; Flags: ignoreversion

[Icons]
Name: "{autoprograms}\Nipa Ops Console"; Filename: "{app}\NipaOpsConsole.exe"
Name: "{autodesktop}\Nipa Ops Console"; Filename: "{app}\NipaOpsConsole.exe"; Tasks: desktopicon

[Run]
Filename: "{app}\NipaOpsConsole.exe"; Description: "{cm:LaunchProgram,Nipa Ops Console}"; Flags: nowait postinstall skipifsilent
; อัปเดตจากในโปรแกรม: /launch=1 → เปิดโปรแกรมใหม่เองหลังติดตั้ง
Filename: "{app}\NipaOpsConsole.exe"; Flags: nowait; Check: LaunchRequested

[Code]
function LaunchRequested: Boolean;
begin
  Result := ExpandConstant('{param:launch|0}') = '1';
end;

// ข้อมูลผู้ใช้ (%APPDATA%\Nipa Ops Console) ไม่ถูกลบตอน uninstall
