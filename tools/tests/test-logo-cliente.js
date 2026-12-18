// Ejecutar desde la carpeta del proyecto:  node tools/tests/test-logo-cliente.js
// Arranca su propio servidor con una base de datos temporal (no toca tus datos).
// Logo del cliente (theme.clientLogo): se guarda y se lee con el juego, llega a pantalla e iPads,
// entra en la precarga (iPad, pantalla y coordinador), en el .zip (y vuelve al importarlo), en el
// Excel (fila «logo_cliente» de la hoja Configuración), en la conexión con Claude (crear/editar/quitar
// y la guía) y, sin logo de cliente, el tema queda como siempre.
const { spawn } = require('child_process');
const path = require('path');
const fs = require('fs');
const zlib = require('zlib');
const { io } = require('socket.io-client');

const REPO = path.resolve(__dirname, '..', '..');
const PORT = 3243;
const B = `http://127.0.0.1:${PORT}`;
const DATA = path.join(require('os').tmpdir(), 'gameshow-testdata-logo-cliente');
const PW = 'pruebas-' + require('crypto').randomBytes(6).toString('hex');
const wait = (ms) => new Promise(r => setTimeout(r, ms));
let server = null, cookie = '';
const results = [];
function check(name, ok, info) { results.push(!!ok); console.log((ok ? 'OK   ' : 'FALLO') + ' ' + name + (ok || info === undefined ? '' : '  → ' + JSON.stringify(info))); }

async function startServer() {
    server = spawn(process.execPath, ['server.js'], { cwd: process.env.GAMESHOW_TEST_APP || REPO, env: { ...process.env, PORT: String(PORT), GAMESHOW_DATA_DIR: DATA, ADMIN_PASSWORD: PW }, stdio: ['ignore', 'pipe', 'pipe'] });
    server.stderr.on('data', d => { const s = String(d); if (!/ExperimentalWarning|\[socket /.test(s)) process.stdout.write('[srv-err] ' + s); });
    for (let i = 0; i < 60; i++) { try { if ((await fetch(B + '/ping')).ok) return; } catch {} await wait(200); }
    throw new Error('el servidor no arrancó');
}
async function stopServer() { server.kill(); await new Promise(r => server.once('exit', r)); }
async function api(p, opts = {}) {
    const res = await fetch(B + '/api' + p, { method: opts.method || 'GET', headers: { 'Content-Type': 'application/json', cookie }, body: opts.body ? JSON.stringify(opts.body) : undefined });
    const sc = res.headers.get('set-cookie'); if (sc) cookie = sc.split(';')[0];
    const ct = res.headers.get('content-type') || '';
    return { status: res.status, data: ct.includes('json') ? await res.json() : Buffer.from(await res.arrayBuffer()) };
}
function png(w, h) {
    const crcTable = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
    const crc = (buf) => { let c = 0xffffffff; for (const b of buf) c = crcTable[(c ^ b) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
    const chunk = (type, data) => { const len = Buffer.alloc(4); len.writeUInt32BE(data.length); const td = Buffer.concat([Buffer.from(type), data]); const c = Buffer.alloc(4); c.writeUInt32BE(crc(td)); return Buffer.concat([len, td, c]); };
    const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 2;
    const row = Buffer.concat([Buffer.from([0]), Buffer.alloc(w * 3, 0x40)]);
    const raw = Buffer.concat(Array.from({ length: h }, () => row));
    return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}
async function uploadImage(name, w, h) {
    const fd = new FormData();
    fd.append('file', new Blob([png(w, h)], { type: 'image/png' }), name);
    return (await (await fetch(B + '/api/upload/image', { method: 'POST', body: fd, headers: { cookie } })).json()).url;
}
let KEY = '', rpcId = 0;
async function call(name, args = {}) {
    const res = await fetch(B + '/mcp/' + KEY, { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' }, body: JSON.stringify({ jsonrpc: '2.0', id: ++rpcId, method: 'tools/call', params: { name, arguments: args } }) });
    const r = (await res.json()).result || {};
    const text = r.content && r.content[0] && r.content[0].text;
    let json = null; try { json = JSON.parse(text); } catch {}
    return { error: !!r.isError, text, json };
}
const connected = (s) => new Promise(r => s.connected ? r() : s.once('connect', r));

(async () => {
    fs.rmSync(DATA, { recursive: true, force: true });
    await startServer();
    await api('/auth/login', { method: 'POST', body: { password: PW } });

    const gameLogo = await uploadImage('logo juego.png', 300, 200);
    const clientLogo = await uploadImage('logo cliente solventum.png', 400, 120);
    check('Se suben los logos', [gameLogo, clientLogo].every(u => typeof u === 'string' && u.startsWith('/uploads/images/')), [gameLogo, clientLogo]);

    // ── Guardar y leer (lo que hace el backoffice: el tema entero en POST/PUT)
    const theme = { logo: gameLogo, clientLogo, primaryColor: '#3366ff' };
    const g = (await api('/games', { method: 'POST', body: { name: 'Solventum', status: 'published', access_code: '4321', theme } })).data;
    const r = (await api(`/games/${g.id}/rounds`, { method: 'POST', body: { name: 'Pulsa', type: 'pulsador', config: {} } })).data;
    await api(`/rounds/${r.id}/questions`, { method: 'POST', body: { content: { statement: '¿Capital de Francia?', answer: 'París' } } });
    let got = (await api(`/games/${g.id}`)).data;
    check('El juego guarda y devuelve theme.clientLogo', got.theme && got.theme.clientLogo === clientLogo && got.theme.logo === gameLogo, got.theme);
    await api(`/games/${g.id}`, { method: 'PUT', body: { theme: { logo: gameLogo, primaryColor: '#3366ff' } } });
    got = (await api(`/games/${g.id}`)).data;
    check('Quitarlo en el backoffice lo borra del tema (y lo demás sigue)', got.theme && !('clientLogo' in got.theme) && got.theme.logo === gameLogo, got.theme);
    await api(`/games/${g.id}`, { method: 'PUT', body: { theme } });

    // ── Llega a pantalla e iPads con el tema
    await api(`/games/${g.id}/session`, { method: 'POST', body: {} });
    const scr = io(B, { query: { gameId: g.id }, transports: ['websocket'], forceNew: true });
    scr.on('game:player_sync', v => { scr.sync = v; });
    scr.on('connect', () => scr.emit('screen:join', {}));
    await connected(scr); await wait(600);
    check('La pantalla recibe el logo del cliente en gameTheme', scr.sync && scr.sync.gameTheme && scr.sync.gameTheme.clientLogo === clientLogo, scr.sync && scr.sync.gameTheme);
    scr.close();

    // ── Precarga: iPad (con pase), pantalla y coordinador
    const join = (await api(`/games/${g.id}/join`, { method: 'POST', body: { code: '4321' } })).data;
    const pass = join && (join.pass || join.gamePass);
    const play = pass ? (await api(`/games/${g.id}/assets?role=play&pass=${encodeURIComponent(pass)}`)).data : null;
    const urlsOf = (d) => (d && d.files || []).map(f => f.url);
    check('El iPad precarga el logo del cliente', urlsOf(play).includes(clientLogo), { join, play });
    check('La pantalla precarga el logo del cliente', urlsOf((await api(`/games/${g.id}/assets?role=screen`)).data).includes(clientLogo));
    check('El coordinador precarga el logo del cliente', urlsOf((await api(`/games/${g.id}/assets?role=director`)).data).includes(clientLogo));

    // ── .zip: lo lleva dentro y al importarlo el juego nuevo lo apunta a un archivo que existe
    const exp = await fetch(B + `/api/games/${g.id}/export-zip`, { headers: { cookie } });
    const zipBuf = Buffer.from(await exp.arrayBuffer());
    check('El .zip lleva el archivo del logo del cliente', exp.ok && zipBuf.toString('latin1').includes(decodeURIComponent(clientLogo.split('/').pop())));
    const fz = new FormData(); fz.append('file', new Blob([zipBuf]), 'juego.gameshow.zip');
    const imp = await (await fetch(B + '/api/games/import-zip', { method: 'POST', body: fz, headers: { cookie } })).json();
    const impId = imp.id || (imp.game && imp.game.id) || imp.gameId;
    const ig = impId ? (await api(`/games/${impId}`)).data : null;
    const igLogo = ig && ig.theme && ig.theme.clientLogo;
    const head = igLogo ? await fetch(B + igLogo) : null;
    check('Importar el .zip conserva el logo del cliente (y el archivo se sirve)', !!igLogo && head && head.ok, { imp, theme: ig && ig.theme });

    // ── Excel: fila «logo_cliente» en Configuración, ida y vuelta
    const XLSX = require(REPO + '/node_modules/xlsx');
    const xl = await api(`/games/${g.id}/export-excel`);
    const wb = XLSX.read(xl.data, { type: 'buffer' });
    const confName = wb.SheetNames.find(n => /config/i.test(n));
    const rows = confName ? XLSX.utils.sheet_to_json(wb.Sheets[confName], { header: 1 }) : [];
    check('El Excel exporta la fila logo_cliente', rows.some(rw => rw[0] === 'logo_cliente' && rw[1] === clientLogo), rows);
    const g2 = (await api('/games', { method: 'POST', body: { name: 'Desde Excel' } })).data;
    const fx = new FormData(); fx.append('file', new Blob([xl.data]), 'e.xlsx');
    await fetch(B + `/api/games/${g2.id}/import-excel`, { method: 'POST', body: fx, headers: { cookie } });
    const t2 = (await api(`/games/${g2.id}`)).data.theme;
    check('Importar ese Excel pone el logo del cliente en el tema', t2 && t2.clientLogo === clientLogo, t2);

    // ── Sin logo de cliente: nada nuevo en el tema ni en el Excel
    const g3 = (await api('/games', { method: 'POST', body: { name: 'Sin cliente', theme: { logo: gameLogo } } })).data;
    const t3 = (await api(`/games/${g3.id}`)).data.theme;
    const wb3 = XLSX.read((await api(`/games/${g3.id}/export-excel`)).data, { type: 'buffer' });
    const c3 = wb3.SheetNames.find(n => /config/i.test(n));
    const rows3 = c3 ? XLSX.utils.sheet_to_json(wb3.Sheets[c3], { header: 1 }) : [];
    check('Sin logo de cliente el tema queda igual que siempre', JSON.stringify(t3) === JSON.stringify({ logo: gameLogo }), t3);
    check('…y el Excel no lleva fila logo_cliente', !rows3.some(rw => rw[0] === 'logo_cliente'), rows3);

    // ── Conexión con Claude
    KEY = (await api('/claude/keys', { method: 'POST', body: { name: 'Pruebas logo' } })).data.key;
    const guia = await call('guia', { seccion: 'tema' });
    check('La guía de Claude (tema) explica clientLogo', !guia.error && /clientLogo/.test(guia.text) && /cliente/i.test(guia.text), guia.text && guia.text.slice(0, 300));
    const cj = await call('crear_juego', { name: 'Juego con cliente', theme: { logo: gameLogo, clientLogo, campoRaro: 'x' }, rounds: [] });
    const cjId = cj.json && (cj.json.game_id || cj.json.id || (cj.json.juego && cj.json.juego.id));
    let ct = cjId ? (await api(`/games/${cjId}`)).data.theme : null;
    check('crear_juego guarda clientLogo (y descarta campos desconocidos)', ct && ct.clientLogo === clientLogo && !('campoRaro' in ct), { cj: cj.text && cj.text.slice(0, 300), ct });
    await call('editar_juego', { game_id: cjId, theme: { clientLogo: null } });
    ct = (await api(`/games/${cjId}`)).data.theme;
    check('editar_juego con clientLogo: null lo quita y deja el logo del juego', ct && !('clientLogo' in ct) && ct.logo === gameLogo, ct);
    const missing = await call('editar_juego', { game_id: cjId, theme: { clientLogo: '/uploads/images/no-existe.png' } });
    check('Un logo de cliente que no está en la biblioteca avisa', !missing.error && /no-existe\.png/.test(missing.text), missing.text);
    const vj = await call('ver_juego', { game_id: cjId });
    check('ver_juego enseña el logo del cliente', /no-existe\.png/.test(vj.text || ''), vj.text && vj.text.slice(0, 300));

    await stopServer();
    fs.rmSync(DATA, { recursive: true, force: true });
    const ok = results.filter(Boolean).length;
    console.log(`\n${ok}/${results.length} comprobaciones correctas`);
    process.exit(ok === results.length ? 0 : 1);
})().catch(async e => { console.error(e); try { await stopServer(); } catch {} process.exit(1); });
