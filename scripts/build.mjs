// 掃描 assets/x_ray，產生 data/manifest.json 與 thumbs/*.png。
// 用法：
//   node scripts/build.mjs            只更新清單與縮圖
//   node scripts/build.mjs --site _site  另外把網站檔案複製到 _site（給 GitHub Actions 部署）
import { readdir, readFile, writeFile, mkdir, cp, rm } from 'node:fs/promises';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { parseDicom, decodeImage, windowValue } from '../js/dicom.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SRC = 'assets/x_ray';
const THUMB_MAX = 240;

const toPosix = (p) => p.split(path.sep).join('/');

async function walk(dir) {
  const out = [];
  for (const ent of await readdir(dir, { withFileTypes: true })) {
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) out.push(...(await walk(full)));
    else if (/\.(dcm|png|jpe?g|gif|webp|bmp)$/i.test(ent.name)) out.push(full);
  }
  return out;
}

// ---- PNG（8-bit 灰階）編碼，不需外部套件 ----
const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
function crc32(buf) {
  let c = 0xffffffff;
  for (const b of buf) c = CRC_TABLE[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(td));
  return Buffer.concat([len, td, crc]);
}
function encodePng(w, h, gray) {
  const raw = Buffer.alloc((w + 1) * h);
  for (let y = 0; y < h; y++) {
    raw[y * (w + 1)] = 0;
    gray.copy(raw, y * (w + 1) + 1, y * w, (y + 1) * w);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 0; // grayscale
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

function makeThumb(img) {
  const scale = Math.min(1, THUMB_MAX / Math.max(img.cols, img.rows));
  const w = Math.max(1, Math.round(img.cols * scale));
  const h = Math.max(1, Math.round(img.rows * scale));
  const out = Buffer.alloc(w * h);
  for (let y = 0; y < h; y++) {
    const y0 = Math.floor((y * img.rows) / h);
    const y1 = Math.max(y0 + 1, Math.floor(((y + 1) * img.rows) / h));
    for (let x = 0; x < w; x++) {
      const x0 = Math.floor((x * img.cols) / w);
      const x1 = Math.max(x0 + 1, Math.floor(((x + 1) * img.cols) / w));
      let sum = 0;
      for (let yy = y0; yy < y1; yy++) for (let xx = x0; xx < x1; xx++) sum += img.data[yy * img.cols + xx];
      const g = windowValue(sum / ((y1 - y0) * (x1 - x0)), img.wc, img.ww);
      out[y * w + x] = Math.round(img.invert ? 255 - g : g);
    }
  }
  return { w, h, png: encodePng(w, h, out) };
}

// 依檔案內容（而非副檔名）判斷格式，並讀出寬高
function sniffRaster(buf) {
  if (buf.length > 24 && buf.readUInt32BE(0) === 0x89504e47) {
    return { format: 'png', width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
  }
  if (buf.length > 10 && buf.toString('ascii', 0, 3) === 'GIF') {
    return { format: 'gif', width: buf.readUInt16LE(6), height: buf.readUInt16LE(8) };
  }
  if (buf.length > 12 && buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') {
    return { format: 'webp', width: 0, height: 0 };
  }
  if (buf.length > 2 && buf[0] === 0x42 && buf[1] === 0x4d) return { format: 'bmp', width: buf.readInt32LE(18), height: Math.abs(buf.readInt32LE(22)) };
  if (buf.length > 4 && buf[0] === 0xff && buf[1] === 0xd8) {
    let p = 2;
    while (p + 9 < buf.length) {
      if (buf[p] !== 0xff) { p++; continue; }
      const marker = buf[p + 1];
      if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) { p += 2; continue; }
      const len = buf.readUInt16BE(p + 2);
      if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
        return { format: 'jpeg', width: buf.readUInt16BE(p + 7), height: buf.readUInt16BE(p + 5) };
      }
      p += 2 + len;
    }
    return { format: 'jpeg', width: 0, height: 0 };
  }
  return null;
}

const fmtDate = (d) => (/^\d{8}$/.test(d) ? `${d.slice(0, 4)}-${d.slice(4, 6)}-${d.slice(6, 8)}` : '');
const fmtTime = (t) => (/^\d{4}/.test(t) ? `${t.slice(0, 2)}:${t.slice(2, 4)}` : '');

async function loadCalibration() {
  try {
    return JSON.parse(await readFile(path.join(root, 'scripts', 'calibration.json'), 'utf8')).images || {};
  } catch (err) {
    if (err.code === 'ENOENT') return {};
    throw new Error(`scripts/calibration.json 格式錯誤：${err.message}`);
  }
}

async function build() {
  const calibration = await loadCalibration();
  const files = (await walk(path.join(root, SRC))).sort();
  if (!files.length) throw new Error(`在 ${SRC} 底下找不到任何影像檔`);
  await rm(path.join(root, 'thumbs'), { recursive: true, force: true });
  await mkdir(path.join(root, 'thumbs'), { recursive: true });
  await mkdir(path.join(root, 'data'), { recursive: true });

  const studies = new Map();
  const patients = new Map();
  const problems = [];

  for (const full of files) {
    const rel = toPosix(path.relative(root, full));
    const parts = toPosix(path.relative(path.join(root, SRC), full)).split('/');
    const folder = parts[0];
    const buf = await readFile(full);
    let img = null;
    let raster = null;
    if (/\.dcm$/i.test(full)) {
      try {
        img = decodeImage(parseDicom(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength)));
      } catch (err) {
        problems.push(`${rel}: ${err.message}`);
        continue;
      }
    } else {
      raster = sniffRaster(buf);
      if (!raster) {
        problems.push(`${rel}: 無法辨識的圖檔格式`);
        continue;
      }
      img = {};
    }

    // 資料夾格式：{病患編號}_{名字}_{yyyymmddhhmmss}
    const m = folder.match(/^(\d+)_(.+)_(\d{14})$/);
    const patientId = m ? m[1] : '0';
    const patientName = m ? m[2] : folder;
    const stamp = m ? m[3] : `${img.studyDate || '00000000'}${(img.studyTime || '000000').slice(0, 6)}`;
    const key = folder;

    if (!patients.has(patientId)) patients.set(patientId, { id: patientId, name: patientName, age: img.age || '' });
    if (!studies.has(key)) {
      studies.set(key, {
        id: stamp,
        patient: patientId,
        date: fmtDate(stamp.slice(0, 8)),
        time: fmtTime(stamp.slice(8, 12)),
        modality: img.modality || '',
        bodyPart: img.bodyPart || '',
        images: [],
      });
    }
    const study = studies.get(key);
    if (raster) {
      // 一般圖檔：沒有序號與像素間距，直接用原圖當縮圖，序號稍後依檔名補上
      study.images.push({
        number: null,
        type: 'image',
        format: raster.format,
        file: rel,
        thumb: rel,
        thumbSize: raster.width && raster.height ? [raster.width, raster.height] : null,
        rows: raster.height || null,
        cols: raster.width || null,
        view: '',
        spacing: null,
      });
      continue;
    }
    const number = img.instance ?? study.images.length + 1;
    const thumbName = `${patientId}-${stamp}-${number}.png`;
    const thumb = makeThumb(img);
    await writeFile(path.join(root, 'thumbs', thumbName), thumb.png);
    study.images.push({
      number,
      type: 'dicom',
      file: rel,
      thumb: `thumbs/${thumbName}`,
      thumbSize: [thumb.w, thumb.h],
      rows: img.rows,
      cols: img.cols,
      view: img.viewPosition || '',
      spacing: img.spacing,
    });
  }

  // 同一時間戳重複時，加上病患編號避免衝突
  const list = [...studies.values()].sort((a, b) => a.id.localeCompare(b.id) || a.patient.localeCompare(b.patient));
  const seen = new Set();
  for (const s of list) {
    if (seen.has(s.id)) s.id = `${s.id}-${s.patient}`;
    seen.add(s.id);
    // 一般圖檔依檔名排序，接在 DICOM 序號之後編號
    let next = Math.max(0, ...s.images.map((i) => i.number ?? 0)) + 1;
    for (const im of s.images.filter((i) => i.number == null).sort((a, b) => a.file.localeCompare(b.file))) im.number = next++;
    s.images.sort((a, b) => a.number - b.number);
  }

  // 套用比例尺校正
  const known = new Set();
  for (const s of list) {
    for (const im of s.images) {
      const c = calibration[im.file];
      if (!c) continue;
      known.add(im.file);
      if (!(c.pixels > 0 && c.mm > 0)) {
        problems.push(`${im.file}: 校正資料的 pixels 與 mm 必須是正數`);
        continue;
      }
      im.calibration = { mmPerPixel: c.mm / c.pixels, source: c.source || '比例尺校正' };
    }
  }
  for (const file of Object.keys(calibration)) if (!known.has(file)) problems.push(`校正資料找不到對應影像：${file}`);

  const manifest = { generatedAt: new Date().toISOString(), patients: [...patients.values()], studies: list };
  await writeFile(path.join(root, 'data', 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
  const count = list.reduce((n, s) => n + s.images.length, 0);
  console.log(`已產生 data/manifest.json：${list.length} 次拍攝、${count} 張影像`);
  for (const p of problems) console.warn(`略過 ${p}`);
}

async function copySite(outDir) {
  const out = path.resolve(root, outDir);
  await rm(out, { recursive: true, force: true });
  await mkdir(out, { recursive: true });
  for (const item of ['index.html', 'favicon.svg', '.nojekyll', 'css', 'js', 'data', 'thumbs', 'assets']) {
    await cp(path.join(root, item), path.join(out, item), { recursive: true });
  }
  console.log(`網站檔案已複製到 ${toPosix(path.relative(root, out))}/`);
}

await build();
const siteArg = process.argv.indexOf('--site');
if (siteArg !== -1) await copySite(process.argv[siteArg + 1] || '_site');
