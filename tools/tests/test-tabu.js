// Ejecutar desde la carpeta del proyecto:  node tools/tests/test-tabu.js
// Arranca su propio servidor con una base de datos temporal (no toca tus datos).
// Tabú (mismo motor que Pictionary, sin pizarra): turnos, la palabra y las prohibidas solo a quien
// explica, quien explica no pulsa, acierto = puntos para el que acierta y para el que explica,
// «¡Tabú!» = el que explica pierde lo que habría ganado (por defecto, la mitad de la ronda),
// con iPad de la organización «¡Tabú!» anula la palabra, volver a la pregunta, reconexión y Excel.
const { spawn } = require('child_process');
const path = require('path');
const fs = require('fs');
const { io } = require('socket.io-client');

const REPO = path.resolve(__dirname, '..', '..');
const PORT = 3280;
const B = `http://127.0.0.1:${PORT}`;
const DATA = path.join(require('os').tmpdir(), 'gameshow-testdata-tabu');
const PW = 'pruebas-' + require('crypto').randomBytes(6).toString('hex');
const wait = (ms) => new Promise(r => setTimeout(r, ms));
let server = null, cookie = '';
const results = [];
function check(name, ok, info) { results.push(!!ok); console.log((ok ? 'OK   ' : 'FALLO') + ' ' + name + (info !== undefined && !ok ? '  → ' + JSON.stringify(info) : '')); }

async function startServer() {
    server = spawn(process.execPath, ['server.js'], { cwd: process.env.GAMESHOW_TEST_APP || REPO, env: { ...process.env, PORT: String(PORT), GAMESHOW_DATA_DIR: DATA, ADMIN_PASSWORD: PW }, stdio: ['ignore', 'pipe', 'pipe'] });
    server.stderr.on('data', d => { const s = String(d); if (!/ExperimentalWarning/.test(s)) process.stdout.write('[srv-err] ' + s); });
    for (let i = 0; i < 50; i++) { try { if ((await fetch(B + '/ping')).ok) return; } catch {} await wait(200); }
    throw new Error('el servidor no arrancó');
}
async function api(p, opts = {}) {
    const res = await fetch(B + '/api' + p, { method: opts.method || 'GET', headers: { 'Content-Type': 'application/json', cookie }, body: opts.body ? JSON.stringify(opts.body) : undefined });
    const sc = res.headers.get('set-cookie'); if (sc) cookie = sc.split(';')[0];
    const txt = await res.text(); try { return { status: res.status, data: JSON.parse(txt) }; } catch { return { status: res.status, data: txt }; }
}
const connected = (s) => new Promise(r => s.connected ? r() : s.once('connect', r));
const once = (s, ev, ms = 1500) => new Promise(r => { const t = setTimeout(() => r(null), ms); s.once(ev, d => { clearTimeout(t); r(d === undefined ? true : d); }); });

(async () => {
    fs.rmSync(DATA, { recursive: true, force: true });
    await startServer();
    await api('/auth/login', { method: 'POST', body: { password: PW } });
    const g = (await api('/games', { method: 'POST', body: { name: 'Tabú', status: 'published', access_code: '1234' } })).data;
    const mk = async (name, config, qs) => { const r = (await api(`/games/${g.id}/rounds`, { method: 'POST', body: { name, type: 'tabu', config } })).data; for (const q of qs) await api(`/rounds/${r.id}/questions`, { method: 'POST', body: q }); return r; };
    // Ronda 1: puntos del que explica sin poner → la mitad de la ronda (100 → 50)
    const rEq = await mk('Equipos', { time: 30, points: 100, picMode: 'equipos', picTurns: 'auto' }, [
        { content: { word: 'Nieve', taboo: ['Blanco', 'Frío', 'Invierno', 'Copo', 'Esquí'], category: 'Naturaleza' } },
        { content: { word: 'Guitarra', taboo: ['Música', 'Cuerdas', 'Tocar'] } },
        { content: { word: 'Pizza', taboo: ['Italia', 'Queso'] } },
    ]);
    const rFix = await mk('Fijos', { time: 30, points: 100, picMode: 'equipos', picTurns: 'manual', picDrawerPoints: 30 }, [{ content: { word: 'Avión', taboo: ['Volar'] } }]);
    const rOrg = await mk('Organización', { time: 30, points: 100, picMode: 'ipad' }, [{ content: { word: 'Reloj', taboo: ['Hora', 'Tiempo'] } }, { content: { word: 'Sol', taboo: ['Calor'] } }]);
    await api(`/games/${g.id}/session`, { method: 'POST', body: {} });

    const d = io(B, { query: { gameId: g.id }, transports: ['websocket'], extraHeaders: { cookie } });
    d.on('game:director_sync', s => { d.state = s; }); d.on('connect', () => d.emit('director:join'));
    await connected(d); await wait(400);
    const cmd = (ev, data = {}) => d.emit(ev, { ...data, at: d.state.director.currentQuestionIdx, round: d.state.director.currentRoundId });
    const pass = (await api(`/games/${g.id}/join`, { method: 'POST', body: { code: '1234' } })).data.pass;
    const scr = io(B, { query: { gameId: g.id }, transports: ['websocket'], forceNew: true });
    scr.on('game:player_sync', s => { scr.sync = s; });
    await connected(scr); scr.emit('screen:join'); await wait(200);
    const P = [];
    for (let i = 0; i < 3; i++) {
        const p = io(B, { query: { gameId: g.id, deviceId: 'tabu' + i, pass }, transports: ['websocket'], forceNew: true });
        p.sync = null; p.on('game:player_sync', s => { p.sync = s; });
        p.words = []; p.on('pic:word', w => p.words.push(w));
        await connected(p); p.emit('player:register_team', { name: 'Equipo ' + i, deviceId: 'tabu' + i }); P.push(p);
    }
    await wait(700);
    const T = d.state.equipos.map(e => e.id);
    const byTeam = (id) => P[T.indexOf(id)];
    const ds = () => d.state.director;

    // ── Pregunta 1: acierto ──
    d.emit('director:launch_round', { roundId: rEq.id }); await wait(200);
    d.emit('director:launch_question', { idx: 0 }); await wait(350);
    const t0 = ds().pictionary;
    check('Turno automático: propone un equipo, aún sin la palabra', t0 && t0.step === 'setup' && T.includes(t0.drawer), t0);
    const c0 = P[0].sync.question.content;
    check('Ni la palabra ni las prohibidas llegan a los iPads ni a la pantalla (sí la categoría)', !c0.word && !c0.taboo && !scr.sync.question.content.word && !scr.sync.question.content.taboo && scr.sync.question.content.category === 'Naturaleza', c0);
    check('El coordinador sí las ve', ds().questions[0].content.word === 'Nieve' && ds().questions[0].content.taboo.length === 5);
    const ex0 = t0.drawer, ep0 = byTeam(ex0), others0 = P.filter(p => p !== ep0);
    cmd('director:pic_tabu'); await wait(200);
    check('«¡Tabú!» antes de empezar no hace nada', ds().phase === 'question' && !ds().pictionary.tabu);
    cmd('director:pic_start'); await wait(400);
    check('«Empezar a explicar»: pulsador abierto y tiempo en marcha', ds().pictionary.step === 'drawing' && d.state.pulsadorActivo && ds().timer.running && ds().timer.total === 30);
    const w0 = ep0.words[0];
    check('La palabra y las prohibidas llegan solo al equipo que explica', ep0.words.length === 1 && w0.word === 'Nieve' && w0.tabu === true && JSON.stringify(w0.taboo) === JSON.stringify(['Blanco', 'Frío', 'Invierno', 'Copo', 'Esquí']) && others0.every(p => p.words.length === 0), w0);
    ep0.emit('pic:stroke', { k: ep0.sync.questionKey, s: 1, n: true, c: 0, w: 0, p: [10, 10] }); await wait(150);
    scr.emit('pic:get'); const full = await once(scr, 'pic:full');
    check('En Tabú no hay pizarra: no se puede dibujar', !full || !full.strokes || full.strokes.length === 0, full);
    ep0.words = [];
    ep0.emit('player:reconnect', { deviceId: 'tabu' + T.indexOf(ex0) }); await wait(300);
    check('Si el que explica se reconecta, vuelve a recibir la palabra y las prohibidas', ep0.words.length === 1 && ep0.words[0].taboo.length === 5);
    ep0.emit('pulsar_boton'); await wait(200);
    check('El equipo que explica no puede pulsar', d.state.colaPulsador.length === 0);
    await wait(900);
    const win = others0[0], winId = T[P.indexOf(win)];
    win.emit('pulsar_boton'); await wait(300);
    check('Al pulsar se para el tiempo', d.state.colaPulsador.length === 1 && !ds().timer.running && ds().pictionary.pausedByBuzz === true);
    const rem = d.state.colaPulsador[0].rem;
    cmd('director:mark_correct', { teamId: winId }); await wait(400);
    check('Acierto: puntos para el que acierta', ds().scores[winId] > 0, ds().scores);
    check('…y para el que explica (sin poner, la mitad de la ronda: 50)', ds().scores[ex0] === 50 && ds().pictionary.drawerPts === 50, ds().scores);
    check('Se revela: la palabra y las prohibidas llegan a todos', P[0].sync.phase === 'answer_revealed' && P[0].sync.question.content.word === 'Nieve' && P[0].sync.question.content.taboo.length === 5);
    cmd('director:pic_tabu'); await wait(200);
    check('«¡Tabú!» después de acertar no hace nada', ds().scores[ex0] === 50 && !ds().pictionary.tabu);
    const lq0 = ds().lastQuestionScores;
    check('Resultados: el que explicó aparece con sus puntos', lq0[ex0] && lq0[ex0].drawer && lq0[ex0].points === 50 && lq0[ex0].answer === 'Explicó' && lq0[winId].correct, lq0);
    void rem;

    // ── Pregunta 2: ¡Tabú! ──
    cmd('director:next_question'); await wait(350);
    const ex1 = ds().pictionary.drawer, ep1 = byTeam(ex1);
    check('Pregunta 2: explica otro equipo', ex1 && ex1 !== ex0);
    cmd('director:pic_start'); await wait(300);
    const before1 = { ...ds().scores };
    const buzzer1 = P.find(p => p !== ep1);
    buzzer1.emit('pulsar_boton'); await wait(250);
    cmd('director:pic_tabu'); await wait(400);
    const p1 = ds().pictionary;
    check('«¡Tabú!»: se para la palabra y se revela', ds().phase === 'answer_revealed' && p1.tabu === true && !ds().timer.running && !d.state.pulsadorActivo && d.state.colaPulsador.length === 0, { phase: ds().phase, p1 });
    check('…y el que explica pierde lo que habría ganado (50)', (ds().scores[ex1] || 0) === (before1[ex1] || 0) - 50 && p1.drawerPts === -50, { antes: before1, ahora: ds().scores });
    check('…sin puntos para nadie más', T.filter(t => t !== ex1).every(t => (ds().scores[t] || 0) === (before1[t] || 0)));
    check('Todos ven el «¡Tabú!» y la palabra', P[0].sync.pictionary.tabu === true && scr.sync.pictionary.tabu === true && scr.sync.question.content.word === 'Guitarra');
    const lq1 = ds().lastQuestionScores;
    check('Resultados: «¡Tabú!» con los puntos perdidos', lq1[ex1] && lq1[ex1].answer === '¡Tabú!' && lq1[ex1].points === -50 && lq1[ex1].tabu, lq1);
    check('Registro: «¡Tabú!» con el equipo y los puntos', (ds().bonoLog || []).some(e => e.action === 'tabu' && e.pts === -50));
    cmd('director:pic_tabu'); await wait(200);
    check('Pulsar «¡Tabú!» dos veces no quita más', (ds().scores[ex1] || 0) === (before1[ex1] || 0) - 50);
    const sc1 = JSON.stringify(ds().scores);
    cmd('director:next_question'); await wait(300);
    cmd('director:prev_question'); await wait(350);
    check('Volver a la pregunta del «¡Tabú!»: revelada, con el «¡Tabú!» y sin repuntuar', ds().phase === 'answer_revealed' && ds().pictionary.tabu === true && ds().pictionary.drawer === ex1 && JSON.stringify(ds().scores) === sc1, ds().pictionary);

    // ── Puntos del que explica puestos a mano ──
    d.emit('director:launch_round', { roundId: rFix.id }); await wait(200);
    d.emit('director:launch_question', { idx: 0 }); await wait(300);
    check('Turnos «lo elige el coordinador»: no propone a nadie', ds().pictionary.drawer === null);
    cmd('director:pic_set_drawer', { teamId: T[2] }); await wait(150);
    cmd('director:pic_start'); await wait(300);
    const s2 = ds().scores[T[2]] || 0;
    cmd('director:pic_tabu'); await wait(300);
    check('Con puntos del que explica puestos (30), el «¡Tabú!» quita esos 30', (ds().scores[T[2]] || 0) === s2 - 30);

    // ── iPad de la organización ──
    const link = await new Promise(r => { d.once('director:pic_pad_link', r); d.emit('director:pic_pad_link'); });
    const pad = io(B, { query: { gameId: g.id, pass }, transports: ['websocket'], forceNew: true });
    pad.words = []; pad.on('pic:word', w => pad.words.push(w));
    await connected(pad); pad.emit('pad:join', { key: link.key });
    check('El iPad de la organización se enlaza con el QR', !!(await once(pad, 'pad:ok')));
    d.emit('director:launch_round', { roundId: rOrg.id }); await wait(200);
    d.emit('director:launch_question', { idx: 0 }); await wait(300);
    check('Modo organización: no explica ningún equipo', ds().pictionary.mode === 'ipad' && ds().pictionary.drawer === null);
    const pw = P.map(p => p.words.length);
    cmd('director:pic_start'); await wait(300);
    check('La palabra y las prohibidas llegan al iPad de la organización y a ningún equipo', pad.words.length === 1 && pad.words[0].word === 'Reloj' && pad.words[0].taboo.join() === 'Hora,Tiempo' && P.every((p, i) => p.words.length === pw[i]));
    P.forEach(p => p.emit('pulsar_boton')); await wait(300);
    check('Pulsan todos los equipos', d.state.colaPulsador.length === 3);
    const first = d.state.colaPulsador[0].id;
    const sb = { ...ds().scores };
    cmd('director:mark_correct', { teamId: first }); await wait(300);
    check('Acierto con la organización: solo suma quien acierta', ds().scores[first] > (sb[first] || 0) && T.filter(t => t !== first).every(t => (ds().scores[t] || 0) === (sb[t] || 0)));
    cmd('director:next_question'); await wait(300);
    cmd('director:pic_start'); await wait(300);
    const sa = JSON.stringify(ds().scores);
    P[0].emit('pulsar_boton'); await wait(200);
    cmd('director:pic_tabu'); await wait(300);
    check('«¡Tabú!» con la organización: anula la palabra, sin puntos para nadie', ds().phase === 'answer_revealed' && ds().pictionary.tabu === true && JSON.stringify(ds().scores) === sa && !ds().buzzerWinner);
    check('Registro: palabra anulada sin puntos', (ds().bonoLog || []).some(e => e.action === 'tabu' && !e.pts && !e.team));

    // ── Se guarda con la partida ──
    await wait(2300);
    [d, scr, pad, ...P].forEach(s => s.close());
    server.kill(); await wait(800);
    await startServer();
    const d2 = io(B, { query: { gameId: g.id }, transports: ['websocket'], extraHeaders: { cookie } });
    d2.on('game:director_sync', s => { d2.state = s; }); d2.on('connect', () => d2.emit('director:join'));
    await connected(d2); await wait(500);
    const cmd2 = (ev, data = {}) => d2.emit(ev, { ...data, at: d2.state.director.currentQuestionIdx, round: d2.state.director.currentRoundId });
    const scR = JSON.stringify(d2.state.director.scores);
    // Tras el reinicio la partida vuelve a la sala de espera con el marcador; se relanza la palabra anulada
    d2.emit('director:launch_round', { roundId: rOrg.id }); await wait(250);
    d2.emit('director:launch_question', { idx: 1 }); await wait(350);
    const pr = d2.state.director.pictionary;
    check('Tras reiniciar el servidor, volver a la palabra anulada: sigue con su «¡Tabú!» y sin repuntuar', d2.state.director.phase === 'answer_revealed' && pr && pr.tabu === true && JSON.stringify(d2.state.director.scores) === scR, { phase: d2.state.director.phase, idx: d2.state.director.currentQuestionIdx, round: d2.state.director.currentRoundId, pr: pr || null, s: [scR, d2.state.director.scores] });
    d2.close();

    // ── Excel ──
    const XLSX = require(path.join(REPO, 'node_modules/xlsx'));
    const ex = XLSX.read(Buffer.from(await (await fetch(B + `/api/games/${g.id}/export-excel`, { headers: { cookie } })).arrayBuffer()));
    const rows = XLSX.utils.sheet_to_json(ex.Sheets['Tabu'], { header: 1 }).slice(3);
    check('Exportar: una fila por palabra, con las prohibidas y las opciones de la ronda', rows.length === 6 && rows[0][1] === 'Nieve' && rows[0][2] === 'Blanco, Frío, Invierno, Copo, Esquí' && rows[0][3] === 'Naturaleza' && rows[0][4] === 'equipo' && rows[3][5] === 'coordinador' && rows[3][6] === 30 && rows[4][4] === 'organizacion', rows);
    const gx = (await api('/games', { method: 'POST', body: { name: 'Import' } })).data;
    const fx = new FormData(); fx.append('file', new Blob([XLSX.write(ex, { type: 'buffer', bookType: 'xlsx' })]), 't.xlsx');
    const imp = await (await fetch(B + `/api/games/${gx.id}/import-excel`, { method: 'POST', body: fx, headers: { cookie } })).json();
    const tx = (await api(`/games/${gx.id}`)).data;
    const rx = (n) => tx.rounds.find(r => r.name === n);
    check('Importar lo exportado: mismas rondas, palabras, prohibidas y opciones', !imp.errors.length && !imp.incomplete.length && rx('Equipos').type === 'tabu' && rx('Equipos').questions.length === 3
        && rx('Equipos').questions[0].content.taboo.join('|') === 'Blanco|Frío|Invierno|Copo|Esquí' && (rx('Equipos').config.picDrawerPoints === undefined || rx('Equipos').config.picDrawerPoints === null)
        && rx('Fijos').config.picDrawerPoints === 30 && rx('Fijos').config.picTurns === 'manual' && rx('Organización').config.picMode === 'ipad', { imp, cfg: tx.rounds.map(r => r.config) });
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([['t'], [], ['h'],
        ['R', 'Perro', 'ladrar; mascota / hueso', '', 'iPad de la organización'], ['R', '', 'nada']]), 'Tabu');
    const gy = (await api('/games', { method: 'POST', body: { name: 'Import2' } })).data;
    const fy = new FormData(); fy.append('file', new Blob([XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' })]), 'y.xlsx');
    const impY = await (await fetch(B + `/api/games/${gy.id}/import-excel`, { method: 'POST', body: fy, headers: { cookie } })).json();
    const ry = (await api(`/games/${gy.id}`)).data.rounds[0];
    check('Excel sin hoja Rondas: 60 s, organización, prohibidas separadas por ; o / y la palabra que falta, incompleta', ry.type === 'tabu' && ry.config.time === 60 && ry.config.picMode === 'ipad' && ry.questions[0].content.taboo.join('|') === 'ladrar|mascota|hueso' && impY.incomplete.length === 1, { cfg: ry.config, q: ry.questions.map(q => q.content), inc: impY.incomplete });

    server.kill();
    const failed = results.filter(x => !x).length;
    console.log(`\n${results.length - failed}/${results.length} pruebas superadas`);
    process.exit(failed ? 1 : 0);
})().catch(e => { console.error('ERROR', e); if (server) server.kill(); process.exit(1); });
