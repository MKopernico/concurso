// Ejecutar desde la carpeta del proyecto:  node tools/tests/test-claude-medios.js
// Conexión con Claude, medios: enlace de subida (página y curl), tipo real del archivo, fotos
// reducidas, descargar de internet (y nunca de la red interna), ver, hoja de miniaturas, editar,
// gráficos SVG limpios y cabeceras de /uploads. Arranca su propio servidor (puerto 3262) con datos
// temporales: no toca tus datos.
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const http = require('http');
const { defaultFormats, defaultPlugins } = require('jimp');
let Jimp; // con WebP, como el servidor
const REPO = path.resolve(__dirname, '..', '..');
const PORT = 3262, B = `http://127.0.0.1:${PORT}`, WEB = 3263;
const DATA = path.join(require('os').tmpdir(), 'gameshow-testdata-claude-medios');
const PW = 'pruebas-' + require('crypto').randomBytes(6).toString('hex');
const wait = (ms) => new Promise(r => setTimeout(r, ms));
let server, cookie = '';
const results = [];
function check(name, ok, info) { results.push(!!ok); console.log((ok ? 'OK   ' : 'FALLO') + ' ' + name + (!ok && info !== undefined ? '  → ' + JSON.stringify(info).slice(0, 600) : '')); }

async function startServer(env = {}) {
    server = spawn(process.execPath, ['server.js'], { cwd: process.env.GAMESHOW_TEST_APP || REPO, env: { ...process.env, PORT: String(PORT), GAMESHOW_DATA_DIR: DATA, ADMIN_PASSWORD: PW, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
    server.stderr.on('data', d => { const s = String(d); if (!/ExperimentalWarning|\[socket /.test(s)) process.stdout.write('[srv-err] ' + s); });
    for (let i = 0; i < 60; i++) { try { if ((await fetch(B + '/ping')).ok) return; } catch {} await wait(200); }
    throw new Error('no arrancó');
}
async function stopServer() { if (server.exitCode !== null) return; server.kill(); await new Promise(r => server.once('exit', r)); }
async function api(p, opts = {}) {
    const res = await fetch(B + '/api' + p, { method: opts.method || 'GET', headers: { 'Content-Type': 'application/json', cookie }, body: opts.body ? JSON.stringify(opts.body) : undefined });
    const sc = res.headers.get('set-cookie'); if (sc) cookie = sc.split(';')[0];
    const ct = res.headers.get('content-type') || '';
    return { status: res.status, data: ct.includes('json') ? await res.json() : await res.text() };
}
let KEY = '', rpcId = 0;
async function call(name, args = {}) {
    const res = await fetch(B + '/mcp/' + KEY, { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' }, body: JSON.stringify({ jsonrpc: '2.0', id: ++rpcId, method: 'tools/call', params: { name, arguments: args } }) });
    const d = await res.json();
    const r = d.result || {};
    const content = r.content || [];
    const textPart = content.find(c => c.type === 'text');
    const text = textPart && textPart.text;
    let json = null; try { json = JSON.parse(text); } catch {}
    return { error: !!r.isError, text, json, images: content.filter(c => c.type === 'image'), raw: d };
}
async function upload(url, files) {
    const fd = new FormData();
    for (const [name, buf, type] of files) fd.append('file', new Blob([buf], { type: type || 'application/octet-stream' }), name);
    const res = await fetch(url, { method: 'POST', body: fd });
    return { status: res.status, data: await res.json() };
}
const near = (c, rgb) => [(c >>> 24) & 255, (c >>> 16) & 255, (c >>> 8) & 255].every((v, i) => Math.abs(v - rgb[i]) < 12);
async function imgDims(url) { const im = await Jimp.read(Buffer.from(await (await fetch(B + url)).arrayBuffer())); return [im.bitmap.width, im.bitmap.height, im]; }
// Fotos de prueba: ruido (pesa mucho en JPEG), logo con transparencia, imagen lisa pequeña
function noise(w, h) { const im = new Jimp({ width: w, height: h }); const d = im.bitmap.data; for (let i = 0; i < d.length; i++) d[i] = (i % 4 === 3) ? 255 : (Math.random() * 256) | 0; return im; }
async function jpegNoise(w, h) { return noise(w, h).getBuffer('image/jpeg', { quality: 95 }); }
async function pngAlpha(w, h) { const im = noise(w, h); const d = im.bitmap.data; for (let i = 3; i < d.length; i += 4) d[i] = (i / 4) % w < w / 2 ? 0 : 255; return im.getBuffer('image/png'); }
async function pngPlain(w, h, color = 0x3366ccff) { return new Jimp({ width: w, height: h, color }).getBuffer('image/png'); }
const MP3 = Buffer.concat([Buffer.from('ID3\x03\x00\x00\x00\x00\x00\x00', 'latin1'), Buffer.alloc(2000, 0x55)]);

(async () => {
    Jimp = require('@jimp/core').createJimp({ formats: [...defaultFormats, (await import('@jimp/wasm-webp')).default], plugins: defaultPlugins });
    fs.rmSync(DATA, { recursive: true, force: true });
    // Web de mentira para «descargar_medio»
    const bigJpg = await jpegNoise(2600, 1300);
    const web = http.createServer((req, res) => {
        if (req.url === '/foto') { res.writeHead(302, { Location: '/archivos/ruta-larga.bin' }); return res.end(); }
        if (req.url === '/archivos/ruta-larga.bin') { res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Disposition': 'attachment; filename="Torre de Pisa.jpg"' }); return res.end(bigJpg); }
        if (req.url === '/pagina') { res.writeHead(200, { 'Content-Type': 'text/html' }); return res.end('<!DOCTYPE html><html><body>hola</body></html>'); }
        if (req.url === '/audio/cancion.mp3') { res.writeHead(200); return res.end(Buffer.concat([MP3, Buffer.from('distinto')])); }
        res.writeHead(404); res.end('no');
    }).listen(WEB);
    await startServer({ GAMESHOW_TEST_FETCH_LOCAL: '1' });
    await api('/auth/login', { method: 'POST', body: { password: PW } });
    KEY = (await api('/claude/keys', { method: 'POST', body: { name: 'Claude medios' } })).data.key;

    // ── Herramientas
    const list = (await (await fetch(B + '/mcp/' + KEY, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) })).json()).result.tools;
    const names = list.map(t => t.name);
    check('Herramientas de medios en la lista', ['enlace_subida', 'ver_subidas', 'descargar_medio', 'ver_medio', 'hoja_miniaturas', 'editar_imagen', 'crear_grafico', 'exportar_juego'].every(n => names.includes(n)), names);
    check('«descargar_medio» se marca como de internet (openWorld)', list.find(t => t.name === 'descargar_medio').annotations.openWorldHint === true);
    const guia = await call('guia', { seccion: 'medios' });
    check('La guía explica cómo conseguir, ver y editar medios', /enlace_subida/.test(guia.text) && /descargar_medio/.test(guia.text) && /editar_imagen/.test(guia.text) && /16:9/.test(guia.text), guia.text && guia.text.slice(0, 200));

    // ── Enlace de subida
    const link = await call('enlace_subida', { nota: 'Fotos del juego de prueba', horas: 3 });
    const LINK = link.json && link.json.url;
    check('enlace_subida → dirección /subir/<código> con orden curl', !link.error && /^http:\/\/127\.0\.0\.1:3262\/subir\/[\w-]{20,}$/.test(LINK) && link.json.curl.includes(LINK), link.json);
    const page = await fetch(LINK);
    check('La página de subida se abre sin contraseña y no se guarda en caché', page.status === 200 && /Subir archivos/.test(await page.text()) && page.headers.get('cache-control') === 'no-store');
    const estado = await (await fetch(LINK + '/estado')).json();
    check('La página enseña la nota de Claude', estado.ok && estado.note === 'Fotos del juego de prueba', estado);

    const up = await upload(LINK, [
        ['Foto Grande.jpg', await jpegNoise(3000, 2000), 'image/jpeg'],
        ['logo-transparente.png', await pngAlpha(2400, 1200), 'image/png'],
        ['pequena.png', await pngPlain(300, 200), 'image/png'],
        ['disfrazada.png', await jpegNoise(200, 100), 'image/png'],
        ['sintonía.mp3', MP3, 'audio/mpeg'],
        ['virus.exe', Buffer.from('MZ\x90\x00 no es nada'), 'application/octet-stream'],
        ['pagina.png', Buffer.from('<!DOCTYPE html><html><script>alert(1)</script></html>'), 'image/png'],
        ['malo.svg', Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><script>alert(1)</script></svg>'), 'image/svg+xml'],
    ]);
    const byName = {}; (up.data.files || []).forEach(f => { byName[f.name] = f; });
    const big = byName['Foto Grande.jpg'], logo = byName['logo-transparente.png'], small = byName['pequena.png'], fake = byName['disfrazada.png'], snd = byName['sintonía.mp3'];
    check('Foto grande → reducida a 1920 px en JPEG', big && !big.error && big.url === '/uploads/images/foto-grande.jpg' && big.width === 1920 && big.height === 1280 && /reducida/.test(big.note), big);
    check('Logo con transparencia → sigue con transparencia (PNG o WebP) y ≤ 1920', logo && !logo.error && /\.(png|webp)$/.test(logo.url) && logo.width === 1920, logo);
    check('Imagen pequeña → se queda tal cual', small && small.url === '/uploads/images/pequena.png' && !small.note && small.width === 300, small);
    check('Un JPEG llamado .png se guarda como .jpg (manda el contenido)', fake && /\.jpg$/.test(fake.url), fake);
    check('Audio → a la carpeta de audios', snd && snd.url === '/uploads/audio/sintonia.mp3' && snd.kind === 'audio', snd);
    check('Un ejecutable se rechaza', byName['virus.exe'] && /no es un formato admitido/.test(byName['virus.exe'].error), byName['virus.exe']);
    check('Una página web disfrazada de imagen se rechaza', byName['pagina.png'] && /página web/.test(byName['pagina.png'].error), byName['pagina.png']);
    check('Un SVG con código se rechaza', byName['malo.svg'] && /scripts/.test(byName['malo.svg'].error), byName['malo.svg']);
    const [lw, , logoImg] = await imgDims(logo.url);
    check('El logo guardado conserva la transparencia de verdad', lw === 1920 && logoImg.bitmap.data[3] === 0 && logoImg.bitmap.data[logoImg.bitmap.data.length - 1] === 255);
    check('No quedan archivos temporales de la subida', !fs.existsSync(path.join(DATA, 'tmp-claude')) || fs.readdirSync(path.join(DATA, 'tmp-claude')).length === 0);

    const subidas = await call('ver_subidas', { enlace: LINK });
    check('ver_subidas: nombre original → dirección', !subidas.error && subidas.json.recibidos === 5 && subidas.json.archivos.some(f => f.original === 'Foto Grande.jpg' && f.url === big.url), subidas.json);
    const st = (await api('/claude/status')).data;
    check('El registro del backoffice apunta la subida por enlace', st.log.some(l => l.tool === 'subida' && /5 archivos/.test(l.summary)) && st.log.some(l => l.tool === 'enlace_subida'), st.log.slice(0, 3));
    const bad = await fetch(B + '/subir/' + 'x'.repeat(30));
    check('Enlace inventado o caducado → 410 con aviso', bad.status === 410 && /caducado/.test(await bad.text()));
    const badPost = await upload(B + '/subir/' + 'y'.repeat(30), [['a.png', await pngPlain(10, 10)]]);
    check('Subir a un enlace caducado → 410', badPost.status === 410 && badPost.data.ok === false, badPost);
    check('Enlace caducado en ver_subidas → mensaje claro', /caducado/.test((await call('ver_subidas', { enlace: 'z'.repeat(30) })).text));

    // ── Descargar de internet
    const dl = await call('descargar_medio', { url: `http://127.0.0.1:${WEB}/foto` });
    check('descargar_medio: sigue la redirección, usa el nombre del archivo y reduce', !dl.error && dl.json.url === '/uploads/images/torre-de-pisa.jpg' && dl.json.width === 1920, dl.text);
    check('…y devuelve una vista previa (imagen)', dl.images.length === 1 && dl.images[0].mimeType === 'image/jpeg' && dl.images[0].data.length > 1000);
    const dlName = await call('descargar_medio', { url: `http://127.0.0.1:${WEB}/audio/cancion.mp3`, nombre: 'Música de fondo' });
    check('descargar_medio con nombre propio (audio)', !dlName.error && dlName.json.url === '/uploads/audio/musica-de-fondo.mp3', dlName.text);
    const dlAgain = await call('descargar_medio', { url: `http://127.0.0.1:${WEB}/audio/cancion.mp3`, nombre: 'Otra vez' });
    check('Descargar lo que ya está → reutiliza el existente (ya_existia), sin copia', dlAgain.json && dlAgain.json.url === '/uploads/audio/musica-de-fondo.mp3' && dlAgain.json.ya_existia === true, dlAgain.text);
    check('Una página web → error que pide el enlace directo', /página web/.test((await call('descargar_medio', { url: `http://127.0.0.1:${WEB}/pagina` })).text));
    check('404 → error con el código', /404/.test((await call('descargar_medio', { url: `http://127.0.0.1:${WEB}/nada` })).text));
    check('file:// → solo http(s)', /http\(s\)/.test((await call('descargar_medio', { url: 'file:///etc/passwd' })).text));

    // ── Ver
    const ver = await call('ver_medio', { url: big.url, tamano: 400 });
    const pv = ver.images[0] && await Jimp.read(Buffer.from(ver.images[0].data, 'base64'));
    check('ver_medio: la imagen a 400 px + medidas', !ver.error && pv && Math.max(pv.bitmap.width, pv.bitmap.height) === 400 && ver.json.width === 1920 && Array.isArray(ver.json.usado_en), ver.text);
    const verA = await call('ver_medio', { url: snd.url });
    check('ver_medio de un audio: solo los datos', !verA.error && verA.json.kind === 'audio' && !verA.images.length, verA.text);
    check('ver_medio de algo que no está → error', (await call('ver_medio', { url: '/uploads/images/no-existe.png' })).error);
    check('ver_medio fuera de la biblioteca → error', /no es una dirección de la biblioteca/.test((await call('ver_medio', { url: '/etc/passwd' })).text));

    const hoja = await call('hoja_miniaturas', {});
    const hj = hoja.images[0] && await Jimp.read(Buffer.from(hoja.images[0].data, 'base64'));
    check('hoja_miniaturas: una imagen con las fotos numeradas', !hoja.error && hj && hj.bitmap.width > 600 && hoja.json.imagenes.length === hoja.json.mostradas && hoja.json.imagenes[0].n === 1, hoja.text);
    const hojaB = await call('hoja_miniaturas', { buscar: 'torre pisa' });
    check('hoja_miniaturas con búsqueda', !hojaB.error && hojaB.json.total === 1 && hojaB.json.imagenes[0].url === dl.json.url, hojaB.text);
    check('hoja_miniaturas sin resultados → error', (await call('hoja_miniaturas', { buscar: 'nadadenada' })).error);

    // ── Editar
    const sq = (await upload(LINK, [['cuadrada.png', await pngPlain(1000, 1000, 0xff0000ff)]])).data.files[0];
    const e1 = await call('editar_imagen', { url: sq.url, operaciones: [{ op: 'encuadrar', proporcion: '16:9' }] });
    check('encuadrar 16:9 → archivo nuevo 1000×563 con vista previa', !e1.error && e1.json.width === 1000 && e1.json.height === 563 && e1.json.url === '/uploads/images/cuadrada-editada.jpg' && e1.images.length === 1, e1.text);
    const e2 = await call('editar_imagen', { url: sq.url, operaciones: [{ op: 'rellenar', proporcion: '16:9', color: '#000000' }], nombre: 'cuadrada con bandas' });
    const [w2, h2, im2] = await imgDims(e2.json.url);
    check('rellenar 16:9 → bandas negras sin recortar', !e2.error && w2 === 1778 && h2 === 1000 && near(im2.getPixelColor(5, 500), [0, 0, 0]) && near(im2.getPixelColor(889, 500), [255, 0, 0]), e2.text);
    const e3 = await call('editar_imagen', { url: big.url, operaciones: [{ op: 'girar', grados: 90 }, { op: 'recortar', x: 0, y: 0, ancho: 0.5, alto: 0.5 }, { op: 'pixelar', tamano: 20, zona: { x: 0, y: 0, ancho: 100, alto: 100 } }, { op: 'tapar', x: 0.5, y: 0.5, ancho: 0.2, alto: 0.2, color: '#ffffff' }, { op: 'grises' }] });
    check('girar + recortar (fracciones) + pixelar zona + tapar + grises', !e3.error && e3.json.width === 640 && e3.json.height === 960, e3.text);
    const e4 = await call('editar_imagen', { url: sq.url, operaciones: [{ op: 'pintar_bigote' }] });
    check('Operación desconocida → error con la lista de operaciones', e4.error && /encuadrar/.test(e4.text) && /tapar/.test(e4.text), e4.text);
    check('Recorte fuera de la imagen → error', (await call('editar_imagen', { url: sq.url, operaciones: [{ op: 'recortar', x: 990, y: 990, ancho: 300, alto: 300 }] })).error);
    const [ow, oh] = await imgDims(sq.url);
    check('La original no se toca', ow === 1000 && oh === 1000);
    const e5 = await call('editar_imagen', { url: logo.url, operaciones: [{ op: 'fondo', color: '#ffffff' }], formato: 'jpg' });
    check('fondo blanco + jpg → sin transparencia', !e5.error && /\.jpg$/.test(e5.json.url), e5.text);

    // ── Gráficos SVG
    const g1 = await call('crear_grafico', { nombre: 'Cartel Ronda 1', svg: '<svg viewBox="0 0 1920 1080"><rect width="1920" height="1080" fill="#123"/><text x="960" y="560" font-family="Arial" font-size="140" fill="#fff" text-anchor="middle">Ronda 1</text></svg>' });
    check('crear_grafico: guarda el SVG con sus medidas', !g1.error && g1.json.url === '/uploads/images/cartel-ronda-1.svg' && g1.json.width === 1920 && g1.json.height === 1080, g1.text);
    const svgRes = await fetch(B + g1.json.url);
    const svgText = await svgRes.text();
    check('Se le añade el xmlns (sin él no se ve en <img>)', /^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg"/.test(svgText), svgText.slice(0, 80));
    check('/uploads sirve los SVG con CSP que impide ejecutar nada', /sandbox/.test(svgRes.headers.get('content-security-policy') || '') && svgRes.headers.get('x-content-type-options') === 'nosniff');
    for (const [what, svg] of [
        ['onload', '<svg viewBox="0 0 10 10" onload="alert(1)"></svg>'],
        ['enlace externo', '<svg viewBox="0 0 10 10"><image href="https://ejemplo.com/a.png" width="10" height="10"/></svg>'],
        ['xlink a javascript', '<svg viewBox="0 0 10 10" xmlns:xlink="http://www.w3.org/1999/xlink"><a xlink:href="javascript:alert(1)"><rect width="5" height="5"/></a></svg>'],
        ['foreignObject', '<svg viewBox="0 0 10 10"><foreignObject><div>x</div></foreignObject></svg>'],
        ['url() externo', '<svg viewBox="0 0 10 10"><rect style="fill:url(https://x.com/a)" width="5" height="5"/></svg>'],
        ['sin medidas', '<svg><rect width="5" height="5"/></svg>'],
        ['no es SVG', '<div>hola</div>'],
    ]) check(`SVG con ${what} → rechazado`, (await call('crear_grafico', { nombre: 'x', svg })).error);
    const g2 = await call('crear_grafico', { nombre: 'con foto', svg: '<svg viewBox="0 0 10 10"><image href="data:image/png;base64,iVBORw0KGgo=" width="10" height="10"/><use href="#a"/></svg>' });
    check('SVG con imagen incrustada (data:) y referencia interna → vale', !g2.error, g2.text);
    check('Una imagen de la biblioteca en un juego: medidas leídas del archivo', !(await call('crear_juego', { name: 'Con fotos', rounds: [{ type: 'imagen', name: 'Fotos', questions: [{ answer: 'Torre de Pisa', image: dl.json.url }] }] })).error);

    // ── Descargar un juego entero: «exportar_juego»
    const ex0 = await call('crear_juego', { name: 'Para exportar', rounds: [{ type: 'imagen', name: 'Fotos', questions: [{ answer: 'Torre', image: dl.json.url }] }] });
    const gx = ex0.json && ex0.json.game_id;
    const ex = await call('exportar_juego', { game_id: gx, horas: 1 });
    check('exportar_juego → dirección /descargar-juego/<código> con orden curl', !ex.error && /^http:\/\/127\.0\.0\.1:3262\/descargar-juego\/[\w-]{20,}$/.test(ex.json.url) && ex.json.curl.includes(ex.json.url), ex.json || ex.text);
    const zr = await fetch(ex.json.url);
    const zb = Buffer.from(await zr.arrayBuffer());
    check('La descarga es un .zip sin sesión, con el nombre del juego', zr.status === 200 && zb.slice(0, 2).toString() === 'PK' && /Para-exportar|Para_exportar|Para exportar/i.test(zr.headers.get('content-disposition') || ''), [zr.status, zr.headers.get('content-disposition')]);
    const exs = await call('exportar_juego', { game_id: gx, sin_medios: true });
    const zs = Buffer.from(await (await fetch(exs.json.url)).arrayBuffer());
    check('Con «sin_medios» el zip pesa menos y no lleva archivos', zs.slice(0, 2).toString() === 'PK' && zs.length < zb.length && !zs.includes(Buffer.from('files/images')), [zs.length, zb.length]);
    check('Un código inventado → 410 y sin juego → error', (await fetch(B + '/descargar-juego/' + 'x'.repeat(30))).status === 410 && (await call('exportar_juego', { game_id: 'g_nada' })).error);

    // ── Sin el permiso de pruebas: nunca la red interna
    await stopServer();
    await startServer();
    for (const u of [`http://127.0.0.1:${WEB}/foto`, 'http://localhost/', 'http://169.254.169.254/latest/meta-data/', 'http://10.0.0.1/a.png', 'http://[::1]/a.png']) {
        const r = await call('descargar_medio', { url: u });
        check(`Red interna bloqueada: ${u}`, r.error && /(red interna|puertos normales)/.test(r.text), r.text);
    }
    await stopServer();
    await startServer({ GAMESHOW_KIT: '1' });
    check('En el kit no hay enlaces de subida', (await fetch(B + '/subir/' + 'x'.repeat(30))).status === 404);
    check('En el kit no hay descarga de juegos por enlace', (await fetch(B + '/descargar-juego/' + 'x'.repeat(30))).status === 404);
    await stopServer();
    web.close();
    fs.rmSync(DATA, { recursive: true, force: true });
    const ok = results.filter(Boolean).length;
    console.log(`\n${ok}/${results.length} comprobaciones OK`);
    process.exit(ok === results.length ? 0 : 1);
})().catch((e) => { console.error(e); try { server.kill(); } catch {} process.exit(1); });
