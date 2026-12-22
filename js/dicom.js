// 輕量 DICOM 解析器：瀏覽器與 Node（建置腳本）共用。
// 支援未壓縮的 Implicit / Explicit VR Little Endian 灰階影像。

export class DicomError extends Error {}

export const TAG = {
  TransferSyntax: 0x00020010,
  StudyDate: 0x00080020,
  StudyTime: 0x00080030,
  Modality: 0x00080060,
  PatientAge: 0x00101010,
  BodyPart: 0x00180015,
  ImagerPixelSpacing: 0x00181164,
  ViewPosition: 0x00185101,
  InstanceNumber: 0x00200013,
  Samples: 0x00280002,
  Photometric: 0x00280004,
  Rows: 0x00280010,
  Cols: 0x00280011,
  PixelSpacing: 0x00280030,
  BitsAllocated: 0x00280100,
  BitsStored: 0x00280101,
  PixelRep: 0x00280103,
  WindowCenter: 0x00281050,
  WindowWidth: 0x00281051,
  Intercept: 0x00281052,
  Slope: 0x00281053,
  PixelData: 0x7fe00010,
};

const TS_IMPLICIT = '1.2.840.10008.1.2';
const TS_EXPLICIT = '1.2.840.10008.1.2.1';
const UNSUPPORTED_TS = new Set(['1.2.840.10008.1.2.2', '1.2.840.10008.1.2.1.99']);
const LONG_VR = new Set(['OB', 'OD', 'OF', 'OL', 'OV', 'OW', 'SQ', 'SV', 'UC', 'UN', 'UR', 'UT', 'UV']);
const ITEM = 0xfffee000;
const ITEM_END = 0xfffee00d;
const SEQ_END = 0xfffee0dd;
const UNDEFINED = 0xffffffff;
const utf8 = new TextDecoder('utf-8');

const readTag = (view, p) => ((view.getUint16(p, true) << 16) | view.getUint16(p + 2, true)) >>> 0;

function readElement(view, pos, explicit, n) {
  const tag = readTag(view, pos);
  let vr = null;
  let len;
  let off;
  if (explicit && tag >>> 16 !== 0xfffe) {
    vr = String.fromCharCode(view.getUint8(pos + 4), view.getUint8(pos + 5));
    if (LONG_VR.has(vr)) {
      len = view.getUint32(pos + 8, true);
      off = pos + 12;
    } else {
      len = view.getUint16(pos + 6, true);
      off = pos + 8;
    }
  } else {
    len = view.getUint32(pos + 4, true);
    off = pos + 8;
  }
  if (len === UNDEFINED) {
    if (tag === TAG.PixelData) return { tag, vr, offset: off, length: -1, encapsulated: true, next: n };
    return { tag, vr, offset: off, length: -1, next: skipSequence(view, off, explicit, n) };
  }
  if (off + len > n) throw new DicomError('檔案不完整，影像資料被截斷。');
  return { tag, vr, offset: off, length: len, next: off + len };
}

function skipSequence(view, p, explicit, n) {
  while (p + 8 <= n) {
    const tag = readTag(view, p);
    const len = view.getUint32(p + 4, true);
    if (tag === SEQ_END) return p + 8;
    if (tag !== ITEM) throw new DicomError('DICOM 序列結構無法辨識。');
    if (len !== UNDEFINED) {
      p += 8 + len;
      continue;
    }
    p += 8;
    for (;;) {
      if (p + 8 > n) throw new DicomError('檔案不完整。');
      if (readTag(view, p) === ITEM_END) {
        p += 8;
        break;
      }
      p = readElement(view, p, explicit, n).next;
    }
  }
  throw new DicomError('檔案不完整。');
}

export function parseDicom(buffer) {
  const view = new DataView(buffer);
  const bytes = new Uint8Array(buffer);
  const n = buffer.byteLength;
  const els = new Map();
  let pos = 0;
  if (n >= 132 && bytes[128] === 68 && bytes[129] === 73 && bytes[130] === 67 && bytes[131] === 77) pos = 132;

  // File Meta（group 0002）一律是 Explicit VR Little Endian
  while (pos + 8 <= n && view.getUint16(pos, true) === 0x0002) {
    const el = readElement(view, pos, true, n);
    els.set(el.tag, el);
    pos = el.next;
  }

  const ds = { view, els, ts: null, explicit: false };
  let ts = els.has(TAG.TransferSyntax) ? getString(ds, TAG.TransferSyntax) : null;
  let explicit;
  if (!ts) {
    const a = bytes[pos + 4];
    const b = bytes[pos + 5];
    explicit = a >= 65 && a <= 90 && b >= 65 && b <= 90;
    ts = explicit ? TS_EXPLICIT : TS_IMPLICIT;
  } else {
    if (UNSUPPORTED_TS.has(ts)) throw new DicomError(`不支援的傳輸語法（${ts}）。`);
    explicit = ts !== TS_IMPLICIT;
  }
  ds.ts = ts;
  ds.explicit = explicit;

  while (pos + 8 <= n) {
    const el = readElement(view, pos, explicit, n);
    els.set(el.tag, el);
    pos = el.next;
    if (el.tag === TAG.PixelData) break;
  }
  return ds;
}

export function getString(ds, tag) {
  const el = ds.els.get(tag);
  if (!el || el.length <= 0) return '';
  return utf8.decode(new Uint8Array(ds.view.buffer, el.offset, el.length)).replace(/\0/g, '').trim();
}

export function getUint16(ds, tag, fallback) {
  const el = ds.els.get(tag);
  if (!el || el.length < 2) return fallback;
  return ds.view.getUint16(el.offset, true);
}

export function getNumbers(ds, tag) {
  const s = getString(ds, tag);
  return s ? s.split('\\').map(Number).filter(Number.isFinite) : [];
}

export function readHeader(ds) {
  const ps = getNumbers(ds, TAG.PixelSpacing);
  const ips = getNumbers(ds, TAG.ImagerPixelSpacing);
  const bitsAllocated = getUint16(ds, TAG.BitsAllocated, 16);
  const slope = getNumbers(ds, TAG.Slope)[0];
  return {
    rows: getUint16(ds, TAG.Rows, 0),
    cols: getUint16(ds, TAG.Cols, 0),
    bitsAllocated,
    bitsStored: getUint16(ds, TAG.BitsStored, bitsAllocated),
    pixelRep: getUint16(ds, TAG.PixelRep, 0),
    samples: getUint16(ds, TAG.Samples, 1),
    photometric: getString(ds, TAG.Photometric) || 'MONOCHROME2',
    slope: slope ? slope : 1,
    intercept: getNumbers(ds, TAG.Intercept)[0] ?? 0,
    windowCenter: getNumbers(ds, TAG.WindowCenter)[0],
    windowWidth: getNumbers(ds, TAG.WindowWidth)[0],
    spacing: ps.length === 2 ? ps : ips.length === 2 ? ips : null, // [列距, 行距] mm
    studyDate: getString(ds, TAG.StudyDate),
    studyTime: getString(ds, TAG.StudyTime),
    instance: Number(getString(ds, TAG.InstanceNumber)) || null,
    bodyPart: getString(ds, TAG.BodyPart),
    viewPosition: getString(ds, TAG.ViewPosition),
    modality: getString(ds, TAG.Modality),
    age: getString(ds, TAG.PatientAge),
  };
}

export function decodeImage(ds) {
  const h = readHeader(ds);
  const px = ds.els.get(TAG.PixelData);
  if (!px) throw new DicomError('檔案裡沒有影像資料。');
  if (px.encapsulated) throw new DicomError(`這張影像是壓縮格式（${ds.ts}），目前無法在瀏覽器中顯示。`);
  if (h.samples !== 1) throw new DicomError('目前只支援灰階 X 光影像。');
  if (h.bitsAllocated !== 8 && h.bitsAllocated !== 16) throw new DicomError(`不支援 ${h.bitsAllocated} 位元影像。`);

  const count = h.rows * h.cols;
  if (!count) throw new DicomError('影像尺寸資訊缺失。');
  if (px.length < (count * h.bitsAllocated) / 8) throw new DicomError('影像資料不完整。');

  const { view } = ds;
  const data = new Float32Array(count);
  const bs = h.bitsStored;
  const signed = h.pixelRep === 1;
  const mask = bs < 16 ? (1 << bs) - 1 : 0xffff;
  const signBit = 1 << (bs - 1);
  let min = Infinity;
  let max = -Infinity;
  for (let i = 0; i < count; i++) {
    let v;
    if (h.bitsAllocated === 16) {
      v = view.getUint16(px.offset + i * 2, true) & mask;
      if (signed && v & signBit) v -= 1 << bs;
    } else {
      v = view.getUint8(px.offset + i);
      if (signed && v > 127) v -= 256;
    }
    v = v * h.slope + h.intercept;
    data[i] = v;
    if (v < min) min = v;
    if (v > max) max = v;
  }

  let wc = h.windowCenter;
  let ww = h.windowWidth;
  if (!(ww > 1) || !Number.isFinite(wc)) {
    wc = (min + max) / 2;
    ww = Math.max(2, max - min);
  }
  return { ...h, data, min, max, wc, ww, invert: h.photometric === 'MONOCHROME1' };
}

// DICOM 線性窗寬窗位：把原始值映射到 0–255 灰階。
export function windowValue(v, wc, ww) {
  const g = ((v - (wc - 0.5)) / (ww - 1) + 0.5) * 255;
  return g < 0 ? 0 : g > 255 ? 255 : g;
}
