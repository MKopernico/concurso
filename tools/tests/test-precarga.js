// Ejecutar desde la carpeta del proyecto:  node tools/tests/test-precarga.js
// Arranca su propio servidor con una base de datos temporal (no toca tus datos).
// Precarga del coordinador con su service worker (Edge sin ventana): cuando un archivo cambia en el
// servidor con la misma URL («Reducir fotos pesadas», o alguien lo sustituye), la precarga tiene que
// bajar el nuevo. Antes el service worker le devolvía la copia vieja y salía «Archivo incompleto
// (0,5 MB de 0,0 MB)» una y otra vez, aunque se le diera a «Volver a descargar».
const { spawn } = require('child_process');
const path = require('path');
const fs = require('fs');
const os = require('os');
const crypto = require('crypto');

const REPO = path.resolve(__dirname, '..', '..');
const APP = process.env.GAMESHOW_TEST_APP || REPO;
const PORT = 3271;
const B = `http://127.0.0.1:${PORT}`;
const DATA = path.join(os.tmpdir(), 'gameshow-testdata-precarga');
const PROFILE = path.join(os.tmpdir(), 'gameshow-edge-precarga');
const PW = 'pruebas-' + crypto.randomBytes(6).toString('hex');
const EDGE = 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
const wait = (ms) => new Promise(r => setTimeout(r, ms));
let server = null;
const results = [];
function check(name, ok, info) { results.push(!!ok); console.log((ok ? 'OK   ' : 'FALLO') + ' ' + name + (info !== undefined ? '  → ' + JSON.stringify(info) : '')); }

async function startServer() {
    server = spawn(process.execPath, ['server.js'], { cwd: APP, env: { ...process.env, PORT: String(PORT), GAMESHOW_DATA_DIR: DATA, ADMIN_PASSWORD: PW }, stdio: ['ignore', 'pipe', 'pipe'] });
    server.stderr.on('data', d => { const s = String(d); if (!/ExperimentalWarning/.test(s)) process.stdout.write('[srv-err] ' + s); });
    for (let i = 0; i < 50; i++) { try { if ((await fetch(B + '/ping')).ok) return; } catch {} await wait(200); }
    throw new Error('el servidor no arrancó');
}

// En la página: una foto con ruido (pesa bastante) y un juego que la usa de logo
const IN_SETUP = String.raw`
    const c = document.createElement('canvas'); c.width = 900; c.height = 600;
    const ctx = c.getContext('2d'); const d = ctx.createImageData(900, 600);
    for (let i = 0; i < d.data.length; i += 4) { d.data[i] = Math.random() * 255; d.data[i + 1] = Math.random() * 255; d.data[i + 2] = Math.random() * 255; d.data[i + 3] = 255; }
    ctx.putImageData(d, 0, 0);
    const blob = await new Promise(r => c.toBlob(r, 'image/png'));
    const f = new FormData(); f.append('file', new File([blob], 'logo-ronda.png', { type: 'image/png' }));
    const up = await (await fetch('/api/upload/image', { method: 'POST', body: f })).json();
    const g = await (await fetch('/api/games', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'Precarga', theme: { logo: up.url } }) })).json();
    return { url: up.url, gameId: g.id };
`;
// Precarga como la hace el coordinador (sin la pantalla de carga) y lo que queda guardado
const PRELOAD = (gameId, url) => String.raw`
    const m = await GSPreload.fetchManifest(${JSON.stringify(gameId)}, 'director');
    const r = await GSPreload.run(m.files, 'director', null, false);
    const cache = await caches.open('gameshow-media-director');
    const hit = await cache.match(${JSON.stringify(url)});
    const viaPage = await (await fetch(${JSON.stringify(url)})).blob();
    return { failed: r.failed, expected: (m.files.find(f => f.url === ${JSON.stringify(url)}) || {}).size, cached: hit ? (await hit.blob()).size : null, viaPage: viaPage.size, controlled: !!navigator.serviceWorker.controller };
`;

(async () => {
    if (!fs.existsSync(EDGE)) { console.log('SALTADO: no se encuentra Edge en ' + EDGE); process.exit(0); }
    fs.rmSync(DATA, { recursive: true, force: true });
    fs.rmSync(PROFILE, { recursive: true, force: true });
    await startServer();
    const cdp = require(path.join(REPO, 'tools/capturas-manual/cdp.js'));
    await cdp.launch(PROFILE);
    try {
        const page = await cdp.newPage();
        await page.go(B + '/login/', 800);
        const login = await page.eval(`const r = await fetch('/api/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ password: ${JSON.stringify(PW)} }) }); return r.status;`);
        check('Login (Edge)', login === 200, login);
        await page.go(B + '/admin/', 1200);
        const S = await page.eval(IN_SETUP);
        const file = path.join(DATA, 'uploads', 'images', decodeURIComponent(S.url.split('/').pop()));
        const before = fs.statSync(file).size;

        // 1.ª vez: el coordinador registra su service worker y guarda la foto
        await page.go(B + '/director/' + S.gameId, 2500);
        await cdp.waitFor(page, 'window.GSPreload && navigator.serviceWorker && navigator.serviceWorker.controller');
        const r1 = await page.eval(PRELOAD(S.gameId, S.url));
        check('Primera precarga: la foto se guarda entera y el service worker controla la página', !r1.failed.length && r1.cached === before && r1.controlled, r1);

        // El archivo cambia en el servidor con la misma URL (como al reducirlo): más pequeño
        const { Jimp } = require(path.join(REPO, 'node_modules', 'jimp'));
        fs.writeFileSync(file, await new Jimp({ width: 300, height: 200, color: 0x2266ccff }).getBuffer('image/png'));
        const after = fs.statSync(file).size;
        check('El archivo del servidor ahora es otro (más pequeño, misma URL)', after < before / 5, { antes: before, despues: after });

        // 2.ª vez (recarga, como «Volver a descargar»): tiene que bajar la nueva, no servir la vieja
        await page.go(B + '/director/' + S.gameId, 2500);
        await cdp.waitFor(page, 'window.GSPreload && navigator.serviceWorker.controller');
        const r2 = await page.eval(PRELOAD(S.gameId, S.url));
        check('Segunda precarga sin «Archivo incompleto»: baja la foto nueva', !r2.failed.length && r2.expected === after, r2);
        check('La copia guardada y lo que sirve el service worker son ya la foto nueva', r2.cached === after && r2.viaPage === after, r2);

        // 3.ª: sin cambios no vuelve a bajar nada y sigue sirviendo la nueva
        const r3 = await page.eval(PRELOAD(S.gameId, S.url));
        check('Tercera precarga: nada que bajar, todo bien', !r3.failed.length && r3.cached === after && r3.viaPage === after, r3);

        await cdp.closeAll();
    } catch (e) { console.error(e); results.push(false); try { await cdp.closeAll(); } catch {} }
    server.kill();
    const ok = results.filter(Boolean).length;
    console.log(`\n${ok}/${results.length} comprobaciones OK`);
    process.exit(ok === results.length ? 0 : 1);
})().catch(e => { console.error(e); if (server) server.kill(); process.exit(1); });
