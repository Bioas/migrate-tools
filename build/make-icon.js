// เรนเดอร์ public/app-icon.svg เป็น public/app-icon.ico (PNG ฝังหลายขนาด) ด้วย Electron
//   npm run build:icon        (= electron build/make-icon.js [--png-dir=<โฟลเดอร์> เพื่อเก็บ PNG แต่ละขนาดไว้ดู])
// ใช้ Electron เป็นตัวเรนเดอร์ SVG เพราะมีอยู่แล้วในโปรเจกต์ — ไม่ต้องเพิ่มไลบรารีรูปภาพ
const { app, BrowserWindow } = require('electron');
const fs = require('fs');
const os = require('os');
const path = require('path');

app.commandLine.appendSwitch('force-device-scale-factor', '1'); // 1 พิกเซลจอ = 1 พิกเซลภาพ (ไม่ถูกสเกลตามการตั้งค่า DPI ของ Windows)

const ROOT = path.join(__dirname, '..');
const SIZES = [16, 24, 32, 48, 64, 128, 256];
const svgBig = fs.readFileSync(path.join(ROOT, 'public', 'app-icon.svg'), 'utf8');
const svgSmall = fs.readFileSync(path.join(ROOT, 'public', 'app-icon-small.svg'), 'utf8'); // ≤32px: รอยบางในฉบับใหญ่หายตอนย่อ
const SMALL_MAX = 32;
const pngArg = process.argv.find((a) => a.startsWith('--png-dir='));
const outDir = pngArg ? pngArg.slice('--png-dir='.length) : '';

// ICO: ICONDIR + ICONDIRENTRY[] + PNG ต่อกัน (Windows Vista ขึ้นไปอ่าน PNG ในไฟล์ .ico ได้ทุกขนาด)
function buildIco(pngs) {
  const head = Buffer.alloc(6);
  head.writeUInt16LE(0, 0); head.writeUInt16LE(1, 2); head.writeUInt16LE(pngs.length, 4);
  let offset = 6 + 16 * pngs.length;
  const entries = pngs.map(({ size, data }) => {
    const e = Buffer.alloc(16);
    e.writeUInt8(size >= 256 ? 0 : size, 0); e.writeUInt8(size >= 256 ? 0 : size, 1);
    e.writeUInt8(0, 2); e.writeUInt8(0, 3); e.writeUInt16LE(1, 4); e.writeUInt16LE(32, 6);
    e.writeUInt32LE(data.length, 8); e.writeUInt32LE(offset, 12);
    offset += data.length;
    return e;
  });
  return Buffer.concat([head, ...entries, ...pngs.map((p) => p.data)]);
}

// ICNS: 'icns' + ความยาวรวม แล้วต่อด้วยรายการ [ชนิด 4 ไบต์][ความยาว 4 ไบต์ รวมหัว][PNG] — ชนิด icp* / ic07–ic14 เก็บ PNG ตรง ๆ
const ICNS_SIZES = [16, 32, 64, 128, 256, 512, 1024];
const ICNS_TYPES = [['icp4', 16], ['icp5', 32], ['icp6', 64], ['ic07', 128], ['ic08', 256], ['ic09', 512], ['ic10', 1024], ['ic11', 32], ['ic12', 64], ['ic13', 256], ['ic14', 512]]; // ic11–ic14 = ขนาดครึ่งหนึ่ง @2x
function buildIcns(bySize) {
  const parts = ICNS_TYPES.map(([type, size]) => {
    const data = bySize.get(size);
    const head = Buffer.alloc(8);
    head.write(type, 0, 'ascii');
    head.writeUInt32BE(8 + data.length, 4);
    return Buffer.concat([head, data]);
  });
  const body = Buffer.concat(parts);
  const top = Buffer.alloc(8);
  top.write('icns', 0, 'ascii');
  top.writeUInt32BE(8 + body.length, 4);
  return Buffer.concat([top, body]);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

app.whenReady().then(async () => {
  try {
    const win = new BrowserWindow({ show: false, width: 256, height: 256, useContentSize: true, transparent: true, frame: false, resizable: true });
    const tmp = path.join(os.tmpdir(), 'app-icon-render.html');
    const page = (svg) => `<!doctype html><meta charset="utf-8"><style>html,body{margin:0;background:transparent;overflow:hidden}svg{display:block;position:absolute;left:0;top:0}</style>${svg}`;
    let current = '';
    const pngs = [];
    for (const size of SIZES) {
      const want = size <= SMALL_MAX ? 'small' : 'big';
      if (want !== current) {
        fs.writeFileSync(tmp, page(want === 'small' ? svgSmall : svgBig));
        await win.loadFile(tmp);
        await sleep(300);
        current = want;
      }
      await win.webContents.executeJavaScript(`(() => { const s = document.querySelector('svg'); s.style.width = '${size}px'; s.style.height = '${size}px'; })()`);
      await sleep(150);
      const img = await win.webContents.capturePage({ x: 0, y: 0, width: size, height: size });
      pngs.push({ size, data: img.toPNG() });
    }
    if (outDir) {
      fs.mkdirSync(outDir, { recursive: true });
      for (const p of pngs) fs.writeFileSync(path.join(outDir, `icon-${p.size}.png`), p.data);
    }
    const ico = buildIco(pngs);
    fs.writeFileSync(path.join(ROOT, 'public', 'app-icon.ico'), ico);
    console.log(`public/app-icon.ico: ${(ico.length / 1024).toFixed(0)} KB, ${SIZES.join('/')} px`);

    // macOS: .icns — ไอคอนบน macOS ต้องเว้นขอบรอบ (~10%) ไม่เช่นนั้นดูใหญ่กว่าไอคอนอื่นใน Dock / Finder
    const icnsWin = win; // หน้าต่างเดิม (สร้างหน้าต่างใหม่ทันทีหลังทำลายอันเก่าแล้วโหลดล้ม ERR_FAILED) — ขยายเป็น 1024
    icnsWin.setContentSize(1024, 1024);
    const macPngs = new Map();
    let macCurrent = '';
    for (const size of ICNS_SIZES) {
      const want = size <= 64 ? 'small' : 'big';
      if (want !== macCurrent) {
        fs.writeFileSync(tmp, `<!doctype html><meta charset="utf-8"><style>html,body{margin:0;background:transparent;overflow:hidden}svg{display:block;position:absolute}</style>${want === 'small' ? svgSmall : svgBig}`);
        await icnsWin.loadFile(tmp);
        await sleep(300);
        macCurrent = want;
      }
      const inner = Math.round(size * 0.8);
      const pad = Math.round(size * 0.1);
      await icnsWin.webContents.executeJavaScript(`(() => { const s = document.querySelector('svg'); s.style.width = '${inner}px'; s.style.height = '${inner}px'; s.style.left = '${pad}px'; s.style.top = '${pad}px'; })()`);
      await sleep(150);
      macPngs.set(size, (await icnsWin.webContents.capturePage({ x: 0, y: 0, width: size, height: size })).toPNG());
    }
    icnsWin.destroy();
    fs.rmSync(tmp, { force: true });
    if (outDir) for (const [size, data] of macPngs) fs.writeFileSync(path.join(outDir, `icns-${size}.png`), data);
    const icns = buildIcns(macPngs);
    fs.writeFileSync(path.join(ROOT, 'public', 'app-icon.icns'), icns);
    console.log(`public/app-icon.icns: ${(icns.length / 1024).toFixed(0)} KB, ${ICNS_SIZES.join('/')} px (ขอบเว้น 10%)`);
    app.exit(0);
  } catch (e) {
    console.error(e);
    app.exit(1);
  }
});
