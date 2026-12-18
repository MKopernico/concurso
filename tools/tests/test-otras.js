// Ejecutar desde la carpeta del proyecto:  node tools/tests/test-otras.js
// Arranca su propio servidor con una base de datos temporal (no toca tus datos).
// Otras pruebas (tipo «otras», pruebas de sala sin iPads): ronda sin preguntas (solo el logo) que
// se termina desde la presentación, preguntas con instrucciones y/o foto, respuesta (texto y foto)
// que no llega a iPads ni pantalla hasta «Mostrar respuesta», sin tiempo, pulsador con rebote (el
// acierto cuenta como ganador: no suma dos veces y se quita desmarcándolo), puntos al
// que gana («¿Quién gana?»: suma o quita del tirón, ganadores en la sala, no repite al volver),
// «siguiente paso», validación, sin aviso de ronda vacía, Excel con puntos y «Revelar» bloqueado
// hasta abrir la pregunta (Multirespuesta, Precio).
const { spawn } = require('child_process');
const path = require('path');
const fs = require('fs');
const { io } = require('socket.io-client');

const REPO = path.resolve(__dirname, '..', '..');
const PORT = 3281;
const B = `http://127.0.0.1:${PORT}`;
const DATA = path.join(require('os').tmpdir(), 'gameshow-testdata-otras');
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

(async () => {
    const QV = require(path.join(REPO, 'public/shared/question-validation.js'));
    const NS = require(path.join(REPO, 'public/shared/next-step.js'));
    check('Validación: vale con solo instrucciones, solo foto o solo respuesta; vacía no', QV.isComplete('otras', { statement: 'Haced una fila' }).complete && QV.isComplete('otras', { image: '/uploads/images/a.png' }).complete
        && QV.isComplete('otras', { answer: 'Sí' }).complete && QV.isComplete('otras', { answer_image: '/uploads/images/b.png' }).complete && !QV.isComplete('otras', {}).complete, QV.isComplete('otras', {}));

    fs.rmSync(DATA, { recursive: true, force: true });
    await startServer();
    await api('/auth/login', { method: 'POST', body: { password: PW } });
    const g = (await api('/games', { method: 'POST', body: { name: 'Sala', status: 'published', access_code: '1234' } })).data;
    const logo = '/shared/ejemplo-paisaje.svg';
    const rEmpty = (await api(`/games/${g.id}/rounds`, { method: 'POST', body: { name: 'Patata caliente', type: 'otras', config: { logo, points: 400 } } })).data;
    const rQ = (await api(`/games/${g.id}/rounds`, { method: 'POST', body: { name: 'Adivina el refrán', type: 'otras', config: { logo } } })).data;
    await api(`/rounds/${rQ.id}/questions`, { method: 'POST', body: { content: { statement: 'Representad el refrán sin hablar', image: logo, answer: 'A quien madruga, Dios le ayuda', answer_image: '/shared/placeholder-precio.svg' }, config: { points: 250 } } });
    await api(`/rounds/${rQ.id}/questions`, { method: 'POST', body: { content: { statement: 'Última: cantad el himno del equipo' } } });
    // Con pulsador (rebote, penalización y el acierto como ganador)
    const rBz = (await api(`/games/${g.id}/rounds`, { method: 'POST', body: { name: 'Refranes con pulsador', type: 'otras', config: { logo, points: 300, penalty: 50 } } })).data;
    await api(`/rounds/${rBz.id}/questions`, { method: 'POST', body: { content: { statement: 'Refrán 1', answer: 'Cuando el grajo vuela bajo, hace un frío del carajo' } } });
    // Para «Revelar» bloqueado hasta abrir la pregunta
    const rMr = (await api(`/games/${g.id}/rounds`, { method: 'POST', body: { name: 'Test', type: 'multirespuesta', config: { time: 20 } } })).data;
    await api(`/rounds/${rMr.id}/questions`, { method: 'POST', body: { content: { statement: '¿2+2?', options: ['3', '4'], correct: 1 } } });
    const rPr = (await api(`/games/${g.id}/rounds`, { method: 'POST', body: { name: 'Precio', type: 'precio', config: { time: 20 } } })).data;
    await api(`/rounds/${rPr.id}/questions`, { method: 'POST', body: { content: { statement: '¿Cuánto?', correct_value: 10 } } });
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
    for (let i = 0; i < 2; i++) {
        const p = io(B, { query: { gameId: g.id, deviceId: 'sala' + i, pass }, transports: ['websocket'], forceNew: true });
        p.on('game:player_sync', s => { p.sync = s; });
        await connected(p); p.emit('player:register_team', { name: 'Equipo ' + i, deviceId: 'sala' + i }); P.push(p);
    }
    await wait(700);
    const T = d.state.equipos.map(e => e.id);
    const ds = () => d.state.director;

    // ── Ronda sin preguntas ──
    d.emit('director:launch_round', { roundId: rEmpty.id }); await wait(300);
    check('Ronda sin preguntas: se lanza y se ve su logo', ds().phase === 'round_intro' && ds().questions.length === 0 && scr.sync.roundTheme && scr.sync.roundTheme.logo === logo && P[0].sync.roundTheme.logo === logo, { phase: ds().phase, rt: scr.sync.roundTheme });
    const ns0 = NS.nextStep(d.state);
    check('Siguiente paso (presentador y Stream Deck): «Terminar ronda»', ns0.ev === 'director:finish_round', ns0);
    d.emit('director:add_points', { teamId: T[1], points: 200 }); await wait(200);
    check('Puntos a mano', ds().scores[T[1]] === 200);
    const k0 = ds().otras && ds().otras.key;
    check('Sin preguntas: «¿Quién gana?» en la intro con los puntos de la ronda', k0 === 'r:' + rEmpty.id && ds().otras.points === 400, ds().otras);
    d.emit('director:otras_award', { teamId: T[1], key: 'otra-prueba' }); await wait(200);
    check('Marcar con la prueba equivocada (toque a destiempo) no hace nada', ds().scores[T[1]] === 200);
    d.emit('director:otras_award', { teamId: T[1], key: k0 }); await wait(200);
    check('Marcar ganador suma los puntos de la ronda del tirón', ds().scores[T[1]] === 600 && ds().otras.winners[T[1]] === 400, { s: ds().scores, o: ds().otras });
    d.emit('director:toggle_team_results'); await wait(250);
    const lq0 = scr.sync.lastQuestionScores || {};
    check('«Mostrar ganadores»: la sala lo recibe aun sin preguntas, solo con el que gana', scr.sync.showTeamResults && scr.sync.phase === 'round_intro' && lq0[T[1]] && lq0[T[1]].correct && lq0[T[1]].points === 400 && !lq0[T[0]], lq0);
    d.emit('director:toggle_team_results'); await wait(150);
    d.emit('director:finish_round'); await wait(300);
    check('Se termina la ronda sin preguntas', ds().phase === 'round_end' && (ds().completedRounds || []).includes(rEmpty.id), { phase: ds().phase, played: ds().completedRounds });

    // ── Ronda con preguntas ──
    d.emit('director:launch_round', { roundId: rQ.id }); await wait(200);
    d.emit('director:launch_question', { idx: 0 }); await wait(350);
    const pc = P[0].sync.question.content, sc = scr.sync.question.content;
    check('Las instrucciones y la foto llegan a la pantalla', sc.statement === 'Representad el refrán sin hablar' && sc.image === logo);
    check('La respuesta (texto y foto) no llega ni a los iPads ni a la pantalla', !pc.answer && !pc.answer_image && !sc.answer && !sc.answer_image, { pc, sc });
    check('El coordinador sí la ve', ds().questions[0].content.answer === 'A quien madruga, Dios le ayuda' && ds().questions[0].content.answer_image);
    check('Sin tiempo', !ds().timer.running && !(ds().timer.total > 0), ds().timer);
    P[0].emit('pulsar_boton'); await wait(250);
    check('El pulsador empieza cerrado: pulsar no hace nada', d.state.colaPulsador.length === 0 && !d.state.pulsadorActivo);
    const ns1 = NS.nextStep(d.state);
    check('Siguiente paso con respuesta: «Abrir pulsador»', ns1.ev === 'director:open_buzzer', ns1);
    const sBefore = JSON.stringify(ds().scores);
    cmd('director:reveal_answer'); await wait(350);
    const rc = scr.sync.question.content;
    check('«Mostrar respuesta»: llega a la pantalla y a los iPads con su foto', ds().phase === 'answer_revealed' && rc.answer === 'A quien madruga, Dios le ayuda' && rc.answer_image === '/shared/placeholder-precio.svg' && P[1].sync.question.content.answer_image === rc.answer_image, rc);
    check('Mostrar la respuesta no da puntos', JSON.stringify(ds().scores) === sBefore);
    const k1 = ds().otras.key;
    check('Revelada: «¿Quién gana?» con los puntos de la pregunta', ds().otras.points === 250 && !Object.keys(ds().otras.winners).length, ds().otras);
    d.emit('director:otras_award', { teamId: T[0], key: k1 }); await wait(250);
    check('Ganador: +250 al momento y sale en los resultados', ds().scores[T[0]] === 250 && ds().lastQuestionScores[T[0]].correct && ds().lastQuestionScores[T[0]].points === 250 && ds().lastQuestionScores[T[1]].noAnswer, { s: ds().scores, l: ds().lastQuestionScores });
    check('El iPad del ganador lo sabe; el otro no', P[0].sync.lastQuestionScores[T[0]].correct && !(P[1].sync.lastQuestionScores || {})[T[1]]);
    d.emit('director:otras_award', { teamId: T[1], key: k1 }); await wait(200);
    d.emit('director:otras_award', { teamId: T[1], key: k1 }); await wait(200);
    check('Tocar otra vez quita exactamente lo sumado', ds().scores[T[1]] === 600 && !(T[1] in ds().otras.winners), { s: ds().scores, o: ds().otras });
    cmd('director:next_question'); await wait(350);
    check('Pregunta solo con instrucciones', ds().currentQuestionIdx === 1 && scr.sync.question.content.statement === 'Última: cantad el himno del equipo');
    const ns2 = NS.nextStep(d.state);
    check('Siguiente paso sin respuesta, en la última: «Terminar ronda»', ns2.ev === 'director:finish_round', ns2);
    d.emit('director:otras_award', { teamId: T[1], key: ds().otras.key }); await wait(200);
    check('Pregunta sin respuesta: se marca el ganador igual (puntos de la ronda, 500 por defecto)', ds().scores[T[1]] === 1100 && ds().phase === 'question', ds().scores);
    cmd('director:prev_question'); await wait(300);
    check('Volver a la pregunta: sigue marcado su ganador y no suma otra vez', ds().phase === 'answer_revealed' && ds().otras.winners[T[0]] === 250 && ds().scores[T[0]] === 250, { ph: ds().phase, o: ds().otras, s: ds().scores });
    cmd('director:next_question'); await wait(300);
    d.emit('director:add_points', { teamId: T[0], points: 150 }); await wait(200);
    d.emit('director:finish_round'); await wait(300);
    check('Puntos a mano y fin de ronda', ds().scores[T[0]] === 400 && ds().phase === 'round_end');
    d.emit('director:launch_round', { roundId: rEmpty.id }); await wait(300);
    check('Relanzar la prueba sin preguntas: recuerda al ganador y no suma otra vez', ds().otras.winners[T[1]] === 400 && ds().scores[T[1]] === 1100, { o: ds().otras, s: ds().scores });

    // ── Pulsador en Otras pruebas: 1º, 2º y rebote; el acierto es ganar la prueba ──
    d.emit('director:launch_round', { roundId: rBz.id }); await wait(200);
    d.emit('director:launch_question', { idx: 0 }); await wait(350);
    const s0 = { ...ds().scores };
    d.emit('director:open_buzzer'); await wait(250);
    check('Abrir pulsador: llega a iPads y sala', d.state.pulsadorActivo && P[0].sync.pulsadorActivo && scr.sync.pulsadorActivo);
    P[0].emit('pulsar_boton'); await wait(80); P[1].emit('pulsar_boton'); await wait(300);
    check('Pulsan los dos: 1º y 2º, y el pulsador sigue abierto', d.state.colaPulsador.map(x => x.id).join() === [T[0], T[1]].join() && d.state.pulsadorActivo, d.state.colaPulsador.map(x => x.id));
    const ns3 = NS.nextStep(d.state);
    check('Siguiente paso con alguien en cola: espera ✓ / ✗', ns3.none, ns3);
    cmd('director:mark_wrong', { teamId: T[0] }); await wait(300);
    check('Fallo: penalización y rebote al 2º', ds().scores[T[0]] === s0[T[0]] - 50 && d.state.colaPulsador.length === 1 && d.state.colaPulsador[0].id === T[1] && ds().phase === 'question', { s: ds().scores, c: d.state.colaPulsador });
    P[0].emit('pulsar_boton'); await wait(250);
    check('Quien falló no vuelve a pulsar', d.state.colaPulsador.length === 1);
    cmd('director:mark_correct', { teamId: T[1] }); await wait(350);
    const lqB = ds().lastQuestionScores;
    check('Acierto: suma los puntos, queda como ganador de la prueba y se muestra la respuesta', ds().scores[T[1]] === s0[T[1]] + 300 && ds().otras.winners[T[1]] === 300 && ds().phase === 'answer_revealed' && scr.sync.question.content.answer, { s: ds().scores, o: ds().otras, ph: ds().phase });
    check('Resultados: el que acertó gana y el que falló sale con su penalización', lqB[T[1]].correct && lqB[T[1]].points === 300 && !lqB[T[0]].correct && lqB[T[0]].points === -50, lqB);
    check('Pulsador cerrado tras el acierto', !d.state.pulsadorActivo && !d.state.colaPulsador.length);
    d.emit('director:otras_award', { teamId: T[1], key: ds().otras.key }); await wait(250);
    check('Desmarcar al ganador en «¿Quién gana?» quita justo esos puntos y deja de constar como acierto', ds().scores[T[1]] === s0[T[1]] && !ds().buzzerWinner && !(ds().lastQuestionScores[T[1]] || {}).correct && ds().lastQuestionScores[T[0]].points === -50, { s: ds().scores, w: ds().buzzerWinner, l: ds().lastQuestionScores });
    d.emit('director:otras_award', { teamId: T[1], key: ds().otras.key }); await wait(250);
    check('…y volver a marcarlo los devuelve', ds().scores[T[1]] === s0[T[1]] + 300);
    d.emit('director:finish_round'); await wait(300);

    // ── «Revelar» no hace nada antes de abrir la pregunta ──
    d.emit('director:launch_round', { roundId: rMr.id }); await wait(200);
    d.emit('director:launch_question', { idx: 0 }); await wait(300);
    cmd('director:reveal_answer'); await wait(250);
    check('Multirespuesta: «Revelar» antes de «Abrir opciones» no revela', ds().phase === 'question' && !ds().optionsRevealed, ds().phase);
    d.emit('director:reveal_options'); await wait(5600);
    cmd('director:reveal_answer'); await wait(300);
    check('…y abiertas, sí', ds().phase === 'answer_revealed', ds().phase);
    d.emit('director:launch_round', { roundId: rPr.id }); await wait(200);
    d.emit('director:launch_question', { idx: 0 }); await wait(300);
    cmd('director:reveal_answer'); await wait(250);
    check('Precio justo: «Revelar» antes de «Iniciar tiempo» no revela', ds().phase === 'question', ds().phase);
    d.emit('director:start_timer'); await wait(300);
    cmd('director:reveal_answer'); await wait(300);
    check('…y con el tiempo en marcha (▶ del reloj), sí', ds().phase === 'answer_revealed', ds().phase);

    // ── Revisión de Claude: la ronda sin preguntas no es un aviso ──
    const tree = (await api(`/games/${g.id}`)).data;
    const review = require(path.join(REPO, 'routes/claude-review.js'));
    {
        const rv = review.reviewGame(tree);
        const msgs = JSON.stringify(rv);
        check('Revisar: la prueba de sala sin preguntas no sale como «no tiene preguntas»', !/Patata caliente[^"]*no tiene preguntas/.test(msgs));
    }

    // ── Excel ──
    [d, scr, ...P].forEach(s => s.close());
    const XLSX = require(path.join(REPO, 'node_modules/xlsx'));
    const ex = XLSX.read(Buffer.from(await (await fetch(B + `/api/games/${g.id}/export-excel`, { headers: { cookie } })).arrayBuffer()));
    const rows = XLSX.utils.sheet_to_json(ex.Sheets['Otras pruebas'], { header: 1 }).slice(3).filter(r => r[0] !== 'Refranes con pulsador');
    check('Exportar: una fila por pregunta con instrucciones, foto, respuesta, foto de la respuesta y puntos propios', rows.length === 2 && rows[0][0] === 'Adivina el refrán' && rows[0][1] === 'Representad el refrán sin hablar' && rows[0][2] === logo && rows[0][3] === 'A quien madruga, Dios le ayuda' && rows[0][4] === '/shared/placeholder-precio.svg' && rows[0][5] === 250 && !rows[1][5], rows);
    const gx = (await api('/games', { method: 'POST', body: { name: 'Import' } })).data;
    const fx = new FormData(); fx.append('file', new Blob([XLSX.write(ex, { type: 'buffer', bookType: 'xlsx' })]), 'o.xlsx');
    const imp = await (await fetch(B + `/api/games/${gx.id}/import-excel`, { method: 'POST', body: fx, headers: { cookie } })).json();
    const tx = (await api(`/games/${gx.id}`)).data;
    const rx = (n) => tx.rounds.find(r => r.name === n);
    check('Importar lo exportado: la ronda sin preguntas (con su logo) y la de dos preguntas', !imp.errors.length && rx('Patata caliente') && rx('Patata caliente').type === 'otras' && rx('Patata caliente').questions.length === 0 && rx('Patata caliente').config.logo === logo
        && rx('Adivina el refrán').questions.length === 2 && rx('Adivina el refrán').questions[0].content.answer_image === '/shared/placeholder-precio.svg' && !rx('Adivina el refrán').questions[1].content.answer
        && rx('Adivina el refrán').questions[0].config.points === 250 && rx('Patata caliente').config.points === 400, { imp, rounds: tx.rounds.map(r => [r.name, r.type, r.questions.length, r.config]) });

    server.kill();
    const failed = results.filter(x => !x).length;
    console.log(`\n${results.length - failed}/${results.length} pruebas superadas`);
    process.exit(failed ? 1 : 0);
})().catch(e => { console.error('ERROR', e); if (server) server.kill(); process.exit(1); });
