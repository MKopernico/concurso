// Medios para la conexión con Claude (routes/claude.js): subir (enlace de subida para el usuario o
// para Claude Code, y descarga desde una dirección de internet), ver (miniatura y hoja de
// miniaturas: Claude recibe la imagen), editar (recortar, encuadrar, girar, color…) y crear
// gráficos SVG.
//
// Las imágenes se tratan con jimp (JavaScript puro: el servidor no puede llevar librerías nativas).
// Se carga solo al usarla (tarda ~0,5 s) y no va en el kit offline (allí no hay conexión con Claude).
// Al guardar, las fotos siguen las reglas de shared/image-shrink.js: lado mayor ≤ 1920, opaca → JPEG
// 0,85, con transparencia → PNG (o WebP si el PNG pasa de 1 MB); se queda el original si es pequeño
// o no ahorra. El tipo de archivo se mira por su contenido, nunca por el nombre.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const http = require('http');
const https = require('https');
const dns = require('dns');
const net = require('net');
const express = require('express');
const multer = require('multer');
const { imageSize } = require('image-size');
const { db } = require('../db');
const { UPLOADS_DIR } = require('../paths');
const { sanitizeName, uniqueName, gameUploadUrls } = require('./uploads').helpers;
const Biblioteca = require('./claude-biblioteca');

const ENABLED = process.env.GAMESHOW_KIT !== '1';
const MAX_SIDE = 1920;
const LIMITS = { images: 10 * 1024 * 1024, audio: 30 * 1024 * 1024, videos: 50 * 1024 * 1024 };
const PHOTO_IN_MAX = 25 * 1024 * 1024; // fotos jpg/png/webp: se reducen al guardarlas, así que entran más grandes
const KIND_LABEL = { images: 'imagen', audio: 'audio', videos: 'vídeo' };
// Solo para las pruebas automáticas (descargar de un servidor local): nunca en producción
const ALLOW_LOCAL_FETCH = process.env.GAMESHOW_TEST_FETCH_LOCAL === '1';

const te = (msg) => Object.assign(new Error(msg), { toolError: true });
const str = (v) => (v === undefined || v === null) ? '' : String(v).trim();
const kb = (n) => n >= 1024 * 1024 ? (n / 1024 / 1024).toFixed(1).replace('.', ',') + ' MB' : Math.max(1, Math.round(n / 1024)) + ' KB';
let logHook = () => {};

// ───────────────── jimp (perezoso) y cola: una imagen a la vez ─────────────────

let _jimp = null;
async function jimp() {
    if (_jimp) return _jimp;
    let core, base;
    try { base = require('jimp'); core = require('@jimp/core'); }
    catch (e) { throw te('El tratamiento de imágenes no está disponible en este servidor.'); }
    let formats = base.defaultFormats;
    try { const webp = (await import('@jimp/wasm-webp')).default; formats = [...formats, webp]; }
    catch (e) { console.warn('[claude] WebP no disponible: ' + e.message); }
    _jimp = core.createJimp({ formats, plugins: base.defaultPlugins });
    return _jimp;
}
let chain = Promise.resolve();
function serial(fn) {
    const p = chain.then(fn, fn);
    chain = p.catch(() => {});
    return p;
}

// ───────────────── tipo real del archivo ─────────────────

function sniff(b) {
    if (!b || b.length < 4) return null;
    const a = (s, e) => b.toString('latin1', s, Math.min(e, b.length));
    if (b[0] === 0xFF && b[1] === 0xD8 && b[2] === 0xFF) return { kind: 'images', ext: '.jpg', mime: 'image/jpeg' };
    if (a(0, 8) === '\x89PNG\r\n\x1a\n') return { kind: 'images', ext: '.png', mime: 'image/png' };
    if (a(0, 6) === 'GIF87a' || a(0, 6) === 'GIF89a') return { kind: 'images', ext: '.gif', mime: 'image/gif' };
    if (a(0, 4) === 'RIFF' && a(8, 12) === 'WEBP') return { kind: 'images', ext: '.webp', mime: 'image/webp' };
    if (a(0, 4) === 'RIFF' && a(8, 12) === 'WAVE') return { kind: 'audio', ext: '.wav', mime: 'audio/wav' };
    if (a(0, 4) === 'OggS') return { kind: 'audio', ext: '.ogg', mime: 'audio/ogg' };
    if (a(0, 3) === 'ID3') return { kind: 'audio', ext: '.mp3', mime: 'audio/mpeg' };
    if (b[0] === 0xFF && (b[1] & 0xE0) === 0xE0) {
        if ((b[1] & 0x06) === 0) return { kind: 'audio', ext: '.aac', mime: 'audio/aac' };   // ADTS
        return { kind: 'audio', ext: '.mp3', mime: 'audio/mpeg' };
    }
    if (a(4, 8) === 'ftyp') {
        const brand = a(8, 12);
        if (/^M4[ABP]/.test(brand)) return { kind: 'audio', ext: '.m4a', mime: 'audio/mp4' };
        if (brand === 'qt  ') return null; // .mov: los navegadores no lo reproducen bien
        return { kind: 'videos', ext: '.mp4', mime: 'video/mp4' };
    }
    if (b[0] === 0x1A && b[1] === 0x45 && b[2] === 0xDF && b[3] === 0xA3) return { kind: 'videos', ext: '.webm', mime: 'video/webm' };
    const head = b.toString('utf8', 0, Math.min(b.length, 4096)).replace(/^﻿/, '').trimStart();
    if (head.startsWith('<') && /<svg[\s>]/i.test(head)) return { kind: 'images', ext: '.svg', mime: 'image/svg+xml' };
    return null;
}
function looksHtml(b) {
    const head = b.toString('utf8', 0, Math.min(b.length, 1024)).trimStart().toLowerCase();
    return head.startsWith('<!doctype html') || head.startsWith('<html') || head.startsWith('<head');
}
// PNG animado (acTL antes de IDAT) o WebP animado (VP8X con la marca de animación): se quedan tal cual
function isAnimated(b, ext) {
    if (ext === '.png') { const i = b.indexOf('acTL'), j = b.indexOf('IDAT'); return i > 0 && (j < 0 || i < j); }
    if (ext === '.webp') return b.toString('latin1', 12, 16) === 'VP8X' && (b[20] & 0x02) !== 0;
    return false;
}

// ───────────────── SVG: solo dibujo, nada que se ejecute ni se cargue de fuera ─────────────────

function cleanSvg(text) {
    let s = String(text || '').replace(/^﻿/, '').trim().replace(/^<\?xml[^>]*\?>\s*/i, '');
    if (Buffer.byteLength(s) > 2 * 1024 * 1024) throw te('El SVG pasa de 2 MB.');
    if (!/^<svg[\s>]/i.test(s) || !/<\/svg>\s*$/i.test(s)) throw te('Tiene que ser un SVG completo: empieza por «<svg …» y acaba en «</svg>».');
    const BAD = [
        [/<script/i, 'scripts'], [/<foreignObject/i, 'foreignObject'], [/<(iframe|embed|object|audio|video|image\s[^>]*href\s*=\s*["']https?:)/i, 'contenido externo'],
        [/<!(ENTITY|DOCTYPE)/i, 'DOCTYPE/ENTITY'], [/<[^>]*\son[a-z]+\s*=/i, 'atributos on…'], [/javascript:/i, 'javascript:'], [/@import/i, '@import'],
    ];
    for (const [re, what] of BAD) if (re.test(s)) throw te(`El SVG no puede llevar ${what}: solo dibujo (formas, texto, degradados, imágenes incrustadas en data:).`);
    const okRef = (v) => v.startsWith('#') || /^data:image\/(png|jpeg|gif|webp);base64,/i.test(v);
    for (const m of s.matchAll(/(?:xlink:)?href\s*=\s*(["'])(.*?)\1/gi)) if (!okRef(m[2].trim())) throw te(`El SVG enlaza «${m[2].slice(0, 60)}»: solo se admiten referencias internas (#id) o imágenes incrustadas (data:image/…;base64).`);
    for (const m of s.matchAll(/url\(\s*(['"]?)(.*?)\1\s*\)/gi)) if (!okRef(m[2].trim())) throw te(`El SVG usa url(${m[2].slice(0, 60)}): solo url(#id).`);
    const open = /^<svg\b[^>]*>/i.exec(s)[0];
    let fixed = open;
    if (!/\sxmlns\s*=/.test(open)) fixed = fixed.replace(/^<svg/i, '<svg xmlns="http://www.w3.org/2000/svg"');
    if (/xlink:/i.test(s) && !/xmlns:xlink\s*=/.test(open)) fixed = fixed.replace(/^<svg/i, '<svg xmlns:xlink="http://www.w3.org/1999/xlink"');
    s = s.replace(open, fixed);
    const buf = Buffer.from(s, 'utf8');
    let d = null; try { d = imageSize(buf); } catch {}
    if (!d || !d.width || !d.height) throw te('Al SVG le faltan medidas: pon viewBox="0 0 1920 1080" (o width y height).');
    return { buffer: buf, width: d.width, height: d.height };
}

// ───────────────── guardar en la biblioteca ─────────────────

function hasAlpha(img) {
    const d = img.bitmap.data;
    for (let i = 3; i < d.length; i += 4) if (d[i] < 255) return true;
    return false;
}

// Mismas reglas que shared/image-shrink.js
async function shrink(buf, type) {
    if (type.ext === '.gif' || type.ext === '.svg' || isAnimated(buf, type.ext)) return null;
    const J = await jimp();
    let img; try { img = await J.read(buf); } catch { return null; }
    const w = img.bitmap.width, h = img.bitmap.height;
    const big = Math.max(w, h) > MAX_SIDE;
    if (!big && buf.length <= 200 * 1024) return null;
    if (big) img.scaleToFit({ w: MAX_SIDE, h: MAX_SIDE });
    return encode(img, { original: buf, resized: big, from: [w, h] });
}
async function encode(img, { original, resized, from, format } = {}) {
    let out, ext;
    const alpha = hasAlpha(img);
    if (format === 'jpg' || (!format && !alpha)) {
        if (alpha) flatten(img, 0xffffffff);
        out = await img.getBuffer('image/jpeg', { quality: 85 }); ext = '.jpg';
    } else if (format === 'webp') {
        out = await img.getBuffer('image/webp', { quality: 85 }); ext = '.webp';
    } else {
        out = await img.getBuffer('image/png'); ext = '.png';
        if (!format && out.length > 1024 * 1024) {
            try { const wb = await img.getBuffer('image/webp', { quality: 85 }); if (wb.length < out.length) { out = wb; ext = '.webp'; } } catch {}
        }
    }
    if (original && !resized && out.length >= original.length * 0.9) return null; // no ahorra: el original
    const nw = img.bitmap.width, nh = img.bitmap.height;
    const note = original ? `${from ? from[0] + '×' + from[1] + ' → ' : ''}${nw}×${nh} px, ${kb(original.length)} → ${kb(out.length)}` : '';
    return { buffer: out, ext, width: nw, height: nh, note };
}
// Pinta la imagen sobre un color (la transparencia desaparece)
function flatten(img, rgba) {
    const d = img.bitmap.data;
    const br = (rgba >>> 24) & 255, bg = (rgba >>> 16) & 255, bb = (rgba >>> 8) & 255;
    for (let i = 0; i < d.length; i += 4) {
        const a = d[i + 3] / 255;
        if (a === 1) continue;
        d[i] = Math.round(d[i] * a + br * (1 - a)); d[i + 1] = Math.round(d[i + 1] * a + bg * (1 - a)); d[i + 2] = Math.round(d[i + 2] * a + bb * (1 - a)); d[i + 3] = 255;
    }
}

// Guarda un archivo (Buffer) o una ruta temporal (se mueve) en la biblioteca. nameHint: nombre original.
async function saveMedia(src, nameHint, { svgClean = true, dedupe = true } = {}) {
    const fromPath = typeof src === 'string' ? src : null;
    let buf = fromPath ? null : src;
    let head = buf;
    if (fromPath) {
        const fd = fs.openSync(fromPath, 'r');
        try { head = Buffer.alloc(4096); head = head.subarray(0, fs.readSync(fd, head, 0, 4096, 0)); } finally { fs.closeSync(fd); }
    }
    const type = sniff(head);
    if (!type) {
        if (looksHtml(head)) throw te(`«${nameHint}» es una página web, no un archivo. Hace falta el enlace directo a la imagen, audio o vídeo.`);
        throw te(`«${nameHint}» no es un formato admitido (imágenes jpg, png, gif, webp o svg; audios mp3, m4a, wav, ogg o aac; vídeos mp4 o webm).`);
    }
    const size = fromPath ? fs.statSync(fromPath).size : buf.length;
    const max = type.kind === 'images' && /\.(jpg|png|webp)$/.test(type.ext) ? PHOTO_IN_MAX : LIMITS[type.kind];
    if (size > max) throw te(`«${nameHint}» pesa ${kb(size)}: el máximo para ${type.ext === '.svg' || type.ext === '.gif' ? type.ext.slice(1).toUpperCase() : KIND_LABEL[type.kind]} es ${kb(max)}.`);

    let out = null, note = '', width, height;
    if (type.kind === 'images') {
        if (!buf) buf = fs.readFileSync(fromPath);
        if (type.ext === '.svg') {
            if (svgClean) { const c = cleanSvg(buf.toString('utf8')); buf = c.buffer; }
        } else {
            const r = await serial(() => shrink(buf, type));
            if (r) { out = r; note = 'reducida: ' + r.note; }
        }
    }
    // ¿Ya está en la biblioteca idéntico? Entonces no se guarda otra copia (ni del archivo tal cual llega ni del reducido)
    if (dedupe) {
        const probes = [];
        const probe = (b) => probes.push({ size: b.length, sha: crypto.createHash('sha256').update(b).digest('hex') });
        if (out) probe(out.buffer);
        if (buf) probe(buf);
        else if (!out) probes.push({ size, sha: await Biblioteca.sha256File(fromPath, size, fs.statSync(fromPath).mtimeMs) });
        const same = await Biblioteca.findIdentical(type.kind, probes);
        if (same) {
            const r = { url: same.url, kind: type.kind, size_kb: Math.max(1, Math.round(same.size / 1024)), ya_existia: true, note: `Ya estaba en la biblioteca como ${same.name}: no se ha guardado otra copia, usa esa dirección.${Biblioteca._test.goodName(same.name) ? '' : ' (Su nombre no dice nada: si quieres, «renombrar_medio».)'}` };
            if (type.kind === 'images') { try { const d = imageSize(fs.readFileSync(same.abs)); r.width = d.width; r.height = d.height; } catch {} }
            return r;
        }
    }
    const { base } = sanitizeName(nameHint || 'archivo');
    const ext = out ? out.ext : type.ext;
    const dir = path.join(UPLOADS_DIR, type.kind);
    fs.mkdirSync(dir, { recursive: true });
    const name = uniqueName(dir, base, ext);
    const dest = path.join(dir, name);
    if (out) fs.writeFileSync(dest, out.buffer);
    else if (buf) fs.writeFileSync(dest, buf);
    else { try { fs.renameSync(fromPath, dest); } catch { fs.copyFileSync(fromPath, dest); } }
    const result = { url: `/uploads/${type.kind}/${name}`, kind: type.kind, size_kb: Math.round(fs.statSync(dest).size / 1024) };
    if (type.kind === 'images') {
        if (out) { width = out.width; height = out.height; }
        else { try { const d = imageSize(buf || fs.readFileSync(dest)); width = d.width; height = d.height; } catch {} }
        if (width) { result.width = width; result.height = height; }
    }
    if (note) result.note = note;
    return result;
}

// ───────────────── leer de la biblioteca ─────────────────

function uploadPath(url) {
    let rel;
    try { rel = decodeURIComponent(String(url)); } catch { rel = String(url); }
    rel = rel.replace(/^https?:\/\/[^/]+/i, '');
    const m = /^\/uploads\/(images|audio|videos)\/([^/\\]+)$/.exec(rel);
    if (!m || m[2].startsWith('.')) return null;
    return { kind: m[1], name: m[2], file: path.join(UPLOADS_DIR, m[1], m[2]), url: `/uploads/${m[1]}/${m[2]}` };
}
function libraryFile(url) {
    const p = uploadPath(url);
    if (!p) throw te(`«${str(url)}» no es una dirección de la biblioteca (/uploads/images|audio|videos/…). Usa «listar_medios».`);
    let st; try { st = fs.statSync(p.file); } catch { st = null; }
    if (!st || !st.isFile()) throw te(`«${p.url}» no está en la biblioteca. Usa «listar_medios».`);
    return { ...p, size: st.size };
}
function usedBy(url) {
    const out = [];
    for (const g of db.prepare('SELECT id, name FROM games').all()) {
        const urls = gameUploadUrls(g.id);
        if (urls && [...urls].some(x => { try { return decodeURIComponent(x) === url; } catch { return x === url; } })) out.push(g.name);
    }
    return out;
}

// Vista previa en JPEG (la transparencia se ve sobre gris) para que Claude la vea
async function preview(J, img, maxSide) {
    const p = img.clone();
    if (Math.max(p.bitmap.width, p.bitmap.height) > maxSide) p.scaleToFit({ w: maxSide, h: maxSide });
    if (hasAlpha(p)) checker(p);
    return (await p.getBuffer('image/jpeg', { quality: 80 })).toString('base64');
}
// Cuadros grises de fondo donde es transparente
function checker(img) {
    const d = img.bitmap.data, w = img.bitmap.width;
    for (let i = 0; i < d.length; i += 4) {
        const a = d[i + 3] / 255;
        if (a === 1) continue;
        const px = (i / 4) % w, py = Math.floor(i / 4 / w);
        const c = ((Math.floor(px / 12) + Math.floor(py / 12)) % 2) ? 200 : 160;
        d[i] = Math.round(d[i] * a + c * (1 - a)); d[i + 1] = Math.round(d[i + 1] * a + c * (1 - a)); d[i + 2] = Math.round(d[i + 2] * a + c * (1 - a)); d[i + 3] = 255;
    }
}

// ───────────────── hoja de miniaturas (números dibujados a mano: sin fuentes) ─────────────────

const GLYPHS = {
    0: '111101101101111', 1: '010110010010111', 2: '111001111100111', 3: '111001111001111', 4: '101101111001001',
    5: '111100111001111', 6: '111100111101111', 7: '111001010010010', 8: '111101111101111', 9: '111101111001111',
    S: '111100111001111', V: '101101101101010', G: '111100101101111', '?': '111001011000010',
};
function fillRect(img, x, y, w, h, r, g, b) {
    const W = img.bitmap.width, H = img.bitmap.height, d = img.bitmap.data;
    for (let yy = Math.max(0, y); yy < Math.min(H, y + h); yy++) {
        for (let xx = Math.max(0, x); xx < Math.min(W, x + w); xx++) {
            const i = (yy * W + xx) * 4; d[i] = r; d[i + 1] = g; d[i + 2] = b; d[i + 3] = 255;
        }
    }
}
function drawText(img, text, x, y, scale) {
    let cx = x;
    for (const ch of String(text)) {
        const gl = GLYPHS[ch];
        if (gl) for (let i = 0; i < 15; i++) if (gl[i] === '1') fillRect(img, cx + (i % 3) * scale, y + Math.floor(i / 3) * scale, scale, scale, 255, 255, 255);
        cx += 4 * scale;
    }
    return cx - x - scale;
}
function label(img, text, x, y, scale = 4) {
    const w = String(text).length * 4 * scale - scale;
    fillRect(img, x, y, w + 2 * scale, 5 * scale + 2 * scale, 0, 0, 0);
    drawText(img, text, x + scale, y + scale, scale);
}

async function contactSheet(files, cols) {
    const J = await jimp();
    const TILE = 220, PAD = 8;
    cols = Math.max(2, Math.min(6, cols || 5));
    const rows = Math.ceil(files.length / cols);
    const sheet = new J({ width: cols * TILE + (cols + 1) * PAD, height: rows * TILE + (rows + 1) * PAD, color: 0x22222cff });
    for (let i = 0; i < files.length; i++) {
        const x = PAD + (i % cols) * (TILE + PAD), y = PAD + Math.floor(i / cols) * (TILE + PAD);
        fillRect(sheet, x, y, TILE, TILE, 52, 52, 64);
        const f = files[i];
        let drawn = false;
        if (!/\.svg$/i.test(f.name)) {
            try {
                const im = await J.read(fs.readFileSync(f.file));
                im.scaleToFit({ w: TILE, h: TILE });
                if (hasAlpha(im)) checker(im);
                sheet.composite(im, x + Math.round((TILE - im.bitmap.width) / 2), y + Math.round((TILE - im.bitmap.height) / 2));
                drawn = true;
            } catch {}
        }
        if (!drawn) { fillRect(sheet, x + 60, y + 90, 100, 40, 90, 90, 110); drawText(sheet, /\.svg$/i.test(f.name) ? 'SVG' : '?', x + 80, y + 100, 5); }
        label(sheet, i + 1, x + 4, y + 4);
    }
    return (await sheet.getBuffer('image/jpeg', { quality: 80 })).toString('base64');
}

// ───────────────── editar ─────────────────

const ALIGN = { centro: { x: 0.5, y: 0.5 }, arriba: { x: 0.5, y: 0 }, abajo: { x: 0.5, y: 1 }, izquierda: { x: 0, y: 0.5 }, derecha: { x: 1, y: 0.5 } };
function ratio(v) {
    const m = /^\s*(\d+(?:[.,]\d+)?)\s*[:x×/]\s*(\d+(?:[.,]\d+)?)\s*$/.exec(str(v));
    if (!m) throw te(`Proporción «${str(v)}» no válida: usa por ejemplo "16:9", "4:3" o "1:1".`);
    const r = parseFloat(m[1].replace(',', '.')) / parseFloat(m[2].replace(',', '.'));
    if (!(r > 0.1 && r < 10)) throw te(`Proporción «${str(v)}» fuera de rango.`);
    return r;
}
function hexColor(v, dflt) {
    const s = str(v).toLowerCase();
    if (!s) return dflt;
    if (s === 'transparente' || s === 'transparent') return 0x00000000;
    const m = /^#?([0-9a-f]{6})$/.exec(s);
    if (!m) throw te(`Color «${s}» no válido: usa "#rrggbb" o "transparente".`);
    return (parseInt(m[1], 16) * 256 + 255) >>> 0;
}
const n = (v, lo, hi, what) => {
    const x = Number(v);
    if (!Number.isFinite(x) || x < lo || x > hi) throw te(`${what}: tiene que ser un número entre ${lo} y ${hi}.`);
    return x;
};

// Rectángulo en px, o en fracciones (0-1) si todos los valores lo son; recortado a la imagen
function zoneOf(z, W, H, where) {
    const vals = [z && z.x, z && z.y, z && z.ancho, z && z.alto].map(Number);
    if (vals.some(v => !Number.isFinite(v) || v < 0)) throw te(`${where}: hacen falta x, y, ancho y alto.`);
    const frac = vals.every(v => v <= 1);
    let [x, y, w, h] = frac ? [vals[0] * W, vals[1] * H, vals[2] * W, vals[3] * H] : vals;
    if (x + w > W + 2 || y + h > H + 2) throw te(`${where}: la zona se sale de la imagen (${W}×${H}).`);
    x = Math.round(x); y = Math.round(y); w = Math.round(Math.min(w, W - x)); h = Math.round(Math.min(h, H - y));
    if (w < 4 || h < 4) throw te(`${where}: la zona se sale de la imagen (${W}×${H}) o es demasiado pequeña.`);
    return { x, y, w, h };
}

function applyOp(J, img, op, i) {
    if (!op || typeof op !== 'object') throw te(`Operación ${i + 1}: tiene que ser un objeto { op: … }.`);
    const W = img.bitmap.width, H = img.bitmap.height;
    const where = `Operación ${i + 1} («${str(op.op)}»)`;
    switch (str(op.op)) {
        case 'recortar': { const z = zoneOf(op, W, H, where); img.crop(z); return; }
        case 'tapar': { // rectángulo de color (p. ej. encima de un texto que da la respuesta)
            const z = zoneOf(op, W, H, where);
            const c = hexColor(op.color, 0x000000ff);
            fillRect(img, z.x, z.y, z.w, z.h, (c >>> 24) & 255, (c >>> 16) & 255, (c >>> 8) & 255);
            return;
        }
        case 'encuadrar': { // recorta a una proporción sin deformar
            const r = ratio(op.proporcion);
            const a = ALIGN[str(op.foco) || 'centro'];
            if (!a) throw te(`${where}: foco «${str(op.foco)}» no válido (centro, arriba, abajo, izquierda, derecha).`);
            let w = W, h = Math.round(W / r);
            if (h > H) { h = H; w = Math.round(H * r); }
            img.crop({ x: Math.round((W - w) * a.x), y: Math.round((H - h) * a.y), w, h });
            return;
        }
        case 'redimensionar': {
            const w = op.ancho != null ? n(op.ancho, 8, MAX_SIDE, `${where} ancho`) : null;
            const h = op.alto != null ? n(op.alto, 8, MAX_SIDE, `${where} alto`) : null;
            if (!w && !h) throw te(`${where}: indica ancho, alto o los dos (se ajusta dentro sin deformar).`);
            img.scaleToFit({ w: w || Math.round(h * W / H), h: h || Math.round(w * H / W) });
            return;
        }
        case 'rellenar': { // a una proporción añadiendo bandas de color (no recorta nada)
            const r = ratio(op.proporcion);
            const color = hexColor(op.color, 0x000000ff);
            let w = W, h = Math.round(W / r);
            if (h < H) { h = H; w = Math.round(H * r); }
            const canvas = new J({ width: w, height: h, color });
            canvas.composite(img, Math.round((w - W) / 2), Math.round((h - H) / 2));
            img.bitmap = canvas.bitmap;
            return;
        }
        case 'girar': {
            const g = Number(op.grados);
            if (![90, 180, 270, -90].includes(g)) throw te(`${where}: grados = 90, 180 o 270 (en el sentido del reloj).`);
            img.rotate({ deg: -g });
            return;
        }
        case 'voltear': {
            const e = str(op.eje) || 'horizontal';
            if (e !== 'horizontal' && e !== 'vertical') throw te(`${where}: eje = horizontal (espejo) o vertical.`);
            img.flip({ horizontal: e === 'horizontal', vertical: e === 'vertical' });
            return;
        }
        case 'brillo': img.brightness(1 + n(op.valor, -1, 1, `${where} valor`)); return;
        case 'contraste': img.contrast(n(op.valor, -0.95, 0.95, `${where} valor`)); return;
        case 'grises': img.greyscale(); return;
        case 'desenfocar': {
            const r = Math.round(n(op.radio != null ? op.radio : 8, 1, 60, `${where} radio`));
            if (!op.zona) { img.blur(r); return; }
            const z = zoneOf(op.zona, W, H, where + ' zona');
            const part = img.clone().crop(z).blur(r);
            img.composite(part, z.x, z.y);
            return;
        }
        case 'pixelar': {
            const t = Math.round(n(op.tamano != null ? op.tamano : 16, 2, 200, `${where} tamano`));
            if (!op.zona) { img.pixelate(t); return; }
            const z = zoneOf(op.zona, W, H, where + ' zona');
            img.pixelate({ size: t, x: z.x, y: z.y, w: z.w, h: z.h });
            return;
        }
        case 'quitar_bordes': img.autocrop({ tolerance: 0.02 }); return;
        case 'fondo': flatten(img, (hexColor(op.color, 0xffffffff) | 0xff) >>> 0); return;
        default:
            throw te(`${where}: no existe. Operaciones: recortar, encuadrar, redimensionar, rellenar, girar, voltear, brillo, contraste, grises, desenfocar, pixelar, tapar, quitar_bordes, fondo.`);
    }
}

// ───────────────── descargar de internet (sin redes internas) ─────────────────

function privateIp(ip) {
    if (net.isIPv4(ip)) {
        const [a, b] = ip.split('.').map(Number);
        return a === 0 || a === 10 || a === 127 || (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31)
            || (a === 192 && b === 168) || (a === 192 && b === 0) || (a === 198 && (b === 18 || b === 19)) || a >= 224;
    }
    const s = ip.toLowerCase();
    if (s === '::' || s === '::1') return true;
    const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(s);
    if (mapped) return privateIp(mapped[1]);
    return /^(fc|fd|fe8|fe9|fea|feb|ff)/.test(s) || s.startsWith('64:ff9b:') || s.startsWith('2001:db8');
}
function safeLookup(host, opts, cb) {
    dns.lookup(host, { all: true }, (err, list) => {
        if (err) return cb(err);
        if (!ALLOW_LOCAL_FETCH && list.some(a => privateIp(a.address))) return cb(Object.assign(new Error('blocked'), { code: 'EBLOCKED' }));
        if (opts && opts.all) return cb(null, list);
        cb(null, list[0].address, list[0].family);
    });
}
// Enlaces de compartir habituales → descarga directa
function directUrl(u) {
    let m = /^https?:\/\/drive\.google\.com\/(?:file\/d\/([\w-]+)|open\?id=([\w-]+)|uc\?(?:.*&)?id=([\w-]+))/i.exec(u);
    if (m) return `https://drive.usercontent.google.com/download?id=${m[1] || m[2] || m[3]}&export=download&confirm=t`;
    m = /^(https?:\/\/(?:www\.)?dropbox\.com\/.+?)(\?.*)?$/i.exec(u);
    if (m) { const q = new URLSearchParams((m[2] || '').slice(1)); q.delete('dl'); q.set('raw', '1'); return m[1] + '?' + q; }
    return u;
}
function fetchUrl(url, maxBytes, depth = 0) {
    return new Promise((resolve, reject) => {
        let u;
        try { u = new URL(url); } catch { return reject(te(`«${url}» no es una dirección válida.`)); }
        if (!/^https?:$/.test(u.protocol)) return reject(te('Solo direcciones http(s).'));
        if (u.username || u.password) return reject(te('La dirección no puede llevar usuario ni contraseña.'));
        const port = u.port ? Number(u.port) : (u.protocol === 'https:' ? 443 : 80);
        if (!ALLOW_LOCAL_FETCH && port !== 80 && port !== 443) return reject(te('Solo direcciones de los puertos normales (80/443).'));
        // Con una IP escrita tal cual no se pregunta al DNS (safeLookup no se llama): se mira aquí
        const literal = u.hostname.replace(/^\[|\]$/g, '');
        if (!ALLOW_LOCAL_FETCH && net.isIP(literal) && privateIp(literal)) return reject(te('Esa dirección es de una red interna: no se puede descargar.'));
        const mod = u.protocol === 'https:' ? https : http;
        const req = mod.get(u, { lookup: safeLookup, agent: false, timeout: 20000, headers: { 'User-Agent': 'Mozilla/5.0 (compatible; GameShow/1.0)', Accept: '*/*' } }, (res) => {
            if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location) {
                res.resume();
                if (depth >= 5) return reject(te('Demasiadas redirecciones.'));
                let next; try { next = new URL(res.headers.location, u).href; } catch { return reject(te('Redirección no válida.')); }
                return resolve(fetchUrl(next, maxBytes, depth + 1));
            }
            if (res.statusCode !== 200) { res.resume(); return reject(te(`La web respondió ${res.statusCode}${res.statusCode === 403 || res.statusCode === 401 ? ' (no deja descargar: ¿es privado?)' : ''}.`)); }
            const len = Number(res.headers['content-length'] || 0);
            if (len > maxBytes) { req.destroy(); return reject(te(`El archivo pesa ${kb(len)}: el máximo es ${kb(maxBytes)}.`)); }
            const chunks = []; let got = 0;
            res.on('data', (c) => { got += c.length; if (got > maxBytes) { req.destroy(); reject(te(`El archivo pasa de ${kb(maxBytes)}.`)); } else chunks.push(c); });
            res.on('end', () => resolve({ buffer: Buffer.concat(chunks), url: u.href, disposition: res.headers['content-disposition'] || '' }));
            res.on('error', (e) => reject(te('Se cortó la descarga: ' + e.message)));
        });
        req.on('timeout', () => req.destroy(Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' })));
        req.on('error', (e) => reject(e.toolError ? e : te(e.code === 'EBLOCKED' ? 'Esa dirección es de una red interna: no se puede descargar.'
            : e.code === 'ETIMEDOUT' ? 'La web tardó demasiado en responder.' : e.code === 'ENOTFOUND' ? `No existe el sitio «${u.hostname}».` : 'No se pudo descargar: ' + e.message)));
    });
}
function nameFrom(disposition, url) {
    let m = /filename\*\s*=\s*UTF-8''([^;]+)/i.exec(disposition);
    if (m) { try { return decodeURIComponent(m[1]); } catch {} }
    m = /filename\s*=\s*"?([^";]+)"?/i.exec(disposition);
    if (m) return m[1];
    try { const last = decodeURIComponent(new URL(url).pathname.split('/').filter(Boolean).pop() || ''); if (last && last !== 'download') return last; } catch {}
    return 'descarga';
}

// ───────────────── enlaces de subida ─────────────────

const links = new Map(); // token → { keyName, note, created, expires, files: [], bytes }
const LINK_MAX_FILES = 500, LINK_MAX_BYTES = 2 * 1024 * 1024 * 1024;
function purgeLinks() { const now = Date.now(); for (const [t, l] of links) if (l.expires < now) links.delete(t); }
function getLink(token) {
    purgeLinks();
    return (typeof token === 'string' && /^[\w-]{20,60}$/.test(token)) ? links.get(token) || null : null;
}
function tokenOf(v) {
    const s = str(v);
    const m = /\/subir\/([\w-]{20,60})/.exec(s);
    return m ? m[1] : s;
}

// Enlaces de descarga de un juego entero (.zip): «exportar_juego». Solo en memoria.
const exportLinks = new Map(); // token → { gameId, sinMedios, expires }
function purgeExports() { const now = Date.now(); for (const [k, l] of exportLinks) if (l.expires < now) exportLinks.delete(k); }
const exportRouter = express.Router();
exportRouter.get('/:token', (req, res) => {
    res.set('Cache-Control', 'no-store'); res.set('Referrer-Policy', 'no-referrer'); res.set('X-Robots-Tag', 'noindex');
    if (!ENABLED) return res.status(404).send('No disponible en el kit offline');
    purgeExports();
    const l = /^[\w-]{20,60}$/.test(req.params.token) ? exportLinks.get(req.params.token) : null;
    if (!l) return res.status(410).json({ error: 'Este enlace de descarga ha caducado: pide otro con «exportar_juego».' });
    const { collectGameExport, writeGameZip } = require('./transfer').helpers;
    const exp = collectGameExport(l.gameId);
    if (!exp) return res.status(404).json({ error: 'juego no encontrado' });
    if (l.sinMedios) { exp.entries = {}; exp.manifest.files = {}; exp.manifest.missing = []; }
    res.attachment(exp.fileName);
    writeGameZip(exp, res).on('error', (err) => { console.error('[exportar_juego]', err); res.destroy(err); });
});

const TMP_DIR = path.join(UPLOADS_DIR, '..', 'tmp-claude');
const linkUpload = multer({
    storage: multer.diskStorage({
        destination: (req, file, cb) => { fs.mkdir(TMP_DIR, { recursive: true }, (e) => cb(e, TMP_DIR)); },
        filename: (req, file, cb) => cb(null, crypto.randomBytes(12).toString('hex')),
    }),
    limits: { fileSize: LIMITS.videos, files: 20 },
});

const linkRouter = express.Router();
function linkOr410(req, res, next) {
    if (!ENABLED) return res.status(404).send('No disponible en el kit offline');
    res.set('Cache-Control', 'no-store');
    res.set('Referrer-Policy', 'no-referrer');
    res.set('X-Robots-Tag', 'noindex');
    req.link = getLink(req.params.token);
    if (!req.link) return req.method === 'GET' && !req.path.endsWith('/estado')
        ? res.status(410).type('html').send('<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width"><body style="font-family:system-ui;background:#14141c;color:#eee;padding:40px;text-align:center"><h2>Este enlace de subida ha caducado</h2><p>Pídele a Claude uno nuevo.</p>')
        : res.status(410).json({ ok: false, error: 'Este enlace de subida ha caducado: pide uno nuevo a Claude.' });
    next();
}
linkRouter.get('/:token', linkOr410, (req, res) => res.sendFile(path.join(__dirname, '..', 'public', 'subir', 'index.html')));
linkRouter.get('/:token/estado', linkOr410, (req, res) => {
    const l = req.link;
    res.json({ ok: true, expires: l.expires, note: l.note, files: l.files.map(f => ({ name: f.original, url: f.url, kind: f.kind })) });
});
linkRouter.post('/:token', linkOr410, (req, res) => {
    linkUpload.array('file', 20)(req, res, async (err) => {
        const tmp = (req.files || []).map(f => f.path);
        const cleanup = () => tmp.forEach(p => fs.rm(p, { force: true }, () => {}));
        if (err) { cleanup(); return res.status(400).json({ ok: false, error: err.code === 'LIMIT_FILE_SIZE' ? 'Un archivo pasa de 50 MB.' : err.code === 'LIMIT_FILE_COUNT' ? 'Máximo 20 archivos por envío.' : err.message }); }
        const l = req.link;
        const results = [];
        for (const f of req.files || []) {
            let original = f.originalname;
            try { original = Buffer.from(f.originalname, 'latin1').toString('utf8'); } catch {}
            if (l.files.length >= LINK_MAX_FILES || l.bytes + f.size > LINK_MAX_BYTES) { results.push({ name: original, error: 'El enlace ya ha recibido el máximo de archivos.' }); continue; }
            try {
                const r = await saveMedia(f.path, path.basename(original).replace(/\.[^.]+$/, ''));
                l.files.push({ original, ...r, at: Date.now() }); l.bytes += f.size;
                results.push({ name: original, ...r });
            } catch (e) {
                results.push({ name: original, error: e.toolError ? e.message : 'No se pudo guardar.' });
                if (!e.toolError) console.error('[claude] subida: ' + (e.stack || e.message));
            }
        }
        cleanup();
        const ok = results.filter(r => !r.error);
        if (ok.length) logHook({ key: l.keyName, tool: 'subida', ok: true, summary: `${ok.length} archivo${ok.length > 1 ? 's' : ''} por enlace: ${ok.map(r => r.url.split('/').pop()).slice(0, 5).join(', ')}${ok.length > 5 ? '…' : ''}` });
        res.json({ ok: !!ok.length || !results.length, files: results });
    });
});

// ───────────────── herramientas para Claude ─────────────────

const imageContent = (data) => ({ type: 'image', data, mimeType: 'image/jpeg' });
const textContent = (obj) => ({ type: 'text', text: typeof obj === 'string' ? obj : JSON.stringify(obj) });

function listImages(a) {
    const urls = Array.isArray(a.urls) ? a.urls : null;
    if (urls && urls.length) return urls.slice(0, 30).map(libraryFile).filter(f => f.kind === 'images');
    const words = str(a.buscar).toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').split(/[^a-z0-9ñ]+/).filter(Boolean);
    const dir = path.join(UPLOADS_DIR, 'images');
    let names = []; try { names = fs.readdirSync(dir); } catch {}
    const files = [];
    for (const nm of names) {
        if (nm.startsWith('.') || !words.every(w => nm.toLowerCase().includes(w))) continue;
        let st; try { st = fs.statSync(path.join(dir, nm)); } catch { continue; }
        if (st.isFile()) files.push({ kind: 'images', name: nm, file: path.join(dir, nm), url: `/uploads/images/${nm}`, size: st.size, mtime: st.mtimeMs });
    }
    files.sort((x, y) => y.mtime - x.mtime);
    return files;
}

const TOOLS = [
    {
        name: 'enlace_subida', title: 'Enlace para subir archivos', mutates: true,
        description: 'Crea un enlace temporal para subir archivos a la biblioteca. Dáselo al usuario cuando te pase fotos, audios o vídeos en el chat (tú no puedes subir esos adjuntos): lo abre, arrastra los archivos o una carpeta y te avisa. Si trabajas con archivos en el ordenador (Claude Code, Cowork), súbelos tú con curl al mismo enlace. Luego «ver_subidas».',
        inputSchema: { type: 'object', properties: { horas: { type: 'number', description: 'Validez en horas (1-24, por defecto 2)' }, nota: { type: 'string', description: 'Qué hay que subir (sale en la página), p. ej. «Fotos del juego de la Prehistoria»' } } },
        run: async (a, ctx) => {
            const horas = Math.max(1, Math.min(24, Number(a.horas) || 2));
            purgeLinks();
            const token = crypto.randomBytes(18).toString('base64url');
            links.set(token, { keyName: ctx.key ? ctx.key.name : '', note: str(a.nota).slice(0, 200), created: Date.now(), expires: Date.now() + horas * 3600e3, files: [], bytes: 0 });
            const url = `${ctx.origin}/subir/${token}`;
            ctx.log = { summary: `Enlace de subida (${horas} h)${a.nota ? ': ' + str(a.nota).slice(0, 80) : ''}` };
            return {
                url, caduca: new Date(Date.now() + horas * 3600e3).toISOString(),
                para_el_usuario: 'Abre el enlace, arrastra los archivos (o una carpeta entera) y avísame cuando acabe. Las fotos se reducen solas.',
                curl: `curl -F "file=@foto1.jpg" -F "file=@foto2.png" ${url}`,
                curl_carpeta: `for f in carpeta/*; do curl -s -F "file=@$f" ${url}; done`,
                limites: 'Hasta 20 archivos por envío; fotos 25 MB (se reducen solas), GIF y SVG 10 MB, audios 30 MB, vídeos 50 MB.',
            };
        },
    },
    {
        name: 'exportar_juego', title: 'Enlace para bajar un juego (.zip)', readOnly: true,
        description: 'Crea un enlace temporal para descargar un juego completo en .zip (el mismo que «Exportar .zip» del backoffice) sin que el usuario tenga que exportarlo. Sirve para ensayarlo en local con «tools/tests/ensayo-juego.js --zip» (Claude Code): bájalo con curl a una carpeta temporal y bórralo al acabar. Con «sin_medios» el zip lleva solo rondas y preguntas (kilobytes) y vale para comprobar puntos y flujo; con medios (por defecto) lleva también fotos, audios y vídeos, para las capturas.',
        inputSchema: { type: 'object', properties: { game_id: { type: 'string', description: 'id del juego' }, sin_medios: { type: 'boolean', description: 'Solo la estructura, sin fotos, audios ni vídeos (por defecto no)' }, horas: { type: 'number', description: 'Validez en horas (1-24, por defecto 2)' } }, required: ['game_id'] },
        run: async (a, ctx) => {
            const g = db.prepare('SELECT id, name FROM games WHERE id = ?').get(str(a.game_id));
            if (!g) throw te(`No existe ningún juego con id «${str(a.game_id)}». Usa «listar_juegos».`);
            const horas = Math.max(1, Math.min(24, Number(a.horas) || 2));
            purgeExports();
            const token = crypto.randomBytes(18).toString('base64url');
            exportLinks.set(token, { gameId: g.id, sinMedios: !!a.sin_medios, expires: Date.now() + horas * 3600e3 });
            const url = `${ctx.origin}/descargar-juego/${token}`;
            ctx.log = { summary: `Enlace de descarga de «${g.name}» (${horas} h${a.sin_medios ? ', sin medios' : ''})` };
            return {
                juego: g.name, url, caduca: new Date(Date.now() + horas * 3600e3).toISOString(),
                curl: `curl -L -o juego.gameshow.zip "${url}"`,
                nota: 'El enlace vale para cualquiera que lo tenga hasta que caduque (también se pierde al reiniciar el servidor). Bájalo a una carpeta temporal y bórralo al terminar.',
            };
        },
    },
    {
        name: 'ver_subidas', title: 'Ver lo subido por un enlace', readOnly: true,
        description: 'Lista lo que ha llegado por un enlace de subida (nombre original → dirección en la biblioteca, medidas).',
        inputSchema: { type: 'object', properties: { enlace: { type: 'string', description: 'El enlace (o su código) que dio «enlace_subida»' } }, required: ['enlace'] },
        run: async (a) => {
            const l = getLink(tokenOf(a.enlace));
            if (!l) throw te('Ese enlace no existe o ha caducado (también caducan si se reinicia el servidor). Crea otro con «enlace_subida».');
            return { recibidos: l.files.length, caduca: new Date(l.expires).toISOString(), archivos: l.files.map(f => ({ original: f.original, url: f.url, kind: f.kind, width: f.width, height: f.height, size_kb: f.size_kb, note: f.note })) };
        },
    },
    {
        name: 'descargar_medio', title: 'Traer un archivo de internet', mutates: true, openWorld: true,
        description: 'Descarga a la biblioteca una imagen, audio o vídeo desde una dirección de internet (también enlaces de exportación de Canva, Google Drive o Dropbox compartidos con «cualquiera con el enlace»). Devuelve la dirección en la biblioteca y una vista previa si es imagen. Las fotos se reducen solas.',
        inputSchema: { type: 'object', properties: { url: { type: 'string', description: 'Dirección http(s) del archivo' }, nombre: { type: 'string', description: 'Nombre para guardarlo (sin extensión; opcional). Usa nombres descriptivos: «torre-eiffel», «logo-colegio»' } }, required: ['url'] },
        run: async (a, ctx) => {
            const src = str(a.url);
            if (!src) throw te('Falta «url».');
            const got = await fetchUrl(directUrl(src), LIMITS.videos);
            const name = str(a.nombre) || nameFrom(got.disposition, got.url).replace(/\.[^.]+$/, '');
            const r = await saveMedia(got.buffer, name);
            ctx.log = { summary: `Descargado ${r.url}` };
            const content = [textContent(r)];
            if (r.kind === 'images' && !/\.svg$/.test(r.url)) {
                try { const J = await jimp(); content.unshift(imageContent(await serial(async () => preview(J, await J.read(fs.readFileSync(uploadPath(r.url).file)), 512)))); } catch {}
            }
            return { content };
        },
    },
    {
        name: 'ver_medio', title: 'Ver un medio', readOnly: true,
        description: 'Te enseña una imagen de la biblioteca (la recibes como imagen) con sus medidas, peso y qué juegos la usan. En SVG devuelve el código. En audio y vídeo, solo los datos.',
        inputSchema: { type: 'object', properties: { url: { type: 'string', description: 'Dirección /uploads/…' }, tamano: { type: 'integer', description: 'Lado mayor de la vista previa en px (200-1568, por defecto 800)' } }, required: ['url'] },
        run: async (a) => {
            const f = libraryFile(a.url);
            const info = { url: f.url, kind: f.kind, size_kb: Math.round(f.size / 1024), usado_en: usedBy(f.url) };
            if (f.kind !== 'images') return info;
            const buf = fs.readFileSync(f.file);
            try { const d = imageSize(buf); info.width = d.width; info.height = d.height; } catch {}
            if (/\.svg$/i.test(f.name)) { info.svg = buf.toString('utf8').slice(0, 20000); return info; }
            const side = Math.max(200, Math.min(1568, Math.round(Number(a.tamano) || 800)));
            const J = await jimp();
            const data = await serial(async () => preview(J, await J.read(buf), side));
            return { content: [imageContent(data), textContent(info)] };
        },
    },
    {
        name: 'hoja_miniaturas', title: 'Hoja de miniaturas', readOnly: true,
        description: 'Una sola imagen con miniaturas numeradas de varias fotos de la biblioteca (por búsqueda o lista de direcciones), para elegir de un vistazo. La lista que acompaña dice qué dirección es cada número. Máximo 30.',
        inputSchema: { type: 'object', properties: { buscar: { type: 'string', description: 'Palabras en el nombre del archivo' }, urls: { type: 'array', items: { type: 'string' }, description: 'O una lista de direcciones concretas' }, limite: { type: 'integer', description: 'Cuántas (1-30, por defecto 20; las más recientes primero)' }, desde: { type: 'integer', description: 'Saltar las N primeras (para ver más)' }, columnas: { type: 'integer', description: '2-6 (por defecto 5)' } } },
        run: async (a) => {
            const all = listImages(a);
            const from = Math.max(0, Math.round(Number(a.desde) || 0));
            const files = all.slice(from, from + Math.max(1, Math.min(30, Math.round(Number(a.limite) || 20))));
            if (!files.length) throw te('No hay imágenes con esa búsqueda.');
            const data = await serial(() => contactSheet(files, Number(a.columnas)));
            const index = files.map((f, i) => {
                const it = { n: i + 1, url: f.url };
                try { const d = imageSize(fs.readFileSync(f.file)); it.medidas = `${d.width}×${d.height}`; } catch {}
                return it;
            });
            return { content: [imageContent(data), textContent({ total: all.length, desde: from, mostradas: files.length, imagenes: index })] };
        },
    },
    {
        name: 'editar_imagen', title: 'Editar una imagen', mutates: true,
        description: 'Aplica operaciones a una imagen de la biblioteca y la guarda como archivo NUEVO (la original no se toca; luego pon la nueva dirección donde haga falta). Te devuelve una vista previa. Operaciones, en orden: {op:"recortar", x, y, ancho, alto} (px, o fracciones 0-1) · {op:"encuadrar", proporcion:"16:9", foco:"centro|arriba|abajo|izquierda|derecha"} · {op:"redimensionar", ancho?, alto?} · {op:"rellenar", proporcion:"16:9", color:"#000000"|"transparente"} · {op:"girar", grados:90|180|270} · {op:"voltear", eje:"horizontal|vertical"} · {op:"brillo", valor:-1..1} · {op:"contraste", valor:-1..1} · {op:"grises"} · {op:"desenfocar", radio:1-60, zona?} · {op:"pixelar", tamano:2-200, zona?} · {op:"tapar", x, y, ancho, alto, color?} · {op:"quitar_bordes"} · {op:"fondo", color:"#ffffff"} (quita la transparencia). «zona» = {x, y, ancho, alto}: solo esa parte (p. ej. un texto que delata la respuesta).',
        inputSchema: {
            type: 'object',
            properties: {
                url: { type: 'string', description: 'Imagen de la biblioteca (/uploads/images/…; no SVG ni GIF animado)' },
                operaciones: { type: 'array', items: { type: 'object', additionalProperties: true }, description: 'Lista de operaciones en orden' },
                nombre: { type: 'string', description: 'Nombre del archivo nuevo (sin extensión; por defecto el original + «-editada»)' },
                formato: { type: 'string', enum: ['auto', 'jpg', 'png', 'webp'], description: 'auto (por defecto): JPEG si es opaca, PNG si tiene transparencia' },
            },
            required: ['url', 'operaciones'],
        },
        run: async (a, ctx) => {
            const f = libraryFile(a.url);
            if (f.kind !== 'images' || /\.(svg|gif)$/i.test(f.name)) throw te('Solo se editan fotos jpg, png o webp (no SVG ni GIF).');
            const ops = Array.isArray(a.operaciones) ? a.operaciones : [];
            if (!ops.length || ops.length > 20) throw te('Indica entre 1 y 20 operaciones (ver la descripción de la herramienta).');
            const fmt = ['jpg', 'png', 'webp'].includes(str(a.formato)) ? str(a.formato) : undefined;
            const J = await jimp();
            const { out, pv } = await serial(async () => {
                const img = await J.read(fs.readFileSync(f.file));
                ops.forEach((op, i) => applyOp(J, img, op, i));
                if (Math.max(img.bitmap.width, img.bitmap.height) > MAX_SIDE) img.scaleToFit({ w: MAX_SIDE, h: MAX_SIDE });
                return { out: await encode(img, { format: fmt }), pv: await preview(J, img, 768) };
            });
            const base = str(a.nombre) || f.name.replace(/\.[^.]+$/, '') + '-editada';
            const dir = path.join(UPLOADS_DIR, 'images');
            const name = uniqueName(dir, sanitizeName(base).base, out.ext);
            fs.writeFileSync(path.join(dir, name), out.buffer);
            const r = { url: `/uploads/images/${name}`, width: out.width, height: out.height, size_kb: Math.round(out.buffer.length / 1024), original: f.url };
            ctx.log = { summary: `${f.name} → ${name} (${ops.map(o => str(o && o.op)).join(', ')})` };
            return { content: [imageContent(pv), textContent(r)] };
        },
    },
    {
        name: 'crear_grafico', title: 'Crear un gráfico (SVG)', mutates: true,
        description: 'Guarda en la biblioteca un gráfico que escribes tú en SVG (fondos, rótulos, carteles de ronda, marcadores de posición, iconos…). Solo dibujo: sin scripts ni archivos de fuera (las imágenes, incrustadas en data:). Pon viewBox (p. ej. "0 0 1920 1080") y fuentes del sistema (font-family="Arial, Helvetica, sans-serif").',
        inputSchema: { type: 'object', properties: { svg: { type: 'string', description: 'El SVG completo' }, nombre: { type: 'string', description: 'Nombre del archivo (sin extensión)' } }, required: ['svg', 'nombre'] },
        run: async (a, ctx) => {
            const c = cleanSvg(a.svg);
            const dir = path.join(UPLOADS_DIR, 'images');
            const name = uniqueName(dir, sanitizeName(str(a.nombre) || 'grafico').base, '.svg');
            fs.writeFileSync(path.join(dir, name), c.buffer);
            ctx.log = { summary: `Gráfico ${name} (${c.width}×${c.height})` };
            return { url: `/uploads/images/${name}`, width: c.width, height: c.height, size_kb: Math.max(1, Math.round(c.buffer.length / 1024)) };
        },
    },
];

// Cabeceras para /uploads: un SVG abierto directamente no puede ejecutar nada en nuestro dominio
function uploadsHeaders(req, res, next) {
    res.set('X-Content-Type-Options', 'nosniff');
    if (/\/_papelera(\/|$)/.test(req.path)) return res.status(404).end(); // la papelera de Claude no se sirve
    if (/\.svg$/i.test(req.path)) res.set('Content-Security-Policy', "default-src 'none'; img-src data:; style-src 'unsafe-inline'; font-src data:; sandbox");
    next();
}

module.exports = {
    TOOLS, linkRouter, exportRouter, uploadsHeaders, jimp, setLogger: (fn) => { logHook = fn; },
    // para las pruebas
    _test: { sniff, cleanSvg, privateIp, directUrl, links },
};
