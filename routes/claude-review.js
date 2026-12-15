// «revisar_juego»: revisión de un juego para Claude, en tres niveles.
//   1. arreglado  → lo obvio, que no cambia el sentido: numeración «1. » en enunciados, espacios
//                   dobles, mayúscula tras «, ¿», «:» o «,» al final, «?» que falta al cerrar,
//                   minúscula al empezar y variantes de cifras en Respuesta abierta («6440 / 6.440»).
//                   Lo aplica revisar_juego (salvo arreglar: false) y cuenta antes → después.
//   2. proponer   → razonable pero es decisión del usuario: textos largos (Claude redacta la versión
//                   corta), correcta siempre en la misma posición (nuevo orden de opciones),
//                   repetidas, fotos verticales (encuadre 16:9), rondas descompensadas, colores…
//                   Cuando se puede calcular, lleva «propuesta» con la herramienta y los datos.
//   3. avisar     → fallos sin propuesta automática (opciones o elementos repetidos, imagen sin
//                   respuesta, misma foto dos veces, juego sin logo…).
// Sin falsos positivos conocidos: Identity y Boom solo son «repetidas» si coinciden también parejas
// o elementos (comparten enunciado genérico); «Completa el refrán…» y otras órdenes son preguntas;
// en Precio justo la foto sale pequeña (≤ 500 px × 28 vh): solo avisa si es diminuta (< 250 px);
// la escaleta compara rondas de la misma prueba (nombre sin «— Ronda 2»), no todas las del tipo.
// Más «a_ojo»: lo que solo se ve mirando (fotos frente a respuestas, órdenes de Boom, cifras).
// Lo de estructura (preguntas incompletas, medios que faltan) lo da checkGame (routes/claude.js).
// Funciones puras: reciben el árbol del juego (gameTree) y un ayudante para medir imágenes.

const QV = require('../public/shared/question-validation.js');

const LONG_OPTION = 40;
const IMAGE_TYPES = new Set(['imagen', 'aclara', 'imagen_fija', 'precio']);
// Tipos cuyo «statement» es texto de pregunta que se puede arreglar
const STATEMENT_TYPES = new Set(['multirespuesta', 'pulsador', 'precio', 'boom', 'identidad', 'abierta', 'aclara', 'imagen_fija', 'cancion']);

const norm = (s) => String(s == null ? '' : s).toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '')
    .replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
const NUMBERING = /^\s*(?:pregunta\s*)?\d{1,3}\s*[.)º°:-]\s*/i;
const dropNumbering = (s) => String(s || '').replace(NUMBERING, '');
const cut = (s, n = 70) => { s = String(s || ''); return s.length > n ? s.slice(0, n - 1) + '…' : s; };
const words = (s) => new Set(norm(dropNumbering(s)).split(' ').filter(w => w.length > 2));
const LETTERS = 'ABCDEF';

// Igual que GameShowShared.Theme.readableOnDark (shared/gameshow-transitions.js, solo navegador)
function luminance(r, g, b) {
    const c = [r, g, b].map(v => { v /= 255; return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); });
    return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
}
function readableOnDark(hex) {
    const m = /^#?([0-9a-f]{6})$/i.exec(String(hex || '').trim());
    if (!m) return hex;
    const n = parseInt(m[1], 16), base = [n >> 16, (n >> 8) & 255, n & 255];
    let rgb = base;
    for (let mix = 0.05; luminance(...rgb) < 0.2 && mix <= 1; mix += 0.05) rgb = base.map(v => Math.round(v + (255 - v) * mix));
    if (rgb.every((v, i) => v === base[i])) return hex;
    return '#' + rgb.map(v => ('0' + v.toString(16)).slice(-2)).join('');
}

// ───────────────── 1. arreglos obvios ─────────────────

// Tras «, ¿» va minúscula («…, ¿qué…»), pero solo en palabras corrientes: un nombre propio
// («, ¿París o Roma?») o un símbolo («, ¿Ca corresponde a…») se quedan como están.
const AFTER_COMMA_LOWER = new Set(['que', 'quien', 'quienes', 'cual', 'cuales', 'cuando', 'cuanto', 'cuanta', 'cuantos', 'cuantas', 'como', 'donde', 'adonde',
    'por', 'para', 'en', 'de', 'del', 'a', 'al', 'con', 'sin', 'es', 'son', 'era', 'eran', 'fue', 'fueron', 'esta', 'estan', 'hay', 'habia', 'y', 'o', 'no', 'si',
    'verdad', 'sabes', 'sabias', 'sabeis', 'conoces', 'el', 'la', 'los', 'las', 'un', 'una', 'unos', 'unas', 'se', 'lo', 'le', 'les', 'tiene', 'tienen', 'puede', 'pueden']);
// La palabra entera: «¿ATV» (siglas) no es la «a» de «¿A qué…»
const commaUpperRe = () => /([,;]\s*[¿¡])(\p{Lu})(\p{L}*)/gu;
const lowerable = (b, rest) => rest === rest.toLowerCase() && AFTER_COMMA_LOWER.has(norm(b + rest));
const lowerAfterComma = (t) => t.replace(commaUpperRe(), (m, a, b, rest) => lowerable(b, rest) ? a + b.toLowerCase() + rest : m);
const hasUpperAfterComma = (t) => [...String(t).matchAll(commaUpperRe())].some(m => lowerable(m[2], m[3]));

// Texto de pregunta arreglado (sin cambiar el sentido)
function fixText(s) {
    let t = String(s == null ? '' : s);
    t = t.replace(NUMBERING, '');
    t = t.replace(/[ \t ]{2,}/g, ' ').trim();
    t = lowerAfterComma(t);
    t = t.replace(/\s*[:;,]+$/, '');
    const opens = (t.match(/¿/g) || []).length, closes = (t.match(/\?/g) || []).length;
    if (opens > closes && /[\p{L}\p{N}»)"']$/u.test(t)) t += '?';
    t = t.replace(/^([¿¡«"(]*)(\p{Ll})/u, (m, a, b) => a + b.toUpperCase());
    return t;
}
const fixSpaces = (s) => String(s == null ? '' : s).replace(/[ \t ]{2,}/g, ' ').trim();

// Respuesta abierta: variantes de una cifra que un equipo escribiría y que no se darían por buenas
function missingNumberVariants(sub) {
    // La cifra entre paréntesis es un dato de más («David Villa (59)»), no la respuesta
    const ans = String(sub.answer || '').replace(/\([^)]*\)/g, ' ');
    const m = /\d[\d.,  ]*\d|\d/.exec(ans);
    if (!m) return [];
    const tok = m[0].replace(/[  ]/g, ' ').trim();
    const cands = new Set([tok]);
    // miles con punto, coma o espacio → también sin separador y con punto
    if (/^\d{1,3}([., ]\d{3})+$/.test(tok)) { const plain = tok.replace(/[., ]/g, ''); cands.add(plain); cands.add(plain.replace(/\B(?=(\d{3})+(?!\d))/g, '.')); }
    const dec = /^(\d+)[.,](\d{1,2})$/.exec(tok);
    if (dec) { cands.add(`${dec[1]},${dec[2]}`); cands.add(`${dec[1]}.${dec[2]}`); }
    return [...cands].filter(c => !QV.matchesSub(c, sub));
}

/**
 * Arreglos obvios de todo el juego. Devuelve { fixes: [{ round_id, question_id, donde, content, cambios:
 * [{ campo, antes, despues }] }], tree: copia del árbol con los arreglos ya puestos }.
 */
function fixGame(tree) {
    const copy = JSON.parse(JSON.stringify(tree));
    const fixes = [];
    for (const r of copy.rounds) for (const q of r.questions) {
        const c = q.content || {};
        const cambios = [];
        const set = (obj, key, value, campo) => { if (obj[key] !== value) { cambios.push({ campo, antes: obj[key], despues: value }); obj[key] = value; } };
        if (STATEMENT_TYPES.has(r.type) && typeof c.statement === 'string' && c.statement) set(c, 'statement', fixText(c.statement), 'enunciado');
        if (r.type === 'multirespuesta' && Array.isArray(c.options)) c.options.forEach((o, i) => set(c.options, i, fixSpaces(o), `opción ${LETTERS[i]}`));
        if (r.type === 'boom' && Array.isArray(c.items)) c.items.forEach((o, i) => set(c.items, i, fixSpaces(o), `elemento ${i + 1}`));
        if (r.type === 'abierta' && Array.isArray(c.subs)) c.subs.forEach((s, i) => {
            if (typeof s.text === 'string' && s.text) set(s, 'text', fixText(s.text), `subpregunta ${i + 1}`);
            const miss = missingNumberVariants(s);
            if (miss.length) set(s, 'alts', [s.alts, ...miss].filter(Boolean).join(' / '), `subpregunta ${i + 1}: otras válidas`);
        });
        if (cambios.length) fixes.push({ round_id: r.id, question_id: q.id, donde: `Ronda ${r.position} «${r.name}», pregunta ${q.position}`, content: c, cambios });
    }
    return { fixes, tree: copy };
}

// Lo que queda raro en un texto tras arreglarlo (no se puede arreglar solo)
function styleIssues(text) {
    const s = String(text || '');
    const out = [];
    if (hasUpperAfterComma(s)) out.push('mayúscula después de «, ¿» (va en minúscula: «…, ¿qué…»)');
    const opens = (s.match(/¿/g) || []).length, closes = (s.match(/\?/g) || []).length;
    if (opens !== closes) out.push(opens < closes ? 'falta el «¿» de apertura' : 'signos de interrogación sin pareja («¿» y «?»)');
    const exO = (s.match(/¡/g) || []).length, exC = (s.match(/!/g) || []).length;
    if (exO !== exC) out.push('signos de exclamación sin pareja («¡» y «!»)');
    if (/[:;,]\s*$/.test(s)) out.push(`acaba en «${s.trim().slice(-1)}»`);
    if (/\s{2,}/.test(s.trim())) out.push('espacios dobles');
    if (/^\s*[¿¡«"(]*\p{Ll}/u.test(dropNumbering(s))) out.push('empieza en minúscula');
    return out;
}

// ───────────────── 2 y 3. proponer y avisar ─────────────────

// Enunciados que son una orden y no una pregunta («Completa el refrán: …», «Ordena…»)
const INSTRUCTION = /^\s*[«"¡]?\s*(completa|ordena|empareja|relaciona|une|di|nombra|señala|indica|elige|escribe|adivina|encuentra|calcula|traduce|cita|resuelve|contesta|responde)\b/i;
// Prueba a la que pertenece una ronda: su nombre sin «— Ronda 2», «· Ronda 2», « 2»…
const roundBaseText = (name) => String(name || '').replace(/\s*[—–·\-:|]?\s*(?:ronda\s*)?\d+\s*$/i, '').trim() || String(name || '');
const roundBase = (name) => norm(roundBaseText(name));

function texts(type, c) {
    // Enunciados genéricos («Empareja cada famoso…», «Ordena de menor a mayor»): para buscar repetidas
    // cuenta también el contenido (parejas o elementos), no solo el enunciado.
    const plus = (extra) => c.statement ? [{ text: c.statement, label: 'enunciado', noDup: true }, { text: c.statement + ' · ' + extra, label: 'enunciado', noStyle: true, dupOnly: true }] : [];
    switch (type) {
        case 'identidad': return plus((c.pairs || []).map(p => [(p.left || {}).text || (p.left || {}).image, (p.right || {}).text || (p.right || {}).image].join(' = ')).join(' · '));
        case 'boom': return plus((c.items || []).join(' · '));
        case 'abierta': return (c.subs || []).map((s, i) => ({ text: s.text, label: `subpregunta ${i + 1}` }));
        case 'ruleta': return [{ text: c.phrase, label: 'frase', noStyle: true }];
        case 'pictionary': return [{ text: c.word, label: 'palabra', noStyle: true }];
        case 'tabu': return [{ text: c.word, label: 'palabra', noStyle: true }];
        case 'letras': case 'cifras': case 'karaoke': return [];
        case 'imagen': case 'aclara': case 'imagen_fija': case 'cancion': return c.statement ? [{ text: c.statement, label: 'enunciado', noDup: true }] : [];
        default: return c.statement ? [{ text: c.statement, label: 'enunciado' }] : [];
    }
}
function mediaKey(type, c) {
    if (type === 'imagen' || type === 'aclara') return c.image ? 'img:' + c.image : null;
    if (type === 'cancion') return c.audio ? 'aud:' + c.audio : (c.answer ? 'can:' + norm(c.answer) : null);
    return null;
}
// Opciones con la correcta movida a «to» (las demás en su orden)
function moveCorrect(options, from, to) {
    const rest = options.filter((_, i) => i !== from);
    rest.splice(to, 0, options[from]);
    return rest;
}
const mode = (vals) => {
    const cnt = new Map(); vals.forEach(v => cnt.set(JSON.stringify(v), (cnt.get(JSON.stringify(v)) || 0) + 1));
    const [k, n] = [...cnt].sort((a, b) => b[1] - a[1])[0];
    return n > vals.length / 2 ? JSON.parse(k === undefined ? 'null' : k) : undefined;
};

/**
 * tree: gameTree (ya con los arreglos puestos) · h.imageDims(url) → { width, height } | null
 * Devuelve { proponer: [...], avisar: [...], a_ojo: [...] }; cada entrada { nivel, donde, que, round_id?,
 * question_id?, question_ids?, propuesta? }. nivel: importante | aviso | estilo.
 */
function reviewGame(tree, h = {}) {
    const imageDims = h.imageDims || (() => null);
    const proponer = [], avisar = [];
    const P = (nivel, donde, que, ids = {}, propuesta) => proponer.push({ nivel, donde, que, ...ids, ...(propuesta ? { propuesta } : {}) });
    const A = (nivel, donde, que, ids = {}) => avisar.push({ nivel, donde, que, ...ids });
    const qWhere = (r, q) => `Ronda ${r.position} «${r.name}», pregunta ${q.position}`;
    const rWhere = (r) => `Ronda ${r.position} «${r.name}»`;
    const shorter = 'redacta una versión más corta y propónsela al usuario';

    const textIndex = [];
    const mediaIndex = new Map();
    const correctTexts = new Map();
    const singles = [];     // multirespuesta con una sola correcta: { r, q, idx, n }
    const photos = [], booms = [];
    let numericFacts = 0;

    for (const r of tree.rounds) {
        const roundSingles = [];
        const verticals = []; // fotos verticales o casi cuadradas de la ronda: se proponen juntas al final
        for (const q of r.questions) {
            const c = q.content || {};
            const where = qWhere(r, q);
            const ids = { round_id: r.id, question_id: q.id };

            for (const t of texts(r.type, c)) {
                const w = t.label === 'enunciado' ? where : `${where} (${t.label})`;
                if (!t.noStyle) for (const s of styleIssues(t.text)) P('estilo', w, s + ': corrígelo', ids);
                if (!t.noDup && norm(t.text)) textIndex.push({ key: norm(dropNumbering(t.text)), words: words(t.text), where: w, text: t.text, ids, shown: t.dupOnly ? c.statement : t.text });
            }
            const mk = mediaKey(r.type, c);
            if (mk) { if (!mediaIndex.has(mk)) mediaIndex.set(mk, []); mediaIndex.get(mk).push({ where, ids }); }

            if (r.type === 'multirespuesta') {
                const opts = c.options || [], corr = Array.isArray(c.correct) ? c.correct : (c.correct != null ? [c.correct] : []); // un juego antiguo puede traer un número
                const long = opts.map((o, i) => ({ o, i })).filter(x => x.o.length > LONG_OPTION);
                if (long.length) P('aviso', where, `opciones largas (en el iPad se leen mal; ideal < ${LONG_OPTION}): ${long.map(x => `${LETTERS[x.i]} «${cut(x.o, 50)}» (${x.o.length})`).join(', ')}: ${shorter}`, ids);
                const seen = new Map();
                opts.forEach(o => { const k = norm(o); seen.set(k, (seen.get(k) || 0) + 1); });
                const dups = [...seen].filter(([k, n]) => k && n > 1);
                if (dups.length) A('importante', where, 'opciones repetidas: ' + dups.map(([k]) => `«${k}»`).join(', '), ids);
                if (corr.length === 1 && opts.length >= 3) {
                    const ok = opts[corr[0]] || '', others = opts.filter((_, i) => i !== corr[0]);
                    const maxOther = Math.max(...others.map(o => o.length));
                    if (ok.length >= 30 && ok.length >= maxOther * 1.6) P('aviso', where, `la correcta («${cut(ok, 50)}») es mucho más larga que las demás y se adivina sin saber: acórtala o alarga las otras`, ids);
                    const st = ' ' + norm(c.statement) + ' ', nk = norm(ok);
                    if (nk.length >= 4 && st.includes(' ' + nk + ' ') && !others.some(o => norm(o).length >= 4 && st.includes(' ' + norm(o) + ' '))) P('aviso', where, `la correcta («${cut(ok, 40)}») aparece escrita en el enunciado: reformúlalo`, ids);
                    const s = { r, q, idx: corr[0], n: opts.length, options: opts };
                    roundSingles.push(s); singles.push(s);
                }
                corr.forEach(i => { const k = norm(opts[i]); if (k) { if (!correctTexts.has(k)) correctTexts.set(k, { text: opts[i], where: [] }); correctTexts.get(k).where.push(where); } });
                if (c.statement && !/[?¿]/.test(c.statement) && !/(…|\.\.\.)[\s"”»'’]*$/.test(c.statement) && !/_{2,}/.test(c.statement) && !INSTRUCTION.test(c.statement)) P('estilo', where, `frase para completar sin «…» («${cut(c.statement, 60)}»): propón acabarla en «…» (no la conviertas en pregunta ni cambies el resto del texto)`, ids);
                if (/\d/.test(dropNumbering(c.statement) + ' ' + opts.join(' '))) numericFacts++;
            }

            if (r.type === 'boom') {
                const items = c.items || [];
                if (items.length < 3) A('aviso', where, `solo ${items.length} elementos para ordenar (mejor 3-6)`, ids);
                if (new Set(items.map(norm)).size !== items.length) A('importante', where, 'elementos repetidos', ids);
                const long = items.filter(x => x.length > LONG_OPTION);
                if (long.length) P('aviso', where, `elementos largos para arrastrar en el iPad: ${long.map(x => `«${cut(x, 50)}» (${x.length})`).join(', ')}: ${shorter}`, ids);
                const order = Array.isArray(c.correct_order) && c.correct_order.length === items.length ? c.correct_order.map(i => items[i]) : items;
                booms.push({ donde: where, question_id: q.id, enunciado: c.statement, orden_correcto: order });
            }

            if (r.type === 'identidad') {
                for (const side of ['left', 'right']) {
                    const ks = (c.pairs || []).map(p => norm((p[side] || {}).text) || (p[side] || {}).image || '').filter(Boolean);
                    if (new Set(ks).size !== ks.length) A('importante', where, `hay ${side === 'left' ? 'elementos fijos' : 'respuestas'} repetidos`, ids);
                }
            }

            if (r.type === 'abierta') {
                (c.subs || []).forEach((s, i) => {
                    const w = `${where} (subpregunta ${i + 1})`;
                    if (!s.alts && norm(s.answer).split(' ').length >= 3) P('estilo', w, `respuesta de varias palabras («${cut(s.answer, 40)}») sin otras válidas: propón las formas cortas para «alts»`, ids);
                    if (/\d/.test(s.answer || '')) numericFacts++;
                });
            }
            if (r.type === 'precio') numericFacts++;

            const img = IMAGE_TYPES.has(r.type) ? c.image : null;
            if (img && /^\/uploads\/images\//.test(img)) {
                const d = imageDims(img);
                if (d && d.width && d.height && r.type === 'precio') {
                    // En Precio justo la foto va en un recuadro (≤ 500 × 300 px): ni forma ni tamaño importan salvo que sea diminuta
                    if (Math.max(d.width, d.height) < 250) P('aviso', where, `foto diminuta (${d.width}×${d.height}): en pantalla se verá borrosa; propón una más grande`, ids);
                } else if (d && d.width && d.height) {
                    const ratio = d.width / d.height;
                    // imagen fija: también lleva carteles o logos; solo se avisa de las verticales
                    if (ratio < (r.type === 'imagen_fija' ? 1 : 1.3)) verticals.push({ where, ids, img, d, ratio });
                    if (d.width < 800) P('aviso', where, `foto pequeña (${d.width}×${d.height}): a pantalla completa se verá borrosa; propón una más grande`, ids);
                }
                if (r.type === 'imagen' || r.type === 'aclara' || (r.type === 'imagen_fija' && c.answer)) photos.push({ donde: where, question_id: q.id, imagen: img, respuesta: c.answer || null });
            }
            if (r.type === 'imagen' && !String(c.answer || '').trim()) A('aviso', where, 'sin respuesta: el coordinador no sabrá qué dar por bueno', ids);
        }
        // Fotos verticales: una propuesta por ronda. Los carteles de película y las portadas son verticales
        // a propósito (se dejan así); las fotos se encuadran a 16:9.
        if (verticals.length) {
            const POSTER = 'si son carteles de película, portadas u otras imágenes verticales a propósito, se quedan así; si son fotos, encuádralas a 16:9 con el foco donde esté el motivo (mira el resultado; si se pierde algo importante, «rellenar» con bandas del color del fondo) y pon la dirección nueva en la pregunta';
            const enc = (v) => ({ question_id: v.ids.question_id, url: v.img, operaciones: [{ op: 'encuadrar', proporcion: '16:9', foco: 'centro' }] });
            if (verticals.length === 1) {
                const v = verticals[0];
                P('aviso', v.where, `foto ${v.ratio < 1 ? 'vertical' : 'casi cuadrada'} (${v.d.width}×${v.d.height}): en pantalla quedará con bandas; ${POSTER}`, v.ids,
                    { herramienta: 'editar_imagen', url: v.img, operaciones: enc(v).operaciones, despues: 'editar_pregunta con content.image = la dirección nueva' });
            } else {
                P('aviso', rWhere(r), `${verticals.length} fotos verticales o casi cuadradas (${verticals.map(v => `${v.d.width}×${v.d.height}`).filter((x, i, a) => a.indexOf(x) === i).join(', ')}): en pantalla quedarán con bandas; ${POSTER}. Pregúntalo una vez para toda la ronda`, { round_id: r.id },
                    { herramienta: 'editar_imagen', fotos: verticals.map(enc), despues: 'editar_pregunta con content.image = la dirección nueva de cada una' });
            }
        }
        // correcta siempre en el mismo sitio dentro de la ronda → nuevo orden de opciones
        if (roundSingles.length >= 3 && roundSingles.every(s => s.idx === roundSingles[0].idx)) {
            const cambios = roundSingles.map((s, j) => ({ s, to: (s.idx + j) % s.n })).filter(x => x.to !== x.s.idx)
                .map(x => ({ question_id: x.s.q.id, content: { options: moveCorrect(x.s.options, x.s.idx, x.to), correct: [x.to] } }));
            P('aviso', rWhere(r), `la correcta es siempre la ${LETTERS[roundSingles[0].idx]}: propón variar su posición (las demás opciones no cambian de orden)`, { round_id: r.id }, { herramienta: 'editar_pregunta', cambios });
            roundSingles.forEach(s => { s.done = true; });
        }
    }

    // ── repetidas y muy parecidas
    const byKey = new Map();
    textIndex.forEach(t => { if (!t.key) return; if (!byKey.has(t.key)) byKey.set(t.key, []); byKey.get(t.key).push(t); });
    for (const list of byKey.values()) if (list.length > 1) {
        P('importante', list[1].where, `pregunta repetida («${cut(dropNumbering(list[0].shown))}»), ya está en ${list[0].where}: propón cambiarla por otra o borrarla`, list[1].ids,
            { herramienta: 'borrar_pregunta', question_id: list[1].ids.question_id, o_bien: 'editar_pregunta con otra pregunta' });
    }
    for (let i = 0; i < textIndex.length; i++) for (let j = i + 1; j < textIndex.length; j++) {
        const a = textIndex[i], b = textIndex[j];
        if (a.key === b.key || a.words.size < 4 || b.words.size < 4) continue;
        let inter = 0; a.words.forEach(w => { if (b.words.has(w)) inter++; });
        if (inter / (a.words.size + b.words.size - inter) >= 0.75) P('aviso', b.where, `muy parecida a ${a.where} («${cut(dropNumbering(a.shown), 60)}»): propón cambiar una de las dos`, b.ids);
    }
    for (const list of mediaIndex.values()) if (list.length > 1) A('importante', list[1].where, `misma foto o canción que ${list[0].where}`, list[1].ids);

    for (const { text, where } of correctTexts.values()) if (where.length >= 3) P('aviso', 'Juego', `«${cut(text, 40)}» es la respuesta correcta en ${where.length} preguntas (${where.join('; ')}): la sala se da cuenta; propón cambiar alguna`);

    // ── posición de la correcta en todo el juego (lo que no se haya propuesto ya por ronda)
    if (singles.length >= 6) {
        const cnt = {}; singles.forEach(s => { cnt[s.idx] = (cnt[s.idx] || 0) + 1; });
        const [top, n] = Object.entries(cnt).sort((x, y) => y[1] - x[1])[0];
        if (n / singles.length >= 0.6) {
            const pend = singles.filter(s => !s.done && s.idx === Number(top));
            const cambios = pend.map((s, j) => ({ s, to: (s.idx + 1 + j) % s.n })).filter(x => x.to !== x.s.idx)
                .map(x => ({ question_id: x.s.q.id, content: { options: moveCorrect(x.s.options, x.s.idx, x.to), correct: [x.to] } }));
            P('aviso', 'Juego', `la correcta es la ${LETTERS[top]} en ${n} de ${singles.length} preguntas de opciones: propón repartirla`, {}, cambios.length ? { herramienta: 'editar_pregunta', cambios } : undefined);
        }
    }

    // ── rondas
    const names = new Map();
    tree.rounds.forEach(r => { const k = norm(r.name); if (!names.has(k)) names.set(k, []); names.get(k).push(r); });
    for (const list of names.values()) if (list.length > 1) P('aviso', 'Escaleta', `rondas con el mismo nombre: ${list.map(rWhere).join(', ')}: propón numerarlas`);
    const byType = new Map();
    tree.rounds.forEach(r => { if (!byType.has(r.type)) byType.set(r.type, []); byType.get(r.type).push(r); });
    // Se comparan las rondas de una misma prueba (mismo tipo y mismo nombre sin el número de ronda):
    // «Password» y «Scattergories — Ronda 1» comparten tipo (imagen fija) pero son pruebas distintas.
    const byTest = new Map();
    tree.rounds.forEach(r => { const k = r.type + '|' + roundBase(r.name); if (!byTest.has(k)) byTest.set(k, []); byTest.get(k).push(r); });
    for (const list of byTest.values()) {
        if (list.length < 2) continue;
        const type = list[0].type;
        const label = `«${roundBaseText(list[0].name)}»`;
        if (new Set(list.map(r => r.questions.length)).size > 1) P('aviso', 'Escaleta', `las rondas ${label} no tienen las mismas preguntas: ${list.map(r => `«${r.name}» ${r.questions.length}`).join(', ')}: propón igualarlas`);
        for (const k of ['time', 'points', 'fastestExtra', 'penalty']) {
            const vals = list.map(r => r.config && r.config[k]);
            if (new Set(vals.map(v => JSON.stringify(v))).size <= 1) continue;
            const m = mode(vals);
            const que = `las rondas ${label} tienen distinto «${k}»: ${list.map((r, i) => `«${r.name}» ${vals[i] === undefined ? '—' : vals[i]}`).join(', ')}`;
            if (m !== undefined && m !== null) P('aviso', 'Escaleta', `${que}: propón dejarlas todas en ${m}`, {}, { herramienta: 'editar_ronda', cambios: list.filter((r, i) => JSON.stringify(vals[i]) !== JSON.stringify(m)).map(r => ({ round_id: r.id, config: { [k]: m } })) });
            else P('aviso', 'Escaleta', `${que}: pregunta al usuario cuál quiere`);
        }
    }
    const th = tree.theme || {};
    const types = th.types || {};
    // «Otras pruebas» puede ir sin preguntas (la prueba se juega en la sala y solo se ve su logo)
    tree.rounds.filter(r => !r.questions.length && r.type !== 'karaoke' && r.type !== 'otras').forEach(r => {
        // Imagen fija vacía = la forma antigua de sacar el logo de una prueba de sala: se propone pasarla a «otras» con su logo
        const logo = (r.config && r.config.logo) || (types[r.type] && types[r.type].logo);
        P('aviso', rWhere(r), 'no tiene preguntas. Si es una prueba que se juega en la sala sin iPads y la ronda solo está para que salga su logo, tiene que ser una ronda de «otras» (Otras pruebas), que puede ir sin preguntas, con el logo en la ronda', { round_id: r.id },
            r.type === 'imagen_fija' ? { herramienta: 'editar_ronda', round_id: r.id, type: 'otras', ...(logo ? { config: { logo } } : {}) } : undefined);
    });
    tree.rounds.filter(r => r.type === 'otras' && !(r.config && r.config.logo) && !(types.otras && types.otras.logo)).forEach(r => {
        P('aviso', rWhere(r), 'es una prueba de sala sin logo: pregunta si hay logo para ponerlo en la ronda (config.logo)', { round_id: r.id });
    });

    // ── tema
    if (!th.logo) A('aviso', 'Tema', 'el juego no tiene logo');
    for (const k of ['primaryColor', 'secondaryColor']) {
        const v = th[k], fixed = readableOnDark(v);
        if (v && fixed.toLowerCase() !== String(v).toLowerCase()) P('estilo', 'Tema', `${k} ${v} es muy oscuro para letra sobre el fondo (la app ya lo aclara a ${fixed} al usarlo). Propón un color claro sacado de los logos, o ${fixed}`, {}, { herramienta: 'editar_juego', theme: { [k]: fixed } });
    }
    // Otras pruebas lleva el logo en cada ronda: no cuenta para el logo por tipo
    const used = [...byType.keys()].filter(t => t !== 'otras');
    const withLogo = used.filter(t => types[t] && types[t].logo);
    if (withLogo.length && withLogo.length < used.length) P('aviso', 'Tema', `hay logo de prueba para ${withLogo.join(', ')} pero no para ${used.filter(t => !withLogo.includes(t)).join(', ')}: pregunta si hay logo para esas pruebas`);

    // ── lo que hay que mirar con ojos
    const a_ojo = [];
    if (photos.length) a_ojo.push({ que: 'Mira las fotos con «hoja_miniaturas» (estas direcciones) y comprueba que cada una ES su respuesta y que la respuesta no se lee en la foto (rótulos, marcas, nombres).', items: photos });
    if (booms.length) a_ojo.push({ que: 'Comprueba que cada orden de Boom es cierto y no discutible: cifras muy parecidas, datos que cambian según el año o la fuente, dos cosas del mismo año, o que contradiga a otra pregunta del juego.', items: booms });
    if (numericFacts) a_ojo.push({ que: `Hay ${numericFacts} preguntas con cifras, fechas o datos: comprueba los que no vengan de una fuente del usuario y avisa de los dudosos (sin cambiarlos por tu cuenta).` });
    a_ojo.push({ que: 'Si el usuario pidió un orden de dificultad (de menos a más), repásalo ronda a ronda.' });

    const order = { importante: 0, aviso: 1, estilo: 2 };
    const byLevel = (x, y) => order[x.nivel] - order[y.nivel];
    return { proponer: proponer.sort(byLevel), avisar: avisar.sort(byLevel), a_ojo };
}

module.exports = { reviewGame, fixGame, fixText, readableOnDark, missingNumberVariants, styleIssues };
