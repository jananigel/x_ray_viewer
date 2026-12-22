import { parseDicom, decodeImage } from './dicom.js';

const $ = (sel, root = document) => root.querySelector(sel);
const appEl = $('#app');
const inIframe = (() => {
  try { return window.self !== window.top; } catch { return true; }
})();

// ---------- 影像讀取與快取 ----------
const cache = new Map();

// 一般圖檔（PNG、JPEG…）：解成 RGB 數值，讓調窗、反相等工具也能套用
function decodeRaster(file) {
  return new Promise((resolve, reject) => {
    const el = new Image();
    el.decoding = 'async';
    el.onload = () => {
      const cols = el.naturalWidth;
      const rows = el.naturalHeight;
      const cv = document.createElement('canvas');
      cv.width = cols;
      cv.height = rows;
      const cx = cv.getContext('2d', { willReadFrequently: true });
      cx.drawImage(el, 0, 0);
      const rgba = cx.getImageData(0, 0, cols, rows).data;
      const count = cols * rows;
      const data = new Float32Array(count * 3);
      for (let i = 0, j = 0; i < count; i++, j += 4) {
        // 透明區域視為黑色背景
        const a = rgba[j + 3] / 255;
        data[i * 3] = rgba[j] * a;
        data[i * 3 + 1] = rgba[j + 1] * a;
        data[i * 3 + 2] = rgba[j + 2] * a;
      }
      resolve({ rows, cols, channels: 3, data, min: 0, max: 255, wc: 128, ww: 256, invert: false, spacing: null });
    };
    el.onerror = () => reject(new Error(`無法讀取圖檔：${file}`));
    el.src = encodeURI(file);
  });
}

function loadImage(entry) {
  const file = entry.file;
  if (!cache.has(file)) {
    const p = entry.type === 'image'
      ? decodeRaster(file)
      : fetch(encodeURI(file))
        .then((r) => {
          if (!r.ok) throw new Error(`無法讀取影像檔（HTTP ${r.status}）：${file}`);
          return r.arrayBuffer();
        })
        .then((buf) => ({ channels: 1, ...decodeImage(parseDicom(buf)) }));
    p.catch(() => cache.delete(file));
    cache.set(file, p);
  }
  return cache.get(file);
}

const pad = (n) => String(n).padStart(2, '0');
function dateParts(iso) {
  const [y, m, d] = iso.split('-').map(Number);
  return { y, m, d };
}
const longDate = (iso) => {
  const { y, m, d } = dateParts(iso);
  return `${y} 年 ${m} 月 ${d} 日`;
};
// ---------- 本機比例尺校正（存在瀏覽器 localStorage） ----------
const CALIB_KEY = 'xray-viewer:calibration';
const localCalibration = {
  all() {
    try { return JSON.parse(localStorage.getItem(CALIB_KEY)) || {}; } catch { return {}; }
  },
  get(file) { return this.all()[file] || null; },
  set(file, value) {
    const all = this.all();
    if (value) all[file] = value;
    else delete all[file];
    try { localStorage.setItem(CALIB_KEY, JSON.stringify(all)); } catch {}
  },
};

const VIEW_NAMES = { WHOLEBODY: '全身', VD: '腹背位', DV: '背腹位', LL: '左側位', RL: '右側位', LAT: '側位', AP: '前後位', PA: '後前位' };

// ---------- 單一檢視區 ----------
class Pane {
  constructor(el, label, viewer) {
    this.el = el;
    this.label = label; // '左' / '右'
    this.viewer = viewer;
    this.canvas = $('canvas', el);
    this.ctx = this.canvas.getContext('2d');
    this.tagEl = $('.pane-tag', el);
    this.readoutEl = $('.readout', el);
    this.msgEl = $('.pane-msg', el);
    this.clearBtn = $('.clear-measures', el);
    this.off = document.createElement('canvas');
    this.octx = this.off.getContext('2d');
    this.img = null;
    this.ref = null;
    this.zoom = 1;
    this.panX = 0;
    this.panY = 0;
    this.rot = 0;
    this.invert = false;
    this.wc = 0;
    this.ww = 1;
    this.fitted = true;
    this.measures = new Map(); // file -> [[x1,y1,x2,y2], ...]
    this.draft = null;
    this.pending = 0;

    new ResizeObserver(() => this.resize()).observe(el);
    this.clearBtn.addEventListener('click', () => {
      if (this.ref) this.measures.delete(this.ref.image.file);
      this.draw();
    });
    this.bindPointer();
  }

  setMsg(text) { this.msgEl.textContent = text; }

  async show(ref) {
    this.ref = ref;
    const token = ++this.pending;
    this.updateTag();
    this.setMsg('讀取中…');
    try {
      const img = await loadImage(ref.image);
      if (token !== this.pending) return;
      this.img = img;
      this.wc = img.wc;
      this.ww = img.ww;
      this.off.width = img.cols;
      this.off.height = img.rows;
      this.imageData = this.octx.createImageData(img.cols, img.rows);
      this.renderPixels();
      this.fit();
      this.setMsg('');
    } catch (err) {
      if (token !== this.pending) return;
      this.img = null;
      this.draw();
      this.setMsg(err.message);
    }
  }

  updateTag() {
    if (!this.ref) { this.tagEl.textContent = ''; return; }
    const { study, image } = this.ref;
    const view = image.type === 'image' ? '圖檔' : VIEW_NAMES[image.view] || image.view || '';
    this.tagEl.innerHTML = '';
    this.tagEl.append(`${longDate(study.date)}`);
    const small = document.createElement('small');
    small.textContent = [`第 ${image.number} 張`, view, study.time].filter(Boolean).join('　');
    this.tagEl.append(small);
  }

  renderPixels() {
    const { data } = this.img;
    const out = this.imageData.data;
    const lo = this.wc - 0.5 - (this.ww - 1) / 2;
    const k = 255 / Math.max(1, this.ww - 1);
    const inv = this.invert !== this.img.invert;
    const map = (v) => {
      let g = (v - lo) * k;
      g = g < 0 ? 0 : g > 255 ? 255 : g;
      return inv ? 255 - g : g;
    };
    if (this.img.channels === 3) {
      for (let i = 0, j = 0; j < out.length; i += 3, j += 4) {
        out[j] = map(data[i]);
        out[j + 1] = map(data[i + 1]);
        out[j + 2] = map(data[i + 2]);
        out[j + 3] = 255;
      }
    } else {
      for (let i = 0, j = 0; i < data.length; i++, j += 4) {
        out[j] = out[j + 1] = out[j + 2] = map(data[i]);
        out[j + 3] = 255;
      }
    }
    this.octx.putImageData(this.imageData, 0, 0);
  }

  matrix() {
    const dpr = window.devicePixelRatio || 1;
    const { width: w, height: h } = this.canvas;
    return new DOMMatrix()
      .translate(w / 2 + this.panX * dpr, h / 2 + this.panY * dpr)
      .scale(this.zoom * dpr)
      .rotate(this.rot * 90)
      .translate(-this.img.cols / 2, -this.img.rows / 2);
  }

  toImage(clientX, clientY) {
    const r = this.canvas.getBoundingClientRect();
    const dpr = window.devicePixelRatio || 1;
    return this.matrix().inverse().transformPoint(new DOMPoint((clientX - r.left) * dpr, (clientY - r.top) * dpr));
  }

  resize() {
    const dpr = window.devicePixelRatio || 1;
    const w = Math.max(1, Math.round(this.el.clientWidth * dpr));
    const h = Math.max(1, Math.round(this.el.clientHeight * dpr));
    if (this.canvas.width === w && this.canvas.height === h) return;
    this.canvas.width = w;
    this.canvas.height = h;
    if (this.fitted && this.img) this.fit();
    else this.draw();
  }

  fit() {
    if (!this.img) return;
    const cw = this.el.clientWidth;
    const ch = this.el.clientHeight;
    const sideways = this.rot % 2 === 1;
    const iw = sideways ? this.img.rows : this.img.cols;
    const ih = sideways ? this.img.cols : this.img.rows;
    this.zoom = Math.max(0.05, Math.min(cw / iw, ch / ih) * 0.94);
    this.panX = 0;
    this.panY = 0;
    this.fitted = true;
    this.draw();
  }

  zoomAt(factor, clientX, clientY) {
    if (!this.img) return;
    const r = this.el.getBoundingClientRect();
    const cx = clientX - r.left - r.width / 2;
    const cy = clientY - r.top - r.height / 2;
    const z = Math.min(40, Math.max(0.05, this.zoom * factor));
    const k = z / this.zoom;
    this.panX = cx - (cx - this.panX) * k;
    this.panY = cy - (cy - this.panY) * k;
    this.zoom = z;
    this.fitted = false;
    this.draw();
  }

  currentMeasures() {
    return this.ref ? this.measures.get(this.ref.image.file) || [] : [];
  }

  // 目前生效的校正：本機校正 > 網站設定（scripts/calibration.json）
  calibration() {
    if (!this.ref) return null;
    const local = localCalibration.get(this.ref.image.file);
    if (local) return { mmPerPixel: local.mm / local.pixels, source: '本機校正', local: true };
    const site = this.ref.image.calibration;
    return site ? { ...site, local: false } : null;
  }

  spacing() {
    const c = this.calibration();
    return c ? [c.mmPerPixel, c.mmPerPixel] : this.img.spacing;
  }

  mm(seg) {
    const sp = this.spacing();
    if (!sp) return null;
    const dx = (seg[2] - seg[0]) * sp[1];
    const dy = (seg[3] - seg[1]) * sp[0];
    return Math.hypot(dx, dy);
  }

  draw() {
    const { ctx, canvas } = this;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    if (!this.img) {
      this.readoutEl.textContent = '';
      this.clearBtn.hidden = true;
      return;
    }
    const m = this.matrix();
    ctx.setTransform(m);
    ctx.imageSmoothingEnabled = this.zoom < 3;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(this.off, 0, 0);
    ctx.setTransform(1, 0, 0, 1, 0, 0);

    const segs = this.currentMeasures();
    const dpr = window.devicePixelRatio || 1;
    for (const seg of segs) this.drawMeasure(m, seg, dpr);
    if (this.draft) this.drawMeasure(m, this.draft, dpr, this.draftKind === 'calibrate');

    const pct = Math.round(this.zoom * 100);
    const calib = this.calibration();
    this.readoutEl.textContent = `窗寬 ${Math.round(this.ww)}　窗位 ${Math.round(this.wc)}　縮放 ${pct}%${this.invert ? '　反相' : ''}`
      + (calib ? `　比例 ${calib.mmPerPixel.toFixed(4)} mm/px（${calib.source}）` : '');
    this.readoutEl.title = calib ? '量測依此比例換算' : '';
    this.clearBtn.hidden = segs.length === 0;
    this.clearBtn.textContent = `清除量測（${segs.length}）`;
  }

  drawMeasure(m, seg, dpr, calibrating = false) {
    const { ctx } = this;
    const a = m.transformPoint(new DOMPoint(seg[0], seg[1]));
    const b = m.transformPoint(new DOMPoint(seg[2], seg[3]));
    const ang = Math.atan2(b.y - a.y, b.x - a.x);
    const tick = 6 * dpr;
    const nx = -Math.sin(ang) * tick;
    const ny = Math.cos(ang) * tick;

    ctx.lineCap = 'round';
    const accent = calibrating ? '#7fd8ff' : '#f5c542';
    for (const [color, width] of [['rgba(0,0,0,0.65)', 4], [accent, 2]]) {
      ctx.strokeStyle = color;
      ctx.lineWidth = width * dpr;
      ctx.setLineDash(calibrating && width === 2 ? [6 * dpr, 4 * dpr] : []);
      ctx.beginPath();
      ctx.moveTo(a.x, a.y);
      ctx.lineTo(b.x, b.y);
      ctx.moveTo(a.x - nx, a.y - ny);
      ctx.lineTo(a.x + nx, a.y + ny);
      ctx.moveTo(b.x - nx, b.y - ny);
      ctx.lineTo(b.x + nx, b.y + ny);
      ctx.stroke();
    }
    ctx.setLineDash([]);

    const mm = this.mm(seg);
    const px = Math.hypot(seg[2] - seg[0], seg[3] - seg[1]);
    const text = calibrating || mm == null ? `${px.toFixed(0)} px` : `${mm.toFixed(1)} mm`;
    ctx.font = `700 ${15 * dpr}px "LXGW WenKai TC", serif`;
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';
    const tx = Math.max(a.x, b.x) + 10 * dpr;
    const ty = (a.x > b.x ? a.y : b.y);
    ctx.lineWidth = 4 * dpr;
    ctx.strokeStyle = 'rgba(0,0,0,0.75)';
    ctx.strokeText(text, tx, ty);
    ctx.fillStyle = accent;
    ctx.fillText(text, tx, ty);
  }

  // ---------- 指標操作 ----------
  bindPointer() {
    const c = this.canvas;
    const pointers = new Map();
    let mode = null;
    let start = null;
    let pinch = null;

    c.addEventListener('contextmenu', (e) => e.preventDefault());

    c.addEventListener('pointerdown', (e) => {
      this.viewer.setActive(this);
      if (!this.img) return;
      c.setPointerCapture(e.pointerId);
      pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });

      if (pointers.size === 2) {
        const [p1, p2] = [...pointers.values()];
        pinch = { dist: Math.hypot(p1.x - p2.x, p1.y - p2.y), mx: (p1.x + p2.x) / 2, my: (p1.y + p2.y) / 2 };
        this.draft = null;
        mode = 'pinch';
        return;
      }

      const tool = this.viewer.tool;
      if (e.button === 2 || (e.button === 0 && tool === 'window')) mode = 'window';
      else if (e.button === 1 || (e.button === 0 && tool === 'pan')) mode = 'pan';
      else if (e.button === 0 && (tool === 'measure' || tool === 'calibrate')) mode = tool;
      else mode = null;

      start = { x: e.clientX, y: e.clientY, panX: this.panX, panY: this.panY, wc: this.wc, ww: this.ww };
      if (mode === 'measure' || mode === 'calibrate') {
        const p = this.toImage(e.clientX, e.clientY);
        this.draft = [p.x, p.y, p.x, p.y];
        this.draftKind = mode;
      }
      if (mode === 'pan') c.classList.add('is-dragging');
      e.preventDefault();
    });

    c.addEventListener('pointermove', (e) => {
      if (!pointers.has(e.pointerId)) return;
      pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });

      if (mode === 'pinch' && pointers.size === 2) {
        const [p1, p2] = [...pointers.values()];
        const dist = Math.hypot(p1.x - p2.x, p1.y - p2.y);
        const mx = (p1.x + p2.x) / 2;
        const my = (p1.y + p2.y) / 2;
        this.panX += mx - pinch.mx;
        this.panY += my - pinch.my;
        this.zoomAt(dist / pinch.dist, mx, my);
        pinch = { dist, mx, my };
        this.viewer.syncFrom(this);
        return;
      }

      const dx = e.clientX - start.x;
      const dy = e.clientY - start.y;
      if (mode === 'pan') {
        this.panX = start.panX + dx;
        this.panY = start.panY + dy;
        this.fitted = false;
        this.draw();
        this.viewer.syncFrom(this);
      } else if (mode === 'window') {
        const range = Math.max(1, this.img.max - this.img.min);
        const k = range / Math.max(200, this.el.clientWidth);
        this.ww = Math.max(2, start.ww + dx * k * 2);
        this.wc = start.wc - dy * k;
        this.scheduleRender();
        this.viewer.syncFrom(this, { window: true });
      } else if ((mode === 'measure' || mode === 'calibrate') && this.draft) {
        const p = this.toImage(e.clientX, e.clientY);
        this.draft[2] = p.x;
        this.draft[3] = p.y;
        this.draw();
      }
    });

    const end = (e) => {
      if (!pointers.has(e.pointerId)) return;
      pointers.delete(e.pointerId);
      c.classList.remove('is-dragging');
      if (mode === 'measure' && this.draft) {
        const d = this.draft;
        const screenLen = Math.hypot(d[2] - d[0], d[3] - d[1]) * this.zoom;
        if (screenLen > 4) {
          const list = this.currentMeasures().slice();
          list.push(d);
          this.measures.set(this.ref.image.file, list);
        }
        this.draft = null;
        this.draw();
      } else if (mode === 'calibrate' && this.draft) {
        const d = this.draft;
        if (Math.hypot(d[2] - d[0], d[3] - d[1]) * this.zoom > 4) {
          this.viewer.openCalibration(this, d); // 對話框關閉時才清掉虛線
        } else {
          this.draft = null;
          this.draw();
        }
      }
      if (pointers.size === 0) mode = null;
      else if (mode === 'pinch') {
        // 剩一指時從現在位置繼續移動
        const [p] = [...pointers.values()];
        start = { x: p.x, y: p.y, panX: this.panX, panY: this.panY, wc: this.wc, ww: this.ww };
        mode = this.viewer.tool === 'window' ? 'window' : 'pan';
      }
    };
    c.addEventListener('pointerup', end);
    c.addEventListener('pointercancel', end);

    c.addEventListener('wheel', (e) => {
      if (!this.img) return;
      e.preventDefault();
      this.viewer.setActive(this);
      const delta = e.deltaMode === 1 ? e.deltaY * 16 : e.deltaY;
      this.zoomAt(Math.exp(-delta * 0.0015), e.clientX, e.clientY);
      this.viewer.syncFrom(this);
    }, { passive: false });

    c.addEventListener('dblclick', () => {
      this.reset();
      this.viewer.syncFrom(this, { window: true, rotate: true, invert: true });
    });
  }

  scheduleRender() {
    if (this.raf) return;
    this.raf = requestAnimationFrame(() => {
      this.raf = 0;
      if (!this.img) return;
      this.renderPixels();
      this.draw();
    });
  }

  reset() {
    if (!this.img) return;
    this.rot = 0;
    this.invert = false;
    this.wc = this.img.wc;
    this.ww = this.img.ww;
    this.renderPixels();
    this.fit();
  }
}

// ---------- 整體檢視器 ----------
class Viewer {
  constructor() {
    this.tool = 'pan';
    this.compare = false;
    this.sync = true;
    this.panes = [new Pane($('#paneA'), '左', this), new Pane($('#paneB'), '右', this)];
    this.active = this.panes[0];
    this.studies = [];
    this.flat = [];
  }

  async init() {
    let manifest;
    try {
      const r = await fetch('data/manifest.json', { cache: 'no-cache' });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      manifest = await r.json();
    } catch (err) {
      this.panes[0].setMsg(`找不到影像清單 data/manifest.json（${err.message}）。請先執行 node scripts/build.mjs。`);
      return;
    }
    this.manifest = manifest;
    this.bindUI();

    const params = new URLSearchParams(location.search);
    const patients = manifest.patients || [];
    const select = $('#patientSelect');
    if (patients.length > 1) {
      select.hidden = false;
      $('#patientName').hidden = true;
      for (const p of patients) select.append(new Option(p.name, p.id));
      select.addEventListener('change', () => this.setPatient(select.value));
    }
    const wanted = params.get('patient');
    const studyParam = params.get('study');
    let patientId = patients.find((p) => p.id === wanted)?.id;
    if (!patientId && studyParam) patientId = manifest.studies.find((s) => s.id === studyParam)?.patient;
    this.setPatient(patientId || patients[0]?.id, params);
  }

  setPatient(id, params = new URLSearchParams()) {
    const patient = this.manifest.patients.find((p) => p.id === id) || { id, name: 'X 光' };
    this.patient = patient;
    $('#patientName').textContent = patient.name;
    $('#patientSelect').value = id;
    document.title = `${patient.name}的 X 光`;
    this.studies = this.manifest.studies.filter((s) => s.patient === id);
    this.flat = this.studies.flatMap((study) => study.images.map((image) => ({ study, image })));
    const n = this.flat.length;
    $('#summary').textContent = `${this.studies.length} 次拍攝，共 ${n} 張`;
    this.buildLightbox();

    if (!n) {
      this.panes[0].setMsg('這位病患還沒有影像。把 DICOM 檔放進 assets/x_ray 後重新執行建置腳本。');
      return;
    }
    const a = this.findRef(params.get('study'), params.get('image')) || this.flat[n - 1];
    const compareParam = params.get('compare');
    this.panes[0].show(a);
    if (compareParam) {
      const [sid, num] = compareParam.split('~');
      const b = this.findRef(sid, num);
      if (b) this.setCompare(true, b);
    } else if (this.compare) {
      this.panes[1].show(this.defaultCompareRef(a));
    }
    if (params.get('invert') === '1') this.toggleInvert(true);
    this.refreshMarks();
  }

  findRef(studyId, number) {
    if (!studyId) return null;
    const study = this.studies.find((s) => s.id === studyId);
    if (!study) return null;
    const image = study.images.find((i) => String(i.number) === String(number)) || study.images[0];
    return image ? { study, image } : null;
  }

  defaultCompareRef(ref) {
    // 預設拿上一次拍攝的同序號（或第一張）來比
    const idx = this.studies.indexOf(ref.study);
    const other = this.studies[idx > 0 ? idx - 1 : Math.min(1, this.studies.length - 1)];
    return { study: other, image: other.images.find((i) => i.view === ref.image.view) || other.images[0] };
  }

  buildLightbox() {
    const lb = $('#lightbox');
    lb.innerHTML = '';
    this.filmEls = new Map();
    let prev = null;
    for (const study of this.studies) {
      if (prev) {
        const days = Math.round((Date.parse(study.date) - Date.parse(prev.date)) / 86400000);
        const gap = document.createElement('div');
        gap.className = 'gap';
        gap.setAttribute('aria-hidden', 'true');
        gap.textContent = days === 0 ? '同日' : `隔 ${days} 天`;
        lb.append(gap);
      }
      const { y, m, d } = dateParts(study.date);
      const sleeve = document.createElement('section');
      sleeve.className = 'sleeve';
      const h = document.createElement('h2');
      h.className = 'sleeve-date';
      h.innerHTML = `${m}/${d} <small>${y}　${study.time}</small>`;
      sleeve.append(h);
      const films = document.createElement('div');
      films.className = 'films';
      for (const image of study.images) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'film';
        btn.setAttribute('aria-label', `${longDate(study.date)} 第 ${image.number} 張`);
        const [tw, th] = image.thumbSize || [100, 76];
        btn.innerHTML = `<img src="${encodeURI(image.thumb)}" alt="" width="${tw}" height="${th}" loading="lazy"><span class="num">${image.number}</span><span class="pane-mark"></span>`;
        btn.addEventListener('click', () => this.open({ study, image }));
        films.append(btn);
        this.filmEls.set(image.file, btn);
      }
      sleeve.append(films);
      lb.append(sleeve);
      prev = study;
    }
  }

  open(ref, pane = this.active) {
    pane.show(ref);
    this.refreshMarks();
    this.updateURL();
    // 預先載入相鄰影像
    const i = this.flat.findIndex((r) => r.image.file === ref.image.file);
    for (const j of [i - 1, i + 1]) if (this.flat[j]) loadImage(this.flat[j].image).catch(() => {});
  }

  step(delta) {
    const cur = this.active.ref;
    if (!cur || !this.flat.length) return;
    const i = this.flat.findIndex((r) => r.image.file === cur.image.file);
    const next = this.flat[Math.min(this.flat.length - 1, Math.max(0, i + delta))];
    if (next !== this.flat[i]) this.open(next);
  }

  stepStudy(delta) {
    const cur = this.active.ref;
    if (!cur) return;
    const i = this.studies.indexOf(cur.study);
    const study = this.studies[i + delta];
    if (!study) return;
    const image = study.images.find((im) => im.view === cur.image.view) || study.images[0];
    this.open({ study, image });
  }

  refreshMarks() {
    const [a, b] = this.panes;
    for (const [file, el] of this.filmEls || []) {
      const inA = a.ref?.image.file === file;
      const inB = this.compare && b.ref?.image.file === file;
      el.classList.toggle('is-shown-a', inA);
      el.classList.toggle('is-shown-b', inB);
      el.setAttribute('aria-current', inA || inB ? 'true' : 'false');
      $('.pane-mark', el).textContent = this.compare ? [inA && '左', inB && '右'].filter(Boolean).join('') : '';
    }
    const activeFile = this.active.ref?.image.file;
    const activeEl = activeFile && this.filmEls?.get(activeFile);
    if (activeEl) activeEl.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }

  setActive(pane) {
    if (this.active === pane) return;
    this.active = pane;
    for (const p of this.panes) p.el.classList.toggle('is-active', p === pane);
  }

  setTool(tool) {
    this.tool = tool;
    appEl.dataset.tool = tool;
    for (const b of document.querySelectorAll('.tool[data-tool]')) b.setAttribute('aria-checked', String(b.dataset.tool === tool));
  }

  visiblePanes() {
    return this.compare && this.sync ? this.panes : [this.active];
  }

  setCompare(on, refB) {
    this.compare = on;
    appEl.classList.toggle('is-comparing', on);
    $('#btnCompare').setAttribute('aria-pressed', String(on));
    $('#btnSync').hidden = !on;
    const [a, b] = this.panes;
    b.el.hidden = !on;
    if (on) {
      const ref = refB || (a.ref && this.defaultCompareRef(a.ref));
      if (ref) b.show(ref);
      this.setActive(b);
    } else {
      this.setActive(a);
    }
    this.refreshMarks();
    this.updateURL();
  }

  // 同步：把來源檢視區的縮放／移動（及選擇性的調窗、旋轉、反相）套到另一邊
  syncFrom(src, opts = {}) {
    if (!this.compare || !this.sync) return;
    for (const p of this.panes) {
      if (p === src || !p.img) continue;
      p.zoom = src.zoom;
      p.panX = src.panX;
      p.panY = src.panY;
      p.fitted = src.fitted;
      if (opts.rotate) p.rot = src.rot;
      if (opts.window || opts.invert) {
        if (opts.window) {
          p.wc = src.wc;
          p.ww = src.ww;
        }
        if (opts.invert) p.invert = src.invert;
        p.scheduleRender();
      }
      if (src.fitted) p.fit();
      else p.draw();
    }
  }

  toggleInvert(force) {
    const panes = this.visiblePanes();
    const on = force ?? !this.active.invert;
    for (const p of panes) {
      p.invert = on;
      if (p.img) {
        p.renderPixels();
        p.draw();
      }
    }
    $('#btnInvert').setAttribute('aria-pressed', String(on));
    this.updateURL();
  }

  rotate() {
    for (const p of this.visiblePanes()) {
      p.rot = (p.rot + 1) % 4;
      p.fit();
    }
  }

  resetAll() {
    for (const p of this.visiblePanes()) p.reset();
    $('#btnInvert').setAttribute('aria-pressed', 'false');
    this.updateURL();
  }

  stateURL(includeView = true) {
    const url = new URL(location.href);
    url.search = '';
    url.hash = '';
    if (includeView) {
      const [a, b] = this.panes;
      if (this.manifest.patients.length > 1) url.searchParams.set('patient', this.patient.id);
      if (a.ref) {
        url.searchParams.set('study', a.ref.study.id);
        url.searchParams.set('image', a.ref.image.number);
      }
      if (this.compare && b.ref) url.searchParams.set('compare', `${b.ref.study.id}~${b.ref.image.number}`);
      if (this.active.invert) url.searchParams.set('invert', '1');
    }
    return url;
  }

  updateURL() {
    const url = this.stateURL();
    history.replaceState(null, '', url);
    $('#btnNewTab').href = url.href;
  }

  // ---------- 嵌入程式碼 ----------
  embedCode() {
    const url = this.stateURL($('#embedCurrent').checked).href;
    const h = Math.min(1600, Math.max(320, Number($('#embedHeight').value) || 640));
    return `<iframe src="${url}" width="100%" height="${h}" frameborder="0" allowfullscreen></iframe>`;
  }

  // ---------- 比例尺校正 ----------
  openCalibration(pane, seg) {
    const dialog = $('#calibDialog');
    const input = $('#calibMm');
    const file = pane.ref.image.file;
    const pixels = Math.hypot(seg[2] - seg[0], seg[3] - seg[1]);
    const current = pane.calibration();
    $('#calibInfo').textContent = `剛畫的線長 ${pixels.toFixed(1)} px。它的實際長度是多少？`
      + (current ? `（目前使用${current.source}，每像素 ${current.mmPerPixel.toFixed(4)} mm）` : '');
    try { input.value = localStorage.getItem('xray-viewer:last-mm') || '20'; } catch { input.value = '20'; }
    $('#calibClear').hidden = !localCalibration.get(file);

    const update = () => {
      const mm = Number(input.value);
      const ok = mm > 0;
      $('#calibResult').textContent = ok ? `換算後每像素 ${(mm / pixels).toFixed(4)} mm` : '請輸入大於 0 的長度';
      $('#calibSnippet').value = `"${file}": { "pixels": ${pixels.toFixed(1)}, "mm": ${ok ? mm : 20}, "source": "手動校正" }`;
    };
    input.oninput = update;
    update();

    dialog.returnValue = '';
    dialog.onclose = () => {
      const mm = Number(input.value);
      if (dialog.returnValue === 'apply' && mm > 0) {
        localCalibration.set(file, { pixels, mm });
        try { localStorage.setItem('xray-viewer:last-mm', String(mm)); } catch {}
        this.setTool('measure');
      } else if (dialog.returnValue === 'clear') {
        localCalibration.set(file, null);
      }
      pane.draft = null;
      for (const p of this.panes) if (p.img) p.draw();
    };
    dialog.showModal();
    input.select();
  }

  bindUI() {
    for (const b of document.querySelectorAll('.tool[data-tool]')) b.addEventListener('click', () => this.setTool(b.dataset.tool));
    $('#btnInvert').addEventListener('click', () => this.toggleInvert());
    $('#btnRotate').addEventListener('click', () => this.rotate());
    $('#btnReset').addEventListener('click', () => this.resetAll());
    $('#btnCompare').addEventListener('click', () => this.setCompare(!this.compare));
    $('#btnSync').addEventListener('click', () => {
      this.sync = !this.sync;
      $('#btnSync').setAttribute('aria-pressed', String(this.sync));
    });

    const fsBtn = $('#btnFullscreen');
    const newTab = $('#btnNewTab');
    if (!document.fullscreenEnabled) {
      fsBtn.hidden = true;
      if (inIframe) newTab.hidden = false;
    }
    fsBtn.addEventListener('click', () => this.toggleFullscreen());

    const dialog = $('#embedDialog');
    const code = $('#embedCode');
    const refresh = () => { code.value = this.embedCode(); };
    $('#btnEmbed').addEventListener('click', () => {
      refresh();
      $('#embedCopy').textContent = '複製程式碼';
      dialog.showModal();
      code.select();
    });
    $('#embedCurrent').addEventListener('change', refresh);
    $('#embedHeight').addEventListener('input', refresh);
    $('#embedCopy').addEventListener('click', async () => {
      refresh();
      try {
        await navigator.clipboard.writeText(code.value);
      } catch {
        code.select();
        document.execCommand('copy');
      }
      $('#embedCopy').textContent = '已複製';
    });

    document.addEventListener('keydown', (e) => this.onKey(e));
  }

  toggleFullscreen() {
    if (document.fullscreenElement) document.exitFullscreen();
    else appEl.requestFullscreen?.().catch(() => {});
  }

  onKey(e) {
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    if (e.target.closest('input, textarea, select, dialog')) return;
    const map = {
      ArrowRight: () => this.step(1),
      ArrowLeft: () => this.step(-1),
      ArrowDown: () => this.stepStudy(1),
      ArrowUp: () => this.stepStudy(-1),
      v: () => this.setTool('pan'),
      w: () => this.setTool('window'),
      m: () => this.setTool('measure'),
      k: () => this.setTool('calibrate'),
      i: () => this.toggleInvert(),
      r: () => this.rotate(),
      0: () => this.resetAll(),
      c: () => this.setCompare(!this.compare),
      f: () => document.fullscreenEnabled && this.toggleFullscreen(),
      '+': () => this.zoomActive(1.25),
      '=': () => this.zoomActive(1.25),
      '-': () => this.zoomActive(0.8),
      Escape: () => {
        const p = this.active;
        if (p.ref && p.measures.has(p.ref.image.file)) {
          p.measures.delete(p.ref.image.file);
          p.draw();
        }
      },
    };
    const fn = map[e.key.length === 1 ? e.key.toLowerCase() : e.key];
    if (fn) {
      e.preventDefault();
      fn();
    }
  }

  zoomActive(f) {
    const r = this.active.el.getBoundingClientRect();
    this.active.zoomAt(f, r.left + r.width / 2, r.top + r.height / 2);
    this.syncFrom(this.active);
  }
}

new Viewer().init();
