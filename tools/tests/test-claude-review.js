// Ejecutar desde la carpeta del proyecto:  node tools/tests/test-claude-review.js
// «revisar_juego» (routes/claude-review.js): un juego con fallos a propósito (cada uno tiene que
// salir) y uno limpio (no tiene que salir nada), más las piezas sueltas y la guía.
// Arranca su propio servidor (puerto 3264) con una BD temporal: no toca tus datos.
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const REPO = path.resolve(__dirname, '..', '..');
const APP = process.env.GAMESHOW_TEST_APP || REPO;
const PORT = 3264, B = `http://127.0.0.1:${PORT}`;
const DATA = path.join(require('os').tmpdir(), 'gameshow-testdata-claude-review');
const PW = 'pruebas-' + require('crypto').randomBytes(6).toString('hex');
const wait = (ms) => new Promise(r => setTimeout(r, ms));
let server, cookie = '';
const results = [];
function check(name, ok, info) { results.push(!!ok); console.log((ok ? 'OK   ' : 'FALLO') + ' ' + name + (!ok && info !== undefined ? '  → ' + JSON.stringify(info).slice(0, 700) : '')); }

async function startServer() {
    server = spawn(process.execPath, ['server.js'], { cwd: APP, env: { ...process.env, PORT: String(PORT), GAMESHOW_DATA_DIR: DATA, ADMIN_PASSWORD: PW }, stdio: ['ignore', 'pipe', 'pipe'] });
    server.stderr.on('data', d => { const s = String(d); if (!/ExperimentalWarning|\[socket /.test(s)) process.stdout.write('[srv-err] ' + s); });
    for (let i = 0; i < 60; i++) { try { if ((await fetch(B + '/ping')).ok) return; } catch {} await wait(200); }
    throw new Error('no arrancó');
}
async function api(p, opts = {}) {
    const res = await fetch(B + '/api' + p, { method: opts.method || 'GET', headers: { 'Content-Type': 'application/json', cookie }, body: opts.body ? JSON.stringify(opts.body) : undefined });
    const sc = res.headers.get('set-cookie'); if (sc) cookie = sc.split(';')[0];
    return { status: res.status, data: await res.json().catch(() => null) };
}
function png(w, h) {
    const crcTable = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
    const crc = (buf) => { let c = 0xffffffff; for (const b of buf) c = crcTable[(c ^ b) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
    const chunk = (type, data) => { const len = Buffer.alloc(4); len.writeUInt32BE(data.length); const td = Buffer.concat([Buffer.from(type), data]); const c = Buffer.alloc(4); c.writeUInt32BE(crc(td)); return Buffer.concat([len, td, c]); };
    const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 2;
    const row = Buffer.concat([Buffer.from([0]), Buffer.alloc(w * 3, 0x80)]);
    return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(Buffer.concat(Array.from({ length: h }, () => row)))), chunk('IEND', Buffer.alloc(0))]);
}
async function upload(w, h, name) {
    const fd = new FormData(); fd.append('file', new Blob([png(w, h)], { type: 'image/png' }), name);
    return (await (await fetch(B + '/api/upload/image', { method: 'POST', body: fd, headers: { cookie } })).json()).url;
}
let KEY = '', rpcId = 0;
async function call(name, args = {}) {
    const r = await fetch(B + '/mcp/' + KEY, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: ++rpcId, method: 'tools/call', params: { name, arguments: args } }) });
    const res = (await r.json()).result;
    const text = res && res.content && res.content[0] && res.content[0].text;
    let json = null; try { json = JSON.parse(text); } catch {}
    return { error: !!(res && res.isError), text, json };
}
const mc = (statement, options, correct) => ({ content: { statement, options, correct: [correct] } });

(async () => {
    // ── Piezas sueltas (sin servidor)
    const R = require(path.join(APP, 'routes', 'claude-review.js'));
    check('Color: el azul de AGROLAND se aclara como en la app; un naranja claro se queda', R.readableOnDark('#0822e2') === '#6b7aee' && R.readableOnDark('#F28C1A') === '#F28C1A', R.readableOnDark('#0822e2'));
    check('Abierta: «6.440 m²» sin alternativas → faltan «6.440» y «6440»', JSON.stringify(R.missingNumberVariants({ answer: '6.440 m²' }).sort()) === JSON.stringify(['6.440', '6440']), R.missingNumberVariants({ answer: '6.440 m²' }));
    check('Abierta: con «6440 / 6.440» en alts no falta nada; «Neem» no es cifra', !R.missingNumberVariants({ answer: '6.440 m²', alts: '6440 / 6.440' }).length && !R.missingNumberVariants({ answer: 'Neem' }).length);
    check('Abierta: decimales con coma valen igual que con punto', !R.missingNumberVariants({ answer: '41,6 kg', alts: '41,6' }).length, R.missingNumberVariants({ answer: '41,6 kg', alts: '41,6' }));
    const st = R.styleIssues('Botánicamente hablando, ¿Qué es un tomate?');
    check('Estilo: mayúscula tras «, ¿»', st.length === 1 && /mayúscula/.test(st[0]), st);
    check('Estilo: interrogación sin pareja, «:» final, dobles espacios, minúscula inicial', /pareja/.test(R.styleIssues('¿Qué es esto')) && /acaba en/.test(R.styleIssues('Ordena de menor a mayor:')) && /dobles/.test(R.styleIssues('Hola  mundo.')) && /minúscula/.test(R.styleIssues('ordena esto.')));
    check('Estilo: un enunciado correcto no da avisos', !R.styleIssues('¿Cuál es el planeta más grande del sistema solar?').length && !R.styleIssues('El queso manchego se hace con leche de…').length);

    fs.rmSync(DATA, { recursive: true, force: true });
    await startServer();
    await api('/auth/login', { method: 'POST', body: { password: PW } });
    KEY = (await api('/claude/keys', { method: 'POST', body: { name: 'Pruebas revisar' } })).data.key;
    const vertical = await upload(400, 600, 'ternero vertical.png');
    const wide = await upload(1920, 1080, 'tractor panoramico.png');

    const list = (await (await fetch(B + '/mcp/' + KEY, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) })).json()).result.tools;
    const tool = list.find(t => t.name === 'revisar_juego');
    check('revisar_juego está en la lista, de solo lectura', tool && tool.annotations.readOnlyHint === true && tool.inputSchema.required[0] === 'game_id', tool);
    check('Juego que no existe → error legible', (await call('revisar_juego', { game_id: 'g_nada' })).error);

    // ── Juego con fallos a propósito
    const bad = await call('crear_juego', {
        name: 'Juego con fallos',
        theme: { secondaryColor: '#0822e2', types: { multirespuesta: { logo: wide } } },
        rounds: [
            { name: 'Preguntas 1', type: 'multirespuesta', config: { time: 30 }, questions: [
                mc('1. ¿Cuál es la capital de Francia?', ['París', 'Roma', 'Berlín', 'Madrid'], 0),
                mc('2. Botánicamente hablando, ¿Qué es un tomate?', ['Una baya', 'Una raíz', 'Una legumbre', 'Un tubérculo'], 0),
                mc('3. Comunidad con más leche de España', ['Galicia', 'Galicia', 'Asturias', 'León'], 0),
                mc('4. ¿Qué marca preferimos en la tienda?', ['Ninguna en concreto: la que mejor se adapte al cultivo y al bolsillo', 'La azul', 'La roja', 'La verde'], 0),
            ] },
            { name: 'PREGUNTAS 1', type: 'multirespuesta', config: { time: 20 }, questions: [
                mc('¿Cuál es la capital de Francia?', ['París', 'Lyon', 'Niza', 'Lille'], 0),
                mc('¿En qué ciudad está la Torre Eiffel?', ['París', 'Londres', 'Viena', 'Praga'], 0),
                mc('¿Cuál de estos alimentos crece bajo tierra en el huerto?', ['Zanahoria', 'Pepino', 'Tomate', 'Calabacín'], 0),
                mc('¿Cuál de estos alimentos crece bajo tierra en la huerta?', ['Zanahoria', 'Melón', 'Sandía', 'Judía'], 0),
                mc('¿El aceite de oliva se saca de la oliva o de otra cosa?', ['De la oliva', 'De la pipa', 'Del maíz', 'De la soja'], 0),
            ] },
            { name: 'Ordenar', type: 'boom', questions: [
                { content: { statement: '1. Ordena de menor a mayor:', items: ['Uno', 'Dos', 'Dos'] } },
                { content: { statement: 'Ordena estas dos cosas.', items: ['Antes', 'Después'] } },
            ] },
            { name: 'Lo sabe', type: 'abierta', questions: [{ content: { statement: 'Contesta.', subs: [
                { text: '¿Cuántos metros cuadrados tiene una fanega?', answer: '6.440 m²' },
                { text: '¿Quién escribió el Quijote?', answer: 'Miguel de Cervantes Saavedra' },
            ] } }] },
            { name: 'Adivina', type: 'imagen', questions: [
                { content: { image: vertical, answer: '' } },
                { content: { image: vertical, answer: 'Ternero' } },
            ] },
            { name: 'Patata caliente', type: 'imagen_fija' },
        ],
    });
    check('Se crea el juego con fallos', bad.json && bad.json.ok, bad.text);
    const rv = (await call('revisar_juego', { game_id: bad.json.game_id })).json;
    const has = (nivel, re, donde) => rv.revisar.some(x => x.nivel === nivel && re.test(x.que) && (!donde || donde.test(x.donde)));
    check('Resultado: resumen, estructura, revisar y a_ojo', rv && rv.resumen && rv.estructura && Array.isArray(rv.revisar) && Array.isArray(rv.a_ojo) && rv.resumen.importante === rv.revisar.filter(x => x.nivel === 'importante').length, rv);
    check('Ordenado: primero lo importante, luego avisos y estilo', rv.revisar.map(x => ({ importante: 0, aviso: 1, estilo: 2 })[x.nivel]).every((v, i, a) => !i || a[i - 1] <= v));
    check('Pregunta repetida (aunque una lleve «1.»), con ids para corregirla', rv.revisar.some(x => x.nivel === 'importante' && /repetida/.test(x.que) && /Francia/.test(x.que) && x.question_id && x.round_id), rv.revisar.filter(x => /repetida/.test(x.que)));
    check('Muy parecidas («huerto» / «huerta»)', has('aviso', /muy parecida/), rv.revisar.filter(x => /parecida/.test(x.que)));
    check('Opciones repetidas', has('importante', /opciones repetidas/));
    check('Numeración: un aviso por ronda con los ids', rv.revisar.filter(x => /empiezan? por un número/.test(x.que)).length === 2 && rv.revisar.some(x => /todas las preguntas empiezan/.test(x.que) && x.question_ids && x.question_ids.length === 4), rv.revisar.filter(x => /número/.test(x.que)));
    check('Mayúscula tras «, ¿» y «:» final', has('estilo', /mayúscula/) && has('estilo', /acaba en «:»/));
    check('Enunciado que no es pregunta', has('estilo', /no es una pregunta/, /pregunta 3/));
    check('Opción larga y correcta que destaca por larga', has('aviso', /opciones largas/) && has('aviso', /mucho más larga/));
    check('La correcta escrita en el enunciado', has('aviso', /aparece escrita en el enunciado/));
    check('Correcta siempre en la misma posición (ronda y juego)', has('aviso', /siempre la A/) && has('aviso', /la A en 9 de 9/), rv.revisar.filter(x => /la A/.test(x.que)));
    check('Misma respuesta correcta 3 veces («París»)', has('aviso', /«París» es la respuesta correcta en 3/));
    check('Boom: elementos repetidos y pocos elementos', has('importante', /elementos repetidos/) && has('aviso', /solo 2 elementos/));
    check('Abierta: faltan «6.440»/«6440» y alternativas de nombre largo', has('aviso', /«6\.440» o «6440»|«6440» o «6\.440»/) && has('estilo', /sin alternativas/));
    check('Foto vertical (con el consejo de encuadrar a 16:9) y pequeña', has('aviso', /foto vertical \(400×600\).*16:9/) && has('aviso', /foto pequeña/));
    check('Imagen sin respuesta y misma foto en dos preguntas', has('aviso', /sin respuesta/) && has('importante', /misma foto/));
    check('Rondas: mismo nombre, distinto número de preguntas y distinto tiempo', has('aviso', /mismo nombre/) && has('aviso', /no tienen las mismas preguntas: «Preguntas 1» 4, «PREGUNTAS 1» 5/) && has('aviso', /distinto «time»/), rv.revisar.filter(x => x.donde === 'Escaleta'));
    check('Ronda vacía, con el consejo de la imagen fija sin pulsador', has('aviso', /no tiene preguntas.*imagen_fija/) && rv.estructura.warnings.some(w => /no tiene preguntas/.test(w)));
    check('Tema: sin logo, logo de prueba que falta y secundario oscuro', has('aviso', /no tiene logo/) && has('aviso', /no para .*boom/) && has('estilo', /#0822e2.*#6b7aee/));
    const ojoFotos = rv.a_ojo.find(a => a.items && a.items[0] && a.items[0].imagen);
    const ojoBoom = rv.a_ojo.find(a => a.items && a.items[0] && a.items[0].orden_correcto);
    check('a_ojo: las fotos con su respuesta y los Boom con su orden correcto', ojoFotos && ojoFotos.items.length === 2 && ojoFotos.items[1].respuesta === 'Ternero' && ojoBoom && ojoBoom.items[0].orden_correcto.join() === 'Uno,Dos,Dos', rv.a_ojo);
    check('revisar_juego no cambia nada (no va al registro)', !(await api('/claude/status')).data.log.some(l => l.tool === 'revisar_juego'));

    // ── Juego limpio: no tiene que salir nada
    const good = await call('crear_juego', {
        name: 'Juego limpio',
        theme: { logo: wide, primaryColor: '#F28C1A', secondaryColor: '#9CC72A', types: { multirespuesta: { logo: wide }, boom: { logo: wide }, abierta: { logo: wide }, imagen: { logo: wide } } },
        rounds: [
            { name: '50x15 · Ronda 1', type: 'multirespuesta', questions: [
                mc('¿Cuál es el planeta más grande del sistema solar?', ['Marte', 'Júpiter', 'Saturno', 'Neptuno'], 1),
                mc('¿Qué cereal se usa para la cerveza?', ['Centeno', 'Trigo', 'Cebada', 'Avena'], 2),
                mc('¿Cuál de estos animales NO es rumiante?', ['Cabra', 'Oveja', 'Ciervo', 'Caballo'], 3),
            ] },
            { name: '50x15 · Ronda 2', type: 'multirespuesta', questions: [
                mc('¿Qué uva es típica de Rioja?', ['Tempranillo', 'Albariño', 'Monastrell', 'Verdejo'], 0),
                mc('El queso manchego con DOP se elabora con leche de…', ['Cabra', 'Vaca', 'Oveja manchega', 'Búfala'], 2),
                mc('¿De qué planta se obtiene el tequila?', ['Aloe vera', 'Agave azul', 'Cactus', 'Maguey verde'], 1),
            ] },
            { name: 'Boom', type: 'boom', questions: [{ content: { statement: 'Ordena el ciclo de un insecto con metamorfosis completa', items: ['Huevo', 'Larva', 'Pupa', 'Adulto'] } }] },
            { name: 'Lo sabe, no lo sabe', type: 'abierta', questions: [{ content: { statement: 'Contesta a las siguientes preguntas.', subs: [
                { text: '¿Cuántos metros cuadrados tiene una fanega castellana?', answer: '6.440 m²', alts: '6440 / 6.440 / 6440 m2' },
                { text: '¿Qué carencia da clorosis en las hojas jóvenes: hierro o magnesio?', answer: 'Hierro', alts: 'Fe' },
            ] } }] },
            { name: 'Adivina la imagen', type: 'imagen', questions: [{ content: { image: wide, answer: 'Tractor' } }] },
        ],
    });
    const rg = (await call('revisar_juego', { game_id: good.json.game_id })).json;
    check('Juego limpio: ni importantes, ni avisos, ni estilo', rg && rg.resumen.importante === 0 && rg.resumen.aviso === 0 && rg.resumen.estilo === 0 && rg.resumen.ready_to_publish === true, rg && rg.revisar);
    check('…pero sí la lista de lo que hay que mirar a ojo', rg.a_ojo.some(a => a.items && a.items[0].imagen === wide) && rg.a_ojo.some(a => /dificultad/.test(a.que)));

    // ── La guía cuenta lo aprendido
    const g = (await call('guia')).text;
    check('Guía: revisar_juego en el flujo, sin sintonías = no poner nada, fotos a 16:9, pruebas fuera de la app, variantes de cifras', /revisar_juego/.test(g) && /Sin sintonías ni música: no pongas nada/.test(g) && /pásalas a 16:9/.test(g) && /fuera de la app/.test(g) && /6440 \/ 6\.440/.test(g));
    const init = await (await fetch(B + '/mcp/' + KEY, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 9, method: 'initialize', params: {} }) })).json();
    check('Las instrucciones al conectar piden revisar con revisar_juego', /revisar_juego/.test(init.result.instructions));

    server.kill(); await new Promise(r => server.once('exit', r));
    const ok = results.filter(Boolean).length;
    console.log(`\n${ok}/${results.length} comprobaciones OK`);
    process.exit(ok === results.length ? 0 : 1);
})().catch(e => { console.error(e); try { server.kill(); } catch {} process.exit(1); });
