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
    check('fixText: numeración, «, ¿Qué», «:» final, «?» que falta, minúscula, espacios', R.fixText('1. Botánicamente  hablando, ¿Qué es un tomate?') === 'Botánicamente hablando, ¿qué es un tomate?' && R.fixText('2) ordena de menor a mayor:') === 'Ordena de menor a mayor' && R.fixText('¿Cuántos kilos tiene un quintal') === '¿Cuántos kilos tiene un quintal?' && R.fixText('¿qué es esto?') === '¿Qué es esto?', [R.fixText('1. Botánicamente  hablando, ¿Qué es un tomate?'), R.fixText('2) ordena de menor a mayor:'), R.fixText('¿Cuántos kilos tiene un quintal'), R.fixText('¿qué es esto?')]);
    check('fixText: no toca siglas ni lo que está bien («, ¿ATV o quad?», «El queso… de…»)', R.fixText('Dime, ¿ATV o quad?') === 'Dime, ¿ATV o quad?' && R.fixText('El queso manchego se hace con leche de…') === 'El queso manchego se hace con leche de…' && R.fixText('Año 1955: ¿qué pasó?') === 'Año 1955: ¿qué pasó?');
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
    const square = await upload(400, 400, 'bolo cuadrado.png');
    const tiny = await upload(200, 150, 'foto diminuta.png');
    const famosos = (a, b, c) => ({ content: { statement: 'Empareja cada famoso con su curiosidad', pairs: [{ left: { text: a }, right: { text: 'Colecciona sellos' } }, { left: { text: b }, right: { text: 'Tiene un gato' } }, { left: { text: c }, right: { text: 'Toca el piano' } }] } });

    const list = (await (await fetch(B + '/mcp/' + KEY, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) })).json()).result.tools;
    const tool = list.find(t => t.name === 'revisar_juego');
    check('revisar_juego está en la lista, con «arreglar» opcional', tool && tool.annotations.readOnlyHint === false && tool.inputSchema.required.join() === 'game_id' && tool.inputSchema.properties.arreglar.type === 'boolean', tool);
    check('Juego que no existe → error legible', (await call('revisar_juego', { game_id: 'g_nada' })).error);

    // ── Juego con fallos a propósito
    const bad = await call('crear_juego', {
        name: 'Juego con fallos',
        theme: { secondaryColor: '#0822e2', types: { multirespuesta: { logo: wide }, imagen_fija: { logo: wide } } },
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
                { content: { statement: 'ordena estas dos cosas.', items: ['Antes', 'Después'] } },
            ] },
            { name: 'Lo sabe', type: 'abierta', questions: [{ content: { statement: 'Contesta.', subs: [
                { text: '¿Cuántos metros cuadrados tiene una fanega', answer: '6.440 m²' },
                { text: '¿Quién escribió el Quijote?', answer: 'Miguel de Cervantes Saavedra' },
                { text: 'Qué cereal se maltea para la cerveza?', answer: 'Cebada' },
            ] } }] },
            { name: 'Adivina', type: 'imagen', questions: [
                { content: { image: vertical, answer: '' } },
                { content: { image: vertical, answer: 'Ternero' } },
            ] },
            { name: 'Patata caliente', type: 'imagen_fija' },
            { name: 'Identity 1', type: 'identidad', questions: [famosos('Ana', 'Luis', 'Marta')] },
            { name: 'Identity 2', type: 'identidad', questions: [famosos('Ana', 'Luis', 'Marta')] },
            { name: 'Precio', type: 'precio', questions: [{ content: { statement: '¿Cuánto cuesta esto?', correct_value: 10, image: tiny } }] },
        ],
    });
    check('Se crea el juego con fallos', bad.json && bad.json.ok, bad.text);
    const BID = bad.json.game_id;
    const stmt = async (ri, qi) => (await call('ver_juego', { game_id: BID })).json.rounds[ri].questions[qi].content;

    // Solo mirar (arreglar: false): dice qué arreglaría y no toca nada
    const dry = (await call('revisar_juego', { game_id: BID, arreglar: false })).json;
    check('arreglar: false → «se_arreglaria» con antes → después y sin «arreglado»', dry && !dry.arreglado && dry.se_arreglaria && dry.se_arreglaria.some(f => f.cambios.some(c => c.antes === '1. ¿Cuál es la capital de Francia?' && c.despues === '¿Cuál es la capital de Francia?')) && dry.resumen.arreglado === 0 && dry.resumen.se_arreglaria === dry.se_arreglaria.length, dry && dry.resumen);
    check('…y el juego sigue igual y no va al registro', (await stmt(0, 0)).statement === '1. ¿Cuál es la capital de Francia?' && !(await api('/claude/status')).data.log.some(l => l.tool === 'revisar_juego'));
    check('…pero las propuestas ya miran el texto arreglado (no repite la numeración)', !JSON.stringify(dry.proponer).includes('número'), dry.proponer.filter(x => /número/.test(x.que)));

    // Juego en directo: no se arregla, se explica
    const { io } = require('socket.io-client');
    const dir = io(B, { query: { gameId: BID }, transports: ['websocket'], forceNew: true, extraHeaders: { cookie } });
    dir.on('connect', () => dir.emit('director:join')); await wait(700);
    const liveR = (await call('revisar_juego', { game_id: BID })).json;
    check('En directo: no arregla, lo dice y enseña qué arreglaría', liveR && !liveR.arreglado && /en directo/.test(liveR.no_arreglado || '') && liveR.se_arreglaria.length > 0, liveR && liveR.no_arreglado);
    dir.close(); await wait(1500);

    // Arreglar (por defecto)
    const rv = (await call('revisar_juego', { game_id: BID })).json;
    check('Arregla lo obvio y lo cuenta (antes → después), con siguiente paso para Claude', rv && rv.arreglado && rv.arreglado.length >= 6 && rv.resumen.arreglado === rv.arreglado.length && /propuestas/.test(rv.siguiente), rv && (rv.no_arreglado || rv.resumen));
    const q = (await call('ver_juego', { game_id: BID })).json.rounds;
    check('Numeración fuera en todas («1. ¿Cuál…» → «¿Cuál…»)', q[0].questions.every(x => !/^\d/.test(x.content.statement)) && q[2].questions[0].content.statement === 'Ordena de menor a mayor', q[0].questions.map(x => x.content.statement));
    check('«, ¿Qué» → «, ¿qué»; minúscula inicial → mayúscula; «:» final fuera', q[0].questions[1].content.statement === 'Botánicamente hablando, ¿qué es un tomate?' && q[2].questions[1].content.statement === 'Ordena estas dos cosas.', [q[0].questions[1].content.statement, q[2].questions[1].content.statement]);
    check('«?» que faltaba al cerrar, añadido', q[3].questions[0].content.subs[0].text === '¿Cuántos metros cuadrados tiene una fanega?', q[3].questions[0].content.subs[0].text);
    check('Abierta: «6.440 m²» ahora acepta «6440» y «6.440»', /6\.440/.test(q[3].questions[0].content.subs[0].alts) && /(^|\/ )6440( \/|$)/.test(q[3].questions[0].content.subs[0].alts), q[3].questions[0].content.subs[0].alts);
    check('Lo arreglado queda en el registro', (await api('/claude/status')).data.log.some(l => l.tool === 'revisar_juego' && l.ok && /arregladas/.test(l.summary) && l.gameName === 'Juego con fallos'));
    const again = (await call('revisar_juego', { game_id: BID })).json;
    check('Pasarla otra vez no arregla nada más', again.resumen.arreglado === 0 && !again.arreglado && !again.se_arreglaria, again.resumen);

    const P = (re, nivel) => rv.proponer.find(x => re.test(x.que) && (!nivel || x.nivel === nivel));
    const W = (re, nivel) => rv.avisar.find(x => re.test(x.que) && (!nivel || x.nivel === nivel));
    check('Resultado: resumen, proponer, avisar, a_ojo y estructura', rv.resumen && Array.isArray(rv.proponer) && Array.isArray(rv.avisar) && Array.isArray(rv.a_ojo) && rv.estructura);
    check('Ordenado: primero lo importante', [rv.proponer, rv.avisar].every(l => l.map(x => ({ importante: 0, aviso: 1, estilo: 2 })[x.nivel]).every((v, i, a) => !i || a[i - 1] <= v)));
    const rep = P(/pregunta repetida/, 'importante');
    check('Proponer: pregunta repetida, con «borrar_pregunta» de la segunda', rep && /Francia/.test(rep.que) && rep.propuesta.herramienta === 'borrar_pregunta' && rep.propuesta.question_id === q[1].questions[0].id, rep);
    check('Proponer: muy parecidas («huerto» / «huerta»)', P(/muy parecida/));
    check('Proponer: Identity repetida (mismo enunciado y mismas parejas), con el enunciado legible', rv.proponer.some(x => /pregunta repetida \(«Empareja cada famoso con su curiosidad»\), ya está en Ronda 7/.test(x.que)), rv.proponer.filter(x => /repetida/.test(x.que)).map(x => x.que));
    check('Proponer: en Precio justo solo la foto diminuta (no su forma ni «pequeña»)', P(/foto diminuta \(200×150\)/) && !rv.proponer.some(x => /«Precio»/.test(x.donde) && /casi cuadrada|vertical|foto pequeña/.test(x.que)), rv.proponer.filter(x => /Precio/.test(x.donde)).map(x => x.que));
    check('Proponer: opción larga y correcta que destaca, para que Claude la acorte', P(/opciones largas.*versión más corta/) && P(/mucho más larga/));
    check('Proponer: correcta escrita en el enunciado, frase para completar sin «…», falta «¿»', P(/aparece escrita en el enunciado/) && P(/frase para completar sin «…»/) && P(/falta el «¿» de apertura/), rv.proponer.filter(x => /¿|pregunta \(/.test(x.que)).map(x => x.que));
    const pos = rv.proponer.find(x => /siempre la A/.test(x.que) && x.round_id === q[0].id);
    check('Proponer: correcta siempre en la A → nuevo orden calculado (la correcta sigue siendo la misma opción)', pos && pos.propuesta.herramienta === 'editar_pregunta' && pos.propuesta.cambios.length >= 2 && pos.propuesta.cambios.every(c => { const orig = q[0].questions.find(x => x.id === c.question_id).content; return c.content.options[c.content.correct[0]] === orig.options[orig.correct[0]] && c.content.options.length === orig.options.length; }), pos);
    check('Proponer: correcta en la A en casi todo el juego (sin repetir las de la ronda)', P(/la A en 9 de 9/));
    check('Proponer: «París» correcta 3 veces', P(/«París» es la respuesta correcta en 3/));
    const foto = P(/2 fotos verticales o casi cuadradas \(400×600\)/);
    check('Proponer: fotos verticales de una ronda → UNA propuesta (carteles y portadas se quedan; fotos a 16:9) lista para «editar_imagen»; y foto pequeña', foto && /carteles de película/.test(foto.que) && foto.propuesta.herramienta === 'editar_imagen' && foto.propuesta.fotos.length === 2 && foto.propuesta.fotos.every(x => x.url === vertical && x.operaciones[0].proporcion === '16:9') && !P(/^foto vertical/) && P(/foto pequeña/), foto);
    const tim = P(/distinto «time»/);
    check('Proponer: rondas con distinto número de preguntas, mismo nombre, y tiempo distinto → pregunta (no hay mayoría)', P(/no tienen las mismas preguntas/) && P(/mismo nombre/) && tim && !tim.propuesta && /pregunta al usuario/.test(tim.que), tim);
    const empty = P(/no tiene preguntas/);
    check('Proponer: ronda vacía de imagen fija → pasarla a «Otras pruebas» con el logo de la prueba en la ronda', empty && /«otras»/.test(empty.que) && empty.propuesta.herramienta === 'editar_ronda' && empty.propuesta.type === 'otras' && empty.propuesta.config.logo === wide, empty);
    const col = P(/secondaryColor #0822e2/);
    check('Proponer: color oscuro → el aclarado como propuesta', col && col.propuesta.theme.secondaryColor === '#6b7aee', col);
    check('Proponer: logo de prueba que falta y respuesta larga sin alternativas', P(/no para .*boom/) && P(/sin otras válidas/));
    check('Avisar: opciones repetidas, Boom repetido y corto, misma foto, imagen sin respuesta, juego sin logo', W(/opciones repetidas/, 'importante') && W(/elementos repetidos/, 'importante') && W(/solo 2 elementos/) && W(/misma foto/, 'importante') && W(/sin respuesta/) && W(/no tiene logo/), rv.avisar.map(x => x.que));
    const ojoFotos = rv.a_ojo.find(a => a.items && a.items[0] && a.items[0].imagen);
    const ojoBoom = rv.a_ojo.find(a => a.items && a.items[0] && a.items[0].orden_correcto);
    check('a_ojo: las fotos con su respuesta y los Boom con su orden correcto', ojoFotos && ojoFotos.items.length === 2 && ojoFotos.items[1].respuesta === 'Ternero' && ojoBoom && ojoBoom.items[0].orden_correcto.join() === 'Uno,Dos,Dos', rv.a_ojo);

    // Las propuestas calculadas se pueden aplicar tal cual
    for (const c of pos.propuesta.cambios) await call('editar_pregunta', { question_id: c.question_id, content: c.content });
    await call(empty.propuesta.herramienta, { round_id: empty.propuesta.round_id, type: empty.propuesta.type, config: empty.propuesta.config });
    await call('editar_juego', { game_id: BID, theme: col.propuesta.theme });
    const after = (await call('revisar_juego', { game_id: BID })).json;
    check('Aplicadas las propuestas (orden, ronda vacía, color) → esos avisos desaparecen', !after.proponer.some(x => x.round_id === q[0].id && /siempre la/.test(x.que)) && !after.proponer.some(x => /no tiene preguntas/.test(x.que)) && !after.proponer.some(x => /secondaryColor/.test(x.que)) && !after.estructura.warnings.some(w => /no tiene preguntas/.test(w)), after.proponer.map(x => x.que));
    // ── Juego limpio: no tiene que salir nada
    const good = await call('crear_juego', {
        name: 'Juego limpio',
        theme: { logo: wide, primaryColor: '#F28C1A', secondaryColor: '#9CC72A', types: { multirespuesta: { logo: wide }, boom: { logo: wide }, abierta: { logo: wide }, imagen: { logo: wide }, identidad: { logo: wide }, precio: { logo: wide }, imagen_fija: { logo: wide } } },
        rounds: [
            { name: '50x15 · Ronda 1', type: 'multirespuesta', questions: [
                mc('¿Cuál es el planeta más grande del sistema solar?', ['Marte', 'Júpiter', 'Saturno', 'Neptuno'], 1),
                mc('Baile español: paso_____', ['Simple', 'A paso', 'Doble', 'Lento'], 2),
                mc('¿Cuál de estos animales NO es rumiante?', ['Cabra', 'Oveja', 'Ciervo', 'Caballo'], 3),
            ] },
            { name: '50x15 · Ronda 2', type: 'multirespuesta', questions: [
                mc('Completa el refrán: «Cría ___ y échate a dormir»', ['Fama', 'Cuervos', 'Hijos', 'Odio'], 0),
                mc('El queso manchego con DOP se elabora con leche de…', ['Cabra', 'Vaca', 'Oveja manchega', 'Búfala'], 2),
                mc('¿De qué planta se obtiene el tequila?', ['Aloe vera', 'Agave azul', 'Cactus', 'Maguey verde'], 1),
            ] },
            { name: 'Boom', type: 'boom', questions: [{ content: { statement: 'Ordena el ciclo de un insecto con metamorfosis completa', items: ['Huevo', 'Larva', 'Pupa', 'Adulto'] } },
                { content: { statement: 'Ordena de menor a mayor', items: ['Uno', 'Dos', 'Tres'] } }, { content: { statement: 'Ordena de menor a mayor', items: ['Gato', 'Perro', 'Caballo'] } }] },
            { name: 'Identity — Ronda 1', type: 'identidad', questions: [famosos('Ana', 'Luis', 'Marta')] },
            { name: 'Identity — Ronda 2', type: 'identidad', questions: [famosos('Pedro', 'Rosa', 'Juan')] },
            { name: 'Precio Justo', type: 'precio', questions: [{ content: { statement: '¿Cuánto cuesta este bolo?', correct_value: 33, image: square } }] },
            { name: 'Password', type: 'imagen_fija', questions: [{ content: { image: wide, statement: '¡Password!', buzzer_enabled: false } }] },
            { name: 'Scattergories — Ronda 1', type: 'imagen_fija', questions: [{ content: { image: wide, statement: 'Letra M', buzzer_enabled: false } }, { content: { image: wide, statement: 'Letra A', buzzer_enabled: false } }] },
            { name: 'Scattergories — Ronda 2', type: 'imagen_fija', questions: [{ content: { image: wide, statement: 'Letra C', buzzer_enabled: false } }, { content: { image: wide, statement: 'Letra L', buzzer_enabled: false } }] },
            { name: 'Lo sabe, no lo sabe', type: 'abierta', questions: [{ content: { statement: 'Contesta a las siguientes preguntas.', subs: [
                { text: '¿Cuántos metros cuadrados tiene una fanega castellana?', answer: '6.440 m²', alts: '6440 / 6.440 / 6440 m2' },
                { text: '¿Qué carencia da clorosis en las hojas jóvenes: hierro o magnesio?', answer: 'Hierro', alts: 'Fe' },
                { text: 'En la tabla periódica, ¿Ca corresponde a calcio o a carbono?', answer: 'Calcio' },
                { text: 'Entre estas dos capitales, ¿París o Roma está más al norte?', answer: 'París', alts: 'Paris' },
                { text: '¿Quién es el máximo goleador de la selección española de fútbol?', answer: 'David Villa (59)', alts: 'David Villa / Villa' },
            ] } }] },
            { name: 'Adivina la imagen', type: 'imagen', questions: [{ content: { image: wide, answer: 'Tractor' } }] },
        ],
    });
    const rg = (await call('revisar_juego', { game_id: good.json.game_id })).json;
    check('Juego limpio (Identity con el mismo enunciado, Boom «Ordena de menor a mayor» dos veces, foto cuadrada en Precio, «Completa el refrán…», «paso_____», «, ¿Ca…», «, ¿París…», «David Villa (59)», Password y Scattergories con distinto número de preguntas): nada que arreglar, proponer ni avisar', rg && rg.resumen.arreglado === 0 && rg.resumen.se_arreglaria === 0 && rg.resumen.proponer === 0 && rg.resumen.avisar === 0 && rg.resumen.ready_to_publish === true, rg && [rg.proponer, rg.avisar, rg.arreglado]);
    check('…pero sí la lista de lo que hay que mirar a ojo', rg.a_ojo.some(a => a.items && a.items[0].imagen === wide) && rg.a_ojo.some(a => /dificultad/.test(a.que)));

    // ── La guía cuenta lo aprendido
    const g = (await call('guia')).text;
    check('Guía: revisar_juego en el flujo, sin sintonías = no poner nada, fotos a 16:9, pruebas fuera de la app, variantes de cifras', /revisar_juego/.test(g) && /Sin sintonías ni música: no pongas nada/.test(g) && /pásalas a 16:9/.test(g) && /fuera de la app/.test(g) && /6440 \/ 6\.440/.test(g));
    check('Guía: informe para validar (sí / no / corrección) y respetar el texto del original', /Informe para validar \(sí \/ no \/ corrección\)/.test(g) && /Respeta el texto original/.test(g) && /no reescribas para «pulirlo»/.test(g) && /carteles de película/.test(g) && /Copia solo las pruebas que te piden/.test(g) && /no los cambies: proponlos en el informe/.test(g) && /pruebas personalizadas del cliente/.test(g));
    const init = await (await fetch(B + '/mcp/' + KEY, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 9, method: 'initialize', params: {} }) })).json();
    check('Las instrucciones al conectar piden revisar con revisar_juego', /revisar_juego/.test(init.result.instructions));

    server.kill(); await new Promise(r => server.once('exit', r));
    const ok = results.filter(Boolean).length;
    console.log(`\n${ok}/${results.length} comprobaciones OK`);
    process.exit(ok === results.length ? 0 : 1);
})().catch(e => { console.error(e); try { server.kill(); } catch {} process.exit(1); });
