// Signature / initials capture: draw with mouse/finger or type in a script font. Returns a trimmed PNG data URL.
import { h, modal } from './common.js';

function trimCanvas(src) {
  const ctx = src.getContext('2d');
  const { width, height } = src;
  const data = ctx.getImageData(0, 0, width, height).data;
  let minX = width, minY = height, maxX = -1, maxY = -1;
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    if (data[(y * width + x) * 4 + 3] > 10) { if (x < minX) minX = x; if (x > maxX) maxX = x; if (y < minY) minY = y; if (y > maxY) maxY = y; }
  }
  if (maxX < 0) return null;
  const pad = 6;
  minX = Math.max(0, minX - pad); minY = Math.max(0, minY - pad); maxX = Math.min(width - 1, maxX + pad); maxY = Math.min(height - 1, maxY + pad);
  const out = document.createElement('canvas');
  out.width = maxX - minX + 1; out.height = maxY - minY + 1;
  out.getContext('2d').drawImage(src, minX, minY, out.width, out.height, 0, 0, out.width, out.height);
  return out.toDataURL('image/png');
}

async function typedToPng(text, px) {
  try { await document.fonts.load(`${px}px "Dancing Script"`); } catch { /* fall back to cursive */ }
  const c = document.createElement('canvas');
  const ctx = c.getContext('2d');
  ctx.font = `${px}px "Dancing Script", cursive`;
  c.width = Math.ceil(ctx.measureText(text).width + px); c.height = Math.ceil(px * 1.6);
  ctx.font = `${px}px "Dancing Script", cursive`;
  ctx.fillStyle = '#0b1f6b'; ctx.textBaseline = 'middle';
  ctx.fillText(text, px / 2, c.height / 2);
  return trimCanvas(c);
}

function drawPad() {
  const canvas = h('canvas', { class: 'sigpad', 'aria-label': 'Draw here' });
  let drawing = false, last = null, dirty = false;
  const setup = () => {
    const r = canvas.getBoundingClientRect();
    const dpr = window.devicePixelRatio || 1;
    canvas.width = r.width * dpr; canvas.height = r.height * dpr;
    const ctx = canvas.getContext('2d');
    ctx.scale(dpr, dpr); ctx.lineWidth = 2.4; ctx.lineCap = 'round'; ctx.lineJoin = 'round'; ctx.strokeStyle = '#0b1f6b';
  };
  const pos = (e) => { const r = canvas.getBoundingClientRect(); return { x: e.clientX - r.left, y: e.clientY - r.top }; };
  canvas.addEventListener('pointerdown', (e) => { if (!canvas.width) setup(); drawing = true; last = pos(e); canvas.setPointerCapture(e.pointerId);
    const ctx = canvas.getContext('2d'); ctx.beginPath(); ctx.arc(last.x, last.y, 1.1, 0, Math.PI * 2); ctx.fillStyle = '#0b1f6b'; ctx.fill(); dirty = true; });
  canvas.addEventListener('pointermove', (e) => {
    if (!drawing) return;
    const p = pos(e); const ctx = canvas.getContext('2d');
    ctx.beginPath(); ctx.moveTo(last.x, last.y);
    const mid = { x: (last.x + p.x) / 2, y: (last.y + p.y) / 2 };
    ctx.quadraticCurveTo(last.x, last.y, mid.x, mid.y); ctx.lineTo(p.x, p.y); ctx.stroke();
    last = p; dirty = true;
  });
  const end = () => { drawing = false; };
  canvas.addEventListener('pointerup', end); canvas.addEventListener('pointercancel', end);
  return {
    el: canvas, setup,
    clear() { canvas.getContext('2d').clearRect(0, 0, canvas.width, canvas.height); dirty = false; },
    get dirty() { return dirty; },
    png() { return dirty ? trimCanvas(canvas) : null; },
  };
}

export function initialsOf(name) {
  return String(name || '').split(/\s+/).filter(Boolean).map((p) => p[0].toUpperCase()).join('').slice(0, 4);
}

// kind: 'signature' | 'initials'
export function adoptSignature(kind, fullName) {
  const isSig = kind === 'signature';
  const defaultText = isSig ? fullName : initialsOf(fullName);
  let mode = 'type';
  const input = h('input', { type: 'text', value: defaultText, maxlength: isSig ? 60 : 5, 'aria-label': isSig ? 'Full name' : 'Initials' });
  const preview = h('div', { class: 'typed' }, defaultText);
  input.addEventListener('input', () => { preview.textContent = input.value; });
  const pad = drawPad();
  const typePane = h('div', {}, h('label', {}, isSig ? 'Type your name' : 'Type your initials'), input, h('label', {}, 'Preview'), preview);
  const drawPane = h('div', { class: 'hidden' }, h('div', { class: 'row' }, h('label', { class: 'grow' }, isSig ? 'Draw your signature' : 'Draw your initials'), h('button', { class: 'btn link small', onclick: () => pad.clear() }, 'Clear')), pad.el);
  const tabType = h('a', { class: 'active', onclick: () => switchTo('type') }, 'Type');
  const tabDraw = h('a', { onclick: () => switchTo('draw') }, 'Draw');
  function switchTo(m) {
    mode = m;
    tabType.classList.toggle('active', m === 'type'); tabDraw.classList.toggle('active', m === 'draw');
    typePane.classList.toggle('hidden', m !== 'type'); drawPane.classList.toggle('hidden', m !== 'draw');
    if (m === 'draw') requestAnimationFrame(() => { if (!pad.dirty) pad.setup(); });
  }
  const err = h('p', { class: 'err small' });
  const body = h('div', {}, h('div', { class: 'tabs' }, tabType, tabDraw), typePane, drawPane, err,
    h('p', { class: 'small muted' }, `By selecting Adopt and Sign, I agree that this ${isSig ? 'signature' : 'set of initials'} is the electronic representation of my ${isSig ? 'signature' : 'initials'} for all purposes when I use it on documents, just the same as a pen-and-paper ${isSig ? 'signature' : 'initial'}.`));
  return modal(isSig ? 'Adopt your signature' : 'Adopt your initials', body, [
    { label: 'Cancel', value: null },
    { label: 'Adopt and Sign', class: 'primary', onClick: async () => {
      let png = null;
      if (mode === 'type') { const t = input.value.trim(); if (!t) { err.textContent = 'Please type your ' + (isSig ? 'name.' : 'initials.'); return false; } png = await typedToPng(t, isSig ? 64 : 56); }
      else { png = pad.png(); if (!png) { err.textContent = 'Please draw your ' + (isSig ? 'signature.' : 'initials.'); return false; } }
      return png;
    } },
  ]);
}
