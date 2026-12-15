// Ejecutar desde la carpeta del proyecto:  node tools/tests/test-claude.js
// Conexión con Claude (MCP): claves, protocolo, herramientas de juegos, validación, juego en directo,
// registro y kit. Arranca su propio servidor (puerto 3260) con una BD temporal: no toca tus datos.
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const { io } = require('socket.io-client');
const REPO = path.resolve(__dirname, '..', '..');
const PORT = 3260, B = `http://127.0.0.1:${PORT}`;
const DATA = path.join(require('os').tmpdir(), 'gameshow-testdata-claude');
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
async function stopServer() { server.kill(); await new Promise(r => server.once('exit', r)); }
async function api(p, opts = {}) {
    const res = await fetch(B + '/api' + p, { method: opts.method || 'GET', headers: { ...(opts.raw ? {} : { 'Content-Type': 'application/json' }), cookie }, body: opts.raw || (opts.body ? JSON.stringify(opts.body) : undefined) });
    const sc = res.headers.get('set-cookie'); if (sc) cookie = sc.split(';')[0];
    const ct = res.headers.get('content-type') || '';
    return { status: res.status, data: ct.includes('json') ? await res.json() : await res.text() };
}
// PNG de verdad (w×h, un color) para probar medidas y cuadrícula
function png(w, h) {
    const crcTable = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
    const crc = (buf) => { let c = 0xffffffff; for (const b of buf) c = crcTable[(c ^ b) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
    const chunk = (type, data) => { const len = Buffer.alloc(4); len.writeUInt32BE(data.length); const td = Buffer.concat([Buffer.from(type), data]); const c = Buffer.alloc(4); c.writeUInt32BE(crc(td)); return Buffer.concat([len, td, c]); };
    const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 2;
    const row = Buffer.concat([Buffer.from([0]), Buffer.alloc(w * 3, 0x80)]);
    const raw = Buffer.concat(Array.from({ length: h }, () => row));
    return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}

let KEY = '', rpcId = 0;
async function mcp(body, opts = {}) {
    const url = B + '/mcp' + (opts.bearer ? '' : '/' + (opts.key !== undefined ? opts.key : KEY));
    const headers = { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', ...(opts.bearer ? { Authorization: 'Bearer ' + opts.bearer } : {}), ...(opts.headers || {}) };
    const res = await fetch(url, { method: opts.method || 'POST', headers, body: opts.method === 'GET' ? undefined : JSON.stringify(body) });
    const t = await res.text();
    let data = null; try { data = JSON.parse(t); } catch {}
    return { status: res.status, data };
}
async function call(name, args = {}) {
    const r = await mcp({ jsonrpc: '2.0', id: ++rpcId, method: 'tools/call', params: { name, arguments: args } });
    const res = r.data && r.data.result;
    const text = res && res.content && res.content[0] && res.content[0].text;
    let json = null; try { json = JSON.parse(text); } catch {}
    return { error: !!(res && res.isError), text, json, raw: r };
}

(async () => {
    fs.rmSync(DATA, { recursive: true, force: true });
    await startServer();

    // ── Acceso
    check('El panel de claves exige sesión', (await api('/claude/status')).status === 401);
    await api('/auth/login', { method: 'POST', body: { password: PW } });
    const noKey = await mcp({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }, { key: '' });
    check('Sin clave → 401', noKey.status === 401, noKey);
    const badKey = await mcp({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }, { key: 'gsc_' + 'x'.repeat(32) });
    check('Clave inventada → 401 con mensaje que dice dónde crearla', badKey.status === 401 && /Configuración/.test(badKey.data.error.message), badKey);

    const created = (await api('/claude/keys', { method: 'POST', body: { name: 'Claude de Marta' } })).data;
    KEY = created.key;
    check('Crear clave → se enseña una vez (gsc_…)', /^gsc_/.test(KEY) && created.name === 'Claude de Marta', created);
    let st = (await api('/claude/status')).data;
    check('La lista de claves no lleva la clave ni su huella', st.enabled === true && st.keys.length === 1 && !JSON.stringify(st).includes(KEY) && !JSON.stringify(st).includes('hash'), st);

    // ── Protocolo
    const init = await mcp({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } } });
    check('initialize: versión pedida, herramientas e instrucciones', init.status === 200 && init.data.result.protocolVersion === '2025-06-18' && init.data.result.capabilities.tools && /guia/.test(init.data.result.instructions), init.data);
    const initOld = await mcp({ jsonrpc: '2.0', id: 2, method: 'initialize', params: { protocolVersion: '1999-01-01' } });
    check('initialize con versión desconocida → la más reciente', initOld.data.result.protocolVersion === '2025-11-25', initOld.data);
    const viaBearer = await mcp({ jsonrpc: '2.0', id: 3, method: 'ping' }, { bearer: KEY });
    check('También entra con «Authorization: Bearer»', viaBearer.status === 200 && viaBearer.data.result && !viaBearer.data.error, viaBearer);
    const notif = await mcp({ jsonrpc: '2.0', method: 'notifications/initialized' });
    check('Notificación → 202 sin cuerpo', notif.status === 202);
    check('GET → 405 (no hay streaming)', (await mcp(null, { method: 'GET' })).status === 405);
    const foreign = await mcp({ jsonrpc: '2.0', id: 4, method: 'ping' }, { headers: { Origin: 'https://malicioso.example' } });
    check('Una web ajena (Origin) no puede llamar', foreign.status === 403);
    const unknown = await mcp({ jsonrpc: '2.0', id: 5, method: 'loquesea' });
    check('Método desconocido → error -32601', unknown.data.error && unknown.data.error.code === -32601);
    const batch = await mcp([{ jsonrpc: '2.0', id: 6, method: 'ping' }, { jsonrpc: '2.0', method: 'notifications/x' }, { jsonrpc: '2.0', id: 7, method: 'tools/list' }]);
    check('Lote de mensajes → respuestas solo a los que llevan id', Array.isArray(batch.data) && batch.data.length === 2 && batch.data[1].result.tools.length > 10, batch.data && batch.data.length);
    const list = (await mcp({ jsonrpc: '2.0', id: 8, method: 'tools/list' })).data.result.tools;
    const names = list.map(t => t.name);
    check('tools/list: todas las herramientas con su esquema', ['guia', 'listar_juegos', 'ver_juego', 'crear_juego', 'editar_juego', 'duplicar_juego', 'crear_ronda', 'editar_ronda', 'borrar_ronda', 'ordenar_rondas', 'crear_preguntas', 'editar_pregunta', 'borrar_pregunta', 'ordenar_preguntas', 'listar_medios', 'comprobar_juego', 'revisar_juego'].every(n => names.includes(n)) && list.every(t => t.inputSchema && t.inputSchema.type === 'object' && /^[a-z_]+$/.test(t.name)), names);
    check('…y las de borrar van marcadas como destructivas', list.find(t => t.name === 'borrar_ronda').annotations.destructiveHint === true && list.find(t => t.name === 'guia').annotations.readOnlyHint === true);
    const unk = await call('no_existe');
    check('Herramienta desconocida → error legible', unk.error && /desconocida/.test(unk.text));

    // ── Guía
    const g1 = await call('guia');
    check('Guía completa: los 17 tipos, puntos y tema', ['multirespuesta', 'pulsador', 'precio', 'boom', 'ruleta', 'imagen', 'aclara', 'imagen_fija', 'cancion', 'identidad', 'abierta', 'pictionary', 'tabu', 'letras', 'cifras', 'otras', 'karaoke'].every(t => g1.text.includes(`"${t}"`)) && /# Puntos/.test(g1.text) && /# Tema/.test(g1.text));
    const g2 = await call('guia', { seccion: 'cifras' });
    check('Guía de un tipo', /Cifras/.test(g2.text) && g2.text.length < 1500, g2.text);

    // ── Medios: una foto 400×200 subida a la biblioteca
    const fd = new FormData(); fd.append('file', new Blob([png(400, 200)], { type: 'image/png' }), 'torre de pisa.png');
    const up = await (await fetch(B + '/api/upload/image', { method: 'POST', body: fd, headers: { cookie } })).json();
    const med = await call('listar_medios', { buscar: 'torre pisa' });
    check('listar_medios encuentra la foto con sus medidas', med.json && med.json.items.length === 1 && med.json.items[0].url === up.url && med.json.items[0].width === 400 && med.json.items[0].height === 200, med.json);

    // ── Crear un juego con todos los tipos
    const IMG = up.url;
    const rounds = [
        { name: 'Cultura', type: 'multirespuesta', config: { time: 20, points: 300 }, questions: [{ content: { statement: '¿Capital de Francia?', options: ['Roma', 'París', 'Berlín'], correct: [1] } }, { statement: 'Pregunta suelta sin «content»', options: ['Sí', 'No'], correct: 0 }] },
        { name: 'Rápidas', type: 'pulsador', questions: [{ content: { statement: '¿Quién pintó el Guernica?', answer: 'Picasso', hints: 'Malagueño' }, config: { premio: { tipo: 'puntos', cantidad: 50 } } }] },
        { name: 'Cifras exactas', type: 'precio', questions: [{ content: { statement: 'Altura del Everest (m)', correct_value: '8848' } }] },
        { name: 'Ordena', type: 'boom', questions: [{ content: { statement: 'De menor a mayor', items: ['Uno', 'Dos', 'Tres'] } }] },
        { name: 'Ruleta', type: 'ruleta', questions: [{ content: { hint: 'Refrán', phrase: 'a quien madruga dios le ayuda' } }] },
        { name: 'Imagen', type: 'imagen', questions: [{ content: { image: IMG, answer: 'Pisa', grid: 32 } }] },
        { name: 'Aclara', type: 'aclara', questions: [{ content: { image: IMG, answer: 'Pisa', effect: 'desenfoque', mode: 'a mano', duration: 2000 } }] },
        { name: 'Fija', type: 'imagen_fija', questions: [{ content: { image: IMG, buzzer_enabled: false } }] },
        { name: 'Canción', type: 'cancion', questions: [{ content: { answer: 'Despacito', initial_chaos: 150 } }] },
        { name: 'Parejas', type: 'identidad', questions: [{ content: { statement: 'Une', pairs: [{ left: 'Francia', right: { text: 'París' } }, { left: { image: IMG }, right: { text: 'Pisa' } }] } }] },
        { name: 'Lo sabe', type: 'abierta', questions: [{ content: { statement: 'Escribe', subs: [{ text: 'Autor del Quijote', answer: 'Cervantes', alts: ['Miguel de Cervantes', 'El manco de Lepanto'] }], time: 60 } }] },
        { name: 'Dibuja', type: 'pictionary', config: { picMode: 'pizarra', picDrawerPoints: 50 }, questions: [{ content: { word: 'Faro', category: 'Lugares' } }] },
        { name: 'Letras', type: 'letras', questions: [{ content: { count: 9 } }, { content: { letters: 'a e r t s o l m' } }] },
        { name: 'Cifras', type: 'cifras', questions: [{ content: { level: 'medio' } }, { content: { target: 100, numbers: [25, 4, 7, 3] } }] },
        { name: 'Tabú', type: 'tabu', config: { picMode: 'organizacion' }, questions: [{ content: { word: 'Playa', taboo: 'ola; sal / arena', category: 'Lugares' } }] },
        { name: 'Adivina el refrán', type: 'otras', config: { logo: IMG }, questions: [{ content: { statement: 'Representadlo sin hablar', answer: 'A quien madruga…', answer_image: IMG } }] },
        { name: 'Patata caliente', type: 'otras', config: { logo: IMG } },
        { name: 'Canta', type: 'karaoke', questions: [{ content: { lyrics: 'Línea 1\n---\nLínea 2', numColors: 2, colors: ['rojo', 'azul'] } }] },
    ];
    const gamesBefore = (await api('/games')).data.length;
    const cg = await call('crear_juego', { name: 'Fiesta fin de curso', date: '2026-06-20', access_code: '1234', theme: { primaryColor: '#ff3366', backgroundType: 'gradient', backgroundGradient: 'sunset', types: { pulsador: { logo: IMG } } }, rounds });
    check('crear_juego con los 17 tipos de una vez (y una prueba de sala sin preguntas)', cg.json && cg.json.ok && cg.json.rounds === 18 && cg.json.questions === 20 && cg.json.status === 'draft', cg.text);
    const GID = cg.json && cg.json.game_id;
    const tree = (await call('ver_juego', { game_id: GID })).json;
    const R = (name) => tree.rounds.find(r => r.name === name);
    const Q = (name, i = 0) => R(name).questions[i].content;
    check('ver_juego: rondas en orden, con ids y posiciones', tree.rounds.length === 18 && tree.rounds[0].name === 'Cultura' && tree.rounds[14].position === 15 && tree.rounds.every(r => r.id && r.questions.every(q => q.id)), tree.rounds.map(r => r.name));
    check('El juego queda en borrador y marcado como creado por Claude', tree.status === 'draft' && tree.created_by === 'claude' && tree.access_code === '1234');
    check('Config de ronda: lo pedido + lo de por defecto', R('Cultura').config.time === 20 && R('Cultura').config.points === 300 && R('Cultura').config.fastestExtra === true && R('Rápidas').config.time === 0 && R('Letras').config.time === 60, [R('Cultura').config, R('Rápidas').config]);
    check('Pregunta suelta (sin «content») también vale; correct suelto → lista', Q('Cultura', 1).statement === 'Pregunta suelta sin «content»' && JSON.stringify(Q('Cultura', 1).correct) === '[0]', Q('Cultura', 1));
    check('Pulsador: pista suelta → lista; premio de puntos guardado', JSON.stringify(Q('Rápidas').hints) === '["Malagueño"]' && R('Rápidas').questions[0].config.premio.cantidad === 50, R('Rápidas').questions[0]);
    check('Precio: valor como número, imagen genérica y media_url', Q('Cifras exactas').correct_value === 8848 && Q('Cifras exactas').image === '/shared/placeholder-precio.svg' && R('Cifras exactas').questions[0].media_url === '/shared/placeholder-precio.svg', R('Cifras exactas').questions[0]);
    check('Boom: orden correcto = el escrito', JSON.stringify(Q('Ordena').correct_order) === '[0,1,2]');
    check('Ruleta: frase en mayúsculas', Q('Ruleta').phrase === 'A QUIEN MADRUGA DIOS LE AYUDA');
    const qi = Q('Imagen');
    check('Adivina la imagen: medidas de la foto y cuadrícula calculada', qi.image_width === 400 && qi.image_height === 200 && qi.grid_cols * qi.grid_rows >= 24 && qi.grid_cols > qi.grid_rows, qi);
    check('Aclara: efecto, modo y duración normalizados', Q('Aclara').effect === 'blur' && Q('Aclara').mode === 'manual' && Q('Aclara').duration === 600, Q('Aclara'));
    check('Imagen fija sin pulsador y canción con caos 0-100', Q('Fija').buzzer_enabled === false && Q('Canción').initial_chaos === 100, [Q('Fija'), Q('Canción')]);
    check('Tabú: prohibidas sueltas → lista; organización; puntos del que explica sin poner (la mitad) y 60 s', JSON.stringify(Q('Tabú').taboo) === '["ola","sal","arena"]' && R('Tabú').config.picMode === 'ipad' && R('Tabú').config.picDrawerPoints === undefined && R('Tabú').config.time === 60, [Q('Tabú'), R('Tabú').config]);
    check('Otras pruebas: sin tiempo, con su logo, respuesta con foto y ronda sin preguntas', R('Adivina el refrán').config.time === 0 && R('Adivina el refrán').config.logo === IMG && Q('Adivina el refrán').answer_image === IMG && R('Patata caliente').questions.length === 0, [R('Adivina el refrán').config, Q('Adivina el refrán')]);
    check('Identidad: lados en texto suelto → { text }', Q('Parejas').pairs[0].left.text === 'Francia' && Q('Parejas').pairs[1].left.image === IMG, Q('Parejas'));
    check('Abierta: otras válidas en lista → texto con «/»', Q('Lo sabe').subs[0].alts === 'Miguel de Cervantes / El manco de Lepanto' && Q('Lo sabe').time === 60, Q('Lo sabe'));
    check('Pictionary: modo pizarra y puntos al que dibuja', R('Dibuja').config.picMode === 'ipad' && R('Dibuja').config.picDrawerPoints === 50 && R('Dibuja').config.picTurns === 'auto', R('Dibuja').config);
    check('Letras: con «count» las inventa (con la mejor palabra); con letras sueltas las limpia', Q('Letras').letters.length === 9 && Q('Letras').best && Q('Letras').best.len >= 7 && Q('Letras', 1).letters.join('') === 'AERTSOLM' && Q('Letras', 1).best, [Q('Letras'), Q('Letras', 1)]);
    check('Cifras: con «level» se inventa con solución; con números calcula la solución', Q('Cifras').numbers.length === 5 && Q('Cifras').solution.length > 0 && Q('Cifras', 1).solution.length > 0, [Q('Cifras'), Q('Cifras', 1)]);
    check('Karaoke: puntos base por defecto', Q('Canta').basePoints === 100 && Q('Canta').numColors === 2);
    check('Tema guardado (colores, degradado, logo por tipo)', tree.theme.primaryColor === '#ff3366' && tree.theme.backgroundGradient === 'sunset' && tree.theme.types.pulsador.logo === IMG, tree.theme);
    const chk = (await call('comprobar_juego', { game_id: GID })).json;
    check('comprobar_juego: listo para publicar, sin avisos de medios', chk.ready_to_publish === true && !chk.incomplete.length && !chk.warnings.some(w => /biblioteca/.test(w)), chk);
    const pub = await api(`/games/${GID}`, { method: 'PUT', body: { status: 'published' } });
    check('El backoffice lo publica sin quejas (todo completo)', pub.status === 200, pub.data);
    await api(`/games/${GID}`, { method: 'PUT', body: { status: 'draft' } });
    const bo = (await api('/games')).data.find(g => g.id === GID);
    check('La lista del backoffice sabe que lo creó Claude', bo && bo.created_by === 'claude');

    // ── Todo o nada
    const bad = await call('crear_juego', { name: 'Malo', rounds: [{ name: 'Bien', type: 'pulsador', questions: [{ content: { statement: 'x', answer: 'y' } }] }, { name: 'Mal', type: 'multirespuesta', questions: [{ content: { statement: 'z', options: ['a', 'b'], correct: [5] } }, { content: { statement: '', options: ['a'] } }] }] });
    check('Con una pregunta mal, error que dice dónde y qué', bad.error && /Ronda 2 «Mal», pregunta 1/.test(bad.text) && /índices/.test(bad.text), bad.text);
    check('…y no se crea nada', (await api('/games')).data.length === gamesBefore + 1);
    const bad2 = await call('crear_juego', { name: 'Malo', rounds: [{ name: 'X', type: 'trivial' }] });
    check('Tipo de ronda desconocido → error con la lista de tipos', bad2.error && /multirespuesta/.test(bad2.text), bad2.text);
    const bad3 = await call('crear_juego', { name: 'Malo', theme: { primaryColor: 'rojo' } });
    check('Color mal escrito → error', bad3.error && /#rrggbb/.test(bad3.text), bad3.text);
    const bad4 = await call('crear_juego', { name: 'Malo', access_code: '12' });
    check('Código de acceso corto → error', bad4.error && /4 a 6 cifras/.test(bad4.text));
    const warn = await call('crear_juego', { name: 'Con avisos', rounds: [{ name: 'I', type: 'imagen', questions: [{ content: { image: '/uploads/images/no-existe.jpg' } }, { content: { image: 'https://ejemplo.com/foto.jpg' } }] }] });
    check('Medios que no están → se crea pero avisa', warn.json && warn.json.ok && warn.json.warnings.some(w => /no-existe\.jpg.*no está/.test(w)) && warn.json.warnings.some(w => /dirección de internet/.test(w)), warn.text);
    const chk2 = (await call('comprobar_juego', { game_id: warn.json.game_id })).json;
    check('comprobar_juego también lo avisa', chk2.warnings.some(w => /no-existe/.test(w)), chk2);

    // ── Editar juego y tema
    let e = await call('editar_juego', { game_id: GID, name: 'Fiesta fin de curso 2026', theme: { secondaryColor: '#00ffaa', types: { boom: { background: IMG } } } });
    let t = (await call('ver_juego', { game_id: GID })).json;
    check('editar_juego: el tema se mezcla con el que había', e.json && e.json.ok && t.name === 'Fiesta fin de curso 2026' && t.theme.primaryColor === '#ff3366' && t.theme.secondaryColor === '#00ffaa' && t.theme.types.pulsador.logo === IMG && t.theme.types.boom.background === IMG, t.theme);
    await call('editar_juego', { game_id: GID, theme: { primaryColor: null, types: { pulsador: null } } });
    t = (await call('ver_juego', { game_id: GID })).json;
    check('…null quita un campo o un tipo', !t.theme.primaryColor && !t.theme.types.pulsador && t.theme.types.boom, t.theme);
    await call('editar_juego', { game_id: GID, theme: { logo: IMG }, replace_theme: true });
    t = (await call('ver_juego', { game_id: GID })).json;
    check('…y replace_theme lo sustituye entero', JSON.stringify(t.theme) === JSON.stringify({ logo: IMG }), t.theme);
    check('El juego por defecto no se toca', (await call('editar_juego', { game_id: 'default', name: 'x' })).error);

    // ── Rondas
    const rid = R('Ordena').id;
    e = await call('editar_ronda', { round_id: rid, name: 'Ordena bien', config: { points: 800 } });
    t = (await call('ver_juego', { game_id: GID })).json;
    const rOrd = t.rounds.find(r => r.id === rid);
    check('editar_ronda: nombre y config mezclada', e.json && rOrd.name === 'Ordena bien' && rOrd.config.points === 800 && rOrd.config.time === 30, rOrd);
    check('No se cambia el tipo de una ronda con preguntas', (await call('editar_ronda', { round_id: rid, type: 'pulsador' })).error);
    const nr = await call('crear_ronda', { game_id: GID, name: 'Primera', type: 'pulsador', position: 1, questions: [{ content: { statement: 'a', answer: 'b' } }] });
    t = (await call('ver_juego', { game_id: GID })).json;
    check('crear_ronda en la posición 1 corre las demás', nr.json && t.rounds[0].id === nr.json.round_id && t.rounds[1].name === 'Cultura' && t.rounds.length === 19, t.rounds.slice(0, 3).map(r => r.name));
    const ids = t.rounds.map(r => r.id);
    check('ordenar_rondas sin todas las rondas → error', (await call('ordenar_rondas', { game_id: GID, order: ids.slice(1) })).error);
    await call('ordenar_rondas', { game_id: GID, order: [...ids.slice(1), ids[0]] });
    t = (await call('ver_juego', { game_id: GID })).json;
    check('ordenar_rondas cambia la escaleta', t.rounds[18].id === ids[0] && t.rounds[0].name === 'Cultura');
    const dr = await call('borrar_ronda', { round_id: ids[0] });
    check('borrar_ronda', dr.json && dr.json.deleted_questions === 1 && (await call('ver_juego', { game_id: GID })).json.rounds.length === 18);

    // ── Preguntas
    const cult = R('Cultura').id;
    const cp = await call('crear_preguntas', { round_id: cult, position: 1, questions: [{ content: { statement: '¿2+2?', options: ['3', '4'], correct: [1] } }] });
    t = (await call('ver_juego', { game_id: GID })).json;
    let qs = t.rounds.find(r => r.id === cult).questions;
    check('crear_preguntas en la posición 1', cp.json && qs.length === 3 && qs[0].id === cp.json.question_ids[0] && qs[1].content.statement === '¿Capital de Francia?', qs.map(q => q.content.statement));
    check('crear_preguntas con una mal → nada', (await call('crear_preguntas', { round_id: cult, questions: [{ content: { statement: 'ok', options: ['a', 'b'], correct: [0] } }, { content: {} }] })).error && (await call('ver_juego', { game_id: GID })).json.rounds.find(r => r.id === cult).questions.length === 3);
    const qid = qs[1].id;
    e = await call('editar_pregunta', { question_id: qid, content: { statement: '¿Cuál es la capital de Francia?' }, config: { time: 15 } });
    t = (await call('ver_juego', { game_id: GID })).json;
    let q = t.rounds.find(r => r.id === cult).questions.find(x => x.id === qid);
    check('editar_pregunta mezcla: cambia el enunciado y conserva opciones', e.json && q.content.statement === '¿Cuál es la capital de Francia?' && q.content.options.length === 3 && q.config.time === 15, q);
    check('editar_pregunta que la deja incompleta → error y no cambia', (await call('editar_pregunta', { question_id: qid, content: { options: null } })).error && (await call('ver_juego', { game_id: GID })).json.rounds.find(r => r.id === cult).questions.find(x => x.id === qid).content.options.length === 3);
    await call('editar_pregunta', { question_id: qid, content: { statement: 'Nueva', options: ['a', 'b'], correct: [0] }, replace: true });
    q = (await call('ver_juego', { game_id: GID })).json.rounds.find(r => r.id === cult).questions.find(x => x.id === qid);
    check('…con replace: true el contenido se sustituye entero (la config no enviada se queda)', q.content.statement === 'Nueva' && q.content.options.length === 2 && !q.content.explanation && q.config.time === 15, q);
    const lq = R('Letras').questions[0];
    await call('editar_pregunta', { question_id: lq.id, content: { count: 6 } });
    q = (await call('ver_juego', { game_id: GID })).json.rounds.find(r => r.name === 'Letras').questions[0];
    check('Letras: editar con «count» inventa letras nuevas', q.content.letters.length === 6, q.content);
    const allQ = qs.map(x => x.id);
    check('ordenar_preguntas con ids de otra ronda → error', (await call('ordenar_preguntas', { round_id: cult, order: [allQ[0], allQ[1], lq.id] })).error);
    await call('ordenar_preguntas', { round_id: cult, order: [allQ[2], allQ[1], allQ[0]] });
    qs = (await call('ver_juego', { game_id: GID })).json.rounds.find(r => r.id === cult).questions;
    check('ordenar_preguntas', qs.map(x => x.id).join() === [allQ[2], allQ[1], allQ[0]].join());
    await call('borrar_pregunta', { question_id: allQ[2] });
    check('borrar_pregunta', (await call('ver_juego', { game_id: GID })).json.rounds.find(r => r.id === cult).questions.length === 2);

    // ── En directo: con el coordinador abierto no se toca
    const d = io(B, { query: { gameId: GID }, transports: ['websocket'], forceNew: true, extraHeaders: { cookie } });
    d.on('connect', () => d.emit('director:join'));
    let roundsChanged = 0; d.on('game:rounds_changed', () => roundsChanged++);
    await wait(700);
    const lj = (await call('listar_juegos', { buscar: 'fiesta' })).json;
    check('listar_juegos lo marca en directo', lj.games.length === 1 && lj.games[0].live === true && lj.games[0].created_by === 'claude', lj);
    const blocked = await call('editar_juego', { game_id: GID, name: 'No' });
    check('Juego en directo → no se edita (y dice por qué)', blocked.error && /en directo/.test(blocked.text) && /duplicar_juego/.test(blocked.text), blocked.text);
    check('…ni se le añaden preguntas', (await call('crear_preguntas', { round_id: cult, questions: [{ content: { statement: 'a', options: ['a', 'b'], correct: [0] } }] })).error);
    const dup = await call('duplicar_juego', { game_id: GID, name: 'Fiesta (versión B)' });
    check('…pero sí se puede duplicar', dup.json && dup.json.ok && dup.json.rounds === 18 && dup.json.name === 'Fiesta (versión B)', dup.text);
    const dupTree = (await call('ver_juego', { game_id: dup.json.game_id })).json;
    check('La copia es un borrador de Claude con el mismo contenido', dupTree.status === 'draft' && dupTree.created_by === 'claude' && dupTree.rounds[0].questions.length === 2 && !dupTree.live);
    d.close(); await wait(400);
    const after = await call('editar_ronda', { round_id: cult, name: 'Cultura general' });
    check('Al cerrar el coordinador, ya se puede editar', after.json && after.json.ok, after.text);

    // Los coordinadores abiertos reciben el aviso de escaleta cambiada (como desde el backoffice)
    const d2 = io(B, { query: { gameId: dup.json.game_id }, transports: ['websocket'], forceNew: true, extraHeaders: { cookie } });
    d2.on('connect', () => d2.emit('director:join')); await wait(600); d2.close(); await wait(300);

    // ── Registro
    st = (await api('/claude/status')).data;
    check('Registro: cada cambio con herramienta, juego y si salió bien', st.log.some(l => l.tool === 'crear_juego' && l.ok && l.gameName === 'Fiesta fin de curso') && st.log.some(l => l.tool === 'editar_juego' && l.ok === false && /en directo/.test(l.summary)) && st.log.every(l => l.key === 'Claude de Marta'), st.log.slice(0, 3));
    check('…sin las consultas (solo cambios)', !st.log.some(l => l.tool === 'ver_juego' || l.tool === 'guia'));
    check('La clave cuenta sus usos', st.keys[0].calls > 50 && st.keys[0].lastUsed > Date.now() - 60000, st.keys[0]);

    // ── Anular la clave corta al momento
    await api('/claude/keys/' + created.id, { method: 'DELETE' });
    check('Clave anulada → 401 al momento', (await mcp({ jsonrpc: '2.0', id: 99, method: 'ping' })).status === 401);
    await stopServer();

    // ── Kit offline: no existe
    await startServer({ GAMESHOW_KIT: '1' });
    await api('/auth/login', { method: 'POST', body: { password: PW } });
    check('En el kit offline no hay conexión con Claude', (await api('/claude/status')).data.enabled === false && (await mcp({ jsonrpc: '2.0', id: 1, method: 'ping' })).status === 404 && (await api('/claude/keys', { method: 'POST', body: {} })).status === 404);
    await stopServer();

    const ok = results.filter(Boolean).length;
    console.log(`\n${ok}/${results.length} comprobaciones OK`);
    process.exit(ok === results.length ? 0 : 1);
})().catch(async e => { console.error(e); try { server.kill(); } catch {} process.exit(1); });
