// Ejecutar desde la carpeta del proyecto:  node tools/tests/test-claude-biblioteca.js
// Conexión con Claude, gestión de la biblioteca: dónde se usa cada medio, borrar a la papelera
// (simulación, en uso, forzar, recuperar, vaciado a los 30 días), renombrar con referencias y
// redirección, duplicados idénticos y parecidas, unificar, no guardar copias al subir/descargar y
// registro. Arranca su propio servidor (puerto 3264) con datos temporales: no toca tus datos.
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const { io } = require('socket.io-client');
const { defaultFormats, defaultPlugins } = require('jimp');
const REPO = path.resolve(__dirname, '..', '..');
const PORT = 3264, B = `http://127.0.0.1:${PORT}`, WEB = 3265;
const DATA = path.join(require('os').tmpdir(), 'gameshow-testdata-claude-biblioteca');
const PW = 'pruebas-' + crypto.randomBytes(6).toString('hex');
const wait = (ms) => new Promise(r => setTimeout(r, ms));
let server, cookie = '', Jimp, KEY = '', rpcId = 0;
const results = [];
function check(name, ok, info) { results.push(!!ok); console.log((ok ? 'OK   ' : 'FALLO') + ' ' + name + (!ok && info !== undefined ? '  → ' + JSON.stringify(info).slice(0, 700) : '')); }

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
async function call(name, args = {}) {
    const res = await fetch(B + '/mcp/' + KEY, { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' }, body: JSON.stringify({ jsonrpc: '2.0', id: ++rpcId, method: 'tools/call', params: { name, arguments: args } }) });
    const d = await res.json();
    const r = d.result || {};
    const text = ((r.content || []).find(c => c.type === 'text') || {}).text;
    let json = null; try { json = JSON.parse(text); } catch {}
    return { error: !!r.isError, text, json };
}
async function upload(url, files) {
    const fd = new FormData();
    for (const [name, buf, type] of files) fd.append('file', new Blob([buf], { type: type || 'application/octet-stream' }), name);
    const res = await fetch(url, { method: 'POST', body: fd });
    return { status: res.status, data: await res.json() };
}
// Audio de mentira: cabecera mp3 + relleno distinto según la semilla
const mp3 = (seed, n = 3000) => Buffer.concat([Buffer.from('ID3\x03\x00\x00\x00\x00\x00\x00', 'latin1'), Buffer.alloc(n, seed)]);
// Imagen con estructura (cuadrantes de colores y un círculo): reducida sigue pareciéndose
function pattern(w, h) {
    const im = new Jimp({ width: w, height: h, color: 0xffffffff });
    const cols = [0xcc2222ff, 0x22aa44ff, 0x2244ccff, 0xddcc22ff];
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
        let c = cols[(x < w / 2 ? 0 : 1) + (y < h / 2 ? 0 : 2)];
        if (Math.hypot(x - w / 2, y - h / 2) < Math.min(w, h) / 4) c = 0x111111ff;
        im.setPixelColor(c, x, y);
    }
    return im;
}
const disk = (kind, name) => path.join(DATA, 'uploads', kind, name);
const exists = (kind, name) => fs.existsSync(disk(kind, name));
const trashLog = () => JSON.parse(fs.readFileSync(path.join(DATA, 'config', 'papelera-medios.json'), 'utf8')).entries;
const gameJson = async (id) => JSON.stringify((await call('ver_juego', { game_id: id })).json);

(async () => {
    Jimp = require('@jimp/core').createJimp({ formats: defaultFormats, plugins: defaultPlugins });
    fs.rmSync(DATA, { recursive: true, force: true });
    const SONG = mp3(0x41);
    const web = http.createServer((req, res) => { if (req.url === '/cancion.mp3') { res.writeHead(200); return res.end(SONG); } res.writeHead(404); res.end('no'); }).listen(WEB);
    await startServer({ GAMESHOW_TEST_FETCH_LOCAL: '1' });
    await api('/auth/login', { method: 'POST', body: { password: PW } });
    KEY = (await api('/claude/keys', { method: 'POST', body: { name: 'Claude biblioteca' } })).data.key;

    // ── Herramientas y guía
    const list = (await (await fetch(B + '/mcp/' + KEY, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) })).json()).result.tools;
    const names = list.map(t => t.name);
    const NEW = ['uso_medios', 'duplicados_medios', 'renombrar_medio', 'unificar_duplicados', 'borrar_medios', 'ver_papelera', 'recuperar_medio'];
    check('Herramientas de la biblioteca en la lista', NEW.every(n => names.includes(n)), names);
    check('Las que borran se marcan como destructivas; las de ver, solo lectura', ['borrar_medios', 'unificar_duplicados'].every(n => list.find(t => t.name === n).annotations.destructiveHint === true) && ['uso_medios', 'duplicados_medios', 'ver_papelera'].every(n => list.find(t => t.name === n).annotations.readOnlyHint === true));
    const guia = await call('guia', { seccion: 'medios' });
    check('La guía explica limpiar la biblioteca (confirmación, papelera, uso, duplicados)', /Limpiar la biblioteca/.test(guia.text) && /uso_medios/.test(guia.text) && /borrar_medios/.test(guia.text) && /confirmar/.test(guia.text) && /papelera/.test(guia.text) && /unificar_duplicados/.test(guia.text), guia.text && guia.text.slice(0, 120));

    // ── Subida: un archivo idéntico a uno que ya está no se guarda otra vez
    const LINK = (await call('enlace_subida', { nota: 'prueba' })).json.url;
    const up1 = await upload(LINK, [['Cancion Buena.mp3', SONG, 'audio/mpeg']]);
    const f1 = up1.data.files[0];
    check('Primera subida normal', f1 && f1.url === '/uploads/audio/cancion-buena.mp3' && !f1.ya_existia, up1.data);
    const up2 = await upload(LINK, [['otro-nombre.mp3', SONG, 'audio/mpeg'], ['distinta.mp3', mp3(0x42), 'audio/mpeg']]);
    const [f2, f3] = up2.data.files;
    check('El mismo audio con otro nombre → se reutiliza, no se guarda copia', f2 && f2.url === f1.url && f2.ya_existia === true && /Ya estaba/.test(f2.note) && !exists('audio', 'otro-nombre.mp3'), f2);
    check('Un audio distinto sí se guarda', f3 && f3.url === '/uploads/audio/distinta.mp3' && !f3.ya_existia, f3);
    const dl = await call('descargar_medio', { url: `http://127.0.0.1:${WEB}/cancion.mp3`, nombre: 'descargada' });
    check('descargar_medio de algo que ya está → devuelve el existente', dl.json && dl.json.url === f1.url && dl.json.ya_existia === true && !exists('audio', 'descargada.mp3'), dl.json);
    const png = await pattern(400, 300).getBuffer('image/png');
    const upI = await upload(LINK, [['Foto A.png', png, 'image/png'], ['foto-copia.png', png, 'image/png']]);
    check('Una foto repetida también se reutiliza', upI.data.files[0].url === '/uploads/images/foto-a.png' && upI.data.files[1].ya_existia === true && upI.data.files[1].url === '/uploads/images/foto-a.png', upI.data);

    // ── Archivos «de antes» (duplicados con nombres raros) puestos a mano en el disco
    fs.writeFileSync(disk('audio', '1781092111.mp3'), SONG);
    fs.writeFileSync(disk('audio', '1781092222.mp3'), SONG);
    fs.writeFileSync(disk('images', '1781092333.png'), png);
    fs.writeFileSync(disk('images', 'foto-pequena.png'), await pattern(200, 150).getBuffer('image/png'));
    fs.writeFileSync(disk('images', 'otra-cosa.png'), await new Jimp({ width: 300, height: 200, color: 0x884400ff }).getBuffer('image/png')); // lisa: no cuenta como parecida
    fs.writeFileSync(disk('images', 'sin-uso.png'), await new Jimp({ width: 80, height: 80, color: 0x00ff00ff }).getBuffer('image/png'));
    fs.writeFileSync(disk('audio', 'nadie-la-usa.mp3'), mp3(0x43));

    // ── Un juego que usa algunos (y un archivo que no existe)
    const g = (await call('crear_juego', { name: 'Juego de prueba', rounds: [
        { type: 'imagen', name: 'Fotos', questions: [{ answer: 'Torre', image: '/uploads/images/1781092333.png' }, { answer: 'Otra', image: '/uploads/images/foto-pequena.png' }] },
        { type: 'cancion', name: 'Canciones', questions: [{ answer: 'Tema - Grupo', audio: '/uploads/audio/1781092111.mp3' }] },
    ] })).json;
    const GID = g.game_id;
    const g2 = (await call('crear_juego', { name: 'Otro juego', rounds: [{ type: 'cancion', name: 'Más canciones', questions: [{ answer: 'A - B', audio: '/uploads/audio/1781092222.mp3' }] }] })).json.game_id;

    // ── uso_medios
    const u1 = await call('uso_medios', { urls: ['/uploads/images/1781092333.png', '/uploads/audio/1781092111.mp3', '/uploads/audio/nadie-la-usa.mp3', '/uploads/audio/no-existe.mp3'] });
    const m = u1.json && u1.json.medios;
    check('uso_medios dice juego, ronda y pregunta', m && m[0].usado_en[0].juego === 'Juego de prueba' && m[0].usado_en[0].donde.some(d => /ronda 1 «Fotos» · pregunta 1/.test(d)) && m[1].usado_en[0].donde.some(d => /ronda 2 «Canciones» · pregunta 1/.test(d)), u1.json);
    check('…y marca el que nadie usa y el que no existe', m && m[2].sin_uso === true && m[3].existe === false, m);
    const su = (await call('uso_medios', { sin_uso: true })).json;
    check('sin_uso lista lo que ningún juego usa, con peso', su.sin_uso.some(x => x.url === '/uploads/audio/nadie-la-usa.mp3') && su.sin_uso.some(x => x.url === '/uploads/images/sin-uso.png') && !su.sin_uso.some(x => x.url === '/uploads/audio/1781092111.mp3') && su.total >= 2, su);
    check('sin_uso admite filtrar por tipo', (await call('uso_medios', { sin_uso: true, tipo: 'audio' })).json.sin_uso.every(x => x.kind === 'audio'));
    const badTipo = await call('duplicados_medios', { tipo: 'imagen' });
    check('un «tipo» desconocido da error en vez de «No hay duplicados»', badTipo.error && /images, audio, videos o todos/.test(badTipo.text), badTipo.text);
    check('uso_medios sin nada que mirar pide qué mirar', (await call('uso_medios', {})).error);
    await call('editar_pregunta', { question_id: (await call('ver_juego', { game_id: GID })).json.rounds[0].questions[0].id, content: { image: '/uploads/images/fantasma.png', answer: 'Torre' } });
    const rotas = (await call('uso_medios', { rotas: true })).json;
    check('rotas: referencias a archivos que ya no existen', rotas.total >= 1 && rotas.rotas.some(r => r.url === '/uploads/images/fantasma.png' && r.usado_en[0].juego === 'Juego de prueba'), rotas);
    await call('editar_pregunta', { question_id: (await call('ver_juego', { game_id: GID })).json.rounds[0].questions[0].id, content: { image: '/uploads/images/1781092333.png', answer: 'Torre' } });

    // ── duplicados
    const dup = (await call('duplicados_medios', {})).json;
    const gAudio = dup.identicos.find(x => x.copias.some(c => c.url === '/uploads/audio/1781092111.mp3'));
    check('duplicados_medios: agrupa los audios idénticos (incluidos los de nombre raro)', gAudio && gAudio.copias.length === 3 && gAudio.copias.some(c => c.url === '/uploads/audio/cancion-buena.mp3'), dup);
    check('…propone conservar el de nombre descriptivo (o el más usado) y lista los que sobran', gAudio && gAudio.conservar && gAudio.sobran.length === 2 && !gAudio.sobran.includes(gAudio.conservar) && gAudio.ahorro_kb >= 1 && /nombre|antiguo/.test(gAudio.motivo) && gAudio.conservar === '/uploads/audio/cancion-buena.mp3', gAudio);
    const gImg = dup.identicos.find(x => x.copias.some(c => c.url === '/uploads/images/1781092333.png'));
    check('…las fotos idénticas conservan la que usa un juego o la de buen nombre', gImg && gImg.copias.length === 2 && gImg.conservar === '/uploads/images/foto-a.png', gImg);
    check('Lo distinto no sale como duplicado', !dup.identicos.some(x => x.copias.some(c => /distinta|nadie-la-usa|sin-uso/.test(c.url))));
    const dupP = (await call('duplicados_medios', { parecidas: true, tipo: 'images' })).json;
    const pa = (dupP.parecidas || []).find(x => x.copias.some(c => c.url === '/uploads/images/foto-pequena.png'));
    check('Parecidas: la foto reducida sale emparejada con la grande, con aviso', pa && pa.copias.some(c => /foto-a|1781092333/.test(c.url)) && /aunque_distintos/.test(pa.aviso) && !(dupP.parecidas || []).some(x => x.copias.some(c => /otra-cosa|sin-uso/.test(c.url))) && dupP.pendientes === 0, dupP);
    check('…y conserva la de más píxeles', pa && /foto-a|1781092333/.test(pa.conservar), pa);

    // ── Borrar: simulación, en uso, confirmación
    const sim = await call('borrar_medios', { urls: ['/uploads/audio/nadie-la-usa.mp3', '/uploads/audio/1781092111.mp3', '/uploads/images/nada.png'] });
    check('Sin «confirmar» solo simula: nada se borra', sim.json && sim.json.simulacion === true && sim.json.se_borran.length === 1 && exists('audio', 'nadie-la-usa.mp3') && exists('audio', '1781092111.mp3'), sim.json);
    check('El que usa un juego sale como «no se borra» con el motivo', sim.json.no_se_borran.some(b => b.url === '/uploads/audio/1781092111.mp3' && /En uso/.test(b.motivo) && /Juego de prueba/.test(b.motivo)) && sim.json.no_se_borran.some(b => /no está/i.test(b.motivo)), sim.json.no_se_borran);
    const st0 = (await api('/claude/status')).data;
    check('Una simulación no deja nada en el registro', !st0.log.some(l => l.tool === 'borrar_medios'), st0.log.slice(0, 2));
    const noForce = await call('borrar_medios', { urls: ['/uploads/audio/1781092111.mp3'], confirmar: true });
    check('Confirmando pero sin forzar, un medio en uso no se borra', noForce.error && exists('audio', '1781092111.mp3'), noForce.text);
    const del = await call('borrar_medios', { urls: ['/uploads/audio/nadie-la-usa.mp3', '/uploads/images/sin-uso.png'], confirmar: true });
    check('Con confirmar → a la papelera (no en la biblioteca, sí en _papelera)', del.json && del.json.borrados === 2 && !exists('audio', 'nadie-la-usa.mp3') && !exists('images', 'sin-uso.png') && exists('audio', '_papelera/nadie-la-usa.mp3'), del);
    check('listar_medios ya no los ve ni sirve la papelera', !(await call('listar_medios', { buscar: 'nadie' })).json.items.length && (await fetch(B + '/uploads/audio/_papelera/nadie-la-usa.mp3')).status === 404 && (await fetch(B + '/uploads/audio/nadie-la-usa.mp3')).status !== 200);
    const pap = (await call('ver_papelera', {})).json;
    const pe = pap.papelera.find(x => x.url === '/uploads/audio/nadie-la-usa.mp3');
    check('ver_papelera: lo borrado, con fecha y cuándo se vacía', pap.total === 2 && pe && pe.motivo === 'borrado' && /^\d{4}-\d\d-\d\d$/.test(pe.se_vacia) && pe.se_recupera_en === pe.url, pap);
    const rec = await call('recuperar_medio', { id: pe.id });
    check('recuperar_medio lo devuelve a su dirección', rec.json && rec.json.recuperados[0].url === '/uploads/audio/nadie-la-usa.mp3' && exists('audio', 'nadie-la-usa.mp3') && !exists('audio', '_papelera/nadie-la-usa.mp3') && (await call('ver_papelera', {})).json.total === 1, rec);
    check('Recuperar dos veces → error claro', (await call('recuperar_medio', { id: pe.id })).error);

    // ── Renombrar
    const rn0 = await call('renombrar_medio', { url: '/uploads/audio/1781092111.mp3', nombre: 'Tema Principal' });
    check('renombrar sin confirmar: simulación con los juegos que cambiarían', rn0.json && rn0.json.simulacion && rn0.json.url_nueva === '/uploads/audio/tema-principal.mp3' && rn0.json.juegos_que_se_actualizan.includes('Juego de prueba') && exists('audio', '1781092111.mp3'), rn0);
    const rn = await call('renombrar_medio', { url: '/uploads/audio/1781092111.mp3', nombre: 'Tema Principal', confirmar: true });
    const tj = await gameJson(GID);
    check('Renombrar: archivo movido y referencias reescritas en el juego', rn.json && rn.json.ok && rn.json.juegos_actualizados === 1 && exists('audio', 'tema-principal.mp3') && !exists('audio', '1781092111.mp3') && tj.includes('/uploads/audio/tema-principal.mp3') && !tj.includes('1781092111'), rn);
    const redir = await fetch(B + '/uploads/audio/1781092111.mp3', { redirect: 'manual' });
    check('La dirección vieja redirige a la nueva', redir.status === 302 && redir.headers.get('location') === '/uploads/audio/tema-principal.mp3', [redir.status, redir.headers.get('location')]);
    check('Renombrar a un nombre que ya existe → error', (await call('renombrar_medio', { url: '/uploads/audio/tema-principal.mp3', nombre: 'distinta', confirmar: true })).error);
    check('El nombre viejo queda reservado (otro archivo no puede cogerlo)', (await call('renombrar_medio', { url: '/uploads/audio/distinta.mp3', nombre: '1781092111', confirmar: true })).error);
    const back = await call('renombrar_medio', { url: '/uploads/audio/tema-principal.mp3', nombre: '1781092111', confirmar: true });
    check('…pero el propio archivo puede volver a su nombre de antes', back.json && back.json.ok && exists('audio', '1781092111.mp3') && (await gameJson(GID)).includes('/uploads/audio/1781092111.mp3'), back);
    const rn2 = await call('renombrar_medio', { url: '/uploads/audio/1781092111.mp3', nombre: 'tema-principal', confirmar: true });
    check('Y se puede renombrar otra vez', rn2.json && rn2.json.ok);

    // ── Unificar duplicados
    const plan = await call('unificar_duplicados', { conservar: '/uploads/audio/cancion-buena.mp3', sobran: ['/uploads/audio/tema-principal.mp3', '/uploads/audio/1781092222.mp3'] });
    check('unificar sin confirmar: plan con juegos afectados y ahorro, sin tocar nada', plan.json && plan.json.simulacion && plan.json.se_quitan.length === 2 && plan.json.se_quitan[0].usado_en.length === 1 && plan.json.ahorro_kb >= 1 && exists('audio', 'tema-principal.mp3') && exists('audio', '1781092222.mp3'), plan);
    check('No unifica archivos distintos sin permiso', (await call('unificar_duplicados', { conservar: '/uploads/audio/cancion-buena.mp3', sobran: ['/uploads/audio/distinta.mp3'], confirmar: true })).error && exists('audio', 'distinta.mp3'));
    check('…ni de tipos distintos', (await call('unificar_duplicados', { conservar: '/uploads/audio/cancion-buena.mp3', sobran: ['/uploads/images/foto-a.png'] })).error);
    const uni = await call('unificar_duplicados', { conservar: '/uploads/audio/cancion-buena.mp3', sobran: ['/uploads/audio/tema-principal.mp3', '/uploads/audio/1781092222.mp3'], confirmar: true });
    const tj2 = await gameJson(GID), tj3 = await gameJson(g2);
    check('Unificar: los dos juegos pasan a la copia conservada', uni.json && uni.json.ok && uni.json.juegos_actualizados === 2 && tj2.includes('/uploads/audio/cancion-buena.mp3') && tj3.includes('/uploads/audio/cancion-buena.mp3') && !tj2.includes('tema-principal') && !tj3.includes('1781092222'), uni);
    check('…los sobrantes van a la papelera, no se borran', !exists('audio', 'tema-principal.mp3') && !exists('audio', '1781092222.mp3') && exists('audio', '_papelera/tema-principal.mp3') && trashLog().filter(e => e.motivo === 'duplicado').length === 2, trashLog());
    const r2 = await fetch(B + '/uploads/audio/1781092222.mp3', { redirect: 'manual' });
    check('…y sus direcciones viejas redirigen a la conservada', r2.status === 302 && r2.headers.get('location') === '/uploads/audio/cancion-buena.mp3', r2.status);
    check('Con todos los duplicados de audio unificados, ya no salen', !(await call('duplicados_medios', { tipo: 'audio' })).json.identicos.length);
    const ptr = (await call('ver_papelera', { buscar: 'tema' })).json.papelera[0];
    const rec2 = await call('recuperar_medio', { id: ptr.id });
    check('Recuperar un duplicado: el archivo vuelve (y su dirección deja de redirigir)', rec2.json && rec2.json.ok && exists('audio', 'tema-principal.mp3') && (await fetch(B + '/uploads/audio/tema-principal.mp3', { redirect: 'manual' })).status === 200 && /cancion-buena/.test(JSON.stringify(rec2.json)), rec2);
    // parecidas (a petición del usuario): grande y reducida
    const pu = await call('unificar_duplicados', { conservar: '/uploads/images/1781092333.png', sobran: ['/uploads/images/foto-pequena.png'], confirmar: true });
    check('Parecidas no idénticas: sin «aunque_distintos» se niega', pu.error && /aunque_distintos/.test(pu.text) && exists('images', 'foto-pequena.png'), pu.text);
    const pu2 = await call('unificar_duplicados', { conservar: '/uploads/images/1781092333.png', sobran: ['/uploads/images/foto-pequena.png'], aunque_distintos: true, confirmar: true });
    check('…con «aunque_distintos» sí, y el juego cambia de foto', pu2.json && pu2.json.ok && !(await gameJson(GID)).includes('foto-pequena') && exists('images', '_papelera/foto-pequena.png'), pu2);

    // ── Forzar borrado de algo en uso
    const fo = await call('borrar_medios', { urls: ['/uploads/images/1781092333.png'], forzar: true });
    check('Forzar sin confirmar sigue siendo simulación y avisa de la referencia rota', fo.json && fo.json.simulacion && /EN USO/.test(JSON.stringify(fo.json.se_borran)) && exists('images', '1781092333.png'), fo.json);
    const fo2 = await call('borrar_medios', { urls: ['/uploads/images/1781092333.png'], forzar: true, confirmar: true });
    check('Forzar + confirmar: se borra y avisa de los juegos con referencia rota', fo2.json && fo2.json.ok && /referencias rotas/.test(fo2.json.nota) && !exists('images', '1781092333.png') && (await call('uso_medios', { rotas: true })).json.rotas.some(r => r.url === '/uploads/images/1781092333.png'), fo2);
    const rb = (await call('ver_papelera', { buscar: '1781092333' })).json.papelera[0];
    check('…y se recupera: la referencia vuelve a funcionar', rb && (await call('recuperar_medio', { id: rb.id })).json.ok && exists('images', '1781092333.png') && !(await call('uso_medios', { rotas: true })).json.rotas.some(r => r.url === '/uploads/images/1781092333.png'));

    // ── Juego en directo: no se toca nada que use
    const d = io(B, { query: { gameId: g2 }, transports: ['websocket'], forceNew: true, extraHeaders: { cookie } });
    d.on('connect', () => d.emit('director:join'));
    await wait(700);
    const lv1 = await call('borrar_medios', { urls: ['/uploads/audio/cancion-buena.mp3'], forzar: true, confirmar: true });
    const lv2 = await call('renombrar_medio', { url: '/uploads/audio/cancion-buena.mp3', nombre: 'otra', confirmar: true });
    const lv3 = await call('unificar_duplicados', { conservar: '/uploads/audio/distinta.mp3', sobran: ['/uploads/audio/cancion-buena.mp3'], aunque_distintos: true, confirmar: true });
    check('En directo: ni borrar (aun forzando), ni renombrar, ni unificar', lv1.error && lv2.error && lv3.error && /en directo/.test(lv2.text) && /en directo/.test(lv3.text) && exists('audio', 'cancion-buena.mp3'), [lv1.text, lv2.text, lv3.text]);
    d.close(); await wait(300);

    // ── Playlist por defecto
    await api('/audio/default-playlist', { method: 'PUT', body: { playlist: ['/uploads/audio/distinta.mp3'] } });
    const bp = await call('borrar_medios', { urls: ['/uploads/audio/distinta.mp3'] });
    check('Un audio de la playlist por defecto cuenta como en uso', bp.json && bp.json.no_se_borran[0] && /playlist/.test(bp.json.no_se_borran[0].motivo), bp.json);
    const rnp = await call('renombrar_medio', { url: '/uploads/audio/distinta.mp3', nombre: 'sonido-playlist', confirmar: true });
    check('Renombrar también cambia la playlist', rnp.json && rnp.json.ok && (await api('/audio/default-playlist')).data.playlist[0] === '/uploads/audio/sonido-playlist.mp3', rnp);

    // ── Vaciado a los 30 días
    const tl = trashLog();
    const oldE = tl.find(e => /foto-pequena/.test(e.url));
    check('Hay copias en la papelera para vaciar', !!oldE && exists('images', '_papelera/' + oldE.trash), tl);
    const file = path.join(DATA, 'config', 'papelera-medios.json');
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    raw.entries.forEach(e => { if (/foto-pequena/.test(e.url)) e.at = Date.now() - 31 * 24 * 3600e3; });
    fs.writeFileSync(file, JSON.stringify(raw));
    const pap2 = (await call('ver_papelera', {})).json;
    check('A los 30 días la papelera se vacía sola (archivo y registro) y queda en el registro', !pap2.papelera.some(e => /foto-pequena/.test(e.url)) && !exists('images', '_papelera/' + oldE.trash) && (await api('/claude/status')).data.log.some(l => l.tool === 'papelera' && /Vaciada/.test(l.summary)), pap2);

    // ── Registro
    const st = (await api('/claude/status')).data.log;
    const has = (t, re) => st.some(l => l.tool === t && l.ok && re.test(l.summary));
    check('Registro: borrados, renombrados, unificados y recuperados, con el nombre de la clave', has('borrar_medios', /nadie-la-usa/) && has('renombrar_medio', /1781092111\.mp3 → .*tema-principal/) && has('unificar_duplicados', /Unificados 2 duplicados/) && has('recuperar_medio', /nadie-la-usa/) && st.filter(l => ['borrar_medios', 'renombrar_medio', 'unificar_duplicados', 'recuperar_medio'].includes(l.tool)).every(l => l.key === 'Claude biblioteca'), st.slice(0, 8));
    check('Registro: lo forzado queda señalado', st.some(l => l.tool === 'borrar_medios' && /FORZADO/.test(l.summary)));
    check('Registro: las simulaciones y los rechazos de solo lectura no ensucian', !st.some(l => l.tool === 'uso_medios' || l.tool === 'duplicados_medios'));

    // ── Reinicio: redirecciones y papelera sobreviven; las referencias viejas se corrigen al guardar
    await stopServer(); await startServer();
    const r3 = await fetch(B + '/uploads/audio/1781092222.mp3', { redirect: 'manual' });
    check('Tras reiniciar, la redirección sigue', r3.status === 302 && r3.headers.get('location') === '/uploads/audio/cancion-buena.mp3', r3.status);
    const ed = await call('editar_pregunta', { question_id: (await call('ver_juego', { game_id: g2 })).json.rounds[0].questions[0].id, content: { answer: 'A - B', audio: '/uploads/audio/1781092222.mp3' } });
    check('Un Excel o formulario viejo que vuelve a meter la dirección vieja se corrige solo', !ed.error && (await gameJson(g2)).includes('/uploads/audio/cancion-buena.mp3') && !(await gameJson(g2)).includes('1781092222'), ed.text);
    await stopServer();
    web.close();
    fs.rmSync(DATA, { recursive: true, force: true });
    const ok = results.filter(Boolean).length;
    console.log(`\n${ok}/${results.length} comprobaciones OK`);
    process.exit(ok === results.length ? 0 : 1);
})().catch((e) => { console.error(e); try { server.kill(); } catch {} process.exit(1); });
