# Migration tools

เว็บสำหรับติดตั้ง **Zabbix Agent 2** หรือ **Zabbix Proxy** บน VM (Ubuntu / Debian) ผ่าน SSH
กรอกแค่ IP, user, password แล้วกด "เริ่มติดตั้ง" ระบบจะ SSH เข้าไปติดตั้งให้เอง และแสดง log แบบสด ๆ
ไม่ต้องเอา script เข้าไปใน VM เองอีกต่อไป

## วิธีรัน

ต้องมี Node.js 18 ขึ้นไป

### ติดตั้งเป็นโปรแกรม (Windows — แนะนำ)

ส่ง `MigrationTools-Setup-<เวอร์ชัน>.exe` ไฟล์เดียวให้ทีม (ไม่ต้องมี Node.js) — ดับเบิลคลิก → หน้าการ์ดติดตั้ง (เลือกโฟลเดอร์ได้ → Install → Launch)

- ติดตั้งแบบ per-user ที่ `%LOCALAPPDATA%ProgramsMigration tools` ไม่ต้องใช้สิทธิ์ admin · ทางลัด Start menu + Desktop · ถอนได้จาก Settings → Apps (หน้าการ์ดถอน มีตัวเลือกลบข้อมูลผู้ใช้)
- ตัวโปรแกรมเป็น **Electron** — หน้าต่างของตัวเอง ไม่ใช้เบราว์เซอร์ · **เปิดได้จากโปรแกรมเท่านั้น** (เบราว์เซอร์ทั่วไปที่เข้า `127.0.0.1` ได้ 403 — ดู `lib/app-only.js`)
- ปิดหน้าต่างแล้ว server ปิดตามเอง (รอให้งานติดตั้งที่ค้างอยู่เสร็จก่อน) · เปิดซ้ำจะเด้งหน้าต่างเดิม
- ข้อมูล (settings, token, audit, `server.log`) อยู่ที่ `%APPDATA%Migration tools` — ติดตั้งทับ/ถอนแล้วข้อมูลยังอยู่ · `.env` (`PORT`, `HOST`, `WEB_USER` ...) วางข้าง ๆ `MigrationTools.exe`
- **project ที่เชื่อมต่อ**: ติ๊ก “จำ project นี้ไว้ในเครื่อง” (ค่าเริ่มต้น) แล้วโปรแกรมจะเชื่อมต่อให้เองทุกครั้งที่เปิด/หลังอัปเดต — secret เก็บใน `projects.json` ที่เข้ารหัสด้วย Windows (DPAPI, ถอดรหัสได้เฉพาะบัญชีผู้ใช้นี้บนเครื่องนี้) ปุ่ม “ตัดการเชื่อมต่อ” ลบที่จำไว้ด้วย · โหมดที่เข้ารหัสไม่ได้ (เช่น `npm start`) จะไม่จำ
- อัปเดตในแอป: เช็ก GitHub Releases ของ `updateRepo` ใน package.json (ดู `lib/updater.js`) → ปุ่ม “มีเวอร์ชันใหม่” → หน้าจอความคืบหน้า (ดาวน์โหลด % → ตรวจ sha256 → แตกไฟล์ → ตัวติดตั้งโหมดอัปเดตแสดง `เวอร์ชันเดิม → ใหม่` พร้อม % แล้วเปิดโปรแกรมใหม่เอง) · ถ้าสะดุดจะบอกขั้นที่ล้มและมีปุ่มลองใหม่
- Setup รับ argument แบบเงียบ: `/VERYSILENT /DIR=<โฟลเดอร์> /launch=1 /LOG=<ไฟล์>` · ตัวถอน: `MigrationTools.exe --uninstall [--silent]`
- ไฟล์ไม่ได้ sign — ครั้งแรก Windows SmartScreen อาจขึ้น "Windows protected your PC" → **More info → Run anyway** (หรือ sign ด้วย code-signing cert ขององค์กร)

### สร้าง Setup เอง (build)

```powershell
npm install
cd node_moduleselectron; node install.js; cd ....   # ครั้งแรกครั้งเดียว: npm บล็อก install script จึงโหลด Electron เอง
npm run build:app          # แพ็ก Electron เป็นโฟลเดอร์ distapp
npm run build:installer    # ห่อเป็น distMigrationTools-Setup-<เวอร์ชัน>.exe (ต้องมี Inno Setup 6: winget install JRSoftware.InnoSetup)
```

- Inno Setup เป็นแค่ตัวห่อไฟล์เดียว — หน้าตาตัวติดตั้ง/ถอนอยู่ใน `electron/installer.js` + `electron/installer/` (โหมด `--installer` / `--uninstall` ของตัวแอปเอง)
- ตอนพัฒนา: `npm run app` เปิดเป็นหน้าต่าง Electron (อ่านโค้ด/ข้อมูลจากโฟลเดอร์โปรเจกต์) · `npm start` เปิดเฉพาะ server

### ติดตั้งบน macOS

- โหลด `MigrationTools-<เวอร์ชัน>-mac-arm64.dmg` (Apple Silicon: M1/M2/M3/M4) หรือ `-mac-x64.dmg` (Intel) จาก GitHub Releases → เปิด .dmg → ลาก **Migration tools** ไปที่ **Applications**
- แอปเซ็นแบบ ad-hoc เท่านั้น (ไม่มี Apple Developer ID / notarization) ครั้งแรก macOS จะบล็อก "cannot be opened…" → **คลิกขวาที่แอป → Open → Open** หรือสั่ง `xattr -dr com.apple.quarantine "/Applications/Migration tools.app"` (ทำครั้งเดียว)
- ข้อมูล: `~/Library/Application Support/Migration tools` (`projects.json`, ไฟล์ `.env` ใช้ที่นี่) · โปรเจกต์ที่บันทึกไว้เข้ารหัสด้วยกุญแจในไฟล์ `projects.key` (ไม่ใช้ Keychain จึงไม่ถามรหัสผ่านหลังอัปเดต แต่ใครอ่านไฟล์ในบัญชีนี้ได้ก็ถอดรหัสได้ — ควรเปิด FileVault) · อัปเดตจากรุ่นที่ใช้ Keychain จะถามครั้งสุดท้ายหนึ่งครั้งเพื่อย้ายข้อมูล
- อัปเดตในแอปใช้ได้เหมือน Windows: โหลด `.zip` ของ arch ตัวเอง → แตกไฟล์ → สลับ `.app` เดิม (ถ้าสลับไม่สำเร็จจะคืนตัวเก่าและเปิดให้) — ต้องวางแอปไว้ในโฟลเดอร์ที่เขียนได้ (เช่น `/Applications`) และไม่ได้เปิดจากใน .dmg โดยตรง
- สร้างเอง (ต้องรันบน macOS หรือใช้ GitHub Actions `.github/workflows/macos.yml`):

```sh
npm install
node node_modules/electron/install.js            # ครั้งแรกครั้งเดียว
npm run build:app -- --platform=darwin --arch=arm64   # หรือ x64
npm run build:mac -- --arch=arm64                       # → dist/MigrationTools-<ver>-mac-arm64.dmg + .zip
```

### เปิดแบบ command line

```bash
cd zabbix-installer
npm install
npm start                 # เปิด http://127.0.0.1:3000
```

ให้คนอื่นในทีมเข้าใช้ได้ (ควรตั้ง user/password ของหน้าเว็บด้วยเสมอ):

```bash
HOST=0.0.0.0 PORT=3000 WEB_USER=admin WEB_PASS='ตั้งรหัสยาว ๆ' npm start
```

PowerShell:

```powershell
$env:HOST='0.0.0.0'; $env:WEB_USER='admin'; $env:WEB_PASS='ตั้งรหัสยาว ๆ'; npm start
```

| env | default | ความหมาย |
|---|---|---|
| `HOST` | `127.0.0.1` | IP ที่เว็บ listen (`0.0.0.0` = ทุก interface) |
| `PORT` | `3000` | port ของเว็บ |
| `WEB_USER` / `WEB_PASS` | (ว่าง) | ตั้งทั้งคู่เพื่อเปิด Basic Auth หน้าเว็บ |
| `ZBX_REPO_BASE` | `https://repo.zabbix.com/zabbix` | ใช้ดึงรายการ version มาแสดงในช่อง Zabbix version |

## การใช้งาน

เว็บแบ่งตาม **project** ของ Nipa Cloud:

```
Projects (หน้าแรก)  ──►  project ที่เลือก ──┬─ Zabbix           ติดตั้ง agent / proxy บนเครื่องใน project
                                           └─ Security Groups  จัดการ group / rule / เครื่องที่ใช้ group
ตั้งค่า (ไอคอนเฟือง)  ค่าเริ่มต้นของฟอร์ม + ค่าเฉพาะ project
```

1. หน้า **Projects**: กรอก Application Credential ID / Secret แล้วกดเชื่อมต่อ (ต่อได้หลาย project)
   แล้วกด **Zabbix** หรือ **Security Groups** ของ project นั้น — สลับ project ได้จากแถบด้านบน
2. แท็บ **Zabbix**: เลือกเครื่องจากรายชื่อเครื่องใน project — ระบบเติม IP ให้ (private หรือ public/floating IP
   ตามที่ตั้งไว้ กดเปลี่ยนได้) หรือกรอก IP เองก็ได้ จากนั้นกรอก password แล้วกด **ทดสอบการเชื่อมต่อ** (ไม่บังคับ)
   - ถ้าใช้ private IP เครื่องที่รันเว็บต้องอยู่วงเดียวกันหรือต่อ VPN ของ project ไว้
3. เลือก **Zabbix Agent 2** หรือ **Zabbix Proxy** และ version — ค่า Server / ServerActive / Proxy ถูกเติมจากหน้าตั้งค่า
4. กด **ติดตั้ง** แล้วดู log ด้านขวา เมื่อติดตั้งเสร็จจะแสดงค่าที่ต้องนำไปตั้งบน Zabbix Server
   (Host name ของ agent หรือ Proxy name / PSK identity / PSK / IP สาธารณะของ proxy) พร้อมปุ่มคัดลอก
5. ประวัติงานแยกตาม project กดดู log ย้อนหลังหรือดาวน์โหลด log ได้ (เก็บในหน่วยความจำของ server 24 ชม.)

### ตั้งค่า

หน้า **ตั้งค่า** (ไอคอนเฟืองมุมขวาบน) บันทึกที่ `data/settings.json` บน server — ไม่มีรหัสผ่านหรือ secret

- ค่าเริ่มต้นของฟอร์ม Zabbix: service, version, SSH user / port, Agent Server / ServerActive, Firewall, Proxy server / mode / encryption
- เครื่องใน project: ใช้ private หรือ public IP เมื่อเลือกเครื่อง, ซ่อนเครื่องที่ไม่ได้เปิดอยู่
- ค่าเฉพาะ project: Agent Server / ServerActive, Proxy server, SSH user, IP ที่ใช้ — เว้นว่าง = ใช้ค่ากลาง
- ค่าระบบ (Nipa API URL, login หน้าเว็บ) แสดงอย่างเดียว แก้ด้วย env แล้ว start server ใหม่

### สถานะ VPN

ชิปบนแถบบนบอกตลอดเวลาว่าเครื่องที่รันโปรแกรมต่อ VPN แล้วหรือยัง (คลิกดูรายละเอียด + กด "ตรวจใหม่")

- ตัดสินจาก **ไปถึงปลายทางได้ไหม** — ลองต่อ TCP ไปยังเครื่อง admin / Zabbix API / Nipa API ตามที่ตั้งค่าไว้ (host มาจากค่าตั้งค่าเท่านั้น ไม่รับจากเบราว์เซอร์)
  การเจอ adapter VPN ในเครื่อง (Fortinet, OpenVPN, WireGuard ฯลฯ) เป็นข้อมูลเสริมไว้แยก "ยังไม่ได้ต่อ VPN" ออกจาก "ต่อแล้วแต่ไปไม่ถึง"
- ปลายทางเป็น IP วงภายใน (10.x / 172.16–31.x / 192.168.x / 100.64.x) หรือชื่อที่ resolve ไม่ได้ = **ต้องใช้ VPN** · IP สาธารณะ (เช่น Nipa Cloud API) = ไม่ต้อง
- สถานะ: เขียว = ไปถึงครบ · เหลือง = เจอ VPN แต่ไปถึงไม่ครบ · แดง = ยังไม่ได้ต่อ · เทา = ไม่มีปลายทางภายในให้ตรวจ

| หน้า | ฟังก์ชัน | ต้องใช้ VPN เมื่อ |
|---|---|---|
| Projects · VM · Security Groups | เชื่อมต่อ project, จัดการ VM / SG, ดูรายชื่อ user | ไม่ต้อง (ใช้ Nipa Cloud API สาธารณะ) |
| User | เพิ่ม / แก้ role / เอา user ออก | เสมอ ถ้าเครื่อง admin เป็น IP ภายใน |
| Zabbix | ทดสอบการเชื่อมต่อ / ติดตั้งผ่าน SSH | IP ของเครื่องเป็น IP ภายใน (ดูจาก host ที่เลือก หรือค่า "IP ที่ใช้ SSH") |
| Zabbix | ดูสถานะ monitor / สร้าง host ใน Zabbix | Zabbix API URL เป็นวงภายใน |
| ตั้งค่า | ทดสอบเครื่อง admin / Zabbix API | ตามปลายทางที่กรอก |

- หน้าที่มีฟังก์ชันต้องใช้ VPN แต่ยังไปไม่ถึงจะมีแถบเตือนใต้แถบบน · ปุ่มที่เกี่ยวข้องมีป้าย **VPN** และถามก่อนกดเมื่อยังไม่พร้อม (กด "ทำต่อ" ได้เสมอ เพราะผลตรวจอาจคลาดเคลื่อน)
- ตรวจซ้ำอัตโนมัติทุก 20 วินาที (ถ้ายังไม่ครบทุก 8 วินาที) · API: `GET /api/vpn` (`?refresh=1` = ตรวจใหม่)
- เพิ่มฟังก์ชันที่ต้องใช้ VPN: เพิ่มใน `FUNCTIONS` ของ `lib/vpn.js` แล้วใส่ `data-vpn="<id>"` ที่ปุ่มใน `index.html`

### User ของ project

แท็บ **User** แสดงว่าใครมี role อะไรใน project พร้อม user ID (ดึงจาก Nipa API ด้วย credential ของ project) — ค้นหา (email / user id / role), กรองตาม role (คลิก role ในตารางก็ได้), ดาวน์โหลดรายชื่อเป็น CSV และดูประวัติการเปลี่ยน user ที่ทำผ่านเว็บ

การเปลี่ยน user ทำผ่านเครื่อง admin แบบเดียวกับที่ทำด้วยมือ: SSH → `source openrc` → `openstack role add|remove --user<user-id> --project <project-id> <role>`

- **เพิ่ม user** ได้ครั้งละหลายคน (สูงสุด 30) และหลาย role — วาง email ทีละบรรทัด คั่นด้วย `,` `;` หรือ `ชื่อ <email>` จาก Outlook / Teams ก็ได้ · พิมพ์บางส่วน (เช่น `nan`) จะแนะนำ user ที่มีในระบบ จากรายชื่อทั้ง domain (`openstack user list` บนเครื่อง admin, cache 10 นาที — ถ้าดึงไม่ได้จะแนะนำจาก user project นี้แทน) ระบบตรวจทุกคนก่อน (ไม่พบบัญชี / มี role ครบแล้ว / บัญชีถูกปิด) แล้วเพิ่มเฉพาะคนที่พร้อม แสดงผลรายคน และกด "แก้ไขแล้วลองใหม่" กับคนที่ไม่สำเร็จได้
- **แก้ role** / **เอาออก** (ถอนทุก role) รายคน — แสดงคำสั่งให้ยืนยันก่อนรัน · ถอน role ของ user ที่เว็บใช้เชื่อมต่อ project ไม่ได้ และต้องเหลือ project_owner อย่างน้อย 1 คน
- **เพิ่มให้ project อื่น** — ระบุ project ID หรือชื่อ ไม่ต้องเชื่อมต่อ project นั้นในเว็บ
- ตั้งค่าที่หน้าตั้งค่า → **เครื่อง admin**: host, port, SSH user, path ของ openrc และ SSH password (เก็บใน `data/secrets.json` ไม่ส่งกลับไปที่เบราว์เซอร์)
- credential admin ใน openrc ไม่ออกจากเครื่อง admin · เว็บรันได้เฉพาะ `openstack token issue` / `project show` / `user list` / `user show` / `role assignment list` / `role add` / `role remove` ที่สร้างเอง (ทุก argument ถูก quote, email / role ถูกตรวจรูปแบบ)
- จำ host key ของเครื่อง admin ตั้งแต่เชื่อมต่อครั้งแรก — ถ้าเปลี่ยนจะไม่ยอมเชื่อมต่อ (ล้างได้จากหน้าตั้งค่า, เปลี่ยน host/port จะล้างให้เอง)
- หลังรันจะอ่าน role ซ้ำเพื่อยืนยันผลทุกครั้ง + บันทึก audit (`member.add` / `member.roles` / `member.remove`)
- ⚠ ใครที่เปิดเว็บได้ก็แก้ user ได้ — ถ้าเปิดให้เครื่องอื่นเข้า ควรตั้ง `WEB_USER` / `WEB_PASS`

### เครื่องไหนมี Zabbix แล้ว

รายการเครื่องในหน้า Zabbix แสดงป้ายสถานะจาก 2 แหล่ง:

- **Zabbix Server API** (แนะนำ — ครบทุกเครื่อง): ตั้ง URL (เช่น `https://stargazer.nipa.cloud`) และ API token ในหน้าตั้งค่า
  ระบบหา host ที่ interface ใช้ IP ของเครื่อง (private / public) ถ้าไม่เจอจะจับคู่จากชื่อเครื่อง รวมถึง proxy
  - token เก็บที่ `data/secrets.json` ฝั่ง server เท่านั้น ไม่ถูกส่งกลับไปที่เบราว์เซอร์ (หน้าเว็บรู้แค่ว่าตั้งไว้แล้วหรือยัง)
  - token ต้องมีสิทธิ์อ่าน host / proxy · รองรับ Zabbix 5.x–7.x · เครื่องที่รันเว็บต้องเข้าถึง Zabbix Server ได้
- **บันทึกของเว็บนี้** (`data/zabbix-hosts.json`): เครื่องที่ติดตั้งสำเร็จผ่านเว็บนี้ และเครื่องที่กด "ทดสอบการเชื่อมต่อ" (อ่าน package zabbix จากเครื่อง)

### สร้าง host ใน Zabbix หลังติดตั้ง agent

ในฟอร์มติดตั้ง agent ติ๊ก **"สร้าง host ใน Zabbix Server หลังติดตั้งสำเร็จ"** (ต้องตั้ง Zabbix Server API ก่อน)

- **Host group** = ชื่อ project ที่เปิดอยู่ (รูปแบบตั้งได้ในหน้าตั้งค่า เช่น `Nipa/{project}`) — ยังไม่มีใน Zabbix จะสร้างให้ (ต้องเป็น token ของ Super admin)
- **Template** เลือก Linux / Windows / กำหนดเอง — ชื่อ template ของแต่ละ OS ตั้งได้ในหน้าตั้งค่า
- **Proxy** ไม่บังคับ · token ต้องมีสิทธิ์เขียน host

หลังติดตั้งสำเร็จ server จะตรวจก่อน:
- มี host ชื่อเดียวกับ Host name ของเครื่องอยู่แล้ว → ไม่สร้างซ้ำ
- IP ของเครื่องถูก host อื่นใช้อยู่ → ไม่สร้าง (ให้คนตัดสินใจเอง)
- ไม่อย่างนั้นสร้าง host พร้อม interface agent (IP:10050), group, template และ proxy (Zabbix 7.x ใช้ `monitored_by`)

สร้างไม่สำเร็จ (เช่น group ไม่มีอยู่) งานติดตั้งยังนับว่าสำเร็จ — กด "ลองอีกครั้ง" / "สร้าง host ใน Zabbix" ในผลลัพธ์ของงานได้

## Windows (ติดตั้งผ่านสคริปต์)

Windows image ของ Nipa ไม่ได้เปิด SSH หรือ WinRM มาให้ ระบบจึงติดตั้งอัตโนมัติแบบ Linux ไม่ได้
หน้า Zabbix เลยตรวจ OS ของเครื่องจาก metadata (`os: windows` ของ Nipa API) แล้วสลับเป็นโหมด Windows:
ซ่อนช่อง SSH / password / sudo / ปุ่มทดสอบ และสร้าง **PowerShell script** พร้อมค่าจริงให้คัดลอกไปวางในเครื่อง

1. เลือกเครื่อง Windows **ทีละเครื่อง** (ถ้าเลือกหลายเครื่อง ระบบจะข้ามเครื่อง Windows และติดตั้งเฉพาะ Linux พร้อมบอกในกล่องยืนยัน)
2. ตรวจ **Host name** (ค่าเริ่มต้น = ชื่อเครื่อง) — ต้องตรงกับชื่อ host ใน Zabbix
3. เปิด **Console (noVNC)** หรือ RDP → เปิด PowerShell แบบ **Run as Administrator** → วางสคริปต์จากปุ่มคัดลอก (หรือรันไฟล์ .ps1)
4. กด **"สร้าง host ใน Zabbix"** (ต้องติ๊ก "สร้าง host ใน Zabbix" และตั้ง Zabbix API แล้ว) — template จะเป็น Windows ให้เอง

สคริปต์ทำอะไร: ดาวน์โหลด MSI จาก `cdn.zabbix.com` (`zabbix_agent2-<version>-latest-windows-amd64-openssl.msi`) →
`msiexec /qn SERVER=… SERVERACTIVE=… HOSTNAME=… LISTENPORT=10050 ENABLEPATH=1 SKIP=fw` → เขียนค่าเดียวกันลง `zabbix_agent2.conf`
→ เพิ่ม firewall rule TCP 10050 เฉพาะ IP ของ Server/Proxy → start service → ตรวจว่า port ฟังอยู่ · รันซ้ำได้ (อัปเกรด/ตั้งค่าใหม่)

ข้อจำกัด
- ต้องมีสิทธิ์ Administrator และเครื่องต้องออกเน็ตได้ — ถ้าไม่ได้ ให้โหลด MSI เองแล้วใส่ path ใน `$MsiPath` ของสคริปต์
- ไม่ติดตั้ง plugin MongoDB / MSSQL / PostgreSQL (บน Windows เป็น MSI แยก)
- ไม่มีช่องทางสั่งงานจากระยะไกล (SSH/WinRM) — ถ้าต้องการ zero-touch: เปิด OpenSSH + ปิด UAC token filtering,
  เปิด WinRM + `LocalAccountTokenFilterPolicy=1`, หรือฝัง agent ไว้ใน Image ด้วย cloudbase-init

## VM (Nipa Cloud API)

แท็บ **VM** แสดงเครื่องทั้งหมดใน project (Nova + Neutron + Cinder ผ่าน Application Credential ของ project) — ดูโค้ดที่ `lib/vms.js` / `public/vms.js`

- **รายการ** (หน้าละ 20 เครื่อง): สถานะ, spec (vCPU / RAM), volumes (ขนาดรวม / จำนวน / ประเภท — ชี้เพื่อดูทีละ volume), IP ภายใน / public IP, security group, วันที่สร้าง, quota ของ project (เครื่อง / vCPU / RAM) — ค้นหา (รวมชื่อ / ประเภท volume), กรองตามสถานะ, เรียงตามคอลัมน์, เมนู ⋯ ต่อเครื่อง (เปิด/ปิด, รีบูต, console, คัดลอก IP / ID, ลบ)
- **รายละเอียดเครื่อง** (`#/p/<project>/vms/<server-id>`): แถบสรุป (สถานะ + เวลาที่เปิดมา, spec, ดิสก์, IP ภายใน, public IP, OS) และแท็บ
  - **ภาพรวม** — ข้อมูลเครื่อง, เวลา (สร้าง / เปิดล่าสุด / แก้ไขล่าสุด), spec, การเข้าถึงจากภายนอก (port ที่เปิดให้ทุก IP + คำสั่ง SSH / RDP ให้คัดลอก)
  - **เครือข่าย & Security groups** — ตาราง Instance Port(s): port ID, IP ภายใน, network, public IP (+ ID), public network, MAC, สถานะ security group
    กดแถวเพื่อกาง port: subnet / gateway, ผูก / ปลด public IP และการ์ด security group **ของ port นั้น** (ใส่ / เอาออกราย port, กดการ์ดเพื่อดู rule ขาเข้า / ขาออก พร้อมเตือน port เสี่ยงที่เปิดให้ทุก IP)
  - **ดิสก์** — volume: ขนาด, ประเภท, device, สถานะ, เข้ารหัส, ลบพร้อมเครื่อง, ID
  - **Metadata** — แก้ / ลบ / เพิ่ม (metadata ของระบบแสดงแยก อ่านอย่างเดียว)
  - **ประวัติ** — จาก Nova (เวลา, การกระทำ, ผู้สั่ง, request ID) และที่ทำผ่านเว็บนี้
  - คำสั่ง: เปิด / ปิด / รีบูต (soft / hard), console (noVNC แท็บใหม่), พักเครื่อง, เปลี่ยน spec (resize → ยืนยัน / ย้อนกลับ), แก้ชื่อ / คำอธิบาย, ล็อก, ลบเครื่อง (ต้องพิมพ์ชื่อเครื่องยืนยัน)
- ระหว่างเครื่องเปลี่ยนสถานะ หน้าจะอัปเดตเองทุกไม่กี่วินาที
- metadata ของระบบ Nipa Cloud (`nc:*`, `hw_*`, `image_*` ฯลฯ — เช่นข้อมูล license / ราคา) แก้หรือลบจากเว็บนี้ไม่ได้
- ทุกคำสั่งบันทึก audit (`vm.<คำสั่ง>`) และ POST ต้องมาจากหน้าเว็บนี้ (ตรวจ Origin)

## Security Groups (Nipa Cloud API)

แท็บ **Security Groups** จัดการ security group ผ่าน Nipa Cloud public API (OpenStack: Keystone + Neutron)

1. เชื่อมต่อ project ที่หน้า **Projects** ด้วย **Application Credential ID** และ **Secret**
   - 1 credential ใช้ได้กับ 1 project เท่านั้น ถ้าต้องการหลาย project ให้เชื่อมต่อเพิ่ม แล้วสลับจากแถบด้านบน
   - **ไม่ต้องกรอกใหม่หลัง restart:** ใส่ `NIPA_APP_CRED_ID` / `NIPA_APP_CRED_SECRET` ใน `.env` (server โหลด `.env` เองตอน start)
     project นั้นจะเชื่อมต่อให้ทุก session อัตโนมัติ มีป้าย `.env` และตัดการเชื่อมต่อจากหน้าเว็บไม่ได้ — secret อ่านจาก env อยู่ใน memory เท่านั้น ไม่ถูกเขียนลงไฟล์อื่น
     ⚠ ทุกคนที่เปิดเว็บได้จะใช้ project นี้ได้ — ถ้าเปิดให้เครื่องอื่นเข้า (`HOST=0.0.0.0`) ควรตั้ง `WEB_USER` / `WEB_PASS`
   - secret เก็บใน memory ของ server ผูกกับ session ของเบราว์เซอร์ (cookie HttpOnly) ไม่เขียนลงดิสก์
     ไม่ส่งกลับมาที่เบราว์เซอร์ และหายเมื่อ restart server, กดตัดการเชื่อมต่อ หรือไม่ได้ใช้งาน 8 ชม.
2. ตารางจะแสดงทุก group พร้อม inbound rule ที่สำคัญ และจำนวนเครื่องที่ใช้ group นั้น
   - group ที่เปิด port ให้ทุก IP (0.0.0.0/0, ไม่นับ ICMP) จะมีป้าย "สาธารณะ"
   - กดที่ group เพื่อดู rule ทั้งหมดและรายชื่อเครื่องที่ใช้ group นั้น
3. **เพิ่ม rule**: ติ๊กเลือกหลาย group แล้วกด "เพิ่ม rule" หรือกด "+ เพิ่ม rule" ในแต่ละ group มีชุดสำเร็จรูป
   (Zabbix agent, SSH, HTTP/HTTPS ฯลฯ) และช่อง remote ใส่ได้หลาย IP/CIDR
   - **preset ของตัวเอง** (ป้าย ★): สร้าง / แก้ / ลบได้ที่ ตั้งค่า → "Preset ของ Security Group" หรือกด "+ บันทึกเป็น preset" ในหน้าเพิ่ม rule
     เก็บใน `data/settings.json` (ไปกับไฟล์ config ที่ดาวน์โหลด/อัปโหลดด้วย) · 1 แถว = port เดียวหรือช่วงเดียว · remote เว้นว่างได้ จะใช้ IP ที่กรอกตอนใช้
   - มี preset ตั้งต้น **Hystax** ตาม security group ที่ใช้อยู่จริงบน Nipa Cloud (TCP / 0.0.0.0/0 ทั้งหมด): ขาเข้า 4443, 12201, 30080-30082, 3260, 15000, 443, 80
     ขาออก 443, 80, 3260, 8774, 5000, 9696 — แก้หรือลบได้ · group ใหม่มี rule ขาออก "อนุญาตทั้งหมด" ติดมาด้วย ถ้าต้องการให้ขาออกเหลือเฉพาะในชุดนี้ให้ลบ 2 rule นั้นออก
   - **สร้าง group จาก preset**: ตอนกด "สร้าง group" เลือก preset ได้ — สร้างเสร็จจะเปิดหน้าเพิ่ม rule พร้อม port ของ preset
     กรอก IP ต้นทางแถวเดียวแล้วกด "ใช้ IP เดียวกันทุกแถว" จากนั้นตรวจ plan แล้วยืนยันตามปกติ
4. **ลบ rule**: ติ๊ก rule ในหน้ารายละเอียดของ group หรือเลือกหลาย group แล้วกด "ลบ rule ที่ตรงกัน"
   **ใส่ / เอา group ออกจากเครื่อง** ("+ เพิ่มเครื่อง" / "− เอาเครื่องออก"): เลือกเป็นราย IP — เครื่องที่มีหลาย IP (หลาย NIC) จะแยกเป็นแถวย่อยต่อ IP
   พร้อมชื่อ network, public IP และ group ปัจจุบันของ IP นั้น ติ๊กหัวข้อเครื่องเพื่อเลือกทุก IP ของเครื่อง
   (security group ผูกกับ port — IP หลายตัวใน port เดียวกันใช้ group ชุดเดียวกันเสมอ)
5. ก่อนเปลี่ยนแปลงทุกครั้ง ระบบจะแสดง **plan** ว่าจะเพิ่ม/ลบอะไรใน group ไหน รายการไหนข้ามเพราะมีอยู่แล้ว
   และกระทบกี่เครื่อง
   - ถ้ามีความเสี่ยง (เช่น เปิด SSH ให้ทุก IP, ลบ rule ขาออกทั้งหมด) หรือเปลี่ยน ≥ 10 รายการ ต้องพิมพ์ชื่อ project ยืนยัน
   - plan ใช้ได้ครั้งเดียวภายใน 15 นาที ระบบจะทำตาม plan ที่ตรวจแล้วเท่านั้น
6. ทุกการเปลี่ยนแปลงบันทึกใน `data/audit.jsonl` (เวลา, ผู้ใช้เว็บ, ผู้ใช้ Nipa, project, rule, ผลลัพธ์)
   และแสดงใน "การเปลี่ยนแปลงล่าสุด"

| env | default | ความหมาย |
|---|---|---|
| `NIPA_API_URL` | `https://cloud-api.nipa.cloud:5000` | Keystone endpoint |
| `NIPA_REGION` | (region แรกใน catalog) | region ที่ใช้ |
| `NIPA_APP_CRED_ID` / `NIPA_APP_CRED_SECRET` | (ว่าง) | เชื่อมต่อ project นี้ให้อัตโนมัติทุกครั้งที่ start server (เพิ่ม project อื่นด้วย `_2` ถึง `_9` เช่น `NIPA_APP_CRED_ID_2`) |

> ถ้าเปิดเว็บให้คนอื่นใช้ ต้องตั้ง `WEB_USER` / `WEB_PASS` เสมอ เพราะหน้านี้สั่งแก้ firewall ของเครื่องจริงได้

## Quota (เพิ่ม / ลด)

- หน้า **VM** มีส่วน **Quota ของ project** (พับเก็บได้) แสดง ใช้อยู่ / โควตา ของ Compute, Network, Volume อ่านด้วย Application Credential ของ project
- การปรับค่าต้องตั้งค่า **เครื่อง admin** ก่อน (เหมือนการเพิ่ม user): โปรแกรมรัน `openstack quota set` ผ่าน SSH โดยแสดงรายการและคำสั่งให้ยืนยันก่อน แล้วอ่านค่าใหม่มาตรวจ
- **project อื่น** ที่ไม่ได้เชื่อมต่อ: ปุ่ม "ปรับ quota" ในกลุ่ม "project อื่น" บนแถบบนของหน้าแรก หรือในหน้า VM (กลุ่มเดียวกันมีปุ่ม "เพิ่ม user") กรอก project ID หรือชื่อ (ไม่ต้องใส่ domain) แล้วอ่านและปรับผ่านเครื่อง admin ทั้งหมด
- ลดต่ำกว่าที่ใช้อยู่ไม่ได้ · เลือก "ไม่จำกัด" ได้ · RAM กรอกเป็น GB
- ยังไม่รองรับ Object Storage และรายการเฉพาะของ Nipa (ถ้าระบบส่งมาใน quota ของ Network จะแสดงให้ดูอย่างเดียว)

## การทำงานเบื้องหลัง

```
เว็บ ──SSH(password)──> VM
  1. ตรวจ OS / hostname / uid / package zabbix ที่มีอยู่
  2. ตรวจสิทธิ์ root: เป็น root อยู่แล้ว | sudo NOPASSWD | sudo ด้วย password (ส่งทาง stdin ด้วย sudo -S)
  3. mktemp -d /tmp/zbx-web.XXXXXXXX แล้ว upload install.sh (script ใน scripts/) และ run.sh
     run.sh = export ค่าที่กรอก (เช่น ZBX_VERSION, ZBX_SERVER) แล้วรัน install.sh -y
  4. sudo bash run.sh  → stream stdout/stderr กลับมาที่เว็บ (Server-Sent Events)
  5. run.sh ลบ temp directory ทิ้งเมื่อจบ
```

- script ใน [scripts/](scripts/) คือ script เดิมทั้ง 2 ตัว (ไม่ได้แก้) ถ้าแก้ script ให้แก้ที่โฟลเดอร์นี้ได้เลย
  มีผลกับงานถัดไปทันทีโดยไม่ต้อง restart
- password ไม่ได้ถูกส่งผ่าน command line จึงไม่ไปโผล่ใน `ps` หรือ `/var/log/auth.log` ของ VM
  ค่า secret ที่กรอกจะถูกเปลี่ยนเป็น `********` ใน log ของเว็บ
- ค่าที่กรอกถูกตรวจรูปแบบที่ฝั่ง server ตามกฎเดียวกับใน script ก่อนส่งไป VM
- ไม่เก็บ password ลงดิสก์ (ในเบราว์เซอร์จำแค่ IP / user / ค่าที่ไม่ใช่ secret)
- ห้ามรันงานซ้อนบน IP เดียวกันขณะที่งานเดิมยังไม่จบ

## โค้ดหน้าเว็บ (สำหรับพัฒนาต่อ)

ไฟล์ใน `public/` เป็น **ES module** — แต่ละไฟล์มี scope ของตัวเอง ใช้ของไฟล์อื่นได้เฉพาะที่ `export` / `import` ไว้
(ชื่อฟังก์ชัน / ตัวแปร top-level ซ้ำกันข้ามไฟล์ได้โดยไม่ชนกัน)

| ไฟล์ | หน้าที่ |
|---|---|
| `shell.js` | จุดเริ่ม (`<script type="module" src="shell.js">`) — router, หน้า Projects, ตั้งค่า, import ทุกหน้า |
| `core.js` | ของกลาง: `$` / `h` / dialog / toast / `nipa()` / audit / เมนู ⋯ / state `shell` — **ห้าม import จากไฟล์อื่น** |
| `app.js` · `sg.js` · `members.js` · `vms.js` | หน้า Zabbix · Security Groups · User · VM — import จาก `core.js` (และ `projectLost` จาก `shell.js`) |
| `vpn.js` | ชิปสถานะ VPN บนแถบบน + แถบเตือน + ป้าย VPN บนปุ่ม (`data-vpn`) — ข้อมูลจาก `GET /api/vpn` (`lib/vpn.js`) |

ก่อนส่งงานให้รัน `npm run check` (ต้อง `npm install` ก่อน — ใช้ `acorn` ที่เป็น devDependency) ตรวจ:
- ใช้ชื่อที่ไม่ได้ประกาศ / import (ลืม import), import ชื่อที่ไม่มีใน export, syntax ผิด
- **id ของ element ซ้ำกัน** ระหว่าง `index.html` กับ id ที่สร้างใน JS — DOM id ยังเป็น global เสมอ ให้ใส่ prefix ตามหน้า (เช่น `vm…` / `vx…` หน้า VM, `mem…` หน้า User, `sg…` หน้า SG, `rd…` dialog ของ SG)
- ไฟล์ JS ที่ไม่ถูก import จาก `shell.js` (จะไม่ถูกโหลด) และ `<script>` ที่ไม่ใช่ module

## ข้อจำกัด / ข้อควรรู้

- รองรับเฉพาะ SSH แบบ password (และ keyboard-interactive) ยังไม่รองรับ SSH key
- **Windows** — ติดตั้งผ่านสคริปต์ที่สร้างให้ในหน้า Zabbix (คัดลอกไปวางในเครื่องผ่าน Console/RDP) ดูหัวข้อ Windows
- ยอมรับ host key ทุกตัว (แสดง fingerprint ใน log ไว้ตรวจสอบ)
- ถ้า sudoers ตั้ง `requiretty` ไว้ sudo จะไม่ผ่าน ต้องปิด `requiretty` หรือใช้ root แทน
- ปุ่ม "ยกเลิก" จะส่ง TERM ไปยัง process บน VM แล้วตัดการเชื่อมต่อ ถ้ายกเลิกตอน apt กำลังติดตั้ง
  ควรตรวจสภาพเครื่องก่อนรันใหม่
- ประวัติงานอยู่ในหน่วยความจำ จึงหายเมื่อ restart เว็บ ถ้าจำเป็นให้ดาวน์โหลด log เก็บไว้
- VM ต้องออก internet ไป `repo.zabbix.com` ได้ (เหมือนตอนรัน script เอง)
