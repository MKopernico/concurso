// Gestión de la biblioteca de medios para la conexión con Claude (routes/claude.js): saber dónde se
// usa cada archivo, borrar (a una papelera recuperable), renombrar, detectar duplicados y unificarlos.
//
// Reglas (decididas con el usuario):
//   · Claude nunca borra de verdad: el archivo va a uploads/<tipo>/_papelera/ y allí se queda 30 días
//     (luego se vacía sola) por si hay que recuperarlo (config/papelera-medios.json lleva la cuenta).
//   · Las herramientas que cambian algo hacen primero una SIMULACIÓN y solo actúan con «confirmar: true»
//     (la guía manda enseñarle el plan al usuario y esperar su sí).
//   · Un medio que usa algún juego no se borra sin «forzar»; uno que usa un juego EN DIRECTO no se toca
//     (ni borrar, ni renombrar, ni unificar).
//   · Renombrar y unificar reescriben las referencias de todos los juegos y de la playlist, y la
//     dirección vieja redirige a la nueva (config/medios-movidos.json; ver media-reduce.js).
//   · Duplicados: idénticos (mismo contenido, sha-256) y, en imágenes, parecidas (hash perceptual): las
//     parecidas solo se proponen, con aviso de mirarlas antes.
//   · Al subir o descargar un archivo idéntico a uno que ya está, no se guarda otra copia (findIdentical).

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { imageSize } = require('image-size');
const { db } = require('../db');
const { UPLOADS_DIR } = require('../paths');
const { sanitizeName, uniqueName, gameUploadUrls, MOVES_LOG, readPlaylist, writePlaylist, reservedNames } = require('./uploads').helpers;
const MediaReduce = require('./media-reduce');

const KINDS = ['images', 'audio', 'videos'];
const KIND_LABEL = { images: 'imagen', audio: 'audio', videos: 'vídeo' };
const TRASH_LOG = path.join(UPLOADS_DIR, '..', 'config', 'papelera-medios.json');
const TRASH_DAYS = 30;
const URL_RE = /\/uploads\/[^\s"'()<>?#\\]+/g;
const MAX_BATCH = 50;

const te = (msg) => Object.assign(new Error(msg), { toolError: true });
// Tipos que acepta «tipo»: uno desconocido da error (si no, «No hay duplicados» engañaría).
const kindsOf = (a) => {
    if (a.tipo && a.tipo !== 'todos' && !KINDS.includes(a.tipo)) throw te(`«tipo» tiene que ser images, audio, videos o todos (has puesto «${a.tipo}»).`);
    return KINDS.filter(k => !a.tipo || a.tipo === 'todos' || a.tipo === k);
};
const str = (v) => (v === undefined || v === null) ? '' : String(v).trim();
const decode = (u) => { try { return decodeURIComponent(u); } catch { return u; } };
const kbOf = (n) => Math.max(1, Math.round(n / 1024));
const isObj = (v) => v && typeof v === 'object' && !Array.isArray(v);
let logHook = () => {};

// ───────────────── archivos y registros en disco ─────────────────

function trashDir(kind) { return path.join(UPLOADS_DIR, kind, '_papelera'); }

function readJson(file) {
    let txt;
    try { txt = fs.readFileSync(file, 'utf8'); } catch (e) { if (e.code === 'ENOENT') return []; throw e; }
    return JSON.parse(txt).entries || [];
}
// Si existe pero no se puede leer, se lanza: escribir encima borraría lo que se puede recuperar
function readEntries(file) {
    try { return readJson(file); } catch (e) { throw te('No se puede leer el registro de la biblioteca (' + path.basename(file) + '): inténtalo de nuevo.'); }
}
function writeEntries(file, entries) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = file + '.tmp-' + process.pid;
    fs.writeFileSync(tmp, JSON.stringify({ entries }, null, 1), 'utf8');
    try { fs.renameSync(tmp, file); } catch (e) { fs.rmSync(tmp, { force: true }); fs.writeFileSync(file, JSON.stringify({ entries }, null, 1), 'utf8'); }
    if (file === MOVES_LOG) MediaReduce.resetMovedCache();
}
const newId = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 6);

// '/uploads/<tipo>/x' (o con http://host delante) → { kind, name, url, abs }. Nunca carpetas internas.
function parseUrl(u) {
    let rel = decode(str(u)).replace(/^https?:\/\/[^/]+/i, '');
    const m = /^\/uploads\/(images|audio|videos)\/([^/\\]+)$/.exec(rel);
    if (!m || /^[._]/.test(m[2])) return null;
    return { kind: m[1], name: m[2], url: `/uploads/${m[1]}/${m[2]}`, abs: path.join(UPLOADS_DIR, m[1], m[2]) };
}
function libFile(u) {
    const p = parseUrl(u);
    if (!p) throw te(`«${str(u)}» no es una dirección de la biblioteca (/uploads/images|audio|videos/…). Usa «listar_medios».`);
    let st; try { st = fs.statSync(p.abs); } catch { st = null; }
    if (!st || !st.isFile()) throw te(`«${p.url}» no está en la biblioteca. Usa «listar_medios».`);
    return { ...p, size: st.size, mtime: st.mtimeMs };
}
function listKind(kind) {
    const dir = path.join(UPLOADS_DIR, kind);
    let names = []; try { names = fs.readdirSync(dir); } catch { return []; }
    const out = [];
    for (const name of names) {
        if (/^[._]/.test(name)) continue;
        let st; try { st = fs.statSync(path.join(dir, name)); } catch { continue; }
        if (st.isFile()) out.push({ kind, name, url: `/uploads/${kind}/${name}`, abs: path.join(dir, name), size: st.size, mtime: st.mtimeMs });
    }
    return out;
}
function moveFile(from, to) {
    fs.mkdirSync(path.dirname(to), { recursive: true });
    try { fs.renameSync(from, to); } catch (e) { fs.copyFileSync(from, to); fs.unlinkSync(from); }
}
const words = (s) => str(s).toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').split(/[^a-z0-9ñ]+/).filter(Boolean);

// ───────────────── hash del contenido (con memoria) ─────────────────

const shaCache = new Map(); // ruta → { size, mtime, sha }
async function sha256File(abs, size, mtime) {
    const c = shaCache.get(abs);
    if (c && c.size === size && c.mtime === mtime) return c.sha;
    const sha = await new Promise((resolve, reject) => {
        const h = crypto.createHash('sha256');
        fs.createReadStream(abs).on('data', d => h.update(d)).on('end', () => resolve(h.digest('hex'))).on('error', reject);
    });
    shaCache.set(abs, { size, mtime, sha });
    return sha;
}

// ¿Hay ya en la biblioteca un archivo idéntico? probes = [{ size, sha }] (el contenido tal cual llega y,
// si se reduce, el reducido). Solo se leen los archivos de ese mismo tamaño.
async function findIdentical(kind, probes) {
    const sizes = new Set(probes.map(p => p.size));
    for (const f of listKind(kind)) {
        if (!sizes.has(f.size)) continue;
        let sha; try { sha = await sha256File(f.abs, f.size, f.mtime); } catch { continue; }
        if (probes.some(p => p.size === f.size && p.sha === sha)) return f;
    }
    return null;
}

// ───────────────── dónde se usa cada medio ─────────────────

// Direcciones /uploads/… dentro de un texto o JSON, con la ruta del campo ('' si es texto suelto)
function urlsIn(blob, prefix) {
    const out = [];
    if (blob == null || blob === '') return out;
    const s = String(blob);
    let json;
    try { json = JSON.parse(s); } catch { json = undefined; }
    const walk = (v, p) => {
        if (typeof v === 'string') { for (const m of v.match(URL_RE) || []) out.push({ url: decode(m), campo: p || prefix }); }
        else if (Array.isArray(v)) v.forEach((x, i) => walk(x, p + '[' + i + ']'));
        else if (isObj(v)) Object.keys(v).forEach(k => walk(v[k], p ? p + '.' + k : k));
    };
    if (json !== undefined && typeof json === 'object' && json !== null) walk(json, prefix);
    else for (const m of s.match(URL_RE) || []) out.push({ url: decode(m), campo: prefix });
    return out;
}

// Map(urlDecodificada → [{ juego_id, juego, estado, en_directo, donde }]) de todo lo que usan los juegos
let isLiveFn = () => false;
function usageMap() {
    const map = new Map();
    const add = (url, g, donde) => {
        if (!map.has(url)) map.set(url, []);
        map.get(url).push({ juego_id: g.id, juego: g.name, estado: g.status, donde });
    };
    const rounds = db.prepare('SELECT id, game_id, name, config FROM rounds ORDER BY game_id, sort_order').all();
    const questions = db.prepare('SELECT q.id, q.round_id, q.content, q.media_url, q.config FROM questions q JOIN rounds r ON r.id = q.round_id ORDER BY q.round_id, q.sort_order').all();
    const qByRound = new Map();
    for (const q of questions) { if (!qByRound.has(q.round_id)) qByRound.set(q.round_id, []); qByRound.get(q.round_id).push(q); }
    const rByGame = new Map();
    for (const r of rounds) { if (!rByGame.has(r.game_id)) rByGame.set(r.game_id, []); rByGame.get(r.game_id).push(r); }
    for (const g of db.prepare('SELECT id, name, status, theme FROM games').all()) {
        for (const u of urlsIn(g.theme, 'tema')) add(u.url, g, u.campo.startsWith('tema') ? u.campo : 'tema.' + u.campo);
        (rByGame.get(g.id) || []).forEach((r, ri) => {
            const rl = `ronda ${ri + 1} «${r.name}»`;
            for (const u of urlsIn(r.config, 'config')) add(u.url, g, `${rl} · ${u.campo}`);
            (qByRound.get(r.id) || []).forEach((q, qi) => {
                const ql = `${rl} · pregunta ${qi + 1}`;
                for (const u of urlsIn(q.content, 'texto')) add(u.url, g, `${ql} · ${u.campo}`);
                for (const u of urlsIn(q.media_url, 'media_url')) add(u.url, g, `${ql} · ${u.campo}`);
                for (const u of urlsIn(q.config, 'config')) add(u.url, g, `${ql} · ${u.campo}`);
            });
        });
    }
    for (const g of map.values()) g.forEach(u => { u.en_directo = !!isLiveFn(u.juego_id); });
    return map;
}
function playlistHas(url) { try { return readPlaylist().some(x => decode(String(x)) === url); } catch { return false; } }

// Resumen por juego, apto para enseñar
function summarize(uses) {
    const byGame = new Map();
    for (const u of uses || []) {
        if (!byGame.has(u.juego_id)) byGame.set(u.juego_id, { juego_id: u.juego_id, juego: u.juego, estado: u.estado, en_directo: u.en_directo || undefined, donde: [] });
        const g = byGame.get(u.juego_id);
        if (g.donde.length < 12) g.donde.push(u.donde); else if (g.donde.length === 12) g.donde.push('…');
    }
    return [...byGame.values()];
}
const liveGames = (uses) => [...new Set((uses || []).filter(u => u.en_directo).map(u => u.juego))];

// ───────────────── papelera ─────────────────

function purgeTrash() {
    let entries;
    try { entries = readJson(TRASH_LOG); } catch (e) { return 0; }
    const limit = Date.now() - TRASH_DAYS * 24 * 3600e3;
    const old = entries.filter(e => e.at < limit);
    if (!old.length) return 0;
    for (const e of old) { try { fs.rmSync(path.join(trashDir(e.kind), path.basename(e.trash)), { force: true }); } catch {} }
    try { writeEntries(TRASH_LOG, entries.filter(e => e.at >= limit)); } catch { return 0; }
    logHook({ key: '', tool: 'papelera', ok: true, summary: `Vaciada la papelera de medios: ${old.length} archivo${old.length > 1 ? 's' : ''} de más de ${TRASH_DAYS} días (${old.slice(0, 5).map(e => path.basename(e.url)).join(', ')}${old.length > 5 ? '…' : ''})` });
    return old.length;
}

// Manda un archivo a la papelera y lo apunta (el registro va antes de mover: si algo falla, se localiza)
function toTrash(f, extra) {
    const entries = readEntries(TRASH_LOG);
    const { name: stem, ext } = path.parse(f.name);
    const trash = uniqueName(trashDir(f.kind), stem, ext);
    const entry = { id: newId(), at: Date.now(), kind: f.kind, url: f.url, trash, size: f.size, ...extra };
    writeEntries(TRASH_LOG, entries.concat(entry));
    moveFile(f.abs, path.join(trashDir(f.kind), trash));
    return entry;
}

// ───────────────── redirecciones (renombrar / unificar) ─────────────────

function addMoves(pairs) { // [{ from, to }]
    // (una redirección desde un nombre que vuelve a existir no pinta nada: se quita)
    const entries = readEntries(MOVES_LOG).filter(e => !pairs.some(p => p.from === e.from || p.to === e.from));
    writeEntries(MOVES_LOG, entries.concat(pairs.map(p => ({ id: newId(), at: Date.now(), from: p.from, to: p.to }))));
}
// Cambia en la playlist por defecto (sin duplicados). Devuelve cuántas posiciones tocó.
function rewritePlaylist(map) {
    let list; try { list = readPlaylist(); } catch { return 0; }
    let n = 0;
    const out = [];
    for (const x of list) {
        const d = decode(String(x));
        const t = map.has(d) ? encodeURI(map.get(d)) : x;
        if (t !== x) n++;
        if (!out.includes(t)) out.push(t);
    }
    if (n) writePlaylist(out);
    return n;
}

// ───────────────── duplicados ─────────────────

function goodName(name) {
    const stem = path.parse(name).name;
    if (/^\d{5,}/.test(stem) || /^[0-9a-f]{16,}/i.test(stem) || /-\d+$/.test(stem)) return false;
    return /[a-z]{3,}/i.test(stem);
}
// Cuál conservar: el de más píxeles (en idénticos da igual), luego el de nombre descriptivo (así la
// biblioteca gana nombres buenos, y cambiar las referencias cuesta lo mismo), luego el que más usan los
// juegos y, al final, el más antiguo.
function pickKeeper(copies) {
    const score = (c) => [(c.width || 0) * (c.height || 0), goodName(c.name) ? 1 : 0, c.usos.length, -c.mtime];
    const sorted = copies.slice().sort((a, b) => { const x = score(a), y = score(b); for (let i = 0; i < x.length; i++) if (x[i] !== y[i]) return y[i] - x[i]; return 0; });
    const k = sorted[0];
    const why = [];
    if (copies.some(c => c !== k && (c.width || 0) * (c.height || 0) < (k.width || 0) * (k.height || 0))) why.push('más píxeles');
    if (goodName(k.name) && copies.some(c => !goodName(c.name))) why.push('nombre descriptivo');
    if (k.usos.length) why.push(`lo usa${k.usos.length > 1 ? 'n' : ''} ${summarize(k.usos).length} juego${summarize(k.usos).length > 1 ? 's' : ''}`);
    return { keeper: k, motivo: why.length ? why.join(', ') : 'es el más antiguo' };
}

async function exactGroups(kinds, filter) {
    const out = [];
    for (const kind of kinds) {
        const bySize = new Map();
        for (const f of listKind(kind)) {
            if (!f.size || !filter(f)) continue;
            if (!bySize.has(f.size)) bySize.set(f.size, []);
            bySize.get(f.size).push(f);
        }
        for (const list of bySize.values()) {
            if (list.length < 2) continue;
            const bySha = new Map();
            for (const f of list) {
                let sha; try { sha = await sha256File(f.abs, f.size, f.mtime); } catch { continue; }
                if (!bySha.has(sha)) bySha.set(sha, []);
                bySha.get(sha).push(f);
            }
            for (const g of bySha.values()) if (g.length > 1) out.push(g);
        }
    }
    return out;
}

// Hash perceptual de 64 bits (jimp) para imágenes parecidas. Se guarda por archivo; si no cabe en el
// tiempo, quedan pendientes y se sigue en la llamada siguiente (jimp es JS puro: no se bloquea el servidor).
const phCache = new Map(); // ruta → { size, mtime, hash, w, h } (hash null = lisa o ilegible)
let jimpGetter = async () => { throw te('El tratamiento de imágenes no está disponible en este servidor.'); };
async function phash(J, f) {
    const c = phCache.get(f.abs);
    if (c && c.size === f.size && c.mtime === f.mtime) return c;
    let rec = { size: f.size, mtime: f.mtime, hash: null, w: 0, h: 0 };
    try {
        const img = await J.read(fs.readFileSync(f.abs));
        rec.w = img.bitmap.width; rec.h = img.bitmap.height;
        const small = img.clone().resize({ w: 16, h: 16 });
        const d = small.bitmap.data; let sum = 0, sq = 0;
        for (let i = 0; i < d.length; i += 4) { const l = 0.3 * d[i] + 0.59 * d[i + 1] + 0.11 * d[i + 2]; sum += l; sq += l * l; }
        const n = d.length / 4, sd = Math.sqrt(Math.max(0, sq / n - (sum / n) ** 2));
        if (sd >= 6) rec.hash = img.hash(2); // las imágenes casi lisas (logos de un solo color) parecerían todas la misma
    } catch { /* ilegible: se salta */ }
    phCache.set(f.abs, rec);
    return rec;
}
const hamming = (a, b) => { let n = 0; for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) n++; return n; };

async function similarGroups(exact, usage, budgetMs) {
    const J = await jimpGetter();
    const inExact = new Set(exact.flat().map(f => f.abs));
    const reps = new Map(); // un representante por grupo de idénticos (el resto ya está en «idénticos»)
    const cand = [];
    for (const f of listKind('images')) {
        if (/\.(svg|gif)$/i.test(f.name)) continue;
        if (inExact.has(f.abs)) {
            const g = exact.find(gr => gr.some(x => x.abs === f.abs));
            if (reps.has(g)) continue;
            reps.set(g, f);
        }
        cand.push(f);
    }
    const t0 = Date.now();
    let pending = 0;
    const items = [];
    for (const f of cand) {
        const cached = phCache.get(f.abs);
        if (!(cached && cached.size === f.size && cached.mtime === f.mtime) && Date.now() - t0 > budgetMs) { pending++; continue; }
        const r = await phash(J, f);
        await new Promise(res => setImmediate(res)); // deja respirar al servidor entre foto y foto
        if (r.hash) items.push({ f, r });
    }
    // Agrupar (unión de parejas con hash casi igual y misma proporción)
    const parent = items.map((_, i) => i);
    const find = (i) => parent[i] === i ? i : (parent[i] = find(parent[i]));
    const dist = new Map();
    for (let i = 0; i < items.length; i++) for (let j = i + 1; j < items.length; j++) {
        const a = items[i].r, b = items[j].r;
        const ra = a.w / a.h, rb = b.w / b.h;
        if (Math.abs(ra - rb) / Math.max(ra, rb) > 0.05) continue;
        const d = hamming(a.hash, b.hash);
        if (d <= 5) { parent[find(i)] = find(j); dist.set(i + ':' + j, d); }
    }
    const groups = new Map();
    items.forEach((it, i) => { const r = find(i); if (!groups.has(r)) groups.set(r, []); groups.get(r).push(i); });
    const out = [];
    for (const idx of groups.values()) {
        if (idx.length < 2) continue;
        let max = 0;
        for (const i of idx) for (const j of idx) if (i < j && dist.has(i + ':' + j)) max = Math.max(max, dist.get(i + ':' + j));
        out.push({ files: idx.map(i => ({ ...items[i].f, width: items[i].r.w, height: items[i].r.h })), distancia_max: max });
    }
    return { groups: out, pending };
}

// ───────────────── herramientas para Claude ─────────────────

const copyInfo = (c, usage) => {
    const usos = usage.get(c.url) || [];
    return { url: c.url, size_kb: kbOf(c.size), ...(c.width ? { width: c.width, height: c.height } : {}), usado_en: summarize(usos).map(g => g.juego), playlist: playlistHas(c.url) || undefined };
};
const withUses = (files, usage) => files.map(f => ({ ...f, usos: usage.get(f.url) || [] }));

const TOOLS = [
    {
        name: 'uso_medios', title: 'Dónde se usa cada medio', readOnly: true,
        description: 'Dice DÓNDE se usa un medio de la biblioteca: juego, ronda, pregunta y campo (tema, fondo, logo, imagen de la pregunta, sintonía…), y si está en la playlist por defecto o en un juego en directo. Úsala SIEMPRE antes de borrar, renombrar o unificar. Con «urls» mira esos archivos; con «sin_uso: true» lista los de la biblioteca que ningún juego ni la playlist usan (candidatos a limpiar: «sin uso» no es «basura», puede ser de un juego aún sin montar: pregunta); con «rotas: true» lista las direcciones que usan los juegos y ya no existen.',
        inputSchema: { type: 'object', properties: { urls: { type: 'array', items: { type: 'string' }, description: 'Direcciones /uploads/… (máx. 30)' }, sin_uso: { type: 'boolean', description: 'Listar los que nadie usa' }, rotas: { type: 'boolean', description: 'Listar referencias a archivos que ya no existen' }, tipo: { type: 'string', enum: ['images', 'audio', 'videos', 'todos'], description: 'Con sin_uso: por defecto todos' }, buscar: { type: 'string', description: 'Con sin_uso: palabras del nombre' }, limite: { type: 'integer', description: 'Con sin_uso: máximo (por defecto 100)' } } },
        run: async (a) => {
            purgeTrash();
            const usage = usageMap();
            if (Array.isArray(a.urls) && a.urls.length) {
                const items = a.urls.slice(0, 30).map(u => {
                    const p = parseUrl(u);
                    if (!p) return { url: str(u), error: 'No es una dirección de la biblioteca.' };
                    let st; try { st = fs.statSync(p.abs); } catch { st = null; }
                    const uses = usage.get(p.url) || [];
                    return { url: p.url, kind: p.kind, existe: !!(st && st.isFile()), ...(st && st.isFile() ? { size_kb: kbOf(st.size) } : {}), usado_en: summarize(uses), en_playlist: playlistHas(p.url), en_directo: liveGames(uses), sin_uso: !uses.length && !playlistHas(p.url) };
                });
                return { medios: items };
            }
            if (a.rotas) {
                const rotas = [];
                for (const [url, uses] of usage) {
                    const p = parseUrl(url);
                    if (!p) continue;
                    if (!fs.existsSync(p.abs)) rotas.push({ url, usado_en: summarize(uses) });
                }
                return { total: rotas.length, rotas: rotas.slice(0, 100), nota: rotas.length ? 'Un juego que cita un archivo que no existe se ve (o suena) mal. Arréglalo con «editar_pregunta»/«editar_ronda»/«editar_juego», o recupera el archivo con «ver_papelera».' : 'Ningún juego cita archivos que falten.' };
            }
            if (a.sin_uso) {
                const kinds = kindsOf(a);
                const w = words(a.buscar);
                const max = Math.max(1, Math.min(500, Math.round(Number(a.limite) || 100)));
                let items = [];
                for (const k of kinds) for (const f of listKind(k)) {
                    if (!w.every(x => f.name.toLowerCase().includes(x))) continue;
                    if ((usage.get(f.url) || []).length || playlistHas(f.url)) continue;
                    items.push(f);
                }
                items.sort((x, y) => y.mtime - x.mtime);
                const total = items.length, totalKb = kbOf(items.reduce((s, f) => s + f.size, 0));
                return { total, ocupan_kb: total ? totalKb : 0, mostrados: Math.min(max, total), sin_uso: items.slice(0, max).map(f => ({ url: f.url, kind: f.kind, size_kb: kbOf(f.size), modificado: new Date(f.mtime).toISOString().slice(0, 10) })), nota: 'Que ningún juego los use ahora no quiere decir que sobren. Enséñale la lista al usuario y borra solo lo que él diga, con «borrar_medios».' };
            }
            throw te('Dime qué mirar: «urls» (archivos concretos), «sin_uso: true» o «rotas: true».');
        },
    },
    {
        name: 'duplicados_medios', title: 'Buscar medios duplicados', readOnly: true,
        description: 'Busca duplicados en la biblioteca. «identicos»: mismo contenido byte a byte (audios, vídeos e imágenes), seguros de unificar. Con «parecidas: true», además, imágenes que parecen la misma foto en otro tamaño o recomprimida (hash perceptual; pueden ser fotos distintas del mismo sitio: míralas con «hoja_miniaturas» antes de proponerlas). Cada grupo trae el que conviene CONSERVAR (más píxeles, nombre descriptivo, más usado, más antiguo) y los que sobran. Para limpiar, usa «unificar_duplicados» con ese plan (pide antes el sí del usuario).',
        inputSchema: { type: 'object', properties: { tipo: { type: 'string', enum: ['images', 'audio', 'videos', 'todos'], description: 'Por defecto todos' }, buscar: { type: 'string', description: 'Solo archivos con estas palabras en el nombre' }, parecidas: { type: 'boolean', description: 'Buscar también imágenes parecidas (más lento; si no cabe en una llamada, repite la llamada hasta que «pendientes» sea 0)' } } },
        run: async (a) => {
            const kinds = kindsOf(a);
            const w = words(a.buscar);
            const filter = (f) => w.every(x => f.name.toLowerCase().includes(x));
            const usage = usageMap();
            const exact = await exactGroups(kinds, filter);
            const identicos = exact.map(g => {
                const copies = withUses(g, usage);
                const { keeper, motivo } = pickKeeper(copies);
                const sobran = copies.filter(c => c !== keeper);
                return { tipo: KIND_LABEL[keeper.kind], conservar: keeper.url, motivo, sobran: sobran.map(c => c.url), copias: copies.map(c => copyInfo(c, usage)), ahorro_kb: kbOf(sobran.reduce((s, c) => s + c.size, 0)) };
            });
            const out = { identicos, ahorro_total_kb: identicos.reduce((s, g) => s + g.ahorro_kb, 0) };
            if (a.parecidas && kinds.includes('images')) {
                const { groups, pending } = await similarGroups(exact.filter(g => g[0].kind === 'images'), usage, 12000);
                out.parecidas = groups.filter(g => g.files.some(f => filter(f))).map(g => {
                    const copies = withUses(g.files, usage);
                    const { keeper, motivo } = pickKeeper(copies);
                    return { conservar: keeper.url, motivo, sobran: copies.filter(c => c !== keeper).map(c => c.url), copias: copies.map(c => copyInfo(c, usage)), distancia: g.distancia_max, aviso: 'Parecidas, no idénticas: míralas (hoja_miniaturas) y pregúntale al usuario antes de unificar; hace falta «aunque_distintos: true».' };
                });
                out.pendientes = pending;
                if (pending) out.nota = `Faltan ${pending} imágenes por analizar: vuelve a llamar con «parecidas: true» para seguir.`;
            }
            if (!identicos.length && !(out.parecidas && out.parecidas.length)) out.nota = 'No hay duplicados.' + (a.parecidas ? '' : ' (Con «parecidas: true» busco también fotos parecidas.)');
            return out;
        },
    },
    {
        name: 'renombrar_medio', title: 'Renombrar un medio', destructive: false,
        description: 'Cambia el nombre de un archivo de la biblioteca (misma extensión) y reescribe su dirección en TODOS los juegos (tema, rondas, preguntas) y en la playlist por defecto; la dirección vieja sigue funcionando (redirige a la nueva). Sirve para poner nombres descriptivos («torre-eiffel», no «1781092…»). No toca archivos usados por un juego en directo. Sin «confirmar: true» solo enseña qué haría (simulación); luego hazlo con confirmar.',
        inputSchema: { type: 'object', properties: { url: { type: 'string', description: 'Dirección /uploads/… actual' }, nombre: { type: 'string', description: 'Nombre nuevo, sin extensión (se pasa a minúsculas, sin tildes y con guiones)' }, confirmar: { type: 'boolean', description: 'true = hazlo; si no, solo simulación' } }, required: ['url', 'nombre'] },
        run: async (a, ctx) => {
            const f = libFile(a.url);
            const { base } = sanitizeName(str(a.nombre).replace(/\.[a-z0-9]{2,4}$/i, ''));
            if (!str(a.nombre) || base === 'archivo' && !/archivo/i.test(str(a.nombre))) throw te('Dime el nombre nuevo (letras y números).');
            const ext = path.extname(f.name).toLowerCase();
            const newName = base + ext;
            if (newName === f.name) throw te(`Ya se llama «${f.name}».`);
            const newUrl = `/uploads/${f.kind}/${newName}`;
            // ¿Ocupado? Un nombre reservado por una redirección que apunta a este mismo archivo (volver al nombre de antes) vale
            const moves = readEntries(MOVES_LOG);
            const chainTo = (u) => { let t = u; for (let i = 0; i < 6; i++) { const m = moves.find(e => e.from === t); if (!m) break; t = m.to; } return t; };
            if (fs.existsSync(path.join(UPLOADS_DIR, f.kind, newName))) throw te(`Ya existe «${newName}» en la biblioteca: elige otro nombre.`);
            if (reservedNames(f.kind).has(newName) && chainTo(newUrl) !== f.url) throw te(`El nombre «${newName}» está reservado (antes fue de otro archivo y su dirección redirige): elige otro nombre.`);
            const usage = usageMap();
            const uses = usage.get(f.url) || [];
            const live = liveGames(uses);
            if (live.length) throw te(`«${f.url}» lo usa ${live.map(g => '«' + g + '»').join(', ')}, que está en directo ahora: no lo toco. Pide que cierren la partida.`);
            const plan = { url_actual: f.url, url_nueva: newUrl, juegos_que_se_actualizan: summarize(uses).map(g => g.juego), playlist: playlistHas(f.url) };
            if (!a.confirmar) return { simulacion: true, ...plan, siguiente: 'Si el usuario está de acuerdo, repite la llamada con «confirmar: true». La dirección vieja seguirá funcionando (redirige).' };
            addMoves([{ from: f.url, to: newUrl }]);
            fs.renameSync(f.abs, path.join(UPLOADS_DIR, f.kind, newName));
            const juegos = MediaReduce.rewriteRefs(f.url, newUrl);
            const pl = rewritePlaylist(new Map([[f.url, newUrl]]));
            ctx.mutated = true;
            ctx.log = { summary: `Renombrado ${f.url} → ${newUrl} (${juegos} juego${juegos === 1 ? '' : 's'} actualizado${juegos === 1 ? '' : 's'}${pl ? ', playlist' : ''})` };
            return { ok: true, ...plan, juegos_actualizados: juegos, nota: 'La dirección vieja redirige a la nueva (partidas en marcha, Excel antiguos). Para volver atrás, renombra otra vez al nombre de antes.' };
        },
    },
    {
        name: 'unificar_duplicados', title: 'Unificar duplicados', destructive: true,
        description: 'Deja UN archivo de la biblioteca en lugar de varios: cambia en todos los juegos y en la playlist la dirección de los sobrantes por la del que se conserva, y manda los sobrantes a la papelera (30 días; «recuperar_medio» los devuelve). La dirección de los sobrantes sigue funcionando (redirige). Exige que sean idénticos (mismo contenido); con «aunque_distintos: true» también unifica parecidas, pero solo si el usuario lo ha visto y lo ha dicho. No toca archivos usados por un juego en directo. Sin «confirmar: true» solo enseña el plan (simulación): enséñaselo al usuario y espera su sí.',
        inputSchema: { type: 'object', properties: { conservar: { type: 'string', description: 'Dirección del archivo que se queda' }, sobran: { type: 'array', items: { type: 'string' }, description: 'Direcciones de los que se quitan (máx. 50)' }, aunque_distintos: { type: 'boolean', description: 'Permite unificar archivos que no son idénticos (parecidas). Solo con el sí del usuario.' }, confirmar: { type: 'boolean', description: 'true = hazlo; si no, solo simulación' } }, required: ['conservar', 'sobran'] },
        run: async (a, ctx) => {
            const keep = libFile(a.conservar);
            if (!Array.isArray(a.sobran) || !a.sobran.length) throw te('«sobran» es la lista de direcciones que se quitan.');
            if (a.sobran.length > MAX_BATCH) throw te(`Máximo ${MAX_BATCH} por llamada.`);
            const drop = [];
            for (const u of a.sobran) {
                const f = libFile(u);
                if (f.url === keep.url) throw te(`«${f.url}» no puede ser a la vez el que se conserva y uno que sobra.`);
                if (f.kind !== keep.kind) throw te(`«${f.url}» es ${KIND_LABEL[f.kind]} y «${keep.url}» es ${KIND_LABEL[keep.kind]}: solo se unifican archivos del mismo tipo.`);
                if (!drop.some(d => d.url === f.url)) drop.push(f);
            }
            if (!a.aunque_distintos) {
                const sk = await sha256File(keep.abs, keep.size, keep.mtime);
                for (const f of drop) {
                    if (f.size !== keep.size || await sha256File(f.abs, f.size, f.mtime) !== sk) throw te(`«${f.url}» no es idéntico a «${keep.url}» (otro contenido). Si son parecidas y el usuario lo ha visto y lo quiere, repite con «aunque_distintos: true».`);
                }
            }
            const usage = usageMap();
            for (const f of drop) {
                const live = liveGames(usage.get(f.url));
                if (live.length) throw te(`«${f.url}» lo usa ${live.map(g => '«' + g + '»').join(', ')}, que está en directo ahora: no lo toco. Pide que cierren la partida.`);
            }
            const plan = {
                conservar: keep.url,
                se_quitan: drop.map(f => ({ url: f.url, size_kb: kbOf(f.size), usado_en: summarize(usage.get(f.url)).map(g => g.juego), playlist: playlistHas(f.url) || undefined })),
                ahorro_kb: kbOf(drop.reduce((s, f) => s + f.size, 0)),
            };
            if (!a.confirmar) return { simulacion: true, ...plan, siguiente: 'Enséñale este plan al usuario. Con su sí explícito, repite la llamada con «confirmar: true».' };
            const map = new Map(drop.map(f => [f.url, keep.url]));
            addMoves(drop.map(f => ({ from: f.url, to: keep.url })));
            const juegos = MediaReduce.rewriteRefs(map);
            const pl = rewritePlaylist(map);
            for (const f of drop) toTrash(f, { motivo: 'duplicado', reemplazado_por: keep.url, juegos: summarize(usage.get(f.url)).map(g => g.juego), playlist: playlistHas(f.url) || undefined });
            ctx.mutated = true;
            ctx.log = { summary: `Unificados ${drop.length} duplicado${drop.length > 1 ? 's' : ''} en ${keep.url}: ${drop.map(f => f.name).slice(0, 5).join(', ')}${drop.length > 5 ? '…' : ''} → papelera (${juegos} juego${juegos === 1 ? '' : 's'} actualizado${juegos === 1 ? '' : 's'}${pl ? ', playlist' : ''}${a.aunque_distintos ? ', aunque no idénticos' : ''})` };
            return { ok: true, ...plan, juegos_actualizados: juegos, nota: 'Los sobrantes están en la papelera 30 días («ver_papelera», «recuperar_medio»); sus direcciones redirigen al que se conserva.' };
        },
    },
    {
        name: 'borrar_medios', title: 'Borrar medios (a la papelera)', destructive: true,
        description: 'Quita archivos de la biblioteca. NO es definitivo: van a una papelera 30 días y «recuperar_medio» los devuelve. Un medio que usa algún juego NO se borra salvo «forzar: true» (y entonces el juego queda con la referencia rota); uno que usa un juego en directo no se toca nunca. Sin «confirmar: true» solo enseña qué pasaría (simulación): enséñale la lista al usuario y borra solo con su sí explícito. Para duplicados usa «unificar_duplicados» (cambia las referencias antes de quitar el sobrante).',
        inputSchema: { type: 'object', properties: { urls: { type: 'array', items: { type: 'string' }, description: 'Direcciones /uploads/… (máx. 50)' }, forzar: { type: 'boolean', description: 'Borrar aunque lo use algún juego (solo si el usuario lo ha pedido expresamente)' }, confirmar: { type: 'boolean', description: 'true = hazlo; si no, solo simulación' } }, required: ['urls'] },
        run: async (a, ctx) => {
            if (!Array.isArray(a.urls) || !a.urls.length) throw te('«urls» es la lista de direcciones a borrar.');
            if (a.urls.length > MAX_BATCH) throw te(`Máximo ${MAX_BATCH} por llamada.`);
            const usage = usageMap();
            const seen = new Set(), ok = [], blocked = [];
            for (const u of a.urls) {
                const p = parseUrl(u);
                if (!p) { blocked.push({ url: str(u), motivo: 'No es una dirección de la biblioteca.' }); continue; }
                if (seen.has(p.url)) continue;
                seen.add(p.url);
                let st; try { st = fs.statSync(p.abs); } catch { st = null; }
                if (!st || !st.isFile()) { blocked.push({ url: p.url, motivo: 'No está en la biblioteca.' }); continue; }
                const uses = usage.get(p.url) || [];
                const live = liveGames(uses);
                const inPl = playlistHas(p.url);
                if (live.length) { blocked.push({ url: p.url, motivo: `Lo usa ${live.map(g => '«' + g + '»').join(', ')}, en directo ahora: no se toca.`, usado_en: summarize(uses) }); continue; }
                if ((uses.length || inPl) && !a.forzar) { blocked.push({ url: p.url, motivo: 'En uso: ' + (uses.length ? summarize(uses).map(g => '«' + g.juego + '»').join(', ') : '') + (inPl ? (uses.length ? ' y ' : '') + 'la playlist de música por defecto' : '') + '. No se borra sin «forzar» (y solo si el usuario lo pide expresamente).', usado_en: summarize(uses), en_playlist: inPl || undefined }); continue; }
                ok.push({ ...p, size: st.size, mtime: st.mtimeMs, uses, inPl });
            }
            const plan = {
                se_borran: ok.map(f => ({ url: f.url, size_kb: kbOf(f.size), ...(f.uses.length || f.inPl ? { aviso: 'EN USO: quedará con la referencia rota (los juegos: ' + summarize(f.uses).map(g => g.juego).join(', ') + (f.inPl ? '; playlist' : '') + ')' } : {}) })),
                no_se_borran: blocked,
                liberan_kb: kbOf(ok.reduce((s, f) => s + f.size, 0)),
            };
            if (!a.confirmar) return { simulacion: true, ...plan, siguiente: ok.length ? 'Enséñale esta lista al usuario. Con su sí explícito, repite la llamada con «confirmar: true». Quedan en la papelera 30 días.' : 'No hay nada que borrar.' };
            if (!ok.length) throw te('No se borra nada: ' + (blocked.map(b => b.url + ' (' + b.motivo + ')').join('; ') || 'lista vacía'));
            const gone = [];
            for (const f of ok) {
                if (f.inPl) { try { writePlaylist(readPlaylist().filter(x => decode(String(x)) !== f.url)); } catch {} }
                toTrash(f, { motivo: 'borrado', juegos: summarize(f.uses).map(g => g.juego), playlist: f.inPl || undefined });
                gone.push(f);
            }
            ctx.mutated = true;
            const forced = gone.filter(f => f.uses.length || f.inPl);
            ctx.log = { summary: `Borrados a la papelera ${gone.length}: ${gone.map(f => f.name).slice(0, 6).join(', ')}${gone.length > 6 ? '…' : ''}${forced.length ? ` · FORZADO en uso: ${forced.map(f => f.name + ' (' + (summarize(f.uses).map(g => g.juego).join(', ') || 'playlist') + ')').slice(0, 4).join('; ')}` : ''}` };
            return { ok: true, borrados: gone.length, ...plan, nota: 'Están en la papelera 30 días: «ver_papelera» y «recuperar_medio».' + (forced.length ? ' Los juegos que los usaban tienen ahora referencias rotas: avisa al usuario o recupéralos.' : '') };
        },
    },
    {
        name: 'ver_papelera', title: 'Ver la papelera de medios', readOnly: true,
        description: 'Lista lo que Claude ha mandado a la papelera de la biblioteca (borrado o duplicado sobrante), con la fecha y cuándo se vacía solo (a los 30 días), y si se puede recuperar tal cual. «recuperar_medio» lo devuelve.',
        inputSchema: { type: 'object', properties: { buscar: { type: 'string', description: 'Palabras del nombre' } } },
        run: async (a) => {
            purgeTrash();
            const w = words(a.buscar);
            const entries = readEntries(TRASH_LOG).filter(e => w.every(x => path.basename(e.url).toLowerCase().includes(x))).sort((x, y) => y.at - x.at);
            return {
                total: entries.length,
                papelera: entries.map(e => ({
                    id: e.id, url: e.url, kind: e.kind, size_kb: kbOf(e.size || 0), motivo: e.motivo, ...(e.reemplazado_por ? { reemplazado_por: e.reemplazado_por } : {}),
                    borrado: new Date(e.at).toISOString().slice(0, 10), se_vacia: new Date(e.at + TRASH_DAYS * 24 * 3600e3).toISOString().slice(0, 10),
                    usado_en: e.juegos && e.juegos.length ? e.juegos : undefined,
                    se_recupera_en: fs.existsSync(path.join(UPLOADS_DIR, e.kind, path.basename(e.url))) ? 'otro nombre (la dirección original está ocupada)' : e.url,
                })),
            };
        },
    },
    {
        name: 'recuperar_medio', title: 'Recuperar un medio de la papelera', destructive: false,
        description: 'Devuelve a la biblioteca un archivo de la papelera, en su dirección de antes si sigue libre (si no, con otro nombre y te lo digo). Si era un duplicado unificado, los juegos siguen apuntando al que se conservó (cambia ahí lo que haga falta con «editar_pregunta», etc.). Pasa el «id» de «ver_papelera».',
        inputSchema: { type: 'object', properties: { id: { type: 'string', description: 'id de «ver_papelera»' }, ids: { type: 'array', items: { type: 'string' }, description: 'Varios ids' } } },
        run: async (a, ctx) => {
            purgeTrash();
            const ids = [...(Array.isArray(a.ids) ? a.ids : []), ...(a.id ? [a.id] : [])].map(str).filter(Boolean);
            if (!ids.length) throw te('Dime el «id» (o «ids») de «ver_papelera».');
            let entries = readEntries(TRASH_LOG);
            const done = [], failed = [];
            for (const id of ids) {
                const e = entries.find(x => x.id === id);
                if (!e) { failed.push({ id, error: 'No está en la papelera (¿ya se vació o se recuperó?).' }); continue; }
                const src = path.join(trashDir(e.kind), path.basename(e.trash));
                if (!fs.existsSync(src)) { failed.push({ id, error: 'El archivo ya no está en la papelera.' }); entries = entries.filter(x => x.id !== id); writeEntries(TRASH_LOG, entries); continue; }
                const orig = path.basename(e.url);
                const dir = path.join(UPLOADS_DIR, e.kind);
                // Si había una redirección desde su dirección vieja (unificado), se quita: el archivo vuelve a existir
                const moves = readEntries(MOVES_LOG);
                if (moves.some(m => m.from === e.url)) writeEntries(MOVES_LOG, moves.filter(m => m.from !== e.url));
                const name = fs.existsSync(path.join(dir, orig)) ? uniqueName(dir, path.parse(orig).name, path.extname(orig)) : orig;
                moveFile(src, path.join(dir, name));
                entries = entries.filter(x => x.id !== id);
                writeEntries(TRASH_LOG, entries);
                const url = `/uploads/${e.kind}/${name}`;
                if (e.playlist) { try { const l = readPlaylist(); if (!l.map(x => decode(String(x))).includes(url)) writePlaylist(l.concat(encodeURI(url))); } catch {} }
                done.push({ id, url, ...(url !== e.url ? { aviso: `Su dirección de antes (${e.url}) está ocupada: se ha recuperado como ${url}.` } : {}), ...(e.reemplazado_por ? { nota: `Los juegos siguen apuntando a ${e.reemplazado_por}.` } : {}) });
            }
            if (!done.length) throw te(failed.map(f => f.id + ': ' + f.error).join(' '));
            ctx.mutated = true;
            ctx.log = { summary: `Recuperados de la papelera: ${done.map(d => d.url.split('/').pop()).join(', ')}` };
            return { ok: true, recuperados: done, ...(failed.length ? { fallos: failed } : {}) };
        },
    },
];

// Para las pruebas y para arrancar (vaciar la papelera antigua)
function init({ log, live, jimp }) {
    if (log) logHook = log;
    if (live) isLiveFn = live;
    if (jimp) jimpGetter = jimp;
    purgeTrash();
    setInterval(purgeTrash, 6 * 3600e3).unref();
}

module.exports = { TOOLS, init, findIdentical, sha256File, purgeTrash, trashDir, _test: { goodName } };
