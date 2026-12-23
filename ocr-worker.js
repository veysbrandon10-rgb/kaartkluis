/* Kaartkluis — tekstherkenning in een aparte achtergrondtaak (web worker).
   Zo blijft de app vlot reageren (knoppen, lamp, scrollen) terwijl de camera leest. */
'use strict';
let ready = null, m = null;

function fetchBuf(url, onBytes) {
  return fetch(url).then(async (r) => {
    if (!r.ok) throw new Error('Download mislukt (' + r.status + ')');
    if (!r.body) return new Uint8Array(await r.arrayBuffer());
    const total = +r.headers.get('content-length') || 0; const reader = r.body.getReader(); const parts = []; let got = 0;
    for (;;) { const { done, value } = await reader.read(); if (done) break; parts.push(value); got += value.length; onBytes(got, total); }
    const out = new Uint8Array(got); let o = 0; for (const p of parts) { out.set(p, o); o += p.length; } return out;
  });
}

function init(cfg) {
  if (ready) return ready;
  ready = (async () => {
    importScripts(cfg.ortBase + 'ort.wasm.min.js');
    ort.env.wasm.wasmPaths = cfg.ortBase;
    ort.env.wasm.numThreads = 1;
    const sizes = { det: 4.7e6, rec: 10.8e6 }; const got = { det: 0, rec: 0 };
    const prog = (k) => (b, t) => { got[k] = b; if (t) sizes[k] = t; postMessage({ type: 'progress', pct: Math.min(99, Math.round(((got.det + got.rec) / (sizes.det + sizes.rec)) * 100)) }); };
    const [detBuf, recBuf, dictTxt] = await Promise.all([fetchBuf(cfg.det, prog('det')), fetchBuf(cfg.rec, prog('rec')), fetch(cfg.dict).then((r) => r.text())]);
    postMessage({ type: 'progress', starting: true });
    const opts = { executionProviders: ['wasm'], graphOptimizationLevel: 'all' };
    const det = await ort.InferenceSession.create(detBuf, opts);
    const rec = await ort.InferenceSession.create(recBuf, opts);
    const dict = dictTxt.split('\n'); dict.push(' ');
    m = { det, rec, dict };
  })();
  ready.catch(() => { ready = null; });
  return ready;
}

// grijswaarden + contrast oprekken (helpt bij donkere tekst op gekleurde rand)
function stretch(d, n) {
  const hist = new Uint32Array(256);
  for (let i = 0; i < d.length; i += 4) { const v = (d[i] * 0.299 + d[i + 1] * 0.587 + d[i + 2] * 0.114) | 0; d[i] = v; hist[v]++; }
  let lo = 0, hi = 255, c = 0; while (lo < 255 && (c += hist[lo]) < n * 0.02) lo++; c = 0; while (hi > 0 && (c += hist[hi]) < n * 0.02) hi--;
  const k = 255 / Math.max(1, hi - lo);
  for (let i = 0; i < d.length; i += 4) { const v = Math.max(0, Math.min(255, (d[i] - lo) * k)); d[i] = d[i + 1] = d[i + 2] = v; }
}
function toTensor(d, w, h) {
  const n = w * h; const f = new Float32Array(3 * n);
  for (let i = 0, j = 0; j < n; i += 4, j++) { f[j] = d[i + 2] / 255; f[n + j] = d[i + 1] / 255; f[2 * n + j] = d[i] / 255; }
  return new ort.Tensor('float32', f, [1, 3, h, w]);
}
function findBoxes(prob, W, H) {
  const TH = 0.3, seen = new Uint8Array(W * H), boxes = []; const stack = new Int32Array(W * H);
  for (let s = 0; s < W * H; s++) {
    if (seen[s] || prob[s] <= TH) continue;
    let sp = 0; stack[sp++] = s; seen[s] = 1;
    let x0 = W, y0 = H, x1 = 0, y1 = 0, n = 0, sum = 0;
    while (sp) {
      const p = stack[--sp]; const x = p % W, y = (p / W) | 0; n++; sum += prob[p];
      if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y;
      if (x > 0 && !seen[p - 1] && prob[p - 1] > TH) { seen[p - 1] = 1; stack[sp++] = p - 1; }
      if (x < W - 1 && !seen[p + 1] && prob[p + 1] > TH) { seen[p + 1] = 1; stack[sp++] = p + 1; }
      if (y > 0 && !seen[p - W] && prob[p - W] > TH) { seen[p - W] = 1; stack[sp++] = p - W; }
      if (y < H - 1 && !seen[p + W] && prob[p + W] > TH) { seen[p + W] = 1; stack[sp++] = p + W; }
    }
    const bw = x1 - x0 + 1, bh = y1 - y0 + 1;
    if (Math.min(bw, bh) < 3 || sum / n < 0.5) continue;
    const dist = (bw * bh * 1.5) / (2 * (bw + bh)); // vergroten zoals PaddleOCR (unclip 1.5)
    boxes.push({ x: Math.max(0, x0 - dist), y: Math.max(0, y0 - dist), w: Math.min(W, x1 + 1 + dist) - Math.max(0, x0 - dist), h: Math.min(H, y1 + 1 + dist) - Math.max(0, y0 - dist) });
  }
  return boxes.sort((a, b) => (Math.abs(a.y - b.y) < a.h / 2 ? a.x - b.x : a.y - b.y));
}
let lc = null, lg = null;
async function recognize(src, x, y, w, h) {
  const lh = 48, lw = Math.max(16, Math.min(960, Math.round((w / h) * lh)));
  if (!lc) { lc = new OffscreenCanvas(lw, lh); lg = lc.getContext('2d', { willReadFrequently: true }); }
  lc.width = lw; lc.height = lh; lg.imageSmoothingQuality = 'high';
  lg.drawImage(src, x, y, w, h, 0, 0, lw, lh);
  const r = await m.rec.run({ [m.rec.inputNames[0]]: toTensor(lg.getImageData(0, 0, lw, lh).data, lw, lh) });
  const o = r[m.rec.outputNames[0]]; const T = o.dims[1], C = o.dims[2], d = o.data;
  let text = '', last = -1, conf = 0, nc = 0;
  for (let t = 0; t < T; t++) {
    let bi = 0, bv = -Infinity; for (let k = 0; k < C; k++) { const v = d[t * C + k]; if (v > bv) { bv = v; bi = k; } }
    if (bi !== 0 && bi !== last) { text += m.dict[bi - 1] || ''; conf += bv; nc++; }
    last = bi;
  }
  return { text, conf: nc ? conf / nc : 0 };
}

onmessage = async (e) => {
  const q = e.data;
  try {
    if (q.type === 'init') { await init(q.cfg); postMessage({ id: q.id, ok: true }); return; }
    await ready;
    const img = q.image; const W = img.width, H = img.height;
    if (q.enhance) stretch(img.data, W * H);
    const c = new OffscreenCanvas(W, H); c.getContext('2d').putImageData(img, 0, 0);
    if (q.type === 'boxes') { // alleen zoeken wáár er tekst staat (snel, op lage resolutie)
      const out = await m.det.run({ [m.det.inputNames[0]]: toTensor(img.data, W, H) });
      postMessage({ id: q.id, ok: true, boxes: findBoxes(out[m.det.outputNames[0]].data, W, H) }); return;
    }
    if (q.type === 'line') { const r = await recognize(c, 0, 0, W, H); postMessage({ id: q.id, ok: true, text: r.text }); return; }
    const t0 = Date.now();
    const out = await m.det.run({ [m.det.inputNames[0]]: toTensor(img.data, W, H) });
    let boxes = findBoxes(out[m.det.outputNames[0]].data, W, H);
    const t1 = Date.now();
    // Alleen korte tekstregels kunnen een kaartnummer of naam zijn: lange zinnen (aanvalstekst) slaan we over. Scheelt veel tijd.
    if (q.maxRatio) boxes = boxes.filter((b) => b.w / b.h <= q.maxRatio);
    if (q.maxBoxes) boxes = boxes.slice(0, q.maxBoxes);
    const lines = [];
    for (const b of boxes) {
      const r = await recognize(c, b.x, b.y, b.w, b.h);
      if (r.text) lines.push({ text: r.text, conf: r.conf, x: b.x, y: b.y, w: b.w, h: b.h });
    }
    postMessage({ id: q.id, ok: true, lines, ms: { det: t1 - t0, rec: Date.now() - t1, n: boxes.length, W, H } });
  } catch (err) { postMessage({ id: q.id, ok: false, error: String((err && err.message) || err) }); }
};
