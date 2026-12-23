; Migration tools — Setup.exe (ไฟล์เดียว)
;
; Inno Setup ใช้เป็นแค่ตัวห่อ: แตก payload (โฟลเดอร์แอปทั้งชุด) ลง temp แล้วเปิดตัวติดตั้งของแอปเอง
; (MigrationTools.exe --installer → หน้าการ์ดแบบ M HUB, electron/installer.js) แล้วจบโดยไม่แสดง wizard ของ Inno
; argument ของ Inno ที่ระบบอัปเดตในแอปใช้ยังใช้ได้: /VERYSILENT → --silent, /launch=1 → --launch, /DIR= /LOG=
;
; build: npm run build:app && npm run build:installer  (build-installer.js สร้าง dist\payload.tar ให้ก่อน)
#ifndef AppVersion
  #define AppVersion "1.0.0"
#endif

[Setup]
AppId={{9F0E7B2A-6A31-4C8D-8E54-1B7C5D2A90F4}
AppName=Migration tools
AppVersion={#AppVersion}
CreateAppDir=no
Uninstallable=no
PrivilegesRequired=lowest
OutputDir=..\dist
OutputBaseFilename=MigrationTools-Setup-{#AppVersion}
SetupIconFile=..\public\app-icon.ico
Compression=lzma2/max
SolidCompression=yes
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible

[Files]
Source: "..\dist\payload.tar"; DestDir: "{tmp}"; Flags: dontcopy

[Code]
function InitializeSetup: Boolean;
var
  Dir, Args, Value: String;
  Code: Integer;
begin
  Result := False; // ไม่เปิด wizard ของ Inno — ส่งต่อให้ตัวติดตั้งของแอป
  ExtractTemporaryFile('payload.tar');
  Dir := ExpandConstant('{tmp}\app');
  ForceDirectories(Dir);
  if not Exec(ExpandConstant('{sys}\tar.exe'), '-xf "' + ExpandConstant('{tmp}\payload.tar') + '" -C "' + Dir + '"',
              '', SW_HIDE, ewWaitUntilTerminated, Code) or (Code <> 0) then
  begin
    MsgBox('Could not unpack the installer files.', mbError, MB_OK);
    Exit;
  end;

  Args := '--installer';
  if WizardSilent then Args := Args + ' --silent';
  if ExpandConstant('{param:launch|0}') = '1' then Args := Args + ' --launch';
  if ExpandConstant('{param:update|0}') = '1' then Args := Args + ' --update';
  Value := ExpandConstant('{param:dir|}');
  if Value <> '' then Args := Args + ' "--dir=' + Value + '"';
  Value := ExpandConstant('{param:log|}');
  if Value <> '' then Args := Args + ' "--log=' + Value + '.app.log"'; // Inno เขียน /LOG ไฟล์เดิมอยู่ — ของตัวติดตั้งแยกไฟล์

  if not Exec(Dir + '\MigrationTools.exe', Args, Dir, SW_SHOWNORMAL, ewWaitUntilTerminated, Code) then
    MsgBox('Could not start the installer.', mbError, MB_OK);
end;
