/* Kaartkluis — tekstherkenning met PaddleOCR (PP-OCRv4), draait volledig op je toestel via onnxruntime-web.
   Leest schuine, omlijnde en glanzende kaartnummers veel beter dan de vorige herkenning.
   De modellen (± 16 MB) worden één keer gedownload en daarna door de app bewaard. */
(function () {
  'use strict';
  const KK = (window.KK = window.KK || {});
  const ORT_VER = '1.20.1';
  const ORT_BASE = window.KK_ORT_BASE || 'https://cdn.jsdelivr.net/npm/onnxruntime-web@' + ORT_VER + '/dist/';
  const MODEL_BASE = window.KK_MODEL_BASE || 'https://cdn.jsdelivr.net/npm/@gutenye/ocr-models@1.4.2/assets/';
  const DET = MODEL_BASE + 'ch_PP-OCRv4_det_infer.onnx';
  const REC = MODEL_BASE + 'ch_PP-OCRv4_rec_infer.onnx';
  const DICT = MODEL_BASE + 'ppocr_keys_v1.txt';

  function loadScript(src) {
    return new Promise((res, rej) => { const s = document.createElement('script'); s.src = src; s.onload = res; s.onerror = () => rej(new Error('Herkenning kon niet laden')); document.head.appendChild(s); });
  }

  // downloadt een bestand met voortgang; de service worker bewaart het daarna
  async function fetchBuf(url, onBytes) {
    const r = await fetch(url);
    if (!r.ok) throw new Error('Download mislukt (' + r.status + ')');
    if (!r.body || !onBytes) return new Uint8Array(await r.arrayBuffer());
    const total = +r.headers.get('content-length') || 0; const reader = r.body.getReader(); const parts = []; let got = 0;
    for (;;) { const { done, value } = await reader.read(); if (done) break; parts.push(value); got += value.length; onBytes(got, total); }
    const out = new Uint8Array(got); let o = 0; for (const p of parts) { out.set(p, o); o += p.length; } return out;
  }

  let ready = null;
  KK.ocrInit = function (onStatus) {
    if (ready) return ready;
    ready = (async () => {
      if (!window.ort) await loadScript(ORT_BASE + 'ort.wasm.min.js');
      ort.env.wasm.wasmPaths = ORT_BASE;
      ort.env.wasm.numThreads = 1;
      const sizes = { det: 4.7e6, rec: 10.8e6 }; const got = { det: 0, rec: 0 };
      const prog = (k) => (b, t) => { got[k] = b; if (t) sizes[k] = t; if (onStatus) onStatus('Herkenning downloaden (eenmalig)… ' + Math.min(99, Math.round(((got.det + got.rec) / (sizes.det + sizes.rec)) * 100)) + '%'); };
      const [detBuf, recBuf, dictTxt] = await Promise.all([fetchBuf(DET, prog('det')), fetchBuf(REC, prog('rec')), fetch(DICT).then((r) => r.text())]);
      if (onStatus) onStatus('Herkenning opstarten…');
      const opts = { executionProviders: ['wasm'], graphOptimizationLevel: 'all' };
      const det = await ort.InferenceSession.create(detBuf, opts);
      const rec = await ort.InferenceSession.create(recBuf, opts);
      const dict = dictTxt.split('\n'); dict.push(' ');
      return { det, rec, dict };
    })();
    ready.catch(() => { ready = null; });
    return ready;
  };

  // beeld (canvas) → Float32 tensor [1,3,H,W], kanalen B,G,R, waarden 0..1
  function toTensor(ctx, w, h) {
    const d = ctx.getImageData(0, 0, w, h).data; const n = w * h; const f = new Float32Array(3 * n);
    for (let i = 0, j = 0; j < n; i += 4, j++) { f[j] = d[i + 2] / 255; f[n + j] = d[i + 1] / 255; f[2 * n + j] = d[i] / 255; }
    return new ort.Tensor('float32', f, [1, 3, h, w]);
  }

  // grijswaarden + contrast oprekken (helpt bij donkere tekst op gekleurde rand, bv. rode Japanse kaarten)
  function stretch(g, w, h) {
    const id = g.getImageData(0, 0, w, h), d = id.data, hist = new Uint32Array(256), n = w * h;
    for (let i = 0; i < d.length; i += 4) { const v = (d[i] * 0.299 + d[i + 1] * 0.587 + d[i + 2] * 0.114) | 0; d[i] = v; hist[v]++; }
    let lo = 0, hi = 255, c = 0; while (lo < 255 && (c += hist[lo]) < n * 0.02) lo++; c = 0; while (hi > 0 && (c += hist[hi]) < n * 0.02) hi--;
    const k = 255 / Math.max(1, hi - lo);
    for (let i = 0; i < d.length; i += 4) { const v = Math.max(0, Math.min(255, (d[i] - lo) * k)); d[i] = d[i + 1] = d[i + 2] = v; }
    g.putImageData(id, 0, 0);
  }

  // Zoekt tekstvlakken in de kansenkaart: samenhangende gebieden boven de drempel, als rechthoek.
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
      // vergroten zoals PaddleOCR (unclip 1.5): afstand = oppervlakte × 1,5 / omtrek
      const dist = (bw * bh * 1.5) / (2 * (bw + bh));
      boxes.push({ x: Math.max(0, x0 - dist), y: Math.max(0, y0 - dist), w: Math.min(W, x1 + 1 + dist) - Math.max(0, x0 - dist), h: Math.min(H, y1 + 1 + dist) - Math.max(0, y0 - dist) });
    }
    return boxes.sort((a, b) => (Math.abs(a.y - b.y) < a.h / 2 ? a.x - b.x : a.y - b.y));
  }

  /* Leest alle tekst in een stuk van een beeld (video, canvas of afbeelding).
     maxW: breedte waarop gezocht wordt (groter = nauwkeuriger maar trager). */
  KK.ocrRead = async function (src, sx, sy, sw, sh, maxW, enhance, maxUp) {
    const m = await KK.ocrInit();
    const scale = Math.min(maxW / sw, maxUp || 1.5);
    let W = Math.max(32, Math.round((sw * scale) / 32) * 32), H = Math.max(32, Math.round((sh * scale) / 32) * 32);
    const c = document.createElement('canvas'); c.width = W; c.height = H;
    const g = c.getContext('2d', { willReadFrequently: true }); g.imageSmoothingQuality = 'high';
    g.drawImage(src, sx, sy, sw, sh, 0, 0, W, H);
    if (enhance) stretch(g, W, H);
    const out = await m.det.run({ [m.det.inputNames[0]]: toTensor(g, W, H) });
    const prob = out[m.det.outputNames[0]].data;
    const boxes = findBoxes(prob, W, H);
    const lines = [];
    for (const b of boxes.slice(0, 30)) {
      const { text, conf } = await recognize(m, c, b.x, b.y, b.w, b.h, false);
      if (text) lines.push({ text, conf, x: b.x / scale, y: b.y / scale, w: b.w / scale, h: b.h / scale });
    }
    return lines;
  };

  // Leest één regel tekst in een rechthoek, zonder eerst te zoeken waar de tekst staat.
  const lc = document.createElement('canvas'); const lg = lc.getContext('2d', { willReadFrequently: true });
  async function recognize(m, src, x, y, w, h, enhance) {
    const lh = 48, lw = Math.max(16, Math.min(960, Math.round((w / h) * lh)));
    lc.width = lw; lc.height = lh; lg.imageSmoothingQuality = 'high';
    lg.drawImage(src, x, y, w, h, 0, 0, lw, lh);
    if (enhance) stretch(lg, lw, lh);
    const r = await m.rec.run({ [m.rec.inputNames[0]]: toTensor(lg, lw, lh) });
    const o = r[m.rec.outputNames[0]]; const T = o.dims[1], C = o.dims[2], d = o.data;
    let text = '', last = -1, conf = 0, nc = 0;
    for (let t = 0; t < T; t++) {
      let bi = 0, bv = -Infinity; for (let k = 0; k < C; k++) { const v = d[t * C + k]; if (v > bv) { bv = v; bi = k; } }
      if (bi !== 0 && bi !== last) { text += m.dict[bi - 1] || ''; conf += bv; nc++; }
      last = bi;
    }
    return { text, conf: nc ? conf / nc : 0 };
  }
  KK.ocrLine = async function (src, x, y, w, h, enhance) { const m = await KK.ocrInit(); return (await recognize(m, src, x, y, w, h, enhance)).text; };
})();
