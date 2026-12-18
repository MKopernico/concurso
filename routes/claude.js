// Conexión con Claude: un conector MCP (Model Context Protocol) para que Claude (claude.ai, Claude
// de escritorio o Claude Code) cree y edite juegos. Claude entra con una clave propia, no con la
// contraseña del backoffice.
//
//   POST /mcp/<clave>          → JSON-RPC 2.0 de MCP (transporte «Streamable HTTP», sin estado, solo JSON)
//   POST /mcp  + «Authorization: Bearer <clave>»   (lo mismo, para clientes que mandan cabeceras)
//   GET  /api/claude/status    → claves (sin la clave en sí) y registro de lo que ha hecho Claude
//   POST /api/claude/keys      → { name } crea una clave: se enseña UNA vez
//   DELETE /api/claude/keys/:id → la anula al momento
//
// Lo que puede hacer Claude: leer la guía, listar y ver juegos, crear juegos completos (en borrador),
// editar juego/tema, duplicar, crear/editar/borrar/ordenar rondas y preguntas, listar medios,
// comprobar y revisar un juego. Lo que no: borrar juegos, publicar, tocar un juego en directo (coordinador o
// pantalla abiertos), contraseñas, claves ni partidas. Todo cambio queda en el registro.
// Las claves se guardan como HMAC (auth.subKey('claude')). En el kit offline no existe.

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const express = require('express');
const { imageSize } = require('image-size');
const { db, DEFAULT_GAME_ID } = require('../db');
const auth = require('../auth');
const { UPLOADS_DIR } = require('../paths');
const QV = require('../public/shared/question-validation.js');
const Cifras = require('../public/shared/cifras.js');
const Letras = require('../public/shared/letras.js');
const LetrasDict = require('../letras-dict.js');
const Guide = require('./claude-guide');
const Media = require('./claude-media');
const Biblioteca = require('./claude-biblioteca');
const Review = require('./claude-review');
const Reports = require('./claude-reports');

const ENABLED = process.env.GAMESHOW_KIT !== '1';
const SERVER_VERSION = '1.0.0';
const MAX_KEYS = 20;
const LOG_MAX = 500;
const PROTOCOLS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];

const router = express.Router();    // /api/claude/* (backoffice, con sesión)
const mcpRouter = express.Router(); // /mcp (con clave)

// ───────────────── claves ─────────────────

function readSetting(key, fallback) {
    const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(key);
    try { return row ? JSON.parse(row.value) : fallback; } catch { return fallback; }
}
function writeSetting(key, value) {
    db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, JSON.stringify(value));
}
function loadKeys() { const v = readSetting('claude', null); return v && Array.isArray(v.keys) ? v : { keys: [] }; }
function saveKeys(v) { writeSetting('claude', v); }
const hashOf = (plain) => crypto.createHmac('sha256', auth.subKey('claude')).update(String(plain)).digest('base64url');

function verifyKey(plain) {
    if (typeof plain !== 'string' || !/^gsc_[A-Za-z0-9_-]{20,80}$/.test(plain)) return null;
    const h = Buffer.from(hashOf(plain));
    for (const k of loadKeys().keys) {
        const kh = Buffer.from(k.hash);
        if (kh.length === h.length && crypto.timingSafeEqual(kh, h)) return k;
    }
    return null;
}
// Cuándo se usó por última vez y cuántas llamadas lleva
function touchKey(id) {
    const v = loadKeys();
    const k = v.keys.find(x => x.id === id);
    if (!k) return;
    k.calls = (k.calls || 0) + 1;
    k.lastUsed = Date.now();
    saveKeys(v);
}

// ───────────────── registro ─────────────────

function addLog(entry) {
    const log = readSetting('claude_log', []);
    log.unshift({ at: Date.now(), ...entry });
    if (log.length > LOG_MAX) log.length = LOG_MAX;
    writeSetting('claude_log', log);
}

// ───────────────── utilidades ─────────────────

class ToolError extends Error {
    constructor(message, details) { super(message); this.details = details; }
}
const newId = (prefix) => `${prefix}_${crypto.randomBytes(4).toString('hex')}`;
const parse = (v, fb) => { if (v == null || v === '') return fb; try { return JSON.parse(v); } catch { return fb; } };
const str = (v) => (v === undefined || v === null) ? '' : String(v).trim();
const isObj = (v) => v && typeof v === 'object' && !Array.isArray(v);
function num(v) {
    if (v === undefined || v === null || v === '') return undefined;
    const n = Number(typeof v === 'string' ? v.replace(',', '.') : v);
    return Number.isFinite(n) ? n : NaN;
}
function bool(v, dflt) {
    if (typeof v === 'boolean') return v;
    const t = str(v).toLowerCase();
    if (['si', 'sí', 'true', 'yes', '1'].includes(t)) return true;
    if (['no', 'false', '0'].includes(t)) return false;
    return dflt;
}
function clean(obj) { Object.keys(obj).forEach(k => { if (obj[k] === undefined) delete obj[k]; }); return obj; }

function live(gameId) {
    try { return require('../sockets/game').isLive(gameId); } catch { return false; }
}
function afterChange(gameId) {
    try { require('../sockets/game').roundsChanged(gameId); } catch (e) { /* sin sockets (pruebas) */ }
    try { require('./media-reduce').fixMovedRefs(); } catch (e) { console.error('[claude] ' + e.message); }
}

function getGame(id) {
    const g = db.prepare('SELECT * FROM games WHERE id = ?').get(str(id));
    if (!g) throw new ToolError(`No existe ningún juego con id «${str(id)}». Usa «listar_juegos».`);
    return g;
}
function editableGame(id) {
    const g = getGame(id);
    if (g.id === DEFAULT_GAME_ID) throw new ToolError('El «Juego por defecto» es interno de la app: no se toca.');
    if (live(g.id)) throw new ToolError(`«${g.name}» está en directo ahora (coordinador o pantalla abiertos): no lo toco. Trabaja en una copia con «duplicar_juego» o pide que cierren la partida.`);
    return g;
}
function getRound(id) {
    const r = db.prepare('SELECT * FROM rounds WHERE id = ?').get(str(id));
    if (!r) throw new ToolError(`No existe ninguna ronda con id «${str(id)}». Usa «ver_juego».`);
    return r;
}
function getQuestion(id) {
    const q = db.prepare('SELECT q.*, r.type AS round_type, r.game_id FROM questions q JOIN rounds r ON r.id = q.round_id WHERE q.id = ?').get(str(id));
    if (!q) throw new ToolError(`No existe ninguna pregunta con id «${str(id)}». Usa «ver_juego».`);
    return q;
}

// ── medios ──
// Direcciones de la biblioteca (/uploads/...) que aparecen en cualquier sitio de un objeto
function mediaRefs(value, out = new Set()) {
    if (typeof value === 'string') { if (/^\/uploads\//.test(value)) out.add(value); }
    else if (Array.isArray(value)) value.forEach(v => mediaRefs(v, out));
    else if (isObj(value)) Object.values(value).forEach(v => mediaRefs(v, out));
    return out;
}
function uploadPath(url) {
    let rel;
    try { rel = decodeURIComponent(String(url)); } catch { rel = String(url); }
    const m = /^\/uploads\/(images|audio|videos)\/([^/\\]+)$/.exec(rel);
    if (!m || m[2].startsWith('.')) return null;
    return path.join(UPLOADS_DIR, m[1], m[2]);
}
function mediaExists(url) {
    const p = uploadPath(url);
    try { return !!p && fs.statSync(p).isFile(); } catch { return false; }
}
function mediaWarnings(obj, where) {
    const w = [];
    for (const url of mediaRefs(obj)) if (!mediaExists(url)) w.push(`${where}: «${url}» no está en la biblioteca de medios`);
    const external = [];
    (function walk(v) {
        if (typeof v === 'string') { if (/^https?:\/\//i.test(v) && !/open\.spotify\.com/i.test(v)) external.push(v); }
        else if (Array.isArray(v)) v.forEach(walk);
        else if (isObj(v)) Object.values(v).forEach(walk);
    })(obj);
    external.forEach(u => w.push(`${where}: «${u}» es una dirección de internet; usa archivos de la biblioteca (se precargan y funcionan sin conexión)`));
    return w;
}
function mediaUrl(v, kind) {
    const s = str(v);
    if (!s) return undefined;
    return s;
}

// ───────────────── normalizar lo que manda Claude ─────────────────

const ROUND_TYPES = Guide.TYPE_LIST;
const NO_TIMER = new Set(['pulsador', 'imagen', 'abierta', 'otras']);
const LONG_TIMER = new Set(['pictionary', 'tabu', 'cifras', 'letras']);
const LABEL = (k) => QV.LABELS[k] || k;

function calcGrid(n, w, h) {
    if (!w || !h) { const s = Math.round(Math.sqrt(n)); return { cols: s, rows: s }; }
    const aspect = w / h;
    let cols = Math.round(Math.sqrt(n * aspect)), rows = Math.round(Math.sqrt(n / aspect));
    cols = Math.min(Math.max(cols, 2), 8); rows = Math.min(Math.max(rows, 2), 8);
    return { cols, rows };
}
function imageDims(url) {
    const p = uploadPath(url);
    if (!p) return null;
    try { const d = imageSize(fs.readFileSync(p)); return d && d.width ? { width: d.width, height: d.height } : null; } catch { return null; }
}

// Contenido de una pregunta: solo los campos de su tipo, con los valores por defecto del backoffice.
// Devuelve { content, media_url? } o lanza ToolError con lo que falta.
function prepareContent(type, raw, where, warnings) {
    if (!isObj(raw)) throw new ToolError(`${where}: «content» tiene que ser un objeto (ver «guia»).`);
    const c = raw;
    let out, mediaUrlOut;
    const errors = [];
    switch (type) {
        case 'multirespuesta': {
            const options = (Array.isArray(c.options) ? c.options : []).map(str).filter(Boolean);
            let correct = Array.isArray(c.correct) ? c.correct : (c.correct !== undefined ? [c.correct] : []);
            correct = [...new Set(correct.map(Number))];
            if (correct.some(i => !Number.isInteger(i) || i < 0 || i >= options.length)) errors.push(`«correct» son índices desde 0 de «options» (0 a ${Math.max(0, options.length - 1)})`);
            if (options.length > 6) errors.push('como mucho 6 opciones');
            out = { statement: str(c.statement), options, correct: correct.filter(i => Number.isInteger(i) && i >= 0 && i < options.length), explanation: str(c.explanation) || undefined };
            if (options.some(o => o.length > 60)) warnings.push(`${where}: hay opciones de más de 60 caracteres (en el iPad se leen mal)`);
            break;
        }
        case 'pulsador': {
            const hints = (Array.isArray(c.hints) ? c.hints : (c.hints ? [c.hints] : [])).map(str).filter(Boolean);
            out = { statement: str(c.statement), answer: str(c.answer), hints: hints.length ? hints : undefined };
            break;
        }
        case 'precio': {
            const v = num(c.correct_value);
            if (Number.isNaN(v)) errors.push('«correct_value» tiene que ser un número');
            const image = str(c.image) || '/shared/placeholder-precio.svg';
            out = { statement: str(c.statement), correct_value: Number.isFinite(v) ? v : undefined, image };
            mediaUrlOut = image;
            break;
        }
        case 'boom': {
            const items = (Array.isArray(c.items) ? c.items : []).map(str).filter(Boolean);
            let order = Array.isArray(c.correct_order) && c.correct_order.length ? c.correct_order.map(Number) : items.map((_, i) => i);
            out = { statement: str(c.statement), items, correct_order: order };
            if (items.length > 8) errors.push('como mucho 8 elementos');
            else if (items.length > 6) warnings.push(`${where}: más de 6 elementos se hace largo en el iPad`);
            break;
        }
        case 'ruleta':
            out = { hint: str(c.hint) || undefined, phrase: str(c.phrase).toUpperCase() || undefined };
            if (out.phrase && out.phrase.length > 60) warnings.push(`${where}: frase de más de 60 caracteres (la ruleta se hace eterna)`);
            break;
        case 'imagen': {
            const image = str(c.image);
            const n = Math.max(4, Math.min(64, Math.round(num(c.grid) || 24)));
            const d = image ? imageDims(image) : null;
            const g = calcGrid(n, d && d.width, d && d.height);
            out = { image, image_width: d ? d.width : 0, image_height: d ? d.height : 0, grid_rows: g.rows, grid_cols: g.cols, answer: str(c.answer) };
            break;
        }
        case 'aclara': {
            const eff = str(c.effect).toLowerCase(), mode = str(c.mode).toLowerCase();
            out = {
                statement: str(c.statement) || undefined, image: str(c.image), answer: str(c.answer) || undefined,
                effect: /blur|desenf/.test(eff) ? 'blur' : 'pixel', mode: /manual|mano/.test(mode) ? 'manual' : 'auto',
                duration: Math.max(5, Math.min(600, Math.round(num(c.duration) || 30))),
            };
            break;
        }
        case 'imagen_fija': {
            const image = str(c.image), video = str(c.video);
            if (image && video) errors.push('imagen O vídeo, no los dos');
            out = { buzzer_enabled: bool(c.buzzer_enabled, true) };
            if (video) { out.video = video; out.autoplay = bool(c.autoplay, true); out.loop = bool(c.loop, false); }
            else if (image) out.image = image;
            if (str(c.statement)) out.statement = str(c.statement);
            if (str(c.answer)) out.answer = str(c.answer);
            break;
        }
        case 'cancion': {
            const chaos = num(c.initial_chaos);
            out = {
                image: str(c.image) || undefined, statement: str(c.statement) || undefined, answer: str(c.answer),
                audio: str(c.audio) || undefined, initial_chaos: Number.isFinite(chaos) ? Math.max(0, Math.min(100, Math.round(chaos))) : 100,
                chaos: bool(c.chaos, false) || undefined,
            };
            break;
        }
        case 'identidad': {
            const side = (s) => { s = isObj(s) ? s : (typeof s === 'string' ? { text: s } : {}); return { image: str(s.image) || null, text: str(s.text) }; };
            const pairs = (Array.isArray(c.pairs) ? c.pairs : []).map(p => ({ left: side(p && p.left), right: side(p && p.right) }));
            out = { statement: str(c.statement), pairs, explanation: str(c.explanation) || undefined };
            if (pairs.length > 8) errors.push('como mucho 8 parejas');
            break;
        }
        case 'abierta': {
            const subs = (Array.isArray(c.subs) ? c.subs : []).map(s => isObj(s) ? { text: str(s.text), answer: str(s.answer), alts: (Array.isArray(s.alts) ? s.alts.map(str).filter(Boolean).join(' / ') : str(s.alts)) || undefined } : null).filter(Boolean);
            let time = num(c.time);
            if (Number.isNaN(time)) { errors.push('«time» tiene que ser un número de segundos (o nada, sin cuenta atrás)'); time = undefined; }
            if (time !== undefined && time > 0 && time < 5) errors.push('la cuenta atrás necesita al menos 5 segundos');
            out = { statement: str(c.statement) || undefined, subs, time: time > 0 ? Math.min(3600, Math.round(time)) : undefined };
            break;
        }
        case 'pictionary':
            out = { word: str(c.word), category: str(c.category) || undefined };
            break;
        case 'tabu': {
            const list = Array.isArray(c.taboo) ? c.taboo : (typeof c.taboo === 'string' ? c.taboo.split(/[,;\/]/) : []);
            const taboo = list.map(str).filter(Boolean);
            if (taboo.length > 8) errors.push('como mucho 8 palabras prohibidas');
            out = { word: str(c.word), taboo: taboo.length ? taboo.slice(0, 8) : undefined, category: str(c.category) || undefined };
            break;
        }
        case 'otras':
            out = { statement: str(c.statement) || undefined, image: str(c.image) || undefined, answer: str(c.answer) || undefined, answer_image: str(c.answer_image) || undefined };
            break;
        case 'letras': {
            const count = num(c.count);
            let letters = Letras.cleanLetters(c.letters);
            let best;
            if (!letters.length && count >= 4 && count <= 12) {
                const g = LetrasDict.generate(Math.round(count));
                if (g) { letters = g.letters; best = g.best; }
            } else if (Letras.validLetters(letters)) best = LetrasDict.best(letters, 6);
            if (!letters.length && !(count >= 4)) errors.push('pon «letters» (4-12 letras) o «count» (4-12) para que las invente la app');
            out = { letters, best };
            break;
        }
        case 'cifras': {
            const level = /^f/i.test(str(c.level)) ? 'facil' : /^m/i.test(str(c.level)) ? 'medio' : /^d/i.test(str(c.level)) ? 'dificil' : '';
            const useAll = bool(c.useAll, false);
            let numbers = Array.isArray(c.numbers) ? c.numbers.map(Number) : [];
            let target = Math.round(num(c.target)) || undefined;
            let solution;
            if (!numbers.length && !target && level) {
                const g = Cifras.generate(level);
                if (g) { numbers = g.numbers; target = g.target; solution = g.solution; }
            } else if (Cifras.cleanNumbers(numbers) && Cifras.validTarget(target)) {
                const sol = Cifras.solve(numbers, target, useAll, 1500000);
                if (sol) solution = sol.steps;
                if (sol && sol.best && sol.best.value !== target) warnings.push(`${where}: no hay solución exacta (lo más cerca: ${sol.best.value})`);
            }
            out = { target, numbers, useAll: useAll || undefined, level: level || undefined, solution };
            break;
        }
        case 'karaoke': {
            const n = Math.round(num(c.numColors));
            const colors = (Array.isArray(c.colors) ? c.colors : []).map(x => str(x).toLowerCase());
            const bp = num(c.basePoints);
            out = { lyrics: String(c.lyrics || ''), numColors: [1, 2, 4].includes(n) ? n : 4, colors, basePoints: Number.isFinite(bp) ? Math.max(0, Math.round(bp)) : 100 };
            break;
        }
        default:
            throw new ToolError(`${where}: tipo «${type}» desconocido.`);
    }
    clean(out);
    const v = QV.isComplete(type, out);
    if (!v.complete) errors.push('falta: ' + v.missing.map(LABEL).join(', '));
    if (errors.length) throw new ToolError(`${where}: ${errors.join('; ')}.`);
    if (out.statement && out.statement.length > 220) warnings.push(`${where}: enunciado de ${out.statement.length} caracteres (mejor menos de 200)`);
    warnings.push(...mediaWarnings(out, where));
    return { content: out, media_url: mediaUrlOut };
}

const PREMIOS = ['freeze', 'lock_all', 'puntos', 'anuncio'];
// Config de una pregunta (tiempo, puntos, extra, penalización, premio). undefined = sin nada.
function prepareQuestionConfig(raw, where, warnings) {
    if (raw === undefined || raw === null) return undefined;
    if (!isObj(raw)) throw new ToolError(`${where}: «config» tiene que ser un objeto.`);
    const out = {};
    const t = num(raw.time); if (Number.isFinite(t) && t > 0) out.time = Math.min(3600, Math.round(t));
    const p = num(raw.points); if (Number.isFinite(p)) out.points = Math.max(0, Math.min(100000, Math.round(p)));
    // Preguntas de antes (puntos base + bonus): se conservan mientras no se pongan «points»
    if (out.points === undefined) for (const k of ['basePoints', 'bonusMax']) { const v = num(raw[k]); if (Number.isFinite(v)) out[k] = v; }
    if (typeof raw.fastestExtra === 'boolean') out.fastestExtra = raw.fastestExtra;
    const pen = num(raw.penalty); if (Number.isFinite(pen)) out.penalty = pen;
    if (raw.premio) {
        const pr = raw.premio;
        if (!isObj(pr) || !PREMIOS.includes(pr.tipo)) throw new ToolError(`${where}: premio.tipo es ${PREMIOS.join(', ')}.`);
        if (pr.tipo === 'puntos') {
            const cant = num(pr.cantidad);
            if (!(cant > 0)) throw new ToolError(`${where}: el premio de puntos necesita «cantidad» > 0.`);
            out.premio = { tipo: 'puntos', cantidad: Math.round(cant) };
        } else if (pr.tipo === 'anuncio') {
            const texto = str(pr.texto), imagenUrl = str(pr.imagenUrl);
            if (!texto && !imagenUrl) throw new ToolError(`${where}: el anuncio necesita «texto» o «imagenUrl».`);
            out.premio = clean({ tipo: 'anuncio', texto: texto || undefined, imagenUrl: imagenUrl || undefined });
            warnings.push(...mediaWarnings(out.premio, where));
        } else out.premio = { tipo: pr.tipo };
    }
    return Object.keys(out).length ? out : undefined;
}

function defaultRoundConfig(type) {
    return { time: NO_TIMER.has(type) ? 0 : LONG_TIMER.has(type) ? 60 : 30, points: QV.DEFAULT_POINTS, fastestExtra: true, penalty: 0 };
}
// Config de ronda: se mezcla sobre «base» (la actual o la de por defecto)
function prepareRoundConfig(type, raw, base, where, warnings) {
    const cfg = { ...(base || defaultRoundConfig(type)) };
    if (raw === undefined || raw === null) return cfg;
    if (!isObj(raw)) throw new ToolError(`${where}: «config» tiene que ser un objeto.`);
    if ('time' in raw) {
        const t = num(raw.time);
        if (!Number.isFinite(t) || t < 0) throw new ToolError(`${where}: «time» son segundos (0 o más).`);
        cfg.time = NO_TIMER.has(type) ? 0 : LONG_TIMER.has(type) ? Math.min(600, Math.round(t)) : Math.max(5, Math.min(600, Math.round(t)));
    }
    if ('points' in raw) { const p = num(raw.points); if (!Number.isFinite(p) || p < 0) throw new ToolError(`${where}: «points» tiene que ser un número ≥ 0.`); cfg.points = Math.min(100000, Math.round(p)); delete cfg.basePoints; delete cfg.bonusMax; }
    if ('fastestExtra' in raw) cfg.fastestExtra = bool(raw.fastestExtra, true);
    if ('penalty' in raw) { const p = num(raw.penalty); cfg.penalty = Number.isFinite(p) ? p : 0; }
    for (const k of ['logo', 'background']) if (k in raw) cfg[k] = mediaUrl(raw[k]) || undefined;
    if ('jingle' in raw) cfg.jingle = str(raw.jingle) === 'none' ? 'none' : (mediaUrl(raw.jingle) || undefined);
    if (type === 'pictionary' || type === 'tabu') {
        if ('picMode' in raw) cfg.picMode = /ipad|pizarra|organiz|atril/.test(str(raw.picMode)) ? 'ipad' : 'equipos';
        if ('picTurns' in raw) cfg.picTurns = /manual|coord/.test(str(raw.picTurns)) ? 'manual' : 'auto';
        if ('picDrawerPoints' in raw) cfg.picDrawerPoints = Math.max(0, Math.round(num(raw.picDrawerPoints) || 0));
        cfg.picMode = cfg.picMode || 'equipos'; cfg.picTurns = cfg.picTurns || 'auto';
        // Tabú sin el dato: la app usa la mitad de los puntos (no se guarda 0, que quitaría el premio y el castigo)
        if (type === 'pictionary') cfg.picDrawerPoints = cfg.picDrawerPoints || 0;
    }
    clean(cfg);
    warnings.push(...mediaWarnings({ logo: cfg.logo, background: cfg.background, jingle: cfg.jingle }, where));
    return cfg;
}

const GRADIENTS = ['nightSky', 'deepOcean', 'sunset', 'aurora', 'neon', 'forest', 'fire'];
const HEX = /^#[0-9a-f]{6}$/i;
// Tema: solo lo que entiende el backoffice (si no, se perdería al editar allí)
function prepareTheme(raw, base, where, warnings) {
    if (raw === undefined || raw === null) return base;
    if (!isObj(raw)) throw new ToolError(`${where}: «theme» tiene que ser un objeto (ver «guia» sección «tema»).`);
    const t = { ...(base || {}) };
    const bad = [];
    const setUrl = (k) => { if (k in raw) t[k] = mediaUrl(raw[k]) || undefined; };
    setUrl('logo'); setUrl('clientLogo'); setUrl('homeBackground');
    for (const k of ['primaryColor', 'secondaryColor']) if (k in raw) { const v = str(raw[k]); if (v && !HEX.test(v)) bad.push(`${k} tiene que ser «#rrggbb»`); else t[k] = v || undefined; }
    if ('backgroundType' in raw) {
        const bt = str(raw.backgroundType);
        if (!['none', 'color', 'gradient', 'image'].includes(bt)) bad.push('backgroundType es none, color, gradient o image');
        else if (bt === 'none') { delete t.backgroundType; delete t.backgroundColor; delete t.backgroundGradient; delete t.backgroundImage; }
        else t.backgroundType = bt;
    }
    if ('backgroundColor' in raw) { const v = str(raw.backgroundColor); if (v && !HEX.test(v)) bad.push('backgroundColor tiene que ser «#rrggbb»'); else t.backgroundColor = v || undefined; }
    if ('backgroundGradient' in raw) t.backgroundGradient = str(raw.backgroundGradient) || undefined;
    setUrl('backgroundImage');
    if (t.backgroundGradient && !GRADIENTS.includes(t.backgroundGradient) && !/gradient\(/.test(t.backgroundGradient)) bad.push(`backgroundGradient es ${GRADIENTS.join(', ')} o un CSS con gradient(...)`);
    for (const k of ['backgroundApplyToAll', 'noScreen']) if (k in raw) t[k] = bool(raw[k], false) || undefined;
    if ('audio' in raw) t.audio = str(raw.audio) === 'ipads' ? 'ipads' : undefined;
    if ('freezeMode' in raw) t.freezeMode = str(raw.freezeMode) === 'pregunta' ? 'pregunta' : undefined;
    if ('musicSource' in raw) t.musicSource = str(raw.musicSource) === 'spotify' ? 'spotify' : undefined;
    if ('spotifyPlaylist' in raw) {
        const s = str(raw.spotifyPlaylist);
        const m = /(?:open\.spotify\.com\/(?:intl-[a-z]+\/)?|spotify:)(playlist|album)[/:]([A-Za-z0-9]+)/.exec(s);
        if (s && !m) bad.push('spotifyPlaylist tiene que ser un enlace de lista o álbum de Spotify');
        t.spotifyPlaylist = m ? `spotify:${m[1]}:${m[2]}` : undefined;
    }
    if ('music' in raw) {
        if (!Array.isArray(raw.music)) bad.push('music es una lista de audios');
        else t.music = raw.music.map(str).filter(Boolean);
        if (t.music && !t.music.length) delete t.music;
    }
    if ('sound' in raw) {
        if (!isObj(raw.sound)) bad.push('sound es { max, fadeIn, fadeOut }');
        else {
            const s = {};
            const mx = num(raw.sound.max); if (Number.isFinite(mx) && mx > 0) s.max = Math.max(3, Math.min(120, Math.round(mx)));
            if (raw.sound.fadeIn === false) s.fadeIn = false;
            if (raw.sound.fadeOut === false) s.fadeOut = false;
            t.sound = Object.keys(s).length ? s : undefined;
        }
    }
    if ('types' in raw) {
        if (!isObj(raw.types)) bad.push('types es { tipo: { logo, background, jingle } }');
        else {
            const types = { ...(t.types || {}) };
            for (const [k, v] of Object.entries(raw.types)) {
                if (!ROUND_TYPES.includes(k)) { bad.push(`types.${k}: tipo desconocido`); continue; }
                if (v === null) { delete types[k]; continue; }
                if (!isObj(v)) { bad.push(`types.${k} es { logo, background, jingle }`); continue; }
                const cur = { ...(types[k] || {}) };
                for (const f of ['logo', 'background', 'jingle']) if (f in v) cur[f] = mediaUrl(v[f]) || undefined;
                clean(cur);
                if (Object.keys(cur).length) types[k] = cur; else delete types[k];
            }
            t.types = Object.keys(types).length ? types : undefined;
        }
    }
    if (bad.length) throw new ToolError(`${where}: ${bad.join('; ')}.`);
    clean(t);
    warnings.push(...mediaWarnings(t, where));
    return Object.keys(t).length ? t : null;
}

function prepareGameFields(raw, where) {
    const out = {};
    if ('name' in raw) { out.name = str(raw.name).slice(0, 120); if (!out.name) throw new ToolError(`${where}: el juego necesita nombre.`); }
    if ('date' in raw) { const d = str(raw.date); if (d && !/^\d{4}-\d{2}-\d{2}$/.test(d)) throw new ToolError(`${where}: «date» va como AAAA-MM-DD.`); out.date = d || null; }
    if ('note' in raw) out.note = str(raw.note).slice(0, 500) || null;
    if ('access_code' in raw) { const c = str(raw.access_code); if (c && !/^\d{4,6}$/.test(c)) throw new ToolError(`${where}: el código de acceso son de 4 a 6 cifras (o vacío).`); out.access_code = c || null; }
    return out;
}

// Ronda completa (nombre, tipo, config y preguntas) lista para insertar
function prepareRound(raw, where, warnings) {
    if (!isObj(raw)) throw new ToolError(`${where}: cada ronda es un objeto { name, type, config?, questions? }.`);
    const name = str(raw.name).slice(0, 80);
    const type = str(raw.type).toLowerCase();
    if (!name) throw new ToolError(`${where}: la ronda necesita «name».`);
    if (!ROUND_TYPES.includes(type)) throw new ToolError(`${where} «${name}»: «type» es uno de ${ROUND_TYPES.join(', ')}.`);
    const config = prepareRoundConfig(type, raw.config, null, `${where} «${name}»`, warnings);
    const qs = raw.questions === undefined ? [] : raw.questions;
    if (!Array.isArray(qs)) throw new ToolError(`${where} «${name}»: «questions» es una lista.`);
    const questions = qs.map((q, i) => prepareQuestion(type, q, `${where} «${name}», pregunta ${i + 1}`, warnings));
    return { name, type, config, questions };
}
function prepareQuestion(type, raw, where, warnings) {
    if (!isObj(raw)) throw new ToolError(`${where}: cada pregunta es { content, config? }.`);
    // Se admite la pregunta «suelta» (sin envolver en content) si no trae content
    const contentRaw = isObj(raw.content) ? raw.content : (raw.content === undefined && !('config' in raw) ? raw : raw.content);
    const { content, media_url } = prepareContent(type, contentRaw, where, warnings);
    const config = prepareQuestionConfig(raw.config, where, warnings);
    let mu = media_url;
    if (raw.media_url !== undefined && type !== 'precio') { mu = str(raw.media_url) || null; if (mu) warnings.push(...mediaWarnings(mu, where)); }
    return { content, config, media_url: mu || null };
}

const insGame = () => db.prepare('INSERT INTO games (id, name, date, status, note, theme, access_code, created_by) VALUES (?, ?, ?, \'draft\', ?, ?, ?, \'claude\')');
const insRound = () => db.prepare('INSERT INTO rounds (id, game_id, name, type, sort_order, config) VALUES (?, ?, ?, ?, ?, ?)');
const insQ = () => db.prepare('INSERT INTO questions (id, round_id, sort_order, content, media_url, config) VALUES (?, ?, ?, ?, ?, ?)');

function insertQuestions(roundId, questions, startAt) {
    const st = insQ();
    return questions.map((q, i) => {
        const id = newId('q');
        st.run(id, roundId, startAt + i, JSON.stringify(q.content), q.media_url || null, q.config ? JSON.stringify(q.config) : null);
        return id;
    });
}
function nextSort(table, col, val) {
    return db.prepare(`SELECT COALESCE(MAX(sort_order), -1) + 1 AS n FROM ${table} WHERE ${col} = ?`).get(val).n;
}
// Deja huecos en la posición pedida (1 = primera) y devuelve el sort_order que toca
function makeRoom(table, col, val, position, count) {
    const ids = db.prepare(`SELECT id FROM ${table} WHERE ${col} = ? ORDER BY sort_order, id`).all(val).map(r => r.id);
    const pos = Math.max(0, Math.min(ids.length, Math.round(position) - 1));
    const up = db.prepare(`UPDATE ${table} SET sort_order = ? WHERE id = ?`);
    ids.forEach((id, i) => up.run(i < pos ? i : i + count, id));
    return pos;
}

// ── vista de un juego para Claude ──
function gameTree(gameId) {
    const g = db.prepare('SELECT * FROM games WHERE id = ?').get(gameId);
    const rounds = db.prepare('SELECT * FROM rounds WHERE game_id = ? ORDER BY sort_order, id').all(gameId);
    return {
        id: g.id, name: g.name, date: g.date, status: g.status, note: g.note, access_code: g.access_code,
        created_by: g.created_by || null, live: live(g.id), theme: parse(g.theme, null),
        rounds: rounds.map((r, ri) => ({
            id: r.id, position: ri + 1, name: r.name, type: r.type, config: parse(r.config, {}),
            questions: db.prepare('SELECT * FROM questions WHERE round_id = ? ORDER BY sort_order, id').all(r.id).map((q, qi) => clean({
                id: q.id, position: qi + 1, content: parse(q.content, {}), config: parse(q.config, undefined) || undefined,
                media_url: q.media_url || undefined,
            })),
        })),
    };
}
function counts(gameId) {
    const r = db.prepare('SELECT COUNT(*) n FROM rounds WHERE game_id = ?').get(gameId).n;
    const q = db.prepare('SELECT COUNT(*) n FROM questions q JOIN rounds r ON r.id = q.round_id WHERE r.game_id = ?').get(gameId).n;
    return { rounds: r, questions: q };
}

// Comprobación de un juego: preguntas incompletas, medios que faltan, avisos de longitud
function checkGame(gameId) {
    const t = gameTree(gameId);
    const incomplete = [], warnings = [];
    if (!t.rounds.length) warnings.push('El juego no tiene rondas.');
    warnings.push(...mediaWarnings(t.theme || {}, 'Tema'));
    for (const r of t.rounds) {
        const where = `Ronda ${r.position} «${r.name}»`;
        if (!r.questions.length && r.type !== 'karaoke' && r.type !== 'otras') warnings.push(`${where}: no tiene preguntas.`);
        warnings.push(...mediaWarnings({ logo: r.config.logo, background: r.config.background, jingle: r.config.jingle }, where));
        for (const q of r.questions) {
            const v = QV.isComplete(r.type, q.content);
            const qw = `${where}, pregunta ${q.position}`;
            if (!v.complete) incomplete.push(`${qw}: falta ${v.missing.map(LABEL).join(', ')}`);
            warnings.push(...mediaWarnings({ c: q.content, m: q.media_url, p: q.config && q.config.premio }, qw));
        }
    }
    const c = counts(gameId);
    return { game: t.name, status: t.status, live: t.live, ...c, ready_to_publish: !incomplete.length, incomplete, warnings };
}

// ───────────────── herramientas ─────────────────

const S = {
    id: (d) => ({ type: 'string', description: d }),
    obj: (d) => ({ type: 'object', description: d, additionalProperties: true }),
};
const ROUND_SCHEMA = {
    type: 'object',
    properties: {
        name: { type: 'string', description: 'Nombre de la ronda (lo ve la sala)' },
        type: { type: 'string', enum: ROUND_TYPES, description: 'Tipo de prueba de la ronda' },
        config: S.obj('Opcional: { time, points, fastestExtra, penalty, logo, background, jingle; Pictionary: picMode, picTurns, picDrawerPoints }'),
        questions: { type: 'array', description: 'Preguntas: cada una { content, config? } con el formato de su tipo (ver «guia»)', items: { type: 'object', additionalProperties: true } },
    },
    required: ['name', 'type'],
};
const GAME_FIELDS = {
    name: { type: 'string', description: 'Nombre del juego' },
    date: { type: 'string', description: 'Fecha del evento AAAA-MM-DD (opcional)' },
    note: { type: 'string', description: 'Nota interna (opcional)' },
    access_code: { type: 'string', description: 'Código de 4-6 cifras para entrar desde los iPads (opcional; vacío = sin código)' },
    theme: S.obj('Tema visual (ver «guia» sección «tema»)'),
};

const TOOLS = [
    {
        name: 'guia', title: 'Guía de GameShow', readOnly: true,
        description: 'Guía de GameShow: estructura de un juego, formato exacto de cada tipo de prueba, puntos, tema y consejos. Léela antes de crear o editar. Sin «seccion» la devuelve entera.',
        inputSchema: { type: 'object', properties: { seccion: { type: 'string', description: `Opcional: ${Guide.SECTIONS.join(', ')} o un tipo (${ROUND_TYPES.join(', ')})` } } },
        // Los criterios de la casa (marcados por el usuario al validar) van con la guía general y la completa
        run: (a) => ({ text: Guide.guide(a.seccion) + (!a.seccion || str(a.seccion).toLowerCase() === 'general' ? Reports.criteriaText() : '') }),
    },
    {
        name: 'listar_juegos', title: 'Listar juegos', readOnly: true,
        description: 'Lista los juegos (id, nombre, fecha, estado, número de rondas y preguntas, si lo creó Claude y si está en directo).',
        inputSchema: { type: 'object', properties: { buscar: { type: 'string', description: 'Texto en el nombre (opcional)' }, estado: { type: 'string', enum: ['draft', 'published', 'archived'], description: 'Filtrar por estado (opcional)' } } },
        run: (a) => {
            const q = str(a.buscar).toLowerCase();
            const rows = db.prepare('SELECT id, name, date, status, created_by, created_at FROM games WHERE id != ? ORDER BY created_at DESC').all(DEFAULT_GAME_ID)
                .filter(g => (!q || g.name.toLowerCase().includes(q)) && (!a.estado || g.status === a.estado));
            return { games: rows.map(g => ({ ...g, ...counts(g.id), created_by: g.created_by || undefined, live: live(g.id) || undefined })) };
        },
    },
    {
        name: 'ver_juego', title: 'Ver un juego', readOnly: true,
        description: 'Devuelve un juego completo: tema, rondas (en orden) con su config y sus preguntas con ids, contenido y config.',
        inputSchema: { type: 'object', properties: { game_id: S.id('id del juego') }, required: ['game_id'] },
        run: (a) => gameTree(getGame(a.game_id).id),
    },
    {
        name: 'crear_juego', title: 'Crear un juego',
        description: 'Crea un juego nuevo en borrador, con su tema y, si quieres, todas sus rondas y preguntas de una vez. Todo o nada: si algo no vale, no se crea nada y te digo qué corregir.',
        inputSchema: { type: 'object', properties: { ...GAME_FIELDS, rounds: { type: 'array', description: 'Rondas en orden (escaleta)', items: ROUND_SCHEMA } }, required: ['name'] },
        mutates: true,
        run: (a, ctx) => {
            const warnings = [];
            const f = prepareGameFields({ name: a.name, ...a }, 'Juego');
            const theme = prepareTheme(a.theme, null, 'Tema', warnings);
            if (a.rounds !== undefined && !Array.isArray(a.rounds)) throw new ToolError('«rounds» es una lista.');
            const rounds = (a.rounds || []).map((r, i) => prepareRound(r, `Ronda ${i + 1}`, warnings));
            const gameId = newId('g');
            db.transaction(() => {
                insGame().run(gameId, f.name, f.date || null, f.note || null, theme ? JSON.stringify(theme) : null, f.access_code || null);
                rounds.forEach((r, i) => {
                    const rid = newId('r');
                    insRound().run(rid, gameId, r.name, r.type, i, JSON.stringify(r.config));
                    insertQuestions(rid, r.questions, 0);
                });
            })();
            afterChange(gameId);
            ctx.log = { gameId, gameName: f.name, summary: `Juego creado con ${rounds.length} rondas y ${rounds.reduce((n, r) => n + r.questions.length, 0)} preguntas` };
            return { ok: true, game_id: gameId, status: 'draft', ...counts(gameId), warnings, next: 'Revisa con «comprobar_juego». El usuario lo publica desde el backoffice.' };
        },
    },
    {
        name: 'editar_juego', title: 'Editar un juego',
        description: 'Cambia nombre, fecha, nota, código de acceso o tema de un juego. El tema se mezcla con el actual (un campo a null o "" lo quita; en «types», un tipo a null lo quita); con replace_theme: true se sustituye entero.',
        inputSchema: { type: 'object', properties: { game_id: S.id('id del juego'), ...GAME_FIELDS, replace_theme: { type: 'boolean', description: 'true = el tema enviado sustituye al actual' } }, required: ['game_id'] },
        mutates: true,
        run: (a, ctx) => {
            const g = editableGame(a.game_id);
            const warnings = [];
            const f = prepareGameFields(a, 'Juego');
            let theme;
            if (a.theme !== undefined) {
                const raw = isObj(a.theme) ? Object.fromEntries(Object.entries(a.theme).map(([k, v]) => [k, v === null ? '' : v])) : a.theme;
                theme = prepareTheme(raw, a.replace_theme ? {} : parse(g.theme, {}), 'Tema', warnings);
            }
            db.transaction(() => {
                for (const k of ['name', 'date', 'note', 'access_code']) if (k in f) db.prepare(`UPDATE games SET ${k} = ? WHERE id = ?`).run(f[k], g.id);
                if (theme !== undefined) db.prepare('UPDATE games SET theme = ? WHERE id = ?').run(theme ? JSON.stringify(theme) : null, g.id);
            })();
            afterChange(g.id);
            ctx.log = { gameId: g.id, gameName: f.name || g.name, summary: 'Juego editado: ' + [...Object.keys(f), ...(theme !== undefined ? ['tema'] : [])].join(', ') };
            return { ok: true, game_id: g.id, warnings };
        },
    },
    {
        name: 'duplicar_juego', title: 'Duplicar un juego',
        description: 'Copia un juego entero (tema, rondas y preguntas) en un borrador nuevo. Útil para reutilizar un juego o para trabajar sobre uno que está en directo.',
        inputSchema: { type: 'object', properties: { game_id: S.id('id del juego a copiar'), name: { type: 'string', description: 'Nombre de la copia (por defecto «… (copia)»)' } }, required: ['game_id'] },
        mutates: true,
        run: (a, ctx) => {
            const src = getGame(a.game_id);
            const name = str(a.name).slice(0, 120) || `${src.name} (copia)`;
            const gameId = newId('g');
            db.transaction(() => {
                insGame().run(gameId, name, src.date, src.note, src.theme, src.access_code);
                for (const r of db.prepare('SELECT * FROM rounds WHERE game_id = ? ORDER BY sort_order, id').all(src.id)) {
                    const rid = newId('r');
                    insRound().run(rid, gameId, r.name, r.type, r.sort_order, r.config);
                    for (const q of db.prepare('SELECT * FROM questions WHERE round_id = ? ORDER BY sort_order, id').all(r.id)) {
                        insQ().run(newId('q'), rid, q.sort_order, q.content, q.media_url, q.config);
                    }
                }
                Reports.copyHistory(src.id, gameId); // lo ya validado en el original sigue valiendo en la copia
            })();
            ctx.log = { gameId, gameName: name, summary: `Copia de «${src.name}»` };
            return { ok: true, game_id: gameId, name, status: 'draft', ...counts(gameId) };
        },
    },
    {
        name: 'crear_ronda', title: 'Crear una ronda',
        description: 'Añade una ronda a un juego (al final o en la posición indicada), con sus preguntas si quieres.',
        inputSchema: { type: 'object', properties: { game_id: S.id('id del juego'), ...ROUND_SCHEMA.properties, position: { type: 'integer', description: 'Posición en la escaleta (1 = primera). Por defecto, al final.' } }, required: ['game_id', 'name', 'type'] },
        mutates: true,
        run: (a, ctx) => {
            const g = editableGame(a.game_id);
            const warnings = [];
            const r = prepareRound(a, 'Ronda', warnings);
            const rid = newId('r');
            db.transaction(() => {
                const order = a.position ? makeRoom('rounds', 'game_id', g.id, a.position, 1) : nextSort('rounds', 'game_id', g.id);
                insRound().run(rid, g.id, r.name, r.type, order, JSON.stringify(r.config));
                insertQuestions(rid, r.questions, 0);
            })();
            afterChange(g.id);
            ctx.log = { gameId: g.id, gameName: g.name, summary: `Ronda «${r.name}» (${r.type}) con ${r.questions.length} preguntas` };
            return { ok: true, round_id: rid, questions: r.questions.length, warnings };
        },
    },
    {
        name: 'editar_ronda', title: 'Editar una ronda',
        description: 'Cambia el nombre, la config (se mezcla con la actual) o el tipo de una ronda (el tipo solo si no tiene preguntas).',
        inputSchema: { type: 'object', properties: { round_id: S.id('id de la ronda'), name: { type: 'string' }, type: { type: 'string', enum: ROUND_TYPES }, config: ROUND_SCHEMA.properties.config }, required: ['round_id'] },
        mutates: true,
        run: (a, ctx) => {
            const r = getRound(a.round_id);
            const g = editableGame(r.game_id);
            const warnings = [];
            let type = r.type;
            if (a.type !== undefined && str(a.type) !== r.type) {
                type = str(a.type);
                if (!ROUND_TYPES.includes(type)) throw new ToolError(`«type» es uno de ${ROUND_TYPES.join(', ')}.`);
                if (db.prepare('SELECT COUNT(*) n FROM questions WHERE round_id = ?').get(r.id).n) throw new ToolError('No se puede cambiar el tipo de una ronda con preguntas (serían incompatibles): crea otra ronda o borra antes sus preguntas.');
            }
            const name = a.name !== undefined ? str(a.name).slice(0, 80) : r.name;
            if (!name) throw new ToolError('La ronda necesita nombre.');
            const base = type === r.type ? parse(r.config, defaultRoundConfig(type)) : defaultRoundConfig(type);
            const config = prepareRoundConfig(type, a.config, base, `Ronda «${name}»`, warnings);
            db.prepare('UPDATE rounds SET name = ?, type = ?, config = ? WHERE id = ?').run(name, type, JSON.stringify(config), r.id);
            afterChange(g.id);
            ctx.log = { gameId: g.id, gameName: g.name, summary: `Ronda «${name}» editada` };
            return { ok: true, round_id: r.id, config, warnings };
        },
    },
    {
        name: 'borrar_ronda', title: 'Borrar una ronda', destructive: true,
        description: 'Borra una ronda y todas sus preguntas.',
        inputSchema: { type: 'object', properties: { round_id: S.id('id de la ronda') }, required: ['round_id'] },
        mutates: true,
        run: (a, ctx) => {
            const r = getRound(a.round_id);
            const g = editableGame(r.game_id);
            const n = db.prepare('SELECT COUNT(*) n FROM questions WHERE round_id = ?').get(r.id).n;
            db.prepare('DELETE FROM rounds WHERE id = ?').run(r.id);
            afterChange(g.id);
            ctx.log = { gameId: g.id, gameName: g.name, summary: `Ronda «${r.name}» borrada (${n} preguntas)` };
            return { ok: true, deleted_questions: n };
        },
    },
    {
        name: 'ordenar_rondas', title: 'Ordenar rondas',
        description: 'Fija el orden de la escaleta: «order» con los ids de TODAS las rondas del juego en el orden nuevo.',
        inputSchema: { type: 'object', properties: { game_id: S.id('id del juego'), order: { type: 'array', items: { type: 'string' }, description: 'ids de las rondas en orden' } }, required: ['game_id', 'order'] },
        mutates: true,
        run: (a, ctx) => {
            const g = editableGame(a.game_id);
            reorder('rounds', 'game_id', g.id, a.order, 'rondas');
            afterChange(g.id);
            ctx.log = { gameId: g.id, gameName: g.name, summary: 'Rondas reordenadas' };
            return { ok: true };
        },
    },
    {
        name: 'crear_preguntas', title: 'Crear preguntas',
        description: 'Añade una o varias preguntas a una ronda (al final o desde la posición indicada). Cada una { content, config? } con el formato del tipo de la ronda. Todo o nada.',
        inputSchema: { type: 'object', properties: { round_id: S.id('id de la ronda'), questions: ROUND_SCHEMA.properties.questions, position: { type: 'integer', description: 'Posición de la primera (1 = primera). Por defecto, al final.' } }, required: ['round_id', 'questions'] },
        mutates: true,
        run: (a, ctx) => {
            const r = getRound(a.round_id);
            const g = editableGame(r.game_id);
            if (!Array.isArray(a.questions) || !a.questions.length) throw new ToolError('«questions» es una lista con al menos una pregunta.');
            const warnings = [];
            const qs = a.questions.map((q, i) => prepareQuestion(r.type, q, `Pregunta ${i + 1}`, warnings));
            let ids;
            db.transaction(() => {
                const start = a.position ? makeRoom('questions', 'round_id', r.id, a.position, qs.length) : nextSort('questions', 'round_id', r.id);
                ids = insertQuestions(r.id, qs, start);
            })();
            afterChange(g.id);
            ctx.log = { gameId: g.id, gameName: g.name, summary: `${qs.length} preguntas en «${r.name}»` };
            return { ok: true, question_ids: ids, warnings };
        },
    },
    {
        name: 'editar_pregunta', title: 'Editar una pregunta',
        description: 'Cambia una pregunta. «content» y «config» se mezclan con lo actual (un campo a null lo quita); con replace: true, el «content» o la «config» que mandes sustituyen enteros a los actuales (lo que no mandes se queda). «media_url» cambia la imagen de la pregunta.',
        inputSchema: { type: 'object', properties: { question_id: S.id('id de la pregunta'), content: S.obj('Campos del contenido a cambiar'), config: S.obj('Campos de la config a cambiar ({ time, points, fastestExtra, penalty, premio })'), media_url: { type: ['string', 'null'] }, replace: { type: 'boolean' } }, required: ['question_id'] },
        mutates: true,
        run: (a, ctx) => {
            const q = getQuestion(a.question_id);
            const g = editableGame(q.game_id);
            const warnings = [];
            const merge = (cur, patch) => {
                if (patch === undefined) return cur;
                if (!isObj(patch)) throw new ToolError('«content» y «config» son objetos.');
                const o = a.replace ? {} : { ...(cur || {}) };
                for (const [k, v] of Object.entries(patch)) { if (v === null) delete o[k]; else o[k] = v; }
                return o;
            };
            const curContent = parse(q.content, {});
            // Letras y Cifras: si piden generar de nuevo, se olvidan las letras/números de antes
            const patch = a.content;
            if (isObj(patch) && q.round_type === 'letras' && patch.count !== undefined && patch.letters === undefined) { delete curContent.letters; delete curContent.best; }
            if (isObj(patch) && q.round_type === 'cifras' && patch.level !== undefined && patch.numbers === undefined && patch.target === undefined) { delete curContent.numbers; delete curContent.target; delete curContent.solution; }
            const prepared = prepareQuestion(q.round_type, {
                content: merge(curContent, a.content),
                config: merge(parse(q.config, {}), a.config) || undefined,
                ...(a.media_url !== undefined ? { media_url: a.media_url } : {}),
            }, 'Pregunta', warnings);
            const mu = a.media_url !== undefined || q.round_type === 'precio' ? prepared.media_url : q.media_url;
            db.prepare('UPDATE questions SET content = ?, config = ?, media_url = ? WHERE id = ?').run(JSON.stringify(prepared.content), prepared.config ? JSON.stringify(prepared.config) : null, mu || null, q.id);
            afterChange(g.id);
            ctx.log = { gameId: g.id, gameName: g.name, summary: 'Pregunta editada' };
            return { ok: true, question_id: q.id, content: prepared.content, config: prepared.config, warnings };
        },
    },
    {
        name: 'borrar_pregunta', title: 'Borrar una pregunta', destructive: true,
        description: 'Borra una pregunta.',
        inputSchema: { type: 'object', properties: { question_id: S.id('id de la pregunta') }, required: ['question_id'] },
        mutates: true,
        run: (a, ctx) => {
            const q = getQuestion(a.question_id);
            const g = editableGame(q.game_id);
            db.prepare('DELETE FROM questions WHERE id = ?').run(q.id);
            afterChange(g.id);
            ctx.log = { gameId: g.id, gameName: g.name, summary: 'Pregunta borrada' };
            return { ok: true };
        },
    },
    {
        name: 'ordenar_preguntas', title: 'Ordenar preguntas',
        description: 'Fija el orden de las preguntas de una ronda: «order» con los ids de TODAS sus preguntas en el orden nuevo.',
        inputSchema: { type: 'object', properties: { round_id: S.id('id de la ronda'), order: { type: 'array', items: { type: 'string' } } }, required: ['round_id', 'order'] },
        mutates: true,
        run: (a, ctx) => {
            const r = getRound(a.round_id);
            const g = editableGame(r.game_id);
            reorder('questions', 'round_id', r.id, a.order, 'preguntas');
            afterChange(g.id);
            ctx.log = { gameId: g.id, gameName: g.name, summary: `Preguntas de «${r.name}» reordenadas` };
            return { ok: true };
        },
    },
    {
        name: 'listar_medios', title: 'Listar medios', readOnly: true,
        description: 'Busca en la biblioteca de medios (imágenes, audios, vídeos). Devuelve dirección (para usar en preguntas y tema), tamaño y, en imágenes, medidas.',
        inputSchema: { type: 'object', properties: { tipo: { type: 'string', enum: ['images', 'audio', 'videos', 'todos'], description: 'Por defecto todos' }, buscar: { type: 'string', description: 'Texto en el nombre del archivo' }, limite: { type: 'integer', description: 'Máximo de resultados (por defecto 100)' } } },
        run: (a) => {
            const kinds = ['images', 'audio', 'videos'].filter(k => !a.tipo || a.tipo === 'todos' || a.tipo === k);
            // Todas las palabras buscadas, en cualquier orden (los nombres van sin tildes y con guiones)
            const words = str(a.buscar).toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').split(/[^a-z0-9ñ]+/).filter(Boolean);
            const max = Math.max(1, Math.min(500, Math.round(num(a.limite) || 100)));
            let items = [];
            for (const k of kinds) {
                const dir = path.join(UPLOADS_DIR, k);
                let names = [];
                try { names = fs.readdirSync(dir); } catch { continue; }
                for (const n of names) {
                    if (n.startsWith('.') || !words.every(w => n.toLowerCase().includes(w))) continue;
                    let st; try { st = fs.statSync(path.join(dir, n)); } catch { continue; }
                    if (!st.isFile()) continue;
                    items.push({ kind: k, url: `/uploads/${k}/${n}`, size_kb: Math.round(st.size / 1024), modified: st.mtimeMs });
                }
            }
            items.sort((x, y) => y.modified - x.modified);
            const total = items.length;
            items = items.slice(0, max).map(({ modified, ...it }) => {
                if (it.kind === 'images') { const d = imageDims(it.url); if (d) { it.width = d.width; it.height = d.height; } }
                return it;
            });
            return { total, shown: items.length, items };
        },
    },
    {
        name: 'comprobar_juego', title: 'Comprobar un juego', readOnly: true,
        description: 'Revisa un juego: preguntas incompletas (impiden publicarlo), medios que no están en la biblioteca y textos demasiado largos.',
        inputSchema: { type: 'object', properties: { game_id: S.id('id del juego') }, required: ['game_id'] },
        run: (a) => checkGame(getGame(a.game_id).id),
    },
    {
        name: 'revisar_juego', title: 'Revisar (y arreglar lo obvio) en un juego',
        description: 'Revisión a fondo de un juego (úsala siempre antes de dar un juego por acabado, y para revisar uno hecho por otros). Tres niveles: «arreglado» = lo obvio, que ya queda corregido (numeración «1. » en enunciados, espacios dobles, mayúscula tras «, ¿», «:» o «,» al final, «?» que falta, minúscula al empezar, variantes de cifras en Respuesta abierta); «proponer» = cambios razonables que decide el usuario (textos largos: redacta tú la versión corta; correcta siempre en la misma posición, repetidas, fotos verticales, rondas descompensadas, colores…), con «propuesta» lista para aplicar cuando se puede calcular; «avisar» = fallos sin propuesta. Más «a_ojo» (fotos frente a respuestas, órdenes de Boom, cifras) y lo de «comprobar_juego». Con arreglar: false no toca nada y dice qué arreglaría. Cuenta al usuario las tres listas y no apliques propuestas sin su sí.',
        inputSchema: { type: 'object', properties: { game_id: S.id('id del juego'), arreglar: { type: 'boolean', description: 'true (por defecto): aplica los arreglos obvios. false: solo mira y dice qué arreglaría' } }, required: ['game_id'] },
        run: (a, ctx) => {
            const g = getGame(a.game_id);
            const wantFix = a.arreglar !== false && str(a.arreglar).toLowerCase() !== 'false';
            const { fixes, tree } = Review.fixGame(gameTree(g.id));
            let applied = false, notApplied;
            if (wantFix && fixes.length) {
                try {
                    editableGame(g.id);
                    const up = db.prepare('UPDATE questions SET content = ? WHERE id = ?');
                    db.transaction(() => fixes.forEach(f => up.run(JSON.stringify(f.content), f.question_id)))();
                    applied = true;
                    afterChange(g.id);
                    ctx.mutated = true;
                    ctx.log = { gameId: g.id, gameName: g.name, summary: `Revisión: ${fixes.length} preguntas arregladas (${fixes.reduce((n, f) => n + f.cambios.length, 0)} cambios obvios)` };
                } catch (e) {
                    if (!(e instanceof ToolError)) throw e;
                    notApplied = e.message;
                }
            }
            const estructura = checkGame(g.id);
            const r = Review.reviewGame(tree, { imageDims });
            const fixList = fixes.map(f => ({ donde: f.donde, round_id: f.round_id, question_id: f.question_id, cambios: f.cambios }));
            const count = (list, lvl) => list.filter(x => x.nivel === lvl).length;
            const out = {
                game: estructura.game,
                resumen: {
                    arreglado: applied ? fixList.length : 0, se_arreglaria: applied ? 0 : fixList.length,
                    proponer: r.proponer.length, avisar: r.avisar.length,
                    importante: count(r.proponer, 'importante') + count(r.avisar, 'importante'),
                    incompletas: estructura.incomplete.length, ready_to_publish: estructura.ready_to_publish,
                },
            };
            if (applied) out.arreglado = fixList;
            else if (fixList.length) { out.se_arreglaria = fixList; if (notApplied) out.no_arreglado = notApplied; }
            Object.assign(out, {
                proponer: r.proponer, avisar: r.avisar, a_ojo: r.a_ojo,
                estructura: { incomplete: estructura.incomplete, warnings: estructura.warnings },
                siguiente: 'Cuenta al usuario: (1) lo arreglado, antes → después; (2) tus propuestas, ya redactadas (textos cortos, nuevo orden…), para que diga sí o no; (3) los fallos de «avisar» y lo que veas en «a_ojo». Aplica las propuestas solo con su sí y vuelve a pasar «revisar_juego».',
            });
            return out;
        },
    },
];
// Medios: subir, ver, editar y gráficos (routes/claude-media.js)
TOOLS.push(...Media.TOOLS);
// Informe para validar y criterios de la casa (routes/claude-reports.js)
TOOLS.push(...Reports.makeTools({ getGame, ToolError }));
Media.setLogger(addLog);
// Biblioteca: dónde se usa, borrar a la papelera, renombrar, duplicados (routes/claude-biblioteca.js)
TOOLS.push(...Biblioteca.TOOLS);
Biblioteca.init({ log: addLog, live, jimp: Media.jimp });
const TOOL_MAP = new Map(TOOLS.map(t => [t.name, t]));

function reorder(table, col, val, order, what) {
    if (!Array.isArray(order)) throw new ToolError('«order» es una lista de ids.');
    const ids = db.prepare(`SELECT id FROM ${table} WHERE ${col} = ?`).all(val).map(r => r.id);
    const given = order.map(str);
    if (given.length !== ids.length || new Set(given).size !== ids.length || !given.every(id => ids.includes(id))) {
        throw new ToolError(`«order» tiene que traer los ids de TODAS las ${what} (${ids.length}), una vez cada uno.`);
    }
    const up = db.prepare(`UPDATE ${table} SET sort_order = ? WHERE id = ?`);
    db.transaction(() => given.forEach((id, i) => up.run(i, id)))();
}

function toolList() {
    return TOOLS.map(t => ({
        name: t.name, title: t.title, description: t.description, inputSchema: t.inputSchema,
        annotations: { title: t.title, readOnlyHint: !!t.readOnly, destructiveHint: !!t.destructive, idempotentHint: !!t.readOnly, openWorldHint: !!t.openWorld },
    }));
}

async function callTool(name, args, key, origin) {
    const tool = TOOL_MAP.get(name);
    if (!tool) return { content: [{ type: 'text', text: `Herramienta «${name}» desconocida.` }], isError: true };
    const ctx = { key, origin };
    try {
        const out = await tool.run(isObj(args) ? args : {}, ctx);
        if (tool.mutates || ctx.mutated) addLog({ key: key.name, tool: name, ok: true, ...(ctx.log || {}) });
        if (out && Array.isArray(out.content)) return { content: out.content }; // con imágenes
        const text = out && typeof out.text === 'string' && Object.keys(out).length === 1 ? out.text : JSON.stringify(out);
        return { content: [{ type: 'text', text }] };
    } catch (e) {
        const known = e instanceof ToolError || e.toolError;
        const msg = known ? e.message : 'Error interno: ' + e.message;
        if (!known) console.error('[claude] ' + name + ': ' + (e.stack || e.message));
        if (tool.mutates) addLog({ key: key.name, tool: name, ok: false, summary: msg.slice(0, 300) });
        return { content: [{ type: 'text', text: msg }], isError: true };
    }
}

// ───────────────── MCP (JSON-RPC 2.0) ─────────────────

const keyLimiter = auth.makeLimiter(30, 10 * 60 * 1000);   // claves malas por IP
const callWindow = new Map();                              // llamadas por clave (tope)
const CALLS_MAX = 600, CALLS_MS = 10 * 60 * 1000;
function overQuota(keyId) {
    const now = Date.now();
    let w = callWindow.get(keyId);
    if (!w || now - w.start > CALLS_MS) { w = { start: now, n: 0 }; callWindow.set(keyId, w); }
    return ++w.n > CALLS_MAX;
}

function rpcResult(id, result) { return { jsonrpc: '2.0', id, result }; }
function rpcError(id, code, message) { return { jsonrpc: '2.0', id: id === undefined ? null : id, error: { code, message } }; }

async function handleMessage(msg, key, origin) {
    if (!isObj(msg) || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') {
        return isObj(msg) && ('result' in msg || 'error' in msg) ? null : rpcError(msg && msg.id, -32600, 'Petición JSON-RPC no válida');
    }
    const isNotification = !('id' in msg);
    const p = isObj(msg.params) ? msg.params : {};
    let result;
    switch (msg.method) {
        case 'initialize': {
            const asked = str(p.protocolVersion);
            result = {
                protocolVersion: PROTOCOLS.includes(asked) ? asked : PROTOCOLS[0],
                capabilities: { tools: { listChanged: false } },
                serverInfo: { name: 'gameshow', title: 'GameShow', version: SERVER_VERSION },
                instructions: Guide.INSTRUCTIONS,
            };
            break;
        }
        case 'ping': result = {}; break;
        case 'tools/list': result = { tools: toolList() }; break;
        case 'tools/call': result = await callTool(str(p.name), p.arguments, key, origin); break;
        case 'resources/list': result = { resources: [] }; break;
        case 'resources/templates/list': result = { resourceTemplates: [] }; break;
        case 'prompts/list': result = { prompts: [] }; break;
        default:
            if (isNotification || msg.method.startsWith('notifications/')) return null;
            return rpcError(msg.id, -32601, `Método «${msg.method}» no disponible`);
    }
    return isNotification ? null : rpcResult(msg.id, result);
}

function bearer(req) {
    const h = str(req.get('authorization'));
    const m = /^Bearer\s+(\S+)$/i.exec(h);
    return m ? m[1] : null;
}

async function mcpPost(req, res) {
    if (!ENABLED) return res.status(404).json({ error: 'No disponible en el kit offline' });
    // Protección DNS rebinding: una página web no puede llamar con el navegador de alguien
    const origin = req.get('origin');
    if (origin) {
        let host = null; try { host = new URL(origin).host; } catch {}
        if (host !== req.get('host')) return res.status(403).json(rpcError(null, -32000, 'Origen no permitido'));
    }
    const ip = req.ip;
    if (keyLimiter.blocked(ip)) return res.status(429).json(rpcError(null, -32000, 'Demasiados intentos con claves no válidas. Espera unos minutos.'));
    const key = verifyKey(req.params.key || bearer(req));
    if (!key) {
        keyLimiter.fail(ip);
        res.set('WWW-Authenticate', 'Bearer realm="GameShow"');
        return res.status(401).json(rpcError(null, -32001, 'Clave de GameShow no válida o anulada. Crea una nueva en el backoffice: ⚙ Configuración › Claude.'));
    }
    if (overQuota(key.id)) return res.status(429).json(rpcError(null, -32000, 'Demasiadas peticiones seguidas: espera unos minutos.'));
    touchKey(key.id);
    const body = req.body;
    if (body === undefined || body === null || (typeof body !== 'object')) return res.status(400).json(rpcError(null, -32700, 'Se esperaba JSON'));
    const self = `${req.protocol}://${req.get('host')}`;
    try {
        const out = Array.isArray(body) ? (await Promise.all(body.map(m => handleMessage(m, key, self)))).filter(Boolean) : await handleMessage(body, key, self);
        if (out === null || (Array.isArray(out) && !out.length)) return res.status(202).end();
        res.json(out);
    } catch (e) {
        console.error('[claude] ' + (e.stack || e.message));
        res.status(500).json(rpcError(null, -32603, 'Error interno'));
    }
}
function mcpOther(req, res) {
    if (!ENABLED) return res.status(404).end();
    res.set('Allow', 'POST').status(405).json(rpcError(null, -32000, 'Este servidor solo responde a POST (sin streaming).'));
}

mcpRouter.post(['/', '/:key'], mcpPost);
mcpRouter.all(['/', '/:key'], mcpOther);

// ───────────────── backoffice ─────────────────

router.get('/claude/status', (req, res) => {
    if (!ENABLED) return res.json({ enabled: false });
    res.json({
        enabled: true,
        keys: loadKeys().keys.map(k => ({ id: k.id, name: k.name, createdAt: k.createdAt, lastUsed: k.lastUsed || null, calls: k.calls || 0 })),
        log: readSetting('claude_log', []).slice(0, 150),
    });
});
router.post('/claude/keys', (req, res) => {
    if (!ENABLED) return res.status(404).json({ error: 'No disponible en el kit offline' });
    const name = str(req.body && req.body.name).slice(0, 60) || 'Claude';
    const v = loadKeys();
    if (v.keys.length >= MAX_KEYS) return res.status(400).json({ error: `Ya hay ${MAX_KEYS} claves: anula alguna que no se use.` });
    const plain = 'gsc_' + crypto.randomBytes(24).toString('base64url');
    const id = 'c' + crypto.randomBytes(5).toString('hex');
    v.keys.push({ id, name, hash: hashOf(plain), createdAt: Date.now(), lastUsed: null, calls: 0 });
    saveKeys(v);
    res.json({ id, name, key: plain });
});
router.delete('/claude/keys/:id', (req, res) => {
    const v = loadKeys();
    const i = v.keys.findIndex(k => k.id === req.params.id);
    if (i < 0) return res.status(404).json({ error: 'No existe' });
    v.keys.splice(i, 1);
    saveKeys(v);
    callWindow.delete(req.params.id);
    res.json({ ok: true });
});

// Ventana de validar y criterios de la casa (backoffice, con sesión)
router.use(Reports.router);

module.exports = { router, mcpRouter, TOOLS, prepareContent, ENABLED };
