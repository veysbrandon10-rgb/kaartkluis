/* Kaartkluis — tekstherkenning met PaddleOCR (PP-OCRv4), draait volledig op je toestel.
   Het zware rekenwerk gebeurt in een aparte achtergrondtaak (ocr-worker.js), zodat de app vlot blijft reageren.
   De modellen (± 16 MB) en het rekenprogramma (± 11 MB) worden één keer gedownload en daarna door de app bewaard. */
(function () {
  'use strict';
  const KK = (window.KK = window.KK || {});
  const ORT_BASE = window.KK_ORT_BASE || 'https://cdn.jsdelivr.net/npm/onnxruntime-web@1.20.1/dist/';
  const MODEL_BASE = window.KK_MODEL_BASE || 'https://cdn.jsdelivr.net/npm/@gutenye/ocr-models@1.4.2/assets/';
  const CFG = { ortBase: ORT_BASE, det: MODEL_BASE + 'ch_PP-OCRv4_det_infer.onnx', rec: MODEL_BASE + 'ch_PP-OCRv4_rec_infer.onnx', dict: MODEL_BASE + 'ppocr_keys_v1.txt' };

  let worker = null, ready = null, nextId = 1, onStatusCb = null;
  const pending = new Map();
  function call(msg, transfer) {
    return new Promise((res, rej) => { const id = nextId++; pending.set(id, { res, rej }); worker.postMessage(Object.assign({ id }, msg), transfer || []); });
  }

  KK.ocrInit = function (onStatus) {
    if (onStatus) onStatusCb = onStatus;
    if (ready) return ready;
    worker = new Worker('ocr-worker.js');
    worker.onmessage = (e) => {
      const d = e.data;
      if (d.type === 'progress') { if (onStatusCb) onStatusCb(d.starting ? 'Herkenning opstarten…' : 'Herkenning downloaden (eenmalig)… ' + d.pct + '%'); return; }
      const p = pending.get(d.id); if (!p) return; pending.delete(d.id);
      if (d.ok) p.res(d); else p.rej(new Error(d.error || 'Herkenning mislukt'));
    };
    worker.onerror = () => { pending.forEach((p) => p.rej(new Error('Herkenning kon niet laden'))); pending.clear(); };
    ready = call({ type: 'init', cfg: CFG }).then(() => true);
    ready.catch(() => { ready = null; if (worker) worker.terminate(); worker = null; });
    return ready;
  };

  const cv = document.createElement('canvas'); const cg = cv.getContext('2d', { willReadFrequently: true });
  function grab(src, sx, sy, sw, sh, W, H) {
    cv.width = W; cv.height = H; cg.imageSmoothingQuality = 'high';
    cg.drawImage(src, sx, sy, sw, sh, 0, 0, W, H);
    return cg.getImageData(0, 0, W, H);
  }

  /* Leest alle tekst in een stuk van een beeld (video, canvas of afbeelding).
     maxW: breedte waarop gezocht wordt (groter = nauwkeuriger maar trager). */
  KK.ocrRead = async function (src, sx, sy, sw, sh, maxW, enhance, maxUp, filter) {
    await KK.ocrInit();
    const scale = Math.min(maxW / sw, maxUp || 1.5);
    const W = Math.max(32, Math.round((sw * scale) / 32) * 32), H = Math.max(32, Math.round((sh * scale) / 32) * 32);
    const sxs = W / sw, sys = H / sh;
    const img = grab(src, sx, sy, sw, sh, W, H);
    const r = await call(Object.assign({ type: 'read', image: img, enhance: !!enhance }, filter || {}), [img.data.buffer]);
    if (window.KK_DEBUG) window.KK_DEBUG.push({ ms: r.ms });
    return r.lines.map((l) => ({ text: l.text, conf: l.conf, x: l.x / sxs, y: l.y / sys, w: l.w / sxs, h: l.h / sys }));
  };

  // Zoekt snel waar er tekst staat in het hele beeld (zonder te lezen). Geeft rechthoeken in beeldpixels.
  KK.ocrBoxes = async function (src, sw, sh, maxW) {
    await KK.ocrInit();
    const scale = Math.min(maxW / sw, 1);
    const W = Math.max(32, Math.round((sw * scale) / 32) * 32), H = Math.max(32, Math.round((sh * scale) / 32) * 32);
    const sxs = W / sw, sys = H / sh;
    const img = grab(src, 0, 0, sw, sh, W, H);
    const r = await call({ type: 'boxes', image: img }, [img.data.buffer]);
    return r.boxes.map((b) => ({ x: b.x / sxs, y: b.y / sys, w: b.w / sxs, h: b.h / sys }));
  };

  // Leest één regel tekst in een rechthoek, zonder eerst te zoeken waar de tekst staat.
  KK.ocrLine = async function (src, x, y, w, h, enhance) {
    await KK.ocrInit();
    const lh = 48, lw = Math.max(16, Math.min(960, Math.round((w / h) * lh)));
    const img = grab(src, x, y, w, h, lw, lh);
    return (await call({ type: 'line', image: img, enhance: !!enhance }, [img.data.buffer])).text;
  };
})();
