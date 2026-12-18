// Ejecutar desde la carpeta del proyecto:  node tools/tests/test-cancion.js
// Arranca su propio servidor con una base de datos temporal (no toca tus datos).
// «Adivina la canción» simplificada: el primero que pulsa para la música (en el coordinador) y los
// demás se ponen 2º, 3º (rebote si falla); un fallo sin nadie detrás cierra el pulsador y ▶ lo reabre, canción y respuesta cambiadas en directo solo para la
// partida (la sala ve la nueva al resolver), nada del audio llega a iPads ni sala, formato nuevo
// (chaos sí/no, sin preset) en backoffice/Excel/Claude, y audios borrados fuera de la playlist y de
// la precarga del coordinador (los «mp3 que no existen» de Solventum).
const { spawn } = require('child_process');
const path = require('path');
const fs = require('fs');
const { io } = require('socket.io-client');

const REPO = path.resolve(__dirname, '..', '..');
const PORT = 3290;
const B = `http://127.0.0.1:${PORT}`;
const DATA = path.join(require('os').tmpdir(), 'gameshow-testdata-cancion');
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
async function uploadAudio(name) {
    const fd = new FormData();
    fd.append('file', new Blob([Buffer.alloc(2048, 7)], { type: 'audio/mpeg' }), name);
    return (await (await fetch(B + '/api/upload/audio', { method: 'POST', body: fd, headers: { cookie } })).json()).url;
}
const connected = (s) => new Promise(r => s.connected ? r() : s.once('connect', r));

(async () => {
    fs.rmSync(DATA, { recursive: true, force: true });
    await startServer();
    await api('/auth/login', { method: 'POST', body: { password: PW } });

    const aOrig = await uploadAudio('despacito-distorsionada.mp3');
    const aOtra = await uploadAudio('la-bamba.mp3');
    const aBorrar = await uploadAudio('para-borrar.mp3');

    const g = (await api('/games', { method: 'POST', body: { name: 'Canciones', status: 'published' } })).data;
    const r = (await api(`/games/${g.id}/rounds`, { method: 'POST', body: { name: 'Melodías', type: 'cancion', config: { points: 100, penalty: 10 } } })).data;
    const q1 = (await api(`/rounds/${r.id}/questions`, { method: 'POST', body: { content: { statement: '¿Qué canción es?', answer: 'Despacito', audio: aOrig } } })).data;
    await api(`/rounds/${r.id}/questions`, { method: 'POST', body: { content: { answer: 'Otra', audio: aOtra, chaos: true, initial_chaos: 40 } } });
    await api(`/games/${g.id}/session`, { method: 'POST', body: {} });

    // ── Precarga del coordinador: el audio de la pregunta sí; la playlist por defecto con un borrado, no
    await api('/audio/default-playlist', { method: 'PUT', body: { playlist: [aBorrar, '/uploads/audio/ya-no-existe.mp3'] } });
    const del = await api('/media/audio/' + encodeURIComponent(aBorrar.split('/').pop()) + '?force=1', { method: 'DELETE' });
    const pl = (await api('/audio/default-playlist')).data.playlist;
    check('Borrar un audio de la biblioteca lo quita también de la playlist por defecto', del.status === 200 && !pl.includes(aBorrar), { del: del.status, pl });
    const man = (await api(`/games/${g.id}/assets?role=director`)).data;
    check('Precarga del coordinador: lleva las canciones del juego', man.files.some(f => f.url === aOrig) && man.files.some(f => f.url === aOtra), man.files.map(f => f.url));
    check('Precarga del coordinador: ya no avisa de mp3 de la playlist que no existen', man.missing.length === 0, man.missing);

    const d = io(B, { query: { gameId: g.id }, transports: ['websocket'], extraHeaders: { cookie } });
    d.on('game:director_sync', s => { d.state = s; }); d.on('connect', () => d.emit('director:join'));
    await connected(d); await wait(400);
    const cmd = (ev, data = {}) => d.emit(ev, { ...data, at: d.state.director.currentQuestionIdx, round: d.state.director.currentRoundId });
    const pass = (await api(`/games/${g.id}/join`, { method: 'POST', body: { code: '' } })).data.pass;
    const P = [];
    for (let i = 0; i < 3; i++) {
        const p = io(B, { query: { gameId: g.id, deviceId: 'c' + i, pass }, transports: ['websocket'], forceNew: true });
        p.sync = null; p.on('game:player_sync', s => { p.sync = s; });
        await connected(p); p.emit('player:register_team', { name: 'Equipo ' + i, deviceId: 'c' + i }); P.push(p);
    }
    const scr = io(B, { query: { gameId: g.id }, transports: ['websocket'], forceNew: true });
    scr.sync = null; scr.on('game:player_sync', v => { scr.sync = v; });
    scr.on('connect', () => scr.emit('screen:join', { embed: false }));
    await connected(scr);
    await wait(600);
    const T = d.state.equipos.map(e => e.id);

    d.emit('director:launch_round', { roundId: r.id }); await wait(200);
    d.emit('director:launch_question', { idx: 0 }); await wait(300);
    const pc = P[0].sync && P[0].sync.question && P[0].sync.question.content;
    const sc = scr.sync && scr.sync.question && scr.sync.question.content;
    check('Los iPads no reciben el audio (el nombre del mp3 delataría la respuesta) ni la respuesta', pc && !('audio' in pc) && !('answer' in pc) && !('chaos' in pc), pc);
    check('La sala tampoco recibe el audio', sc && !('audio' in sc) && !('answer' in sc), sc);
    check('El coordinador sí tiene la canción de la pregunta', d.state.director.questions[0].content.audio === aOrig);

    // ── ▶ abre el pulsador; el primero que pulsa para la música pero el pulsador sigue abierto:
    //    los demás se ponen 2º, 3º… y si falla responde el siguiente (rebote)
    d.emit('director:open_buzzer'); await wait(200);
    P[1].emit('pulsar_boton'); await wait(60); P[0].emit('pulsar_boton'); await wait(300);
    check('Pulsa el primero y el pulsador sigue abierto: el otro entra 2º', d.state.pulsadorActivo === true && d.state.colaPulsador.length === 2 && d.state.colaPulsador[0].id === T[1] && d.state.colaPulsador[1].id === T[0], { activo: d.state.pulsadorActivo, cola: d.state.colaPulsador.map(x => x.id) });
    check('Los iPads ven el pulsador abierto', P[2].sync && P[2].sync.pulsadorActivo === true);
    cmd('director:mark_wrong', { teamId: T[1] }); await wait(300);
    check('Fallo con alguien detrás: resta la penalización, el 2º pasa a responder y el pulsador sigue abierto', d.state.director.scores[T[1]] === -10 && d.state.director.phase === 'question' && d.state.pulsadorActivo === true && d.state.colaPulsador.length === 1 && d.state.colaPulsador[0].id === T[0], { s: d.state.director.scores[T[1]], ph: d.state.director.phase, activo: d.state.pulsadorActivo, cola: d.state.colaPulsador.map(x => x.id) });
    P[1].emit('pulsar_boton'); await wait(250);
    check('Quien falló no puede volver a pulsar', d.state.colaPulsador.length === 1);
    cmd('director:mark_wrong', { teamId: T[0] }); await wait(300);
    check('Fallo sin nadie detrás: se cierra el pulsador (la música está parada)', !d.state.pulsadorActivo && d.state.colaPulsador.length === 0 && d.state.director.phase === 'question', { activo: d.state.pulsadorActivo });
    P[2].emit('pulsar_boton'); await wait(250);
    check('Con el pulsador cerrado tras el fallo nadie entra hasta el ▶', d.state.colaPulsador.length === 0);
    d.emit('director:open_buzzer'); await wait(200);
    P[1].emit('pulsar_boton'); await wait(150);
    check('▶ reabre el pulsador; quien falló no puede volver a pulsar', d.state.pulsadorActivo === true && d.state.colaPulsador.length === 0);
    P[2].emit('pulsar_boton'); await wait(300);
    check('Otro equipo pulsa y el pulsador sigue abierto', d.state.colaPulsador.length === 1 && d.state.colaPulsador[0].id === T[2] && d.state.pulsadorActivo === true);

    // ── Cambio en directo: canción y respuesta (solo para la partida)
    cmd('director:cancion_set', { qid: q1.id, audio: aOtra, answer: 'La Bamba' }); await wait(300);
    const live = d.state.director.cancionLive && d.state.director.cancionLive[q1.id];
    check('Cambio en directo: el coordinador lo tiene (canción y respuesta)', live && live.audio === aOtra && live.answer === 'La Bamba', live);
    check('Cambio en directo: la pregunta guardada no cambia', (await api(`/games/${g.id}`)).data.rounds[0].questions[0].content.answer === 'Despacito');
    check('Cambio en directo: la respuesta no llega a iPads ni sala antes de resolver', !('answer' in P[0].sync.question.content) && !('answer' in scr.sync.question.content));
    cmd('director:cancion_set', { qid: 'otra-pregunta', answer: 'Mal' }); await wait(200);
    cmd('director:cancion_set', { qid: q1.id, audio: '/etc/passwd' }); await wait(200);
    check('Cambio de otra pregunta o con una ruta que no es de audio: no se aplica', d.state.director.cancionLive[q1.id].answer === 'La Bamba' && !d.state.director.cancionLive[q1.id].audio, d.state.director.cancionLive[q1.id]);
    cmd('director:cancion_set', { qid: q1.id, audio: aOtra }); await wait(200);

    cmd('director:mark_correct', { teamId: T[2] }); await wait(400);
    check('Acierto: puntos enteros y la pregunta queda resuelta', d.state.director.scores[T[2]] === 100 && d.state.director.phase === 'answer_revealed', { s: d.state.director.scores[T[2]], ph: d.state.director.phase });
    check('Al resolver, la sala ve la respuesta cambiada en directo', scr.sync.question.content.answer === 'La Bamba', scr.sync.question.content);
    check('Al resolver, los iPads también (y sin audio)', P[0].sync.question.content.answer === 'La Bamba' && !('audio' in P[0].sync.question.content));

    cmd('director:cancion_set', { qid: q1.id, answer: null }); await wait(300);
    check('«Original»: vuelve la respuesta de la pregunta', scr.sync.question.content.answer === 'Despacito' && d.state.director.cancionLive[q1.id].audio === aOtra && !d.state.director.cancionLive[q1.id].answer, d.state.director.cancionLive[q1.id]);
    cmd('director:cancion_set', { qid: q1.id, answer: 'La Bamba' }); await wait(200);

    // ── Siguiente: sin pulsar nadie, «Resolver»
    cmd('director:next_question'); await wait(300);
    check('Siguiente canción', d.state.director.currentQuestionIdx === 1 && d.state.director.phase === 'question');
    cmd('director:reveal_answer'); await wait(300);
    check('«Resolver» sin que nadie acierte: respuesta revelada sin puntos', d.state.director.phase === 'answer_revealed' && scr.sync.question.content.answer === 'Otra');

    // ── Persistencia del cambio en directo y «Borrar todo»
    await wait(2600);
    const sess = (await api(`/games/${g.id}/session`)).data;
    const snap = sess && sess.state ? JSON.parse(sess.state) : null;
    check('El cambio en directo se guarda con la partida (reinicio del servidor)', !!snap && (snap.cancionLive && snap.cancionLive[q1.id] && snap.cancionLive[q1.id].answer === 'La Bamba'), snap && snap.cancionLive);
    d.emit('director:reset_scores'); await wait(300);

    // ── Siguiente paso (Stream Deck / presentador): no abre el pulsador sin música
    const NS = require(path.join(REPO, 'public/shared/next-step.js'));
    const fake = { director: { phase: 'question', currentRound: { type: 'cancion' }, questions: [{ content: {} }], currentQuestionIdx: 0 }, pulsadorActivo: false, colaPulsador: [] };
    const ns = NS.nextStep(fake, []);
    check('Siguiente paso en canción: «▶ Play en el reproductor» (no abre el pulsador sin música)', ns.none && /Play/.test(ns.label), ns);
    fake.pulsadorActivo = true;
    check('Siguiente paso con el pulsador abierto: «Mostrar respuesta»', NS.nextStep(fake, []).ev === 'director:reveal_answer');

    // ── Formato: Excel (columna «caos») y Claude (sin preset)
    const QV = require(path.join(REPO, 'public/shared/question-validation.js'));
    check('Validación: basta la respuesta', QV.isComplete('cancion', { answer: 'x' }) !== false);
    const xlsx = require('xlsx');
    const tpl = await fetch(B + `/api/games/${g.id}/export-excel`, { headers: { cookie } });
    if (tpl.ok) {
        const wb = xlsx.read(Buffer.from(await tpl.arrayBuffer()), { type: 'buffer' });
        const sh = wb.Sheets['Cancion'];
        const rows = sh ? xlsx.utils.sheet_to_json(sh, { header: 1 }) : [];
        const hdr = rows.find(x => Array.isArray(x) && x.includes('caos_inicial')) || [];
        const r2 = rows.find(x => x && x[2] === 'Otra') || [];
        check('Excel: columna «caos» (sí/no) en lugar de «preset»', hdr.includes('caos') && !hdr.includes('preset') && r2[hdr.indexOf('caos')] === 'si' && r2[hdr.indexOf('caos_inicial')] === 40, { hdr, r2 });
    } else check('Excel: exportar el juego', false, tpl.status);

    [d, scr, ...P].forEach(s => s.close());
    server.kill();
    const failed = results.filter(x => !x).length;
    console.log(`\n${results.length - failed}/${results.length} pruebas superadas`);
    process.exit(failed ? 1 : 0);
})().catch(e => { console.error('ERROR', e); if (server) server.kill(); process.exit(1); });
