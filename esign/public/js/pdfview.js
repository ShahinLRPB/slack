// Renders every page of a PDF into a container. Each page gets an .overlay where fields are positioned
// in percentages of the page, so fields stay aligned at any zoom level.
import * as pdfjsLib from '/vendor/pdfjs/pdf.min.mjs';
pdfjsLib.GlobalWorkerOptions.workerSrc = '/vendor/pdfjs/pdf.worker.min.mjs';

export async function renderPdf(container, url, { headers = {}, maxWidth = 900 } = {}) {
  const res = await fetch(url, { credentials: 'same-origin', headers });
  if (!res.ok) throw new Error('Could not load the document.');
  const data = new Uint8Array(await res.arrayBuffer());
  const pdf = await pdfjsLib.getDocument({ data, isEvalSupported: false }).promise;
  container.innerHTML = '';
  const pages = [];
  const avail = Math.min(maxWidth, (container.clientWidth || maxWidth) - 4);
  for (let i = 1; i <= pdf.numPages; i++) {
    const page = await pdf.getPage(i);
    const base = page.getViewport({ scale: 1 });
    const cssScale = Math.max(0.3, avail / base.width);
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const vp = page.getViewport({ scale: cssScale * dpr });
    const canvas = document.createElement('canvas');
    canvas.width = Math.floor(vp.width); canvas.height = Math.floor(vp.height);
    const wrap = document.createElement('div');
    wrap.className = 'page';
    wrap.style.width = `${base.width * cssScale}px`;
    wrap.style.height = `${base.height * cssScale}px`;
    wrap.dataset.page = String(i - 1);
    const overlay = document.createElement('div');
    overlay.className = 'overlay';
    const pno = document.createElement('div');
    pno.className = 'pno'; pno.textContent = `Page ${i} of ${pdf.numPages}`;
    wrap.append(canvas, overlay, pno);
    container.append(wrap);
    await page.render({ canvasContext: canvas.getContext('2d'), viewport: vp }).promise;
    pages.push({ el: wrap, overlay, width: base.width, height: base.height, index: i - 1 });
  }
  return pages;
}

// Position helper: field coords are in PDF points from the top-left of the page.
export function place(el, f, pg) {
  el.style.left = `${(f.x / pg.width) * 100}%`;
  el.style.top = `${(f.y / pg.height) * 100}%`;
  el.style.width = `${(f.width / pg.width) * 100}%`;
  el.style.height = `${(f.height / pg.height) * 100}%`;
}
