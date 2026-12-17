// Reproductor de «Adivina la canción» del coordinador: una canción (la de la pregunta o la
// cambiada en directo) y, al final de la cadena, el Caos como filtro opcional.
//   Caos apagado → la canción va directa a los altavoces, sin ningún filtro (las melodías ya
//   distorsionadas se oyen tal cual). Caos encendido → pasa por los efectos; la «intensidad»
//   (0-100) escala todos a la vez y cada efecto tiene su cantidad en «Ajustes».
// Motor de efectos heredado del Chaos Studio (public/director/chaos.html), sin playlist ni presets.
(function (root) {
    'use strict';

    // Ajustes de serie: dan un caos reconocible con la intensidad al máximo. El coordinador los
    // puede cambiar en «Ajustes» (se recuerdan en este dispositivo) y volver a estos.
    var DEFAULTS = {
        eq:      { on: true,  low: 85, mid: 30, high: 15 },  // suena «a teléfono»
        dist:    { on: true,  v: 35 },
        tremolo: { on: true,  v: 45 },
        flanger: { on: true,  v: 45 },
        chorus:  { on: true,  v: 80 },  // ajuste elegido por el usuario (dic. 2026): todo encendido
        delay:   { on: true,  v: 45 },
        reverb:  { on: true,  v: 40 },
    };
    var LS_KEY = 'gs_cancion_caos';

    function clone(o) { return JSON.parse(JSON.stringify(o)); }
    function loadParams() {
        var p = clone(DEFAULTS);
        try {
            var saved = JSON.parse(localStorage.getItem(LS_KEY) || 'null');
            if (saved && typeof saved === 'object') Object.keys(p).forEach(function (k) {
                if (saved[k] && typeof saved[k] === 'object') Object.keys(p[k]).forEach(function (f) {
                    if (typeof saved[k][f] === typeof p[k][f]) p[k][f] = saved[k][f];
                });
            });
        } catch (e) {}
        return p;
    }
    function saveParams(p) { try { localStorage.setItem(LS_KEY, JSON.stringify(p)); } catch (e) {} }

    function distCurve(k) {
        var n = 44100, c = new Float32Array(n), d = Math.PI / 180;
        for (var i = 0; i < n; ++i) { var x = i * 2 / n - 1; c[i] = (3 + k) * x * 20 * d / (Math.PI + k * Math.abs(x)); }
        return c;
    }
    function reverbImpulse(ac, secs, decay) {
        var len = ac.sampleRate * secs, imp = ac.createBuffer(2, len, ac.sampleRate);
        for (var ch = 0; ch < 2; ch++) {
            var data = imp.getChannelData(ch);
            for (var i = 0; i < len; i++) data[i] = (Math.random() * 2 - 1) * Math.pow(1 - i / len, decay);
        }
        return imp;
    }

    var P = {
        params: loadParams(),
        chaos: false,      // filtro encendido
        level: 100,        // intensidad 0-100
        volume: 85,
        url: null,
        onChange: null,    // se llama al cambiar el estado (play, pausa, carga, fin)
        _el: null, _ac: null, _n: null,
    };

    function el() {
        if (P._el) return P._el;
        var a = new Audio();
        a.preload = 'auto';
        a.crossOrigin = 'anonymous';
        ['play', 'pause', 'ended', 'loadedmetadata', 'error', 'emptied'].forEach(function (ev) {
            a.addEventListener(ev, function () { if (P.onChange) P.onChange(ev); });
        });
        P._el = a;
        return a;
    }

    // El contexto de audio solo se puede crear tras un toque del usuario: se monta al primer ▶
    function graph() {
        if (P._n) return P._n;
        var AC = window.AudioContext || window.webkitAudioContext;
        if (!AC) return null;
        var ac = P._ac = new AC();
        var n = {};
        n.src = ac.createMediaElementSource(el());
        n.vol = ac.createGain();
        n.dry = ac.createGain();       // vía directa (caos apagado)
        n.wet = ac.createGain();       // salida de la cadena de efectos (caos encendido)
        n.input = ac.createGain();
        n.tremoloGain = ac.createGain(); n.tremoloOsc = ac.createOscillator(); n.tremoloDepth = ac.createGain();
        n.tremoloOsc.connect(n.tremoloDepth); n.tremoloDepth.connect(n.tremoloGain.gain); n.tremoloOsc.start();
        n.dist = ac.createWaveShaper(); n.dist.oversample = '4x';
        n.eqLow = ac.createBiquadFilter(); n.eqLow.type = 'lowshelf'; n.eqLow.frequency.value = 320;
        n.eqMid = ac.createBiquadFilter(); n.eqMid.type = 'peaking'; n.eqMid.frequency.value = 1000;
        n.eqHigh = ac.createBiquadFilter(); n.eqHigh.type = 'highshelf'; n.eqHigh.frequency.value = 3200;
        n.chorusDelay = ac.createDelay(); n.chorusLFO = ac.createOscillator(); n.chorusGain = ac.createGain();
        n.chorusDelay.delayTime.value = 0.015;
        n.chorusLFO.connect(n.chorusGain); n.chorusGain.connect(n.chorusDelay.delayTime); n.chorusLFO.start();
        n.flangerDelay = ac.createDelay(); n.flangerDelay.delayTime.value = 0.003;
        n.flangerFeedback = ac.createGain(); n.flangerLFO = ac.createOscillator(); n.flangerLFOGain = ac.createGain();
        n.flangerDelay.connect(n.flangerFeedback); n.flangerFeedback.connect(n.flangerDelay);
        n.flangerLFO.frequency.value = 0.25;
        n.flangerLFO.connect(n.flangerLFOGain); n.flangerLFOGain.connect(n.flangerDelay.delayTime); n.flangerLFO.start();
        n.delay = ac.createDelay(); n.delay.delayTime.value = 0.4;
        n.delayFeedback = ac.createGain(); n.delayFeedback.gain.value = 0.4;
        n.delay.connect(n.delayFeedback); n.delayFeedback.connect(n.delay);
        n.delayWet = ac.createGain();
        n.reverb = ac.createConvolver(); n.reverb.buffer = reverbImpulse(ac, 2, 2); n.reverbWet = ac.createGain();
        n.comp = ac.createDynamicsCompressor(); n.comp.threshold.value = -10; n.comp.ratio.value = 4;

        n.input.connect(n.tremoloGain).connect(n.dist).connect(n.eqLow).connect(n.eqMid).connect(n.eqHigh)
            .connect(n.chorusDelay).connect(n.flangerDelay).connect(n.comp);
        n.flangerDelay.connect(n.delay).connect(n.delayWet).connect(n.comp);
        n.flangerDelay.connect(n.reverb).connect(n.reverbWet).connect(n.comp);
        n.comp.connect(n.wet);

        n.src.connect(n.dry);
        n.dry.connect(n.vol); n.wet.connect(n.vol); n.vol.connect(ac.destination);
        P._n = n;
        route(true);
        apply(true);
        return n;
    }

    // Caos apagado: la cadena se desconecta (ni gasta ni colorea); encendido: se cruza sin chasquido
    function route(instant) {
        var n = P._n; if (!n) return;
        var t = P._ac.currentTime, tc = instant ? 0.001 : 0.08;
        if (P.chaos) {
            if (!n._chain) { n.src.connect(n.input); n._chain = true; }
            n.dry.gain.setTargetAtTime(0, t, tc); n.wet.gain.setTargetAtTime(1, t, tc);
        } else {
            n.dry.gain.setTargetAtTime(1, t, tc); n.wet.gain.setTargetAtTime(0, t, tc);
            if (n._chain) {
                n._chain = false;
                setTimeout(function () { if (!P.chaos && P._n && !P._n._chain) { try { P._n.src.disconnect(P._n.input); } catch (e) {} } }, instant ? 0 : 400);
            }
        }
        n.vol.gain.setTargetAtTime(P.volume / 100, t, 0.05);
    }

    function apply(instant) {
        var n = P._n; if (!n) return;
        var t = P._ac.currentTime, tc = instant ? 0.001 : 0.1, k = P.chaos ? P.level / 100 : 0, p = P.params;
        if (p.tremolo.on) { n.tremoloDepth.gain.setTargetAtTime((p.tremolo.v / 100) * k, t, tc); n.tremoloOsc.frequency.setTargetAtTime(4 + p.tremolo.v * 0.2, t, tc); }
        else n.tremoloDepth.gain.setTargetAtTime(0, t, tc);
        var m = function (v) { return (v - 50) * 0.4 * k; };
        n.eqLow.gain.setTargetAtTime(p.eq.on ? m(p.eq.low) : 0, t, tc);
        n.eqMid.gain.setTargetAtTime(p.eq.on ? m(p.eq.mid) : 0, t, tc);
        n.eqHigh.gain.setTargetAtTime(p.eq.on ? m(p.eq.high) : 0, t, tc);
        var a = p.dist.on ? p.dist.v * k * 10 : 0;
        n.dist.curve = a < 1 ? null : distCurve(a);
        var ch = p.chorus.on ? (p.chorus.v / 100) * k : 0;
        n.chorusGain.gain.setTargetAtTime(ch * 0.005, t, tc); n.chorusLFO.frequency.value = 0.5 + ch * 5;
        var fl = p.flanger.on ? (p.flanger.v / 100) * k : 0;
        n.flangerLFOGain.gain.setTargetAtTime(fl * 0.002, t, tc); n.flangerFeedback.gain.setTargetAtTime(Math.min(fl * 0.85, 0.85), t, tc);
        n.delayWet.gain.setTargetAtTime(p.delay.on ? (p.delay.v / 100) * k : 0, t, tc);
        n.reverbWet.gain.setTargetAtTime(p.reverb.on ? (p.reverb.v / 100) * k * 2 : 0, t, tc);
    }

    P.load = function (url) {
        var a = el();
        if (P.url === url) return;
        P.url = url || null;
        a.pause();
        if (url) { a.src = url; a.load(); } else { a.removeAttribute('src'); a.load(); }
        if (P.onChange) P.onChange('load');
    };
    P.play = function () {
        if (!P.url) return Promise.resolve(false);
        graph();
        if (P._ac && P._ac.state === 'suspended') P._ac.resume();
        // El filtro se aplica ANTES de que suene (si no, el arranque se oye limpio un instante)
        route(true); apply(true);
        return el().play().then(function () { return true; }, function () { return false; });
    };
    P.pause = function () { if (P._el) P._el.pause(); };
    P.stop = function () { if (P._el) { P._el.pause(); try { P._el.currentTime = 0; } catch (e) {} } };
    P.restart = function () { if (P._el) { try { P._el.currentTime = 0; } catch (e) {} } };
    P.seek = function (sec) { if (P._el && isFinite(sec)) { try { P._el.currentTime = Math.max(0, sec); } catch (e) {} } };
    P.isPlaying = function () { return !!(P._el && !P._el.paused && !P._el.ended); };
    P.time = function () { return P._el ? P._el.currentTime || 0 : 0; };
    P.duration = function () { var d = P._el && P._el.duration; return isFinite(d) ? d : 0; };
    P.failed = function () { return !!(P._el && P._el.error && P.url); };

    P.setChaos = function (on) { P.chaos = !!on; route(false); apply(false); };
    P.setLevel = function (v) { P.level = Math.max(0, Math.min(100, Number(v) || 0)); apply(false); };
    P.setVolume = function (v) { P.volume = Math.max(0, Math.min(100, Number(v) || 0)); route(false); };
    P.setParam = function (fx, field, value) {
        if (!P.params[fx] || !(field in P.params[fx])) return;
        P.params[fx][field] = typeof DEFAULTS[fx][field] === 'boolean' ? !!value : Math.max(0, Math.min(100, Number(value) || 0));
        saveParams(P.params); apply(false);
    };
    P.resetParams = function () { P.params = clone(DEFAULTS); saveParams(P.params); apply(false); };
    P.DEFAULTS = DEFAULTS;

    // Texto del estado de la barra (como el Chaos Studio)
    P.levelLabel = function (v) {
        if (v <= 0) return '✨ Original';
        if (v < 20) return '🙂 Casi limpia';
        if (v < 60) return '🤔 Reconocible';
        return '👹 Caos total';
    };

    root.CancionPlayer = P;
})(window);
