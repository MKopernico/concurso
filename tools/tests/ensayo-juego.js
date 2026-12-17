// Ensayo completo de UN juego, con el número real de equipos.
//
//   node tools/tests/ensayo-juego.js (--zip <juego.gameshow.zip> | --enlace <url de exportar_juego>) [--equipos 20] [--capturas]
//        [--rondas 1,5,9] [--rapido] [--salida <carpeta>]
//
// Importa el juego (el .zip que se exporta desde el backoffice) en un servidor PROPIO con una base de
// datos temporal (no toca producción ni tus datos), conecta un coordinador, una pantalla y N iPads
// simulados, recorre todas las rondas y todas las preguntas en orden y comprueba:
//   · que el marcador sube exactamente lo que debe (cálculo independiente del servidor),
//   · que a los iPads no les llega ninguna solución antes de tiempo,
//   · que ningún iPad se pierde, cambia de equipo o recibe errores, y que el servidor no escribe errores,
//   · que al final el marcador cuadra con la suma de todas las preguntas.
// Con --capturas, saca fotos (Edge sin ventana) de la pantalla de sala, el coordinador y un iPad en los
// momentos clave de cada ronda. Deja un informe (informe.md / informe.json) y las capturas en la carpeta
// de salida (por defecto tmp/ensayo/<juego>/).
//
// Tipos con comprobación completa: multirespuesta, precio, boom, identidad, pulsador, ruleta, imagen,
// imagen_fija, cancion, karaoke, tabu y otras. Cualquier otro tipo se recorre (se lanza y se pasa por
// todas sus preguntas) pero el informe lo marca como «sin comprobar a fondo».
const fs = require('fs');
const path = require('path');
const { io } = require('socket.io-client');
const C = require('./sim-common');
const { wait, now, until, pick, chance, rnd, TIMED, BUZZ_TYPES } = C;

// ───────────────── argumentos ─────────────────
const argv = process.argv.slice(2);
const arg = (name, def) => { const i = argv.indexOf('--' + name); if (i < 0) return def; const v = argv[i + 1]; return (v === undefined || v.startsWith('--')) ? true : v; };
let ZIP = arg('zip');
const ENLACE = arg('enlace');            // enlace de «exportar_juego»: se baja a una carpeta temporal y se borra al acabar
let TMPZIP = null;
const N = Number(arg('equipos', 20));
const CAPTURAS = !!arg('capturas', false);
const SOLO = arg('rondas') ? String(arg('rondas')).split(',').map(Number) : null;
const RAPIDO = !!arg('rapido', false);
const main = async () => {
if (ENLACE && ENLACE !== true) {
    const r = await fetch(ENLACE);
    if (!r.ok) { console.error('No se pudo bajar el juego del enlace (¿caducado?):', r.status); process.exit(2); }
    TMPZIP = path.join(fs.mkdtempSync(path.join(require('os').tmpdir(), 'gameshow-ensayo-zip-')), 'juego.gameshow.zip');
    fs.writeFileSync(TMPZIP, Buffer.from(await r.arrayBuffer())); ZIP = TMPZIP;
}
if (!ZIP || ZIP === true || !fs.existsSync(ZIP)) { console.error('Falta --zip <archivo.gameshow.zip> o --enlace <url de exportar_juego> (o no existe).'); process.exit(2); }

const COVERED = new Set([...TIMED, ...BUZZ_TYPES, 'karaoke', 'tabu', 'otras']);
const checks = [];                       // { ok, name, info }
const notes = [];                        // avisos que no son fallo
const log = (s) => console.log(s);
function check(name, ok, info) { checks.push({ ok: !!ok, name, info }); log((ok ? 'OK    ' : 'FALLO ') + name + (info !== undefined && !ok ? '  → ' + (typeof info === 'string' ? info : JSON.stringify(info)) : '')); }
const slug = (s) => String(s).normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^a-zA-Z0-9]+/g, '-').replace(/^-|-$/g, '').toLowerCase().slice(0, 40);

// Claves que NO pueden llegar a un iPad mientras la pregunta está en juego, por tipo
const SECRET = { multirespuesta: ['correct'], precio: ['correct_value'], boom: ['correct_order'], identidad: ['pairs'], pulsador: ['answer'], cancion: ['answer'],
    imagen: ['answer'], ruleta: ['phrase'], otras: ['answer', 'answer_image'], tabu: ['word', 'taboo'], abierta: ['subs'], cifras: ['solution'], letras: ['best'] };

    const srv = new C.TestServer(3520, 'ensayo');
    await srv.start(); await srv.login();

    // ── 1. Importar el juego ──
    const fd = new FormData();
    fd.append('file', new Blob([fs.readFileSync(ZIP)]), path.basename(ZIP));
    const imp = await fetch(srv.B + '/api/games/import-zip', { method: 'POST', headers: { cookie: srv.cookie }, body: fd });
    const impJson = await imp.json().catch(() => ({}));
    if (!imp.ok || !impJson.gameId) { console.error('No se pudo importar el .zip:', imp.status, impJson); srv.stop(); process.exit(2); }
    const gid = impJson.gameId;
    if (impJson.missing && impJson.missing.length) notes.push('Archivos que el .zip no lleva (el juego los pide): ' + impJson.missing.slice(0, 10).join(', '));
    let game = (await srv.api('/games/' + gid)).data;
    if (game.status !== 'published') { await srv.api('/games/' + gid, { method: 'PUT', body: { status: 'published' } }); game = (await srv.api('/games/' + gid)).data; }
    const rounds = (game.rounds || []).slice().sort((a, b) => (a.position || a.sort_order || 0) - (b.position || b.sort_order || 0));
    const contentById = new Map();
    for (const r of rounds) for (const q of (r.questions || [])) contentById.set(q.id, typeof q.content === 'string' ? JSON.parse(q.content) : q.content);
    const outDir = path.resolve(arg('salida', path.join(C.REPO, 'tmp', 'ensayo', slug(game.name))));
    fs.rmSync(outDir, { recursive: true, force: true }); fs.mkdirSync(outDir, { recursive: true });
    log(`\n══════ Ensayo de «${game.name}»: ${rounds.length} rondas · ${rounds.reduce((s, r) => s + (r.questions || []).length, 0)} preguntas · ${N} equipos ══════\n`);
    check('El juego se importa y trae sus rondas', rounds.length > 0, { gameId: gid, rondas: rounds.length });

    await srv.api(`/games/${gid}/session`, { method: 'POST', body: { nueva: true } });
    const pass = (await srv.api(`/games/${gid}/join`, { method: 'POST', body: { code: game.access_code || '' } })).data.pass;
    if (!pass) { check('Se puede entrar al juego con su código de acceso', false, 'sin pase'); srv.stop(); process.exit(1); }

    // ── 2. Coordinador, pantalla e iPads ──
    const d = C.makeDirector(srv, gid);
    await until(() => d.state, 10000);
    const scr = io(srv.B, { query: { gameId: gid }, transports: ['websocket'], extraHeaders: { cookie: srv.cookie }, forceNew: true });
    scr.sync = null; scr.on('game:player_sync', s => { scr.sync = s; }); scr.on('connect', () => scr.emit('screen:join'));
    const ipads = Array.from({ length: N }, (_, i) => new C.Ipad(srv, gid, pass, i, { oracle: (qid) => contentById.get(qid), skill: 0.35 + Math.random() * 0.5, answerDelay: RAPIDO ? [100, 1200] : [200, 2800] }));
    ipads.forEach(p => p.connect());
    check('Los ' + N + ' equipos entran', await until(() => ipads.every(p => p.teamId), 20000), { conectados: ipads.filter(p => p.teamId).length });
    await wait(500);
    const T = d.state.equipos.map(e => e.id);
    const ipadOf = (teamId) => ipads.find(p => p.teamId === teamId);

    // ── 3. Capturas (opcional) ──
    let cdp = null, pages = null, snapN = 0;
    async function setupCaptures() {
        cdp = require('../capturas-manual/cdp');
        await cdp.launch(path.join(require('os').tmpdir(), 'gameshow-ensayo-edge'));
        // La precarga de medios puede tardar (o avisar de archivos que faltan): se pulsa «Continuar» cuantas veces haga falta
        const skip = async (p, until = 'false') => {
            for (let i = 0; i < 40; i++) {
                if (await p.eval(`return !!(${until});`).catch(() => false)) return;
                await p.eval(`const b=[...document.querySelectorAll('button')].find(x=>/Continuar igualmente|Continuar/.test(x.textContent)&&x.offsetParent); if(b) b.click(); return 1;`).catch(() => {});
                await wait(700);
            }
        };
        const login = async (p) => { await p.go(srv.B + '/login/', 700); await p.eval(`await fetch('/api/auth/login',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({password:${JSON.stringify(srv.PW)}})}); return 1;`); };
        const dp = await cdp.newPage(); await dp.size(1600, 900); await login(dp); await dp.go(srv.B + '/director/' + gid, 3500); await skip(dp, `!document.querySelector('.modal-overlay.active') && document.body.innerText.length > 200 && !/Continuar igualmente/.test(document.body.innerText)`);
        const sp = await cdp.newPage(); await sp.size(1920, 1080); await sp.go(srv.B + '/screen/' + gid, 3500); await skip(sp, `!/Continuar igualmente/.test(document.body.innerText)`);
        const ip = await cdp.newIsolatedPage(); await ip.size(1024, 768, true);
        await ip.go(srv.B + `/play/?g=${gid}&p=${encodeURIComponent(pass)}`, 3000);
        await skip(ip, `document.getElementById('teamNameInput') && document.getElementById('teamNameInput').offsetParent`);
        await cdp.waitFor(ip, `document.getElementById('teamNameInput') && document.getElementById('teamNameInput').offsetParent`);
        await ip.eval(`document.getElementById('teamNameInput').value = 'Equipo cámara'; registerTeam(); return 1;`);
        await cdp.waitFor(ip, 'S.myTeamId');
        pages = { director: dp, sala: sp, ipad: ip };
    }
    async function snap(label) {
        if (!pages) return;
        try {
            await wait(900);                                  // que se pinte (animaciones, imágenes)
            const base = String(++snapN).padStart(3, '0') + '-' + slug(label);
            for (const [k, p] of Object.entries(pages)) await p.shot(path.join(outDir, `${base}-${k}.webp`), 80);
        } catch (e) { notes.push('Captura «' + label + '» fallida: ' + e.message); }
    }
    if (CAPTURAS) { try { await setupCaptures(); } catch (e) { notes.push('Sin capturas: ' + e.message); pages = null; } }

    // ── 4. Vigilante de soluciones filtradas a los iPads ──
    const leaks = new Map();
    const watcher = setInterval(() => {
        for (const p of ipads) {
            const ps = p.ps;
            if (!ps || ps.phase !== 'question' || !ps.question || !ps.question.content) continue;
            let secret = SECRET[ps.roundType] || [];
            if (ps.roundType === 'tabu' && ps.pictionary && ps.pictionary.drawer === p.teamId) continue;   // quien explica sí la ve
            for (const k of secret) {
                const v = ps.question.content[k];
                if (v !== undefined && v !== null && !(Array.isArray(v) && !v.length) && v !== '') {
                    const id = ps.roundType + ':' + ps.questionKey + ':' + k;
                    if (!leaks.has(id)) leaks.set(id, { tipo: ps.roundType, pregunta: ps.questionKey, campo: k, equipo: p.name });
                }
            }
        }
    }, 120);

    // ── 5. Recorrido ──
    class Ensayo extends C.Coordinator {
        constructor(...a) { super(...a); this.snapKey = null; }
        // Cada «fresh» es un punto de sincronía: si hay captura pendiente (pregunta lanzada o revelada), se hace aquí
        async fresh(settle) {
            const r = await super.fresh(settle);
            if (pages && this.cur) {
                const ph = this.D().phase, k = this.keyNow() + ':' + ph;
                const stepwise = ph === 'answer_revealed' && (this.cur.type === 'boom' || this.cur.type === 'identidad');   // se destapan paso a paso: se fotografía al final
                if ((ph === 'question' || ph === 'answer_revealed') && this.cur.first && !stepwise && !this.snapSeen.has(k)) {
                    this.snapSeen.add(k); await snap(`${this.cur.label}-${ph === 'question' ? 'pregunta' : 'revelada'}`);
                }
            }
            return r;
        }
    }
    const coord = new Ensayo(srv, { rounds: {} }, d, { answerWindow: RAPIDO ? [2500, 2500] : [4500, 4500], buzzWindow: [1800, 2500], extras: false, log });
    coord.snapSeen = new Set();
    const D = () => d.state.director;
    const scores = () => ({ ...D().scores });
    const roundReport = [];

    async function endQuestionSync() { await coord.fresh(150); }

    async function playTabu(r, qs, ri) {
        const cfg = r.config || {};
        const pts = Number(cfg.points) || 500;
        const drawerPts = (cfg.picDrawerPoints !== undefined && cfg.picDrawerPoints !== '' && cfg.picDrawerPoints !== null) ? Number(cfg.picDrawerPoints) : Math.floor(pts / 2);
        for (let qi = 0; qi < qs.length; qi++) {
            if (qi > 0) { d.cmd('director:next_question'); await until(() => D().currentQuestionIdx === qi && D().phase === 'question', 10000); await wait(150); }
            coord.cur = { label: `r${ri + 1}-${slug(r.name)}-q${qi + 1}`, first: qi < 3 };
            await coord.fresh();
            const before = scores(), exp = {};
            const drawer = T[qi % T.length];
            d.cmd('director:pic_set_drawer', { teamId: drawer }); await wait(150);
            d.cmd('director:pic_start'); await wait(500);
            await coord.fresh();
            if (pages && qi < 3) await snap(`${coord.cur.label}-explicando`);
            const mode = qi % 3;       // 0 acierta otro equipo · 1 ¡Tabú! · 2 nadie acierta
            if (mode === 0) {
                const guesser = T[(qi + 1) % T.length];
                ipadOf(guesser).emit('pulsar_boton'); await wait(400);
                d.cmd('director:mark_correct', { teamId: guesser }); await wait(300);
                await coord.fresh(150);
                // Con tiempo, quien acierta cobra la mitad fija + una parte según lo rápido que pulsó (entre pts/2 y pts)
                const got = (scores()[guesser] || 0) - (before[guesser] || 0);
                const timed = (Number(cfg.time) || 0) > 0;
                const okRange = timed ? (got >= Math.floor(pts / 2) && got <= pts) : got === pts;
                exp[guesser] = okRange ? got : pts; exp[drawer] = drawerPts;
            } else if (mode === 1) {
                d.cmd('director:pic_tabu'); await wait(300);
                exp[drawer] = -drawerPts;
            }
            if (D().phase !== 'answer_revealed') d.emit('director:reveal_answer');
            if (!await until(() => D().phase === 'answer_revealed', 10000)) throw new Error('Tabú: la palabra no se reveló');
            await coord.fresh(200);
            coord.compare(`tabu ${r.name} q${qi + 1}`, before, scores(), exp); coord.add(exp); coord.questions++;
            if (pages && qi < 3) await snap(`${coord.cur.label}-final-${['acierto', 'tabu', 'nadie'][mode]}`);
        }
    }

    async function playOtras(r, qs, ri) {
        const cfg = r.config || {};
        const pts = Number(cfg.points) || 500;
        coord.cur = { label: `r${ri + 1}-${slug(r.name)}`, first: true };
        const awardTo = async (key, qp) => {
            const before = scores();
            const winner = pick(T);
            d.emit('director:otras_award', { teamId: winner, key }); await wait(300);
            await coord.fresh(150);
            const exp = { [winner]: Number(qp) || pts };
            coord.compare(`otras ${r.name} ${key}`, before, scores(), exp); coord.add(exp);
        };
        if (!qs.length) { await coord.fresh(); await awardTo('r:' + r.id, pts); coord.questions++; if (pages) await snap(`${coord.cur.label}-sin-preguntas`); return; }
        for (let qi = 0; qi < qs.length; qi++) {
            if (qi > 0) { d.cmd('director:next_question'); await until(() => D().currentQuestionIdx === qi && D().phase === 'question', 10000); await wait(150); }
            coord.cur = { label: `r${ri + 1}-${slug(r.name)}-q${qi + 1}`, first: qi < 2 };
            await coord.fresh();
            const qp = (qs[qi].config && qs[qi].config.points) || pts;
            if ((contentById.get(qs[qi].id) || {}).answer || (contentById.get(qs[qi].id) || {}).answer_image) { d.cmd('director:reveal_answer'); await until(() => D().phase === 'answer_revealed', 8000); }
            const k = D().otras && D().otras.key;
            if (!k) { check(`Otras «${r.name}» q${qi + 1}: hay «¿Quién gana?»`, false, D().otras); continue; }
            await awardTo(k, qp); coord.questions++;
            if (pages && qi < 2) await snap(`${coord.cur.label}-ganador`);
        }
    }

    async function playGeneric(r, qs, type) {
        notes.push(`Ronda «${r.name}» (tipo ${type}): se ha recorrido pero no se comprueba a fondo (no hay simulación para ese tipo).`);
        for (let qi = 0; qi < qs.length; qi++) {
            if (qi > 0) { d.cmd('director:next_question'); await until(() => D().currentQuestionIdx === qi, 8000); await wait(200); }
            await coord.fresh(200);
        }
    }

    const t0 = Date.now();
    for (let ri = 0; ri < rounds.length; ri++) {
        const r = rounds[ri]; const qs = r.questions || [];
        if (SOLO && !SOLO.includes(ri + 1)) continue;
        const type = r.type, rc = r.config && typeof r.config === 'string' ? JSON.parse(r.config) : (r.config || {});
        r.config = rc;
        const rt0 = Date.now(), errs0 = checks.filter(c => !c.ok).length, mm0 = coord.mismatches.length;
        log(`\n— Ronda ${ri + 1}/${rounds.length}: ${r.name} (${type}, ${qs.length} preguntas)`);
        try {
            d.emit('director:launch_round', { roundId: r.id });
            if (!await until(() => D().currentRoundId === r.id && D().phase === 'round_intro', 12000)) throw new Error('no se lanzó la ronda');
            await coord.fresh(0);
            coord.cur = { label: `r${ri + 1}-${slug(r.name)}-intro`, first: true };
            if (pages) await snap(`r${ri + 1}-${slug(r.name)}-intro`);
            if (type === 'otras' && !qs.length) {
                await playOtras(r, qs, ri);
            } else {
                d.emit('director:start_round');
                if (!await until(() => D().phase === 'question' && D().currentQuestionIdx === 0, 12000)) throw new Error('no empezó la ronda');
                if (type === 'tabu') await playTabu(r, qs, ri);
                else if (type === 'otras') await playOtras(r, qs, ri);
                else if (COVERED.has(type)) {
                    for (let qi = 0; qi < qs.length; qi++) {
                        if (qi > 0) {
                            await coord.fresh();
                            d.cmd('director:next_question');
                            await until(() => D().currentQuestionIdx === qi && D().phase === 'question', 12000);
                            await wait(150);
                        }
                        coord.cur = { label: `r${ri + 1}-${slug(r.name)}-q${qi + 1}`, first: qi < 2, type };
                        const q = { id: qs[qi].id, content: contentById.get(qs[qi].id), config: qs[qi].config };
                        await coord.playQuestion(type, q, rc);
                        if (pages && qi < 2 && (type === 'boom' || type === 'identidad')) await snap(`${coord.cur.label}-revelada`);
                    }
                } else await playGeneric(r, qs, type);
            }
            d.cmd('director:finish_round');
            await until(() => D().phase === 'round_end', 10000);
            d.emit('director:toggle_scoreboard'); await wait(500); if (pages && ri % 5 === 4) await snap(`tras-ronda-${ri + 1}-marcador`);
            d.emit('director:toggle_scoreboard'); await wait(200);
            roundReport.push({ n: ri + 1, nombre: r.name, tipo: type, preguntas: qs.length, seg: Math.round((Date.now() - rt0) / 1000), cubierta: COVERED.has(type), descuadres: coord.mismatches.length - mm0 });
        } catch (e) {
            check(`Ronda ${ri + 1} «${r.name}»: se puede jugar de principio a fin`, false, e.message);
            roundReport.push({ n: ri + 1, nombre: r.name, tipo: type, preguntas: qs.length, error: e.message });
        }
    }
    clearInterval(watcher);

    // ── 6. Veredicto ──
    await coord.fresh(300);
    check('Marcador: cada pregunta sumó exactamente lo esperado', coord.mismatches.length === 0, coord.mismatches.slice(0, 5));
    const fin = scores(), led = coord.ledger;
    const bad = T.filter(t => (fin[t] || 0) !== (led[t] || 0)).map(t => ({ equipo: t, servidor: fin[t] || 0, esperado: led[t] || 0 }));
    check('Marcador final = suma de todas las preguntas, equipo por equipo', bad.length === 0, bad.slice(0, 5));
    check('Ninguna solución llegó a un iPad antes de tiempo', leaks.size === 0, [...leaks.values()].slice(0, 8));
    check('Ningún iPad perdió su equipo ni dio error', ipads.every(p => !p.ev.registerError.length && !p.ev.reconnectFailed.length && !p.ev.teamChanged), ipads.filter(p => p.ev.registerError.length || p.ev.reconnectFailed.length || p.ev.teamChanged).map(p => p.name));
    check('El coordinador no recibió errores', d.errors.length === 0, d.errors.slice(0, 5));
    const srvErr = srv.stderr.join('').split('\n').filter(l => l.trim());
    check('El servidor no escribió errores', srvErr.length === 0, srvErr.slice(0, 5));
    const dur = Math.round((Date.now() - t0) / 1000);
    ipads.forEach(p => p.stop()); d.close(); scr.close();
    if (cdp) await cdp.closeAll();
    srv.stop();
    if (TMPZIP) fs.rmSync(path.dirname(TMPZIP), { recursive: true, force: true });

    // ── 7. Informe ──
    const fallos = checks.filter(c => !c.ok);
    const md = [];
    md.push(`# Ensayo de «${game.name}»`, '', `- Fecha: ${new Date().toLocaleString('es-ES')}`, `- Equipos simulados: ${N} · rondas: ${rounds.length} · preguntas jugadas: ${coord.questions} · duración: ${Math.floor(dur / 60)} min ${dur % 60} s`, `- **Resultado: ${fallos.length ? fallos.length + ' PROBLEMA(S)' : 'TODO CORRECTO'}**`, '');
    md.push('## Comprobaciones', '', ...checks.map(c => `- ${c.ok ? '✔' : '✘'} ${c.name}${c.ok ? '' : ' — `' + JSON.stringify(c.info) + '`'}`), '');
    md.push('## Rondas', '', '| # | Ronda | Tipo | Preguntas | Seg. | Notas |', '|---|---|---|---|---|---|', ...roundReport.map(r => `| ${r.n} | ${r.nombre} | ${r.tipo} | ${r.preguntas} | ${r.seg ?? '—'} | ${r.error ? '✘ ' + r.error : (r.cubierta ? (r.descuadres ? '✘ ' + r.descuadres + ' descuadre(s)' : '✔') : 'recorrida, sin comprobar a fondo')} |`), '');
    if (notes.length) md.push('## Avisos', '', ...notes.map(n => '- ' + n), '');
    if (pages !== null || fs.readdirSync(outDir).some(f => f.endsWith('.webp'))) md.push('## Capturas', '', `Están en esta carpeta (\`NNN-ronda-momento-sala|director|ipad.webp\`): ${snapN} momentos.`, '');
    md.push('## Lo que este ensayo NO mira', '', '- Si una pregunta es buena, si una foto queda bonita o si el texto cabe: eso se revisa en las capturas y en la app.', '- Audio (sintonías, canciones) ni vídeo.', '- Las respuestas de los equipos son simuladas (algunos aciertan, otros fallan, otros no responden).');
    fs.writeFileSync(path.join(outDir, 'informe.md'), md.join('\n'));
    fs.writeFileSync(path.join(outDir, 'informe.json'), JSON.stringify({ juego: game.name, equipos: N, checks, rondas: roundReport, avisos: notes, segundos: dur }, null, 2));
    log(`\n${fallos.length ? '✘ ' + fallos.length + ' problema(s)' : '✔ Todo correcto'} · ${coord.questions} preguntas · ${Math.floor(dur / 60)} min ${dur % 60} s`);
    log('Informe: ' + path.join(outDir, 'informe.md'));
    process.exit(fallos.length ? 1 : 0);
};
main().catch(e => { console.error(e); if (TMPZIP) fs.rmSync(path.dirname(TMPZIP), { recursive: true, force: true }); process.exit(2); });
