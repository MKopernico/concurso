// «revisar_juego»: revisión del CONTENIDO de un juego para Claude (lo de estructura —preguntas
// incompletas, medios que faltan— lo hace checkGame en routes/claude.js y va dentro del resultado).
// Lo que se puede comprobar solo (repetidas, numeración, signos, opciones largas o que delatan la
// correcta, posición de la correcta, variantes en Respuesta abierta, fotos verticales o pequeñas,
// rondas descompensadas, logos y colores) sale en «revisar»; lo que necesita ojos (que cada foto
// sea su respuesta, que un orden de Boom sea cierto, cifras) sale en «a_ojo» con la lista concreta.
// Funciones puras: reciben el árbol del juego (gameTree) y un ayudante para medir imágenes.

const QV = require('../public/shared/question-validation.js');

const LONG_OPTION = 40;
const IMAGE_TYPES = new Set(['imagen', 'aclara', 'imagen_fija', 'precio']);

const norm = (s) => String(s == null ? '' : s).toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '')
    .replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
const NUMBERING = /^\s*(?:pregunta\s*)?\d{1,3}\s*[.)º°:-]\s*/i;
const dropNumbering = (s) => String(s || '').replace(NUMBERING, '');
const cut = (s, n = 70) => { s = String(s || ''); return s.length > n ? s.slice(0, n - 1) + '…' : s; };
const words = (s) => new Set(norm(dropNumbering(s)).split(' ').filter(w => w.length > 2));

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

// Textos «de pregunta» de cada tipo (para repetidas, numeración y signos)
function texts(type, c) {
    switch (type) {
        case 'abierta': return (c.subs || []).map((s, i) => ({ text: s.text, label: `subpregunta ${i + 1}` }));
        case 'ruleta': return [{ text: c.phrase, label: 'frase', noStyle: true }];
        case 'pictionary': return [{ text: c.word, label: 'palabra', noStyle: true }];
        case 'letras': case 'cifras': case 'karaoke': return [];
        case 'imagen': case 'aclara': case 'imagen_fija': case 'cancion': return c.statement ? [{ text: c.statement, label: 'enunciado', noDup: true }] : [];
        default: return c.statement ? [{ text: c.statement, label: 'enunciado' }] : [];
    }
}
// Clave para pregunta repetida que no es de texto (misma foto, misma canción)
function mediaKey(type, c) {
    if (type === 'imagen' || type === 'aclara') return c.image ? 'img:' + c.image : null;
    if (type === 'cancion') return c.audio ? 'aud:' + c.audio : (c.answer ? 'can:' + norm(c.answer) : null);
    return null;
}

// Puntuación y forma de un enunciado
function styleIssues(text) {
    const s = String(text || '');
    const out = [];
    if (/,\s*¿\p{Lu}/u.test(s)) out.push('mayúscula después de «, ¿» (va en minúscula: «…, ¿qué…»)');
    const opens = (s.match(/¿/g) || []).length, closes = (s.match(/\?/g) || []).length;
    if (opens !== closes) out.push('signos de interrogación sin pareja («¿» y «?»)');
    const exO = (s.match(/¡/g) || []).length, exC = (s.match(/!/g) || []).length;
    if (exO !== exC) out.push('signos de exclamación sin pareja («¡» y «!»)');
    if (/[:;,]\s*$/.test(s)) out.push(`acaba en «${s.trim().slice(-1)}»`);
    if (/\s{2,}/.test(s.trim())) out.push('espacios dobles');
    if (/^\s*\p{Ll}/u.test(dropNumbering(s))) out.push('empieza en minúscula');
    return out;
}

// Respuesta abierta: variantes de una cifra que un equipo escribiría y que no se darían por buenas
function missingNumberVariants(sub) {
    const ans = String(sub.answer || '');
    const m = /\d[\d.,  ]*\d|\d/.exec(ans);
    if (!m) return [];
    const tok = m[0].replace(/[  ]/g, ' ').trim();
    const cands = new Set([tok]);
    // miles con punto, coma o espacio → también sin separador y con punto
    if (/^\d{1,3}([., ]\d{3})+$/.test(tok)) { const plain = tok.replace(/[., ]/g, ''); cands.add(plain); cands.add(plain.replace(/\B(?=(\d{3})+(?!\d))/g, '.')); }
    // decimales: con coma y con punto (los dos se normalizan igual, pero por si acaso)
    const dec = /^(\d+)[.,](\d{1,2})$/.exec(tok);
    if (dec) { cands.add(`${dec[1]},${dec[2]}`); cands.add(`${dec[1]}.${dec[2]}`); }
    return [...cands].filter(c => !QV.matchesSub(c, sub));
}

/**
 * tree: gameTree(id) de routes/claude.js · h.imageDims(url) → { width, height } | null
 * Devuelve { revisar: [{ nivel, donde, que, round_id?, question_id? }], a_ojo: [...] }
 */
function reviewGame(tree, h = {}) {
    const imageDims = h.imageDims || (() => null);
    const out = [];
    const add = (nivel, donde, que, ids = {}) => out.push({ nivel, donde, que, ...ids });
    const qWhere = (r, q) => `Ronda ${r.position} «${r.name}», pregunta ${q.position}`;
    const rWhere = (r) => `Ronda ${r.position} «${r.name}»`;

    const textIndex = [];   // { key, words, where, ids }
    const mediaIndex = new Map();
    const correctTexts = new Map(); // respuesta correcta (multirespuesta) → [donde]
    const positions = [];   // índice de la correcta (multirespuesta con una sola)
    const photos = [], booms = [];
    let numericFacts = 0;

    for (const r of tree.rounds) {
        const roundPos = [], numbered = [];
        for (const q of r.questions) {
            const c = q.content || {};
            const where = qWhere(r, q);
            const ids = { round_id: r.id, question_id: q.id };

            // ── textos: estilo y repetidas
            for (const t of texts(r.type, c)) {
                const w = t.label === 'enunciado' ? where : `${where} (${t.label})`;
                if (!t.noStyle) for (const s of styleIssues(t.text)) add('estilo', w, s, ids);
                if (!t.noStyle && NUMBERING.test(t.text || '')) numbered.push({ q, mark: t.text.match(NUMBERING)[0].trim() });
                if (!t.noDup && norm(t.text)) textIndex.push({ key: norm(dropNumbering(t.text)), words: words(t.text), where: w, text: t.text, ids });
            }
            const mk = mediaKey(r.type, c);
            if (mk) { if (!mediaIndex.has(mk)) mediaIndex.set(mk, []); mediaIndex.get(mk).push({ where, ids }); }

            // ── multirespuesta
            if (r.type === 'multirespuesta') {
                const opts = c.options || [], corr = c.correct || [];
                const long = opts.map((o, i) => ({ o, i })).filter(x => x.o.length > LONG_OPTION);
                if (long.length) add('aviso', where, `opciones largas (en el iPad se leen mal; ideal < ${LONG_OPTION}): ${long.map(x => `«${cut(x.o, 50)}» (${x.o.length})`).join(', ')}`, ids);
                const seen = new Map();
                opts.forEach(o => { const k = norm(o); seen.set(k, (seen.get(k) || 0) + 1); });
                const dups = [...seen].filter(([k, n]) => k && n > 1);
                if (dups.length) add('importante', where, 'opciones repetidas: ' + dups.map(([k]) => `«${k}»`).join(', '), ids);
                if (corr.length === 1 && opts.length >= 3) {
                    const ok = opts[corr[0]] || '', others = opts.filter((_, i) => i !== corr[0]);
                    const maxOther = Math.max(...others.map(o => o.length));
                    if (ok.length >= 30 && ok.length >= maxOther * 1.6) add('aviso', where, `la correcta («${cut(ok, 50)}») es mucho más larga que las demás: se adivina sin saber`, ids);
                    const st = ' ' + norm(c.statement) + ' ', nk = norm(ok);
                    if (nk.length >= 4 && st.includes(' ' + nk + ' ') && !others.some(o => norm(o).length >= 4 && st.includes(' ' + norm(o) + ' '))) add('aviso', where, `la correcta («${cut(ok, 40)}») aparece escrita en el enunciado`, ids);
                    roundPos.push(corr[0]); positions.push(corr[0]);
                }
                corr.forEach(i => { const k = norm(opts[i]); if (k) { if (!correctTexts.has(k)) correctTexts.set(k, { text: opts[i], where: [] }); correctTexts.get(k).where.push(where); } });
                if (c.statement && !/[?¿]/.test(c.statement) && !/(…|\.\.\.)\s*$/.test(c.statement)) add('estilo', where, 'no es una pregunta (sin «¿?» ni «…» al final): comprueba que se entiende qué hay que elegir', ids);
                if (/\d/.test(dropNumbering(c.statement) + ' ' + opts.join(' '))) numericFacts++;
            }

            // ── Boom
            if (r.type === 'boom') {
                const items = c.items || [];
                if (items.length < 3) add('aviso', where, `solo ${items.length} elementos para ordenar (mejor 3-6)`, ids);
                const ks = items.map(norm);
                if (new Set(ks).size !== ks.length) add('importante', where, 'elementos repetidos', ids);
                const long = items.filter(x => x.length > LONG_OPTION);
                if (long.length) add('aviso', where, `elementos largos para arrastrar en el iPad: ${long.map(x => `«${cut(x, 50)}» (${x.length})`).join(', ')}`, ids);
                const order = Array.isArray(c.correct_order) && c.correct_order.length === items.length ? c.correct_order.map(i => items[i]) : items;
                booms.push({ donde: where, question_id: q.id, enunciado: c.statement, orden_correcto: order });
            }

            // ── Identidad
            if (r.type === 'identidad') {
                for (const side of ['left', 'right']) {
                    const ks = (c.pairs || []).map(p => norm((p[side] || {}).text) || (p[side] || {}).image || '').filter(Boolean);
                    if (new Set(ks).size !== ks.length) add('importante', where, `hay ${side === 'left' ? 'elementos fijos' : 'respuestas'} repetidos`, ids);
                }
            }

            // ── Respuesta abierta
            if (r.type === 'abierta') {
                (c.subs || []).forEach((s, i) => {
                    const w = `${where} (subpregunta ${i + 1})`;
                    const miss = missingNumberVariants(s);
                    if (miss.length) add('aviso', w, `si un equipo escribe ${miss.map(x => `«${x}»`).join(' o ')} no se daría por bueno (lo tendría que validar el coordinador): añádelo en «alts»`, ids);
                    else if (!s.alts && norm(s.answer).split(' ').length >= 3) add('estilo', w, `respuesta de varias palabras («${cut(s.answer, 40)}») sin alternativas: acepta también las formas cortas en «alts»`, ids);
                    if (/\d/.test(s.answer || '')) numericFacts++;
                });
            }
            if (r.type === 'precio') numericFacts++;

            // ── fotos
            const img = IMAGE_TYPES.has(r.type) ? c.image : null;
            if (img && /^\/uploads\/images\//.test(img)) {
                const d = imageDims(img);
                if (d && d.width && d.height) {
                    const ratio = d.width / d.height;
                    // imagen fija: también lleva carteles o logos; solo se avisa de las verticales
                    if (ratio < (r.type === 'imagen_fija' ? 1 : 1.3)) add('aviso', where, `foto ${ratio < 1 ? 'vertical' : 'casi cuadrada'} (${d.width}×${d.height}): en pantalla quedará con bandas o un encuadre raro. Si el motivo cabe, encuádrala a 16:9 con «editar_imagen» (encuadrar, con el foco donde esté); si al recortar se pierde algo importante, rellénala con bandas del color del fondo`, ids);
                    if (d.width < 800) add('aviso', where, `foto pequeña (${d.width}×${d.height}): a pantalla completa se verá borrosa`, ids);
                }
                if (r.type === 'imagen' || r.type === 'aclara' || (r.type === 'imagen_fija' && c.answer)) photos.push({ donde: where, question_id: q.id, imagen: img, respuesta: c.answer || null });
            }
            if (r.type === 'imagen' && !String(c.answer || '').trim()) add('aviso', where, 'sin respuesta: el coordinador no sabrá qué dar por bueno', ids);
        }
        // enunciados numerados: un aviso por ronda (suelen ir todos)
        if (numbered.length) add('estilo', rWhere(r), `${numbered.length === r.questions.length && numbered.length > 1 ? 'todas las preguntas empiezan' : (numbered.length > 1 ? `las preguntas ${numbered.map(x => x.q.position).join(', ')} empiezan` : `la pregunta ${numbered[0].q.position} empieza`)} por un número (${numbered.slice(0, 3).map(x => `«${x.mark}»`).join(', ')}${numbered.length > 3 ? '…' : ''}): quítalo, la app ya numera («X de Y») y al reordenar se descoloca`, { round_id: r.id, question_ids: numbered.map(x => x.q.id) });
        // correcta siempre en el mismo sitio dentro de la ronda
        if (roundPos.length >= 3 && roundPos.every(p => p === roundPos[0])) add('aviso', rWhere(r), `la correcta es siempre la ${'ABCDEF'[roundPos[0]]}: varía su posición`, { round_id: r.id });
    }

    // ── repetidas (mismo texto) y muy parecidas
    const byKey = new Map();
    textIndex.forEach(t => { if (!t.key) return; if (!byKey.has(t.key)) byKey.set(t.key, []); byKey.get(t.key).push(t); });
    for (const list of byKey.values()) if (list.length > 1) {
        add('importante', list[0].where, `pregunta repetida («${cut(dropNumbering(list[0].text))}»): también en ${list.slice(1).map(x => x.where).join(' y ')}`, list[1].ids);
    }
    for (let i = 0; i < textIndex.length; i++) for (let j = i + 1; j < textIndex.length; j++) {
        const a = textIndex[i], b = textIndex[j];
        if (a.key === b.key || a.words.size < 4 || b.words.size < 4) continue;
        let inter = 0; a.words.forEach(w => { if (b.words.has(w)) inter++; });
        if (inter / (a.words.size + b.words.size - inter) >= 0.75) add('aviso', b.where, `muy parecida a ${a.where} («${cut(dropNumbering(a.text), 60)}»)`, b.ids);
    }
    for (const list of mediaIndex.values()) if (list.length > 1) add('importante', list[1].where, `misma foto o canción que ${list[0].where}`, list[1].ids);

    // ── misma respuesta correcta muchas veces
    for (const { text, where } of correctTexts.values()) if (where.length >= 3) add('aviso', 'Juego', `«${cut(text, 40)}» es la respuesta correcta en ${where.length} preguntas (${where.join('; ')}): la sala se da cuenta`);

    // ── posición de la correcta en todo el juego
    if (positions.length >= 6) {
        const cnt = {}; positions.forEach(p => { cnt[p] = (cnt[p] || 0) + 1; });
        const [top, n] = Object.entries(cnt).sort((x, y) => y[1] - x[1])[0];
        if (n / positions.length >= 0.6) add('aviso', 'Juego', `la correcta es la ${'ABCDEF'[top]} en ${n} de ${positions.length} preguntas de opciones: repártela`);
    }

    // ── rondas
    const names = new Map();
    tree.rounds.forEach(r => { const k = norm(r.name); if (!names.has(k)) names.set(k, []); names.get(k).push(r); });
    for (const list of names.values()) if (list.length > 1) add('aviso', 'Escaleta', `rondas con el mismo nombre: ${list.map(rWhere).join(', ')}`);
    const byType = new Map();
    tree.rounds.forEach(r => { if (!byType.has(r.type)) byType.set(r.type, []); byType.get(r.type).push(r); });
    for (const [type, list] of byType) {
        if (list.length < 2) continue;
        const nq = list.map(r => r.questions.length);
        if (new Set(nq).size > 1) add('aviso', 'Escaleta', `las rondas de ${QV.LABELS[type] || type} no tienen las mismas preguntas: ${list.map(r => `«${r.name}» ${r.questions.length}`).join(', ')}`);
        for (const k of ['time', 'points', 'fastestExtra', 'penalty']) {
            const vals = list.map(r => r.config && r.config[k]);
            if (new Set(vals.map(v => JSON.stringify(v))).size > 1) add('aviso', 'Escaleta', `las rondas de ${QV.LABELS[type] || type} tienen distinto «${k}»: ${list.map((r, i) => `«${r.name}» ${vals[i] === undefined ? '—' : vals[i]}`).join(', ')}`);
        }
    }
    tree.rounds.filter(r => !r.questions.length && r.type !== 'karaoke').forEach(r => add('aviso', rWhere(r), 'no tiene preguntas: si es una prueba que se juega fuera de la app y la ronda solo sirve para que salgan sus logos, ponle una pregunta de «imagen_fija» con buzzer_enabled: false (por ejemplo con el logo de la prueba)', { round_id: r.id }));

    // ── tema
    const th = tree.theme || {};
    if (!th.logo) add('aviso', 'Tema', 'el juego no tiene logo');
    for (const k of ['primaryColor', 'secondaryColor']) {
        const v = th[k];
        if (v && readableOnDark(v).toLowerCase() !== String(v).toLowerCase()) add('estilo', 'Tema', `${k} ${v} es muy oscuro para letra sobre el fondo: la app lo aclara a ${readableOnDark(v)}. Si no es el tono que quieres, elige uno claro (por ejemplo, de los logos)`);
    }
    const types = th.types || {};
    const used = [...byType.keys()];
    const withLogo = used.filter(t => types[t] && types[t].logo);
    if (withLogo.length && withLogo.length < used.length) add('aviso', 'Tema', `hay logo de prueba para ${withLogo.join(', ')} pero no para ${used.filter(t => !withLogo.includes(t)).join(', ')}`);

    // ── lo que hay que mirar con ojos
    const a_ojo = [];
    if (photos.length) a_ojo.push({ que: 'Mira las fotos con «hoja_miniaturas» (estas direcciones) y comprueba que cada una ES su respuesta y que la respuesta no se lee en la foto (rótulos, marcas, nombres).', items: photos });
    if (booms.length) a_ojo.push({ que: 'Comprueba que cada orden de Boom es cierto y no discutible: cifras muy parecidas, datos que cambian según el año o la fuente, dos cosas del mismo año, o que contradiga a otra pregunta del juego.', items: booms });
    if (numericFacts) a_ojo.push({ que: `Hay ${numericFacts} preguntas con cifras, fechas o datos: comprueba los que no vengan de una fuente del usuario y avisa de los dudosos (sin cambiarlos por tu cuenta).` });
    a_ojo.push({ que: 'Si el usuario pidió un orden de dificultad (de menos a más), repásalo ronda a ronda.' });

    const order = { importante: 0, aviso: 1, estilo: 2 };
    out.sort((x, y) => order[x.nivel] - order[y.nivel]);
    return { revisar: out, a_ojo };
}

module.exports = { reviewGame, readableOnDark, missingNumberVariants, styleIssues };
