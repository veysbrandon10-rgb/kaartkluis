/* Kaartkluis — scanner: camera, tekstherkenning (PaddleOCR, draait op je toestel) en kaart opzoeken */
(function () {
  'use strict';
  const KK = window.KK;
  const esc = KK.esc;

  // ---------- Hulpjes voor beelden ----------
  // Draait een beeld (foto) een kwartslag of halve slag, voor kaarten die scheef of ondersteboven gefotografeerd zijn.
  function rotated(img, deg) {
    if (!deg) return img;
    const iw = img.videoWidth || img.width, ih = img.videoHeight || img.height;
    const c = document.createElement('canvas'); const side = deg % 180 !== 0;
    c.width = side ? ih : iw; c.height = side ? iw : ih;
    const g = c.getContext('2d'); g.translate(c.width / 2, c.height / 2); g.rotate((deg * Math.PI) / 180); g.drawImage(img, -iw / 2, -ih / 2);
    return c;
  }
  // Haalt de kaartnaam uit de tekst bovenaan (zonder BASIC, STAGE, HP-getallen…)
  function nameFromLines(lines) {
    return lines.map((l) => l.text).join(' ')
      .replace(/\b(BASIC|BASE|STAGE\s*[12]?|BASIS|FASE\s*[12]?|HP|PV|KP)\b/gi, ' ')
      .replace(/(Evolves from|Evolueert uit).*/i, ' ')
      .replace(/[0-9#@*]+/g, ' ').replace(/\s+/g, ' ').trim();
  }


  // ---------- Tekst omzetten naar kaartnummer ----------
  const PROMO_IDS = { SVP: 'svp', MEP: 'mep', SWSH: 'swshp', SWSHP: 'swshp', SMP: 'smp', SM: 'smp', XYP: 'xyp', XY: 'xyp', BWP: 'bwp', BW: 'bwp' };
  const fixDigits = (s) => s.replace(/[OoQD]/g, '0').replace(/[ILl|]/g, '1').replace(/S/g, '5').replace(/B/g, '8');

  KK.parseScan = function (raw) {
    const text = String(raw || '').toUpperCase().replace(/[‐–—]/g, '-');
    const out = { num: null, denom: null, promo: null };
    // Japanse promo: 025/SV-P
    let m = text.match(/([0-9OIL]{1,3})\s*\/\s*(SV|S|SM|M)-?P\b/);
    if (m) { out.promo = { id: m[2] === 'SV' ? 'svp' : m[2] === 'M' ? 'mep' : m[2] === 'S' ? 'swshp' : 'smp', num: parseInt(fixDigits(m[1]), 10) }; return out; }
    // Internationale promo: SVP EN 085, SWSH123, MEP 012
    m = text.match(/\b(SVP|MEP|SWSHP?|SMP?|XYP?|BWP?)\s*(?:EN|NL|FR|DE|IT|ES|PT|JP)?\s*[-:]?\s*([0-9OIL]{1,3})\b/);
    if (m) { out.promo = { id: PROMO_IDS[m[1]], num: parseInt(fixDigits(m[2]), 10) }; }
    // Gewoon nummer: 045/198. De herkenning plakt er soms de setcode voor (MEG049/132)
    // of het zeldzaamheidsrondje achter (049/1320); / wordt soms gelezen als | of \.
    m = text.match(/([0-9OIL]{1,3})\s*[\/\\|]\s*([0-9OIL]{2,3})/);
    if (m) { out.num = parseInt(fixDigits(m[1]), 10); out.denom = parseInt(fixDigits(m[2]), 10); }
    // / gelezen als 7: 0127071 wordt 012/071
    if (!out.denom) { m = text.match(/(?:^|[^0-9])([0-9]{3})7([0-9]{3})(?![0-9])/); if (m) { out.num = parseInt(m[1], 10); out.denom = parseInt(m[2], 10); } }
    if (out.denom && (out.denom < 5 || out.num > out.denom * 2 + 50)) { out.num = null; out.denom = null; }
    // Japanse setcode (s10b, sv4a, m1L…) helpt de juiste set kiezen
    m = text.match(/\b(SV\d{1,2}[A-Z]?|S\d{1,2}[A-Z]?|SM\d{1,2}[A-Z]?|M\d[A-Z]?)\b/);
    if (m) out.code = m[1].toLowerCase();
    // Alleen een nummer getypt (bv. "85" met promo-keuze) laten we aan de handmatige invoer over.
    return out;
  };

  const localNum = (localId) => { const n = parseInt(String(localId).replace(/\D/g, ''), 10); return isNaN(n) ? -1 : n; };
  const norm = (s) => String(s || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9]/g, '');

  function lev(a, b) {
    if (!a.length) return b.length; if (!b.length) return a.length;
    let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
    for (let i = 1; i <= a.length; i++) {
      const cur = [i];
      for (let j = 1; j <= b.length; j++) cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
      prev = cur;
    }
    return prev[b.length];
  }
  function nameScore(cardName, ocrText) {
    const n = norm(cardName); const t = norm(ocrText);
    if (!n || !t) return 0;
    if (t.includes(n)) return 1;
    // vergelijk met elk stuk tekst van dezelfde lengte
    let best = 0;
    for (let i = 0; i <= Math.max(0, t.length - n.length); i++) {
      const piece = t.substr(i, n.length);
      best = Math.max(best, 1 - lev(n, piece) / n.length);
    }
    return Math.max(0, best);
  }

  // ---------- Kandidaten zoeken in de kaartdatabank ----------
  // Zoekt kaarten met dit nummer. Geeft { cands, info } terug; info beschrijft waar gezocht is (voor de melding).
  KK.findCandidates = async function (lang, parsed, nameText) {
    const sets = await KK.getSets(lang);
    const order = {}; const byId = {}; sets.forEach((s, i) => { order[s.id] = i; byId[s.id] = s; });
    const official = (s) => (s.cardCount && (s.cardCount.official || s.cardCount.total)) || 0;
    const num = parsed.promo ? parsed.promo.num : parsed.num;
    const info = { lang, searched: [], how: '' };
    if (num == null) return Object.assign([], { info });
    let targets = [];
    if (parsed.promo) {
      const wanted = parsed.promo.id;
      targets = sets.filter((s) => s.id.toLowerCase() === wanted);
      if (!targets.length) targets = sets.filter((s) => /promo/i.test(s.name) && s.id.toLowerCase().startsWith(wanted.replace(/p$/, '')));
      info.how = 'promo';
    }
    if (!targets.length && parsed.denom && parsed.code) {
      targets = sets.filter((s) => s.id.toLowerCase() === parsed.code && Math.abs(official(s) - parsed.denom) <= 3);
      if (targets.length) info.how = 'setcode';
    }
    if (!targets.length && parsed.denom) {
      targets = sets.filter((s) => official(s) === parsed.denom);
      if (!targets.length) targets = sets.filter((s) => s.cardCount && s.cardCount.total === parsed.denom);
      info.how = 'aantal';
    }
    const score = (c, set) => { const ns = nameText ? nameScore(c.name, nameText) : 0; return { card: c, set, score: ns * 10 + (order[set.id] || 0) / sets.length, nameMatch: ns }; };
    let cands = [];
    if (targets.length) {
      targets = targets.slice(-8);
      info.searched = targets.map((t) => t.name);
      const full = await Promise.all(targets.map((t) => KK.getSet(lang, t.id).catch(() => null)));
      full.forEach((set) => { if (set && set.cards) set.cards.forEach((c) => { if (localNum(c.localId) === num) cands.push(score(c, set)); }); });
    }
    // Reserve: zoek alle kaarten met dit nummer en kies sets waarvan het aantal (bijna) klopt
    if (!cands.length) {
      info.how = 'nummer';
      const tries = [String(num).padStart(3, '0'), String(num)];
      let list = [];
      for (const t of tries) {
        try { const r = await KK.api(lang, 'cards?localId=eq:' + encodeURIComponent(t)); if (Array.isArray(r) && r.length) { list = r; break; } } catch (e) {}
      }
      list = list.filter((c) => localNum(c.localId) === num && byId[KK.setIdOf(c.id)]);
      let pick = list;
      if (parsed.denom) {
        const close = list.filter((c) => Math.abs(official(byId[KK.setIdOf(c.id)]) - parsed.denom) <= 3);
        if (close.length) pick = close;
      }
      if (parsed.promo) { const pr = list.filter((c) => /promo/i.test(byId[KK.setIdOf(c.id)].name)); if (pr.length) pick = pr; }
      pick.sort((a, b) => (order[KK.setIdOf(b.id)] || 0) - (order[KK.setIdOf(a.id)] || 0));
      pick = pick.slice(0, 6);
      info.searched = [...new Set(pick.map((c) => byId[KK.setIdOf(c.id)].name))];
      cands = pick.map((c) => score(c, byId[KK.setIdOf(c.id)]));
    }
    cands.sort((a, b) => b.score - a.score);
    return Object.assign(cands.slice(0, 6), { info });
  };

  // Zoeken op naam, als het nummer onleesbaar is: probeert de langste woorden uit de gelezen naam.
  KK.findByName = async function (lang, nameText, partial) {
    const info = { lang, searched: [], how: 'naam' };
    const words = String(nameText || '').split(/\s+/).map((w) => w.replace(/[^A-Za-zÀ-ÿ'-]/g, '').replace(/ex$/i, '')).filter((w) => w.length >= 4);
    if (!words.length) return Object.assign([], { info });
    words.sort((a, b) => b.length - a.length);
    const sets = await KK.getSets(lang); const order = {}; const byId = {}; sets.forEach((s, i) => { order[s.id] = i; byId[s.id] = s; });
    const found = new Map();
    // de eerste of laatste letter wordt soms verkeerd gelezen (Jreavard): probeer dan zonder
    const queries = [];
    words.slice(0, 2).forEach((w) => { [w, w.slice(1), w.slice(0, -1), w.slice(1, -1)].forEach((q) => { if (q.length >= 4 && !queries.includes(q)) queries.push(q); }); });
    for (const q of queries.slice(0, 5)) {
      let list = []; try { list = await KK.searchCards(lang, q); } catch (e) {}
      if (Array.isArray(list)) list.forEach((c) => { if (byId[KK.setIdOf(c.id)]) found.set(c.id, c); });
      if (found.size) break;
    }
    const cands = [...found.values()].map((c) => { const set = byId[KK.setIdOf(c.id)]; const ns = nameScore(c.name, nameText); return { card: c, set, nameMatch: ns, score: ns * 10 + (partial != null && localNum(c.localId) === partial ? 5 : 0) + (order[set.id] || 0) / sets.length }; })
      .filter((c) => c.nameMatch >= 0.55);
    cands.sort((a, b) => b.score - a.score);
    return Object.assign(cands.slice(0, 8), { info });
  };

  // ---------- Weergave ----------
  KK.views.scan = (el) => {
    const s = KK.settings;
    if (!s.favLangs) s.favLangs = ['en', 'nl', 'ja', 'zh-tw'];
    el.innerHTML = `
      <div><div class="eyebrow">Kaart herkennen</div><h1>Scannen</h1></div>
      <div class="chips" id="lang-chips" role="group" aria-label="Taal van de kaart"></div>
      <div class="scanner">
        <div class="cam" id="cam">
          <video id="video" playsinline muted></video>
          <div class="frame" aria-hidden="true"><span class="zone zone-l"></span><span class="zone zone-r"></span></div>
          <div class="cam-msg" id="cam-msg">Camera starten…</div>
          <span class="cam-speed" id="cam-speed" aria-hidden="true"></span>
        </div>
        <div class="scan-actions">
          <button class="btn primary big" id="shoot">Scan kaart</button>
          <button class="btn" id="torch" hidden>Lamp</button>
        </div>
        <div class="chips" style="justify-content:center">
          <button class="chip" id="auto" aria-pressed="true">Doorlopend scannen</button>
          <button class="chip" id="autoadd" aria-pressed="false">Meteen toevoegen</button>
          <button class="chip" id="holder" aria-pressed="false">Houder</button>
          <button class="chip" id="zoom" hidden>Zoom 1×</button>
        </div>
        <div class="vpick"><label class="small muted" for="vsel">Versie bij toevoegen</label>
          <select id="vsel" class="input mini"><option value="">Standaard</option><option value="r">Reverse holo</option><option value="h">Holo</option>
            <optgroup label="Gestempeld">${KK.STAMPS.map((x) => `<option value="${x[0]}">${esc(x[1])}</option>`).join('')}</optgroup></select></div>
        <div class="scan-status" id="status">Leg de kaart plat op tafel en houd je gsm er recht boven, op zo'n 20 à 25 cm, zodat de kaart ongeveer in het kader ligt (een beetje ernaast mag). Wazig? Tik op het beeld om scherp te stellen. Is het nummer onleesbaar (glans, wazig), dan zoekt de scanner op de naam en kies je zelf.</div>
        <div class="ask-double" id="ask-double" role="alert" hidden></div>
        <div class="results" id="results"></div>
        <div class="added-log panel" id="added-log" hidden></div>
        <section class="panel">
          <h2>Typ het nummer</h2>
          <p class="muted small" style="margin:0">Lukt scannen niet? Typ wat onderaan de kaart staat, bv. <b>045/198</b>, <b>SVP 085</b> of <b>025/SV-P</b>.</p>
          <form class="manual" id="manual"><label class="sr-only" for="manual-in">Kaartnummer</label>
            <input id="manual-in" class="input" placeholder="045/198" autocomplete="off" inputmode="text">
            <button class="btn" type="submit">Zoek</button></form>
          <label class="btn" for="photo">Of kies een foto</label><input id="photo" type="file" accept="image/*" hidden>
        </section>
      </div>`;

    const video = el.querySelector('#video');
    const cam = el.querySelector('#cam');
    const msg = el.querySelector('#cam-msg');
    const status = el.querySelector('#status');
    const results = el.querySelector('#results');
    const shootBtn = el.querySelector('#shoot');
    let stream = null, track = null, alive = true, busy = false, torchOn = false;
    let lastAdded = { id: null, at: 0 };
    const opts = { auto: true, autoAdd: false, v: '', holder: !!KK.settings.holder };
    // Doorlopend scannen: een nummer telt pas als het 2 keer na elkaar hetzelfde gelezen is.
    // Een kaart wordt maar één keer automatisch toegevoegd zolang hij blijft liggen;
    // pas als het kader even leeg is (kaart weggenomen) mag dezelfde kaart opnieuw.
    let recent = [], shownKey = '', emptyStreak = 0, autoAddedId = null;
    const addedLog = [];
    el.querySelector('#vsel').addEventListener('change', (e) => { opts.v = e.target.value; });
    // kort piepje, zodat je ook zonder op het scherm te kijken weet dat de kaart erin zit
    let actx = null;
    function beep() {
      try {
        actx = actx || new (window.AudioContext || window.webkitAudioContext)();
        const o = actx.createOscillator(), g = actx.createGain(); o.frequency.value = 880; g.gain.value = 0.08;
        o.connect(g); g.connect(actx.destination); o.start(); o.stop(actx.currentTime + 0.12);
      } catch (e) {}
    }
    async function addCard(lang, id, name) {
      let code = opts.v;
      if (code === 'r' || code === 'h') { const d = await KK.details.load(lang, id); if (d && !KK.variantsOf(d).includes(code)) { KK.toast(`${name} bestaat niet als ${KK.VARIANT_NAMES[code].toLowerCase()}; standaard toegevoegd`); code = ''; } }
      KK.addOne(lang, id, code); lastAdded = { id, at: Date.now() };
      addedLog.unshift({ lang, id, code, name }); if (addedLog.length > 6) addedLog.pop();
      if (opts.holder) beep();
      KK.toast(`Toegevoegd: ${name}${code ? ' (' + KK.VARIANT_NAMES[code].toLowerCase() + ')' : ''} · ${KK.totalQty(lang, id)} in bezit`);
      if (results._cands) renderResults(results._cands, results._sure);
      renderLog();
    }

    // taal-chips
    const chips = el.querySelector('#lang-chips');
    function renderChips() {
      const langs = [...new Set([KK.settings.lang, ...s.favLangs])].slice(0, 5);
      chips.innerHTML = langs.map((l) => `<button class="chip" data-l="${l}" aria-pressed="${l === KK.settings.lang}">${esc(KK.langName(l))}</button>`).join('');
    }
    chips.addEventListener('click', (e) => { const b = e.target.closest('[data-l]'); if (!b) return; KK.setLang(b.dataset.l); renderChips(); results.innerHTML = ''; });
    renderChips();

    // camera
    async function startCam() {
      if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) { msg.textContent = 'Deze browser geeft geen toegang tot de camera. Gebruik "Typ het nummer" of kies een foto.'; shootBtn.disabled = true; return; }
      try {
        stream = await navigator.mediaDevices.getUserMedia({ audio: false, video: { facingMode: { ideal: 'environment' }, width: { ideal: 2560 }, height: { ideal: 1920 } } });
        if (!alive) { stream.getTracks().forEach((t) => t.stop()); return; }
        video.srcObject = stream; await video.play();
        msg.hidden = true;
        track = stream.getVideoTracks()[0];
        const caps = track.getCapabilities ? track.getCapabilities() : {};
        if (caps.torch) el.querySelector('#torch').hidden = false;
        if (caps.focusMode && caps.focusMode.includes('continuous')) track.applyConstraints({ advanced: [{ focusMode: 'continuous' }] }).catch(() => {});
        // Een beetje inzoomen: dan houd je de gsm verder van de kaart en kan de camera wél scherpstellen.
        if (caps.zoom && caps.zoom.max >= 1.4) {
          zoomSteps = [1, 1.5, 2].filter((z) => z >= (caps.zoom.min || 1) && z <= caps.zoom.max);
          const saved = opts.holder ? KK.settings.holderZoom || 1 : 2;
          setZoom(zoomSteps.includes(saved) ? saved : zoomSteps[zoomSteps.length - 1]);
          el.querySelector('#zoom').hidden = false;
        }
        KK.getSets(KK.settings.lang).catch(() => {}); // setlijst alvast ophalen, dan gaat opzoeken meteen
        KK.ocrInit((t) => { if (!busy) status.textContent = t; }).then(() => { if (!busy && alive) status.textContent = 'Klaar. Leg een kaart in het kader.'; if (opts.auto) loop(); }).catch(() => {});
      } catch (e) {
        msg.textContent = e && e.name === 'NotAllowedError'
          ? 'Geen toestemming voor de camera. Sta de camera toe via het slotje naast het adres, of typ het nummer hieronder.'
          : 'De camera kon niet starten. Typ het nummer hieronder of kies een foto.';
        shootBtn.disabled = true;
      }
    }
    startCam();

    let zoomed = 0;
    // Zoom: in de houder ligt de gsm altijd even ver, dus kies je één keer wat past (wordt onthouden)
    let zoomSteps = [];
    function setZoom(z) {
      if (!track) return;
      track.applyConstraints({ advanced: [{ zoom: z }] }).then(() => { zoomed = z; }).catch(() => {});
      zoomed = z; el.querySelector('#zoom').textContent = 'Zoom ' + String(z).replace('.', ',') + '×';
    }
    el.querySelector('#zoom').addEventListener('click', () => {
      if (!zoomSteps.length) return;
      const z = zoomSteps[(zoomSteps.indexOf(zoomed) + 1) % zoomSteps.length];
      setZoom(z); if (opts.holder) { KK.settings.holderZoom = z; KK.saveSettings(); }
    });

    // Houder-modus: de gsm ligt vast boven de kaart. De kaart mag wat verschuiven,
    // dus we lezen een ruimer gebied, scannen doorlopend en voegen zekere kaarten meteen toe.
    let wakeLock = null;
    function applyHolder() {
      const b = el.querySelector('#holder'); b.setAttribute('aria-pressed', opts.holder);
      cam.classList.toggle('holder', opts.holder);
      if (opts.holder) {
        opts.auto = true; opts.autoAdd = true;
        el.querySelector('#auto').setAttribute('aria-pressed', 'true'); el.querySelector('#autoadd').setAttribute('aria-pressed', 'true');
        if (navigator.wakeLock && !wakeLock) navigator.wakeLock.request('screen').then((w) => { wakeLock = w; w.addEventListener('release', () => { wakeLock = null; }); }).catch(() => {});
        if (zoomSteps.length) setZoom(zoomSteps.includes(KK.settings.holderZoom) ? KK.settings.holderZoom : 1);
        status.textContent = 'Houder-modus: schuif een kaart in de houder. Elke nieuwe kaart wordt gelezen en toegevoegd.';
        if (track) loop();
      } else if (wakeLock) { wakeLock.release().catch(() => {}); wakeLock = null; }
    }
    el.querySelector('#holder').addEventListener('click', () => {
      opts.holder = !opts.holder; KK.settings.holder = opts.holder; KK.saveSettings(); applyHolder();
      if (!opts.holder && zoomSteps.length) setZoom(zoomSteps[zoomSteps.length - 1]);
      KK.toast(opts.holder ? 'Houder-modus aan' : 'Houder-modus uit');
    });
    // scherm blijft aan in de houder; na terugkeren naar de app opnieuw vragen
    document.addEventListener('visibilitychange', () => { if (alive && opts.holder && !document.hidden && navigator.wakeLock && !wakeLock) navigator.wakeLock.request('screen').then((w) => { wakeLock = w; }).catch(() => {}); });
    applyHolder();

    // tik op het camerabeeld om opnieuw scherp te stellen
    cam.addEventListener('click', () => {
      if (!track || !track.getCapabilities) return;
      const caps = track.getCapabilities();
      if (caps.focusMode && caps.focusMode.includes('single-shot')) {
        track.applyConstraints({ advanced: [{ focusMode: 'single-shot' }] }).then(() => setTimeout(() => track.applyConstraints({ advanced: [{ focusMode: 'continuous' }] }).catch(() => {}), 1200)).catch(() => {});
        KK.toast('Scherpstellen…');
      }
    });
    el.querySelector('#torch').addEventListener('click', () => {
      torchOn = !torchOn; track && track.applyConstraints({ advanced: [{ torch: torchOn }] }).catch(() => {});
      el.querySelector('#torch').setAttribute('aria-pressed', torchOn);
    });

    // positie van het kader omrekenen naar camerapixels
    function frameRect() {
      const vw = video.videoWidth, vh = video.videoHeight;
      const cw = cam.clientWidth, ch = cam.clientHeight;
      const scale = Math.max(cw / vw, ch / vh);
      const offX = (vw * scale - cw) / 2, offY = (vh * scale - ch) / 2;
      const fw = cw * 0.72, fh = fw * 88 / 63;
      const fx = (cw - fw) / 2, fy = (ch - fh) / 2;
      return { x: (fx + offX) / scale, y: (fy + offY) / scale, w: fw / scale, h: fh / scale, vw, vh, holder: opts.holder };
    }

    // Leest het kaartnummer. Nieuwe kaarten hebben het linksonder, oudere rechtsonder.
    // We lezen een strook onderaan (eerst de kant waar het vorige nummer stond), afwisselend gewoon en met extra contrast.
    async function readNumber(src, sx, sy, sw, sh, enhance, maxW) {
      const lines = await KK.ocrRead(src, sx, sy, sw, sh, maxW || 960, enhance, 1.5, { maxRatio: 16, maxBoxes: 10 });
      const texts = lines.map((l) => l.text);
      if (window.KK_DEBUG) window.KK_DEBUG.push({ enhance, texts });
      let parsed = { num: null, denom: null, promo: null };
      for (const t of texts.concat(texts.length > 1 ? [texts.join(' ')] : [])) { const p = KK.parseScan(t); if (p.denom || p.promo) { parsed = p; break; } }
      if (!parsed.denom && !parsed.promo) {
        // Alleen een stuk van het nummer gelezen (bv. "036")? Dan nog eens van dichtbij, iets breder rond dat stukje.
        // Alleen "036" gelezen, of alleen de setcode ("s10b G", "MEG")? Het nummer staat ernaast:
        // verleng die rechthoek naar rechts en lees de regel rechtstreeks.
        let part = lines.find((l) => /(?:^|[^A-Za-z0-9])[0-9]{3}\s*[\/7]?\s*[0-9]?$/.test(l.text));
        const codeLine = !part && lines.find((l) => /^\s*(S\d{1,2}[A-Z]?|SV\d{1,2}[A-Z]?|M\d[A-Z]?|MEG|MEC|MG|[A-Z]{3})\s*[A-Z#]?\s*$/i.test(l.text) && l.text.length <= 9);
        const anchorOnly = !!codeLine; if (codeLine) part = codeLine;
        if (part) {
          const tries = anchorOnly ? [[-0.2, 6]] : [[0.1, 3.4]];
          for (const [padL, extra] of tries) {
            const zx = Math.max(0, sx + part.x + (anchorOnly ? part.w * 0.5 : 0) - part.h * padL), zy = Math.max(0, sy + part.y - part.h * 0.1), zw = (anchorOnly ? part.w * 0.5 : part.w) + part.h * extra, zh = part.h * 1.2;
            const t2 = await KK.ocrLine(src, zx, zy, zw, zh, enhance);
            if (window.KK_DEBUG) window.KK_DEBUG.push({ zoom: true, texts: [t2] });
            const p = KK.parseScan(t2); if (p.denom) { parsed = p; parsed.weak = true; break; } // minder zeker: nooit automatisch toevoegen
          }
          if (!parsed.denom && !anchorOnly) { const d = part.text.match(/([0-9]{3})/); if (d) parsed.partial = parseInt(d[1], 10); }
        }
      }
      if (!parsed.code) { const c = KK.parseScan(texts.join(' ')).code; if (c) parsed.code = c; }
      return { parsed, texts, hasText: texts.some((t) => t.replace(/[^A-Za-z0-9]/g, '').length >= 2) };
    }
    async function recognizeFromSource(src, r) {
      const clampX = (x) => Math.max(0, Math.min(r.vw - 1, x)); const clampY = (y) => Math.max(0, Math.min(r.vh - 1, y));
      // In de houder kan de kaart wat naar links, rechts, boven of onder liggen: dan lezen we een ruimer gebied.
      const H = true; // altijd ruim lezen: de kaart hoeft niet precies in het kader te liggen
      const zone = (x0, x1) => { const sx = clampX(r.x + r.w * x0), sy = clampY(r.y + r.h * (H ? 0.74 : 0.8)); return [sx, sy, clampX(r.x + r.w * x1) - sx, clampY(r.y + r.h * (H ? 1.13 : 1.04)) - sy]; };
      const zones = H ? [zone(-0.2, 0.62), zone(0.38, 1.2)] : [zone(-0.03, 0.6), zone(0.4, 1.03)];
      frameNo++;
      const enhance = frameNo % 2 === 0;
      // Per beeld lezen we maar één kant (sneller). Waar het vorige nummer stond, blijven we lezen; anders om beurten links en rechts.
      const order = foundZone ? [lastZone] : [Math.floor((frameNo - 1) / 2) % 2 === 0 ? 0 : 1];
      let parsed = { num: null, denom: null, promo: null }, hasText = false;
      for (const i of order) {
        const [sx, sy, sw, sh] = zones[i]; if (sw < 10 || sh < 10) continue;
        const res = await readNumber(src, sx, sy, sw, sh, enhance, 720);
        hasText = hasText || res.hasText;
        if (res.parsed.denom || res.parsed.promo) { parsed = res.parsed; lastZone = i; foundZone = true; break; }
      }
      const getName = async () => {
        if (!KK.isLatin(KK.settings.lang)) return '';
        const H = true; const sy = clampY(r.y - r.h * (H ? 0.15 : 0.02)), sx = clampX(r.x - r.w * (H ? 0.2 : 0.02));
        const lines = await KK.ocrRead(src, sx, sy, Math.min(r.vw - sx, r.w * (H ? 1.4 : 1.04)), Math.min(r.vh - sy, r.h * (H ? 0.36 : 0.17)), 960, true);
        return nameFromLines(lines);
      };
      if (parsed.denom || parsed.promo) missStreak = 0; else if (++missStreak >= 4) { foundZone = false; missStreak = 0; } // misschien staat het nummer bij deze kaart aan de andere kant
      // "geen kaart" pas als ook het vorige beeld (de andere kant) geen tekst had
      const empty = !hasText && !prevText; prevText = hasText;
      return { parsed, getName, empty };
    }
    let lastZone = 0, frameNo = 0, foundZone = false, missStreak = 0, prevText = false; // foundZone: ooit een nummer gevonden aan die kant

    // Foto: de kaart vult de foto niet altijd netjes, en kan scheef of ondersteboven liggen.
    // We proberen enkele stroken onderaan, in elke stand, tot er een nummer gevonden is.
    async function recognizePhoto(bmp) {
      const tried = []; let weak = null;
      for (const deg of [0, 180, 90, 270]) {
        const img = rotated(bmp, deg); const W = img.width, H = img.height;
        status.textContent = 'Foto lezen…' + (deg ? ' (gedraaid ' + deg + '°)' : '');
        let words = 0; // in de juiste stand leest de herkenning meer echte woorden
        for (const [y0, y1] of [[0.8, 0.94], [0.86, 1], [0.72, 0.86]]) {
          for (const [x0, x1] of [[0, 0.6], [0.4, 1]]) {
            for (const en of [false, true]) {
              const res = await readNumber(img, W * x0, H * y0, W * (x1 - x0), H * (y1 - y0), en);
              if ((res.parsed.denom || res.parsed.promo) && res.parsed.weak) { if (!weak) weak = { parsed: res.parsed, img }; continue; }
              if (res.parsed.denom || res.parsed.promo) {
                return { parsed: res.parsed, getName: async () => (KK.isLatin(KK.settings.lang) ? nameFromLines(await KK.ocrRead(img, 0, 0, W, H * 0.16, 800, false)) : '') };
              }
              res.texts.forEach((t) => { (t.match(/[a-z]{3,}/g) || []).forEach((w) => { words += w.length; }); });
            }
          }
        }
        tried.push({ img, words });
        if (weak) break;
      }
      if (weak) { const { img } = weak; return { parsed: weak.parsed, getName: async () => (KK.isLatin(KK.settings.lang) ? nameFromLines(await KK.ocrRead(img, 0, 0, img.width, img.height * 0.16, 800, false)) : '') }; }
      // Geen nummer: zoek de naam bovenaan, in de twee standen die het meest op echte tekst leken
      const names = [];
      if (KK.isLatin(KK.settings.lang)) {
        status.textContent = 'Nummer niet leesbaar — naam lezen…';
        tried.sort((a, b) => b.words - a.words);
        for (const { img } of tried.slice(0, 2)) {
          const W = img.width, H = img.height;
          const lines = (await KK.ocrRead(img, 0, 0, W, H, 1280, true)).filter((l) => l.y < H * 0.28);
          lines.forEach((l) => { const nm = nameFromLines([l]); if (nm.replace(/[^A-Za-z]/g, '').length >= 4) names.push(nm); });
        }
      }
      return { parsed: { num: null, denom: null, promo: null }, names };
    }

    async function scanOnce(fromAuto) {
      if (busy || !video.videoWidth) return;
      busy = true; shootBtn.disabled = true;
      if (!fromAuto) status.textContent = 'Bezig met lezen…';
      try {
        const t0 = performance.now();
        let r = frameRect(), src = video;
        // Houder: ligt de kaart dwars of ondersteboven, dan draaien we het camerabeeld mee
        if (opts.holder && holderRot) {
          src = rotated(video, holderRot);
          const cx = src.width / 2, cy = src.height / 2;
          r = { x: cx - r.w / 2, y: cy - r.h / 2, w: r.w, h: r.h, vw: src.width, vh: src.height, holder: true };
        }
        const res = await recognizeFromSource(src, r);
        const ms = performance.now() - t0;
        const sp = el.querySelector('#cam-speed'); if (sp) sp.textContent = res.empty ? 'geen kaart' : (ms / 1000).toFixed(1).replace('.', ',') + ' s';
        if (res.empty && fromAuto && opts.holder && !rotOk && ++emptyRot % 3 === 0) holderRot = ROTS[(ROTS.indexOf(holderRot) + 1) % ROTS.length]; // misschien ligt de kaart dwars
        if (!res.empty) emptyRot = 0;
        if (res.empty && fromAuto) { nameTried = false; noNumStreak = 0; await handleParsed({}, null, true); status.textContent = 'Geen kaart in beeld. Leg een kaart in het kader.'; return; }
        if (!res.parsed.denom && !res.parsed.promo) {
          // wel een kaart, maar geen leesbaar nummer: na een paar pogingen op naam zoeken (één keer per kaart)
          noNumStreak++;
          // Houder: nog nooit een nummer gelezen in deze stand? Probeer dan de volgende stand (rechtop, dwars, ondersteboven)
          if (opts.holder && fromAuto && !rotOk && noNumStreak % 5 === 0) {
            holderRot = ROTS[(ROTS.indexOf(holderRot) + 1) % ROTS.length];
            status.textContent = 'Ik zoek hoe de kaart ligt…'; return;
          }
          if (!fromAuto || (noNumStreak >= 4 && !nameTried) || (noNumStreak % 8 === 0 && !results._byName)) {
            nameTried = true;
            if (KK.isLatin(KK.settings.lang)) { status.textContent = 'Nummer niet leesbaar — ik zoek op naam…'; await searchByName(await res.getName(), res.parsed.partial); return; }
          }
          if (fromAuto) { status.textContent = results._byName ? 'Nummer niet leesbaar. Kies hieronder, of draai de kaart iets tegen de schittering.' : 'Zoeken naar het nummer… houd de kaart stil in het kader.'; return; }
        } else {
          noNumStreak = 0;
          if (opts.holder && !rotOk) { rotOk = true; KK.settings.holderRot = holderRot; KK.saveSettings(); }
        }
        await handleParsed(res.parsed, res.getName, fromAuto);
      } catch (e) {
        status.textContent = navigator.onLine ? 'Er ging iets mis: ' + (e && e.message ? e.message : 'onbekend') + '. Probeer opnieuw.' : 'Offline: de herkenning en kaartdata hebben de eerste keer internet nodig.';
      } finally { busy = false; shootBtn.disabled = false; }
    }

    let noNumStreak = 0, nameTried = false;
    const ROTS = [0, 90, 270, 180];
    let holderRot = ROTS.includes(KK.settings.holderRot) ? KK.settings.holderRot : 0, rotOk = false, emptyRot = 0;
    // Zoekt op de gelezen naam en toont de kandidaten; nooit automatisch toevoegen, je kiest zelf.
    async function searchByName(nameOrList, partial) {
      const lang = KK.settings.lang;
      const list = (Array.isArray(nameOrList) ? nameOrList : [nameOrList]).filter((n) => n && n.replace(/[^A-Za-z]/g, '').length >= 4);
      if (!list.length) { status.textContent = 'Geen kaartnummer of naam gevonden. Kom iets dichterbij, vermijd schittering, of typ het nummer.'; return; }
      let cands = [], name = list[0];
      for (const n of list) { cands = await KK.findByName(lang, n, partial); if (cands.length) { name = n; break; } }
      if (!alive) return;
      if (!cands.length) { status.textContent = `Nummer niet leesbaar en niets gevonden voor "${name}". Houd de kaart stil, of typ het nummer onderaan de kaart.`; return; }
      status.textContent = `Nummer niet leesbaar. Gevonden op naam (${cands[0].card.name}). Kies de juiste kaart:`;
      if (navigator.vibrate) navigator.vibrate(40);
      renderResults(cands, false); results._byName = true;
      if (opts.holder && !rotOk) { rotOk = true; KK.settings.holderRot = holderRot; KK.saveSettings(); } // naam gevonden: de stand klopt
    }

    async function handleParsed(parsed, nameArg, fromAuto) {
      const lang = KK.settings.lang;
      if (!parsed.denom && !parsed.promo) {
        if (fromAuto) {
          emptyStreak++;
          if (emptyStreak >= 3) { autoAddedId = null; shownKey = ''; recent = []; }
          status.textContent = 'Zoeken naar het nummer… houd de kaart stil in het kader.';
        } else status.textContent = 'Geen kaartnummer gevonden. Kom iets dichterbij, vermijd schittering, of typ het nummer.';
        return;
      }
      const label = parsed.promo ? `promo ${parsed.promo.num}` : `${parsed.num}/${parsed.denom}`;
      const seenKey = lang + label;
      if (fromAuto) {
        emptyStreak = 0;
        // telt pas als hetzelfde nummer 2 keer gelezen is in de laatste 4 beelden (een losse foute lezing telt niet)
        recent.push(seenKey); if (recent.length > 4) recent.shift();
        if (recent.filter((k) => k === seenKey).length < 2) { if (seenKey !== shownKey) status.textContent = `Gelezen: ${label}… even controleren.`; return; }
        if (seenKey === shownKey) return; // dezelfde kaart ligt er nog
      }
      let nameText = typeof nameArg === 'string' ? nameArg : '';
      status.textContent = `Gelezen: ${label} — zoeken…`;
      let cands = await KK.findCandidates(lang, parsed, nameText);
      const needName = typeof nameArg === 'function' && KK.isLatin(lang) && (cands.length > 1 || (fromAuto && opts.autoAdd));
      if (needName && cands.length) {
        status.textContent = `Gelezen: ${label} — naam controleren…`;
        nameText = await nameArg().catch(() => '');
        if (nameText) cands = await KK.findCandidates(lang, parsed, nameText);
      }
      let usedLang = lang;
      if (!cands.length && lang !== 'en') {
        const en = await KK.findCandidates('en', parsed, nameText).catch(() => []);
        if (en.length) { cands = en; usedLang = 'en'; }
      }
      if (!alive) return;
      if (fromAuto && (!cands.length || (cands.info && cands.info.how === 'nummer'))) {
        recent = recent.filter((k) => k !== seenKey); // waarschijnlijk verkeerd gelezen: gewoon opnieuw proberen
        status.textContent = `Gelezen: ${label}… nog eens kijken. Houd de kaart stil.`;
        return;
      }
      if (fromAuto) { shownKey = seenKey; const ab = el.querySelector('#ask-double'); if (ab && !ab.hidden && autoAddedId !== (cands[0] && cands[0].card.id)) ab.hidden = true; }
      if (usedLang !== lang) { KK.setLang('en'); renderChips(); KK.toast(`Niet gevonden in het ${KK.langName(lang)}; ik toon de Engelse kaart`); }
      if (!cands.length) {
        const nSets = (await KK.getSets(lang).catch(() => [])).length;
        status.textContent = `Gelezen: ${label}, maar geen kaart gevonden in het ${KK.langName(lang)} (${nSets} sets in de databank). Klopt de taal en het nummer?`;
        el.querySelector('#manual-in').value = parsed.promo ? `SVP ${parsed.promo.num}` : `${parsed.num}/${parsed.denom}`;
        return;
      }
      const sure = (cands.info && cands.info.how === 'nummer') || parsed.weak ? false : cands.length === 1 || cands[0].nameMatch >= 0.75 && (cands.length < 2 || cands[1].nameMatch < 0.6);
      status.textContent = sure ? `Gevonden: ${cands[0].card.name}` : `Gelezen: ${label}. Kies de juiste kaart:`;
      if (navigator.vibrate) navigator.vibrate(40);
      renderResults(cands, sure);
      if (sure && opts.autoAdd && fromAuto) {
        const top = cands[0]; const id = top.card.id;
        // bij Latijns schrift moet ook de naam bovenaan de kaart kloppen, anders zelf bevestigen
        const nameOk = !KK.isLatin(usedLang) || top.nameMatch >= 0.5;
        if (!nameOk) { status.textContent = `Gevonden: ${top.card.name}? Klopt het, tik dan op +1.`; return; }
        if (autoAddedId === id) return; // al afgehandeld; neem de kaart weg en leg de volgende
        autoAddedId = id;
        const have = KK.totalQty(usedLang, id);
        if (have > 0) { askDouble(usedLang, id, top.card.name, have); return; } // heb je hem al: eerst vragen
        await addCard(usedLang, id, top.card.name);
        status.textContent = `Toegevoegd: ${top.card.name}. Leg de volgende kaart.`;
      }
    }

    // Vraag bij een kaart die al in je collectie zit, in plaats van automatisch +1
    function askDouble(lang, id, name, have) {
      const box = el.querySelector('#ask-double');
      box.hidden = false;
      box.innerHTML = `<b>${esc(name)}</b><span class="small">Je hebt deze kaart al ${have === 1 ? 'één keer' : have + ' keer'}. Is dit een extra exemplaar?</span>
        <div class="btn-row"><button class="btn primary" id="ask-yes">Ja, nog één toevoegen</button><button class="btn" id="ask-no">Nee, niet toevoegen</button></div>`;
      if (navigator.vibrate) navigator.vibrate([40, 60, 40]);
      status.textContent = `Je hebt ${name} al. Nog één toevoegen?`;
      box.querySelector('#ask-yes').addEventListener('click', async () => { box.hidden = true; await addCard(lang, id, name); status.textContent = 'Toegevoegd. Leg de volgende kaart.'; });
      box.querySelector('#ask-no').addEventListener('click', () => { box.hidden = true; status.textContent = 'Niet toegevoegd. Leg de volgende kaart.'; });
    }

    function renderLog() {
      const box = el.querySelector('#added-log'); if (!box) return;
      box.hidden = !addedLog.length;
      box.innerHTML = addedLog.length ? `<div class="eyebrow">Net toegevoegd</div>` + addedLog.map((a, i) => `<div class="log-row"><span>${esc(a.name)}${a.code ? ' <span class="muted small">(' + esc(KK.VARIANT_NAMES[a.code] || a.code) + ')</span>' : ''}</span><button class="btn" data-undo="${i}">Ongedaan</button></div>`).join('') : '';
    }

    function renderResults(cands, sure) {
      const lang = KK.settings.lang;
      results.innerHTML = cands.map((c, i) => {
        const q = KK.totalQty(lang, c.card.id);
        const official = c.set.cardCount ? c.set.cardCount.official : '';
        return `<div class="result${i === 0 && sure ? ' best' : ''}">
          ${c.card.image ? `<img src="${esc(KK.cardImg(c.card, 'low'))}" alt="" loading="lazy">` : '<span></span>'}
          <div class="meta"><b>${esc(c.card.name)}</b><span class="small muted">${esc(c.set.name)} · ${esc(c.card.localId)}${official ? '/' + official : ''}</span>
            <div class="small" style="color:${q ? 'var(--owned)' : 'var(--muted)'}">${q ? q + ' in bezit' : 'Nog niet in je collectie'}</div></div>
          <button class="btn primary" data-add="${esc(c.card.id)}" aria-label="Voeg ${esc(c.card.name)} toe">+1</button></div>`;
      }).join('');
      results._cands = cands; results._sure = sure; results._byName = false;
    }
    results.addEventListener('click', (e) => {
      const b = e.target.closest('[data-add]');
      if (!b) { const r = e.target.closest('.result'); const i = r ? [...results.children].indexOf(r) : -1; const c = (results._cands || [])[i]; if (c) KK.showCard(KK.settings.lang, c.card, c.set); return; }
      const lang = KK.settings.lang; const id = b.dataset.add;
      const c = (results._cands || []).find((x) => x.card.id === id);
      addCard(lang, id, c ? c.card.name : id);
    });

    el.querySelector('#added-log').addEventListener('click', (e) => {
      const b = e.target.closest('[data-undo]'); if (!b) return;
      const a = addedLog[+b.dataset.undo]; if (!a) return;
      KK.setQty(a.lang, a.id, KK.qty(a.lang, a.id, a.code) - 1, a.code);
      addedLog.splice(+b.dataset.undo, 1); if (autoAddedId === a.id) autoAddedId = null;
      KK.toast(`${a.name} weer weggehaald`); renderLog();
      if (results._cands) renderResults(results._cands, results._sure);
    });
    shootBtn.addEventListener('click', () => scanOnce(false));
    el.querySelector('#auto').addEventListener('click', (e) => {
      opts.auto = !opts.auto; e.currentTarget.setAttribute('aria-pressed', opts.auto);
      if (opts.auto) { status.textContent = 'Doorlopend scannen staat aan. Leg kaart na kaart in het kader.'; loop(); }
    });
    async function loop() {
      if (looping) return; looping = true;
      while (alive && opts.auto) {
        let pause = 300;
        if (video.videoWidth && !document.hidden && document.getElementById('sheet').hidden) {
          const t0 = performance.now(); await scanOnce(true); const took = performance.now() - t0;
          // Rustpauzes zodat de gsm niet voortdurend op volle kracht draait (anders wordt hij warm en traag):
          // minstens even lang rusten als de scan duurde; langer als er geen kaart ligt of de kaart al gevonden is.
          const st = status.textContent;
          pause = Math.max(300, Math.min(1500, took));
          if (/^Geen kaart|^Toegevoegd|^Gevonden|^Al in je collectie/.test(st)) pause = Math.max(pause, 900);
        } else pause = 600;
        await new Promise((r) => setTimeout(r, pause));
      }
      looping = false;
    }
    let looping = false;
    el.querySelector('#autoadd').addEventListener('click', (e) => {
      opts.autoAdd = !opts.autoAdd; e.currentTarget.setAttribute('aria-pressed', opts.autoAdd);
      KK.toast(opts.autoAdd ? 'Zekere matches worden meteen toegevoegd' : 'Je bevestigt zelf met +1');
    });

    el.querySelector('#manual').addEventListener('submit', async (e) => {
      e.preventDefault();
      const v = el.querySelector('#manual-in').value.trim(); if (!v) return;
      let parsed = KK.parseScan(v);
      if (!parsed.denom && !parsed.promo) parsed = KK.parseScan(v.replace(/(\d)\s*[-\s.,]\s*(\d)/, '$1/$2'));
      if (!parsed.denom && !parsed.promo) { status.textContent = 'Typ het nummer zoals op de kaart, bv. 045/198 of SVP 085.'; return; }
      busy = true;
      try { await handleParsed(parsed, '', false); }
      catch (err) { status.textContent = (navigator.onLine ? 'Opzoeken lukte niet: ' + (err && err.message ? err.message : 'onbekende fout') : 'Je bent offline.') + ' Probeer opnieuw.'; }
      busy = false;
    });

    el.querySelector('#photo').addEventListener('change', async (e) => {
      const f = e.target.files[0]; if (!f) return;
      status.textContent = 'Foto lezen…'; busy = true;
      try {
        await KK.ocrInit((t) => { status.textContent = t; });
        const bmp = await createImageBitmap(f);
        const res = await recognizePhoto(bmp);
        if (res.parsed.denom || res.parsed.promo) await handleParsed(res.parsed, res.getName, false);
        else await searchByName(res.names);
      } catch (err) { status.textContent = 'Deze foto kon niet gelezen worden' + (navigator.onLine ? '.' : ': je bent offline.'); }
      busy = false; e.target.value = '';
    });

    return () => {
      alive = false; opts.auto = false; if (wakeLock) wakeLock.release().catch(() => {});
      if (stream) stream.getTracks().forEach((t) => t.stop());
    };
  };
})();
