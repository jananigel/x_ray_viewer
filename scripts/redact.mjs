// 去識別化：在 private/ 的原圖上，依 scripts/redact.json 的方框塗黑，另存到 assets/。
// 原圖不會被修改；輸出為 PNG（不再有壓縮損失，也不帶 EXIF 等中繼資料）。
// 需要 Microsoft Edge 或 Google Chrome（以無頭模式執行 canvas）。
//
//   node scripts/redact.mjs            產生去識別化圖檔
//   node scripts/redact.mjs --preview  輸出每個方框的放大預覽到 private/redact-preview/，不寫入 assets
//
// 瀏覽器路徑可用環境變數 BROWSER 指定。
import { spawn } from 'node:child_process';
import { readFile, writeFile, mkdir, mkdtemp, rm, access } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const preview = process.argv.includes('--preview');
const config = JSON.parse(await readFile(path.join(root, 'scripts', 'redact.json'), 'utf8'));

const candidates = [
  process.env.BROWSER,
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
].filter(Boolean);
let browser;
for (const c of candidates) {
  try { await access(c); browser = c; break; } catch {}
}
if (!browser) throw new Error('找不到 Edge 或 Chrome，請用環境變數 BROWSER 指定瀏覽器路徑');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const profile = await mkdtemp(path.join(tmpdir(), 'redact-'));
const port = 9400 + Math.floor(Math.random() * 400);
const proc = spawn(browser, ['--headless=new', '--disable-gpu', `--remote-debugging-port=${port}`, `--user-data-dir=${profile}`, 'about:blank'], { stdio: 'ignore' });

try {
  let page;
  for (let i = 0; i < 60 && !page; i++) {
    try { page = (await (await fetch(`http://127.0.0.1:${port}/json`)).json()).find((t) => t.type === 'page'); } catch {}
    if (!page) await sleep(250);
  }
  if (!page) throw new Error('無法啟動無頭瀏覽器');
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });
  let id = 0;
  const waiting = new Map();
  ws.onmessage = (m) => {
    const d = JSON.parse(m.data);
    if (d.id && waiting.has(d.id)) { waiting.get(d.id)(d); waiting.delete(d.id); }
  };
  const run = (expression) => new Promise((resolve, reject) => {
    const i = ++id;
    waiting.set(i, (d) => {
      const r = d.result;
      if (d.error || r.exceptionDetails) reject(new Error(JSON.stringify(d.error || r.exceptionDetails)));
      else resolve(r.result.value);
    });
    ws.send(JSON.stringify({ id: i, method: 'Runtime.evaluate', params: { expression, awaitPromise: true, returnByValue: true } }));
  });

  const MIME = { png: 'image/png', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', bmp: 'image/bmp' };
  const sniff = (b) => (b[0] === 0x89 ? 'png' : b[0] === 0xff ? 'jpeg' : b[0] === 0x47 ? 'gif' : b[0] === 0x42 ? 'bmp' : 'webp');
  if (preview) await mkdir(path.join(root, 'private', 'redact-preview'), { recursive: true });

  for (const item of config.images) {
    const src = await readFile(path.join(root, item.src));
    const dataUrl = `data:${MIME[sniff(src)]};base64,${src.toString('base64')}`;
    const job = { dataUrl, boxes: item.boxes, preview, fill: config.fill || '#000' };
    const results = await run(`(async (job) => {
      const img = new Image();
      img.src = job.dataUrl;
      await img.decode();
      const cv = document.createElement('canvas');
      cv.width = img.naturalWidth; cv.height = img.naturalHeight;
      const cx = cv.getContext('2d');
      cx.drawImage(img, 0, 0);
      if (!job.preview) {
        cx.fillStyle = job.fill;
        for (const [x, y, w, h] of job.boxes) cx.fillRect(x, y, w, h);
        return { size: [cv.width, cv.height], out: [cv.toDataURL('image/png')] };
      }
      // 預覽：每個方框周圍放大 2 倍，紅框標示遮蔽範圍
      const out = [];
      for (const [x, y, w, h] of job.boxes) {
        const pad = 50, s = 2;
        const sx = Math.max(0, x - pad), sy = Math.max(0, y - pad);
        const sw = Math.min(cv.width - sx, w + pad * 2), sh = Math.min(cv.height - sy, h + pad * 2);
        const pv = document.createElement('canvas');
        pv.width = sw * s; pv.height = sh * s;
        const px = pv.getContext('2d');
        px.imageSmoothingEnabled = false;
        px.drawImage(cv, sx, sy, sw, sh, 0, 0, sw * s, sh * s);
        px.strokeStyle = '#ff2020'; px.lineWidth = 2;
        px.strokeRect((x - sx) * s, (y - sy) * s, w * s, h * s);
        out.push(pv.toDataURL('image/png'));
      }
      return { size: [cv.width, cv.height], out };
    })(${JSON.stringify(job)})`);

    if (preview) {
      const base = path.basename(item.out, path.extname(item.out));
      for (const [k, url] of results.out.entries()) {
        const file = path.join(root, 'private', 'redact-preview', `${base}-${k + 1}.png`);
        await writeFile(file, Buffer.from(url.split(',')[1], 'base64'));
      }
      console.log(`預覽 ${item.out}（${results.size.join('×')}）：${results.out.length} 個方框`);
    } else {
      const outPath = path.join(root, item.out);
      await mkdir(path.dirname(outPath), { recursive: true });
      await writeFile(outPath, Buffer.from(results.out[0].split(',')[1], 'base64'));
      console.log(`已輸出 ${item.out}（${results.size.join('×')}，遮蔽 ${item.boxes.length} 處）`);
    }
  }
  ws.close();
} finally {
  proc.kill();
  await sleep(300);
  await rm(profile, { recursive: true, force: true }).catch(() => {});
}
