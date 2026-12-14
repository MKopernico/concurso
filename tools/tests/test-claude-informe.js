// Ejecutar desde la carpeta del proyecto:  node tools/tests/test-claude-informe.js
// Informe para validar (routes/claude-reports.js): Claude deja el informe, el usuario responde en el
// backoffice (Sí / No / Corrección, «Aplicar siempre»), Claude lo lee y lo cierra; criterios de la casa en
// la guía; memoria heredada al duplicar (desde Claude y desde el backoffice); etiqueta en la lista de juegos.
// Arranca su propio servidor (puerto 3272) con una BD temporal: no toca tus datos.
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const REPO = path.resolve(__dirname, '..', '..');
const APP = process.env.GAMESHOW_TEST_APP || REPO;
const PORT = 3272, B = `http://127.0.0.1:${PORT}`;
const DATA = path.join(require('os').tmpdir(), 'gameshow-testdata-claude-informe');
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
let KEY = '', rpcId = 0;
async function call(name, args = {}) {
    const r = await fetch(B + '/mcp/' + KEY, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: ++rpcId, method: 'tools/call', params: { name, arguments: args } }) });
    const res = (await r.json()).result;
    const text = res && res.content && res.content[0] && res.content[0].text;
    let json = null; try { json = JSON.parse(text); } catch {}
    return { error: !!(res && res.isError), text, json };
}

(async () => {
    fs.rmSync(DATA, { recursive: true, force: true });
    await startServer();
    try {
        await api('/auth/login', { method: 'POST', body: { password: PW } });
        KEY = (await api('/claude/keys', { method: 'POST', body: { name: 'Claude de pruebas' } })).data.key;

        const tools = (await (await fetch(B + '/mcp/' + KEY, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) })).json()).result.tools.map(t => t.name);
        check('Herramientas nuevas: informe_validacion y ver_validacion', tools.includes('informe_validacion') && tools.includes('ver_validacion'), tools);

        const g = (await call('crear_juego', { name: 'Cumple Montessori', rounds: [{ name: '50x15', type: 'multirespuesta', questions: [{ content: { statement: 'El prefijo «EPI» significa', options: ['Sobre', 'Bajo'], correct: [0] } }] }] })).json;
        const otro = (await call('crear_juego', { name: 'Otro juego' })).json;

        // Sin informes: nada en la lista
        let list = (await api('/games')).data;
        check('Sin informes: la lista de juegos no trae etiqueta', list.every(x => !x.claude_pending && !x.claude_answered));

        // Errores de uso
        const e1 = await call('informe_validacion', { game_id: g.game_id, puntos: [] });
        const e2 = await call('informe_validacion', { game_id: g.game_id, puntos: [{ donde: 'Ronda 1' }] });
        const e3 = await call('informe_validacion', { game_id: 'g_noexiste', puntos: [{ cambio: 'x' }] });
        check('Informe vacío, punto sin «cambio» o juego que no existe → error claro', e1.error && /al menos un punto/.test(e1.text) && e2.error && /falta «cambio»/.test(e2.text) && e3.error, [e1.text, e2.text, e3.text]);

        // Claude deja el informe
        const rep = await call('informe_validacion', { game_id: g.game_id, titulo: 'Paso del PPT del cliente', puntos: [
            { donde: 'Ronda 1, pregunta 1', cambio: '«El prefijo «EPI» significa» → «El prefijo «EPI» significa...»', motivo: 'frase para completar', regla: 'Los enunciados de 50x15 que son frases para completar acaban en «...»' },
            { donde: 'Ronda 1, pregunta 1', cambio: 'Opción «Bajo» → «Debajo»', motivo: 'más natural' },
            { donde: 'Tema', cambio: '¿Pongo sintonía en el 50x15?' },
        ] });
        check('informe_validacion: deja el informe y dice qué contar al usuario', rep.json && rep.json.ok && rep.json.puntos === 3 && /3 por validar/.test(rep.json.siguiente) && /no apliques/.test(rep.json.siguiente), rep.text);
        const repId = rep.json.report_id;

        list = (await api('/games')).data;
        const lg = list.find(x => x.id === g.game_id);
        check('Lista de juegos: «3 por validar» solo en ese juego', lg.claude_pending === 3 && !list.find(x => x.id === otro.game_id).claude_pending, lg);

        const reg = (await api('/claude/status')).data.log;
        check('Registro: queda apuntado el informe', reg.some(l => l.tool === 'informe_validacion' && /3 puntos/.test(l.summary)), reg.slice(0, 3));

        // Claude mira antes de que respondan
        let v = (await call('ver_validacion', { game_id: g.game_id })).json;
        check('ver_validacion sin responder: «por_responder» y espera', v.por_responder.length === 1 && v.por_responder[0].puntos.every(p => p.respuesta === 'sin responder') && /espera/.test(v.siguiente), v);
        const early = await call('ver_validacion', { game_id: g.game_id, aplicado: repId });
        check('No se puede cerrar un informe sin responder', early.error && /aún no ha respondido 3/.test(early.text), early.text);

        // El usuario responde a medias en el backoffice
        let a = await api('/claude/reports/' + repId, { method: 'PUT', body: { answers: [{ n: 1, respuesta: 'si', siempre: true, criterio: '' }] } });
        check('«Aplicar siempre» sin texto usa la «regla» que propuso Claude', a.status === 200 && a.data.items[0].criterio === 'Los enunciados de 50x15 que son frases para completar acaban en «...»', a.data);
        check('Guardado a medias: sigue pendiente y la lista dice «2 por validar»', a.data.status === 'pending' && (await api('/games')).data.find(x => x.id === g.game_id).claude_pending === 2);

        // Termina de responder: corrección con nota + criterio escrito por él, y un «no»
        a = await api('/claude/reports/' + repId, { method: 'PUT', body: { answers: [
            { n: 1, respuesta: 'si', siempre: true },
            { n: 2, respuesta: 'correccion', nota: 'Mejor «Por debajo»' },
            { n: 3, respuesta: 'no', siempre: true, criterio: 'No pongas sintonías si no te las piden' },
        ] } });
        check('Todo respondido → «answered»; la lista dice «Validado»', a.data.status === 'answered' && (await api('/games')).data.find(x => x.id === g.game_id).claude_answered === 1, a.data);
        const crit = (await api('/claude/criteria')).data.criteria;
        check('Criterios de la casa: los dos marcados, con el juego de origen', crit.length === 2 && crit.some(c => /acaban en «...»/.test(c.text)) && crit.some(c => /sintonías/.test(c.text)) && crit.every(c => c.game === 'Cumple Montessori'), crit);
        const bad = await api('/claude/reports/' + repId, { method: 'PUT', body: { answers: [{ n: 2, respuesta: 'correccion', nota: '', siempre: true, criterio: '' }] } });
        check('«Aplicar siempre» sin criterio ni regla ni nota → error (no se guarda nada)', bad.status === 400 && /criterio/.test(bad.data.error) && (await api('/claude/criteria')).data.criteria.length === 2, bad);

        const noRule = await api('/claude/reports/' + repId, { method: 'PUT', body: { answers: [{ n: 1, respuesta: 'no', siempre: true, criterio: '' }] } });
        check('Un «no» con «Aplicar siempre» no usa la regla de Claude (sería la contraria): pide el criterio', noRule.status === 400 && /criterio/.test(noRule.data.error) && (await api('/claude/criteria')).data.criteria.length === 2, noRule);

        // La guía los enseña a cualquier Claude
        const guia = (await call('guia', {})).text, guiaGen = (await call('guia', { seccion: 'general' })).text, guiaTipos = (await call('guia', { seccion: 'tipos' })).text;
        check('Guía (entera y general) con «Criterios de la casa»; la de tipos no', /## Criterios de la casa/.test(guia) && /No pongas sintonías/.test(guiaGen) && !/Criterios de la casa\n/.test(guiaTipos));
        check('Guía: cómo usar el informe (informe_validacion, ver_validacion, «aplicado»)', /«informe_validacion»/.test(guia) && /«ver_validacion»/.test(guia) && /con «aplicado»/.test(guia));

        // Claude lee las respuestas y cierra
        v = (await call('ver_validacion', { game_id: g.game_id })).json;
        const pts = v.respondidos[0] && v.respondidos[0].puntos;
        check('ver_validacion: respuestas, nota de la corrección y criterios', pts && pts[0].respuesta === 'si' && pts[0].aplicar_siempre && pts[1].respuesta === 'correccion' && pts[1].nota === 'Mejor «Por debajo»' && pts[2].respuesta === 'no' && v.criterios_de_la_casa.length === 2 && /Aplica/.test(v.siguiente), v);
        const closed = (await call('ver_validacion', { game_id: g.game_id, aplicado: repId })).json;
        check('Cerrar con «aplicado»: pasa al historial y la etiqueta desaparece', closed.cerrado === repId && !closed.respondidos.length && closed.historial.length === 1 && !(await api('/games')).data.find(x => x.id === g.game_id).claude_answered && !(await api('/games')).data.find(x => x.id === g.game_id).claude_pending, closed);
        const late = await api('/claude/reports/' + repId, { method: 'PUT', body: { answers: [{ n: 1, respuesta: 'no' }] } });
        check('Un informe ya aplicado no se puede cambiar desde el backoffice', late.status === 409, late);
        const wrong = await call('ver_validacion', { game_id: otro.game_id, aplicado: repId });
        check('No se puede cerrar el informe de otro juego', wrong.error && /no es de este juego/.test(wrong.text), wrong.text);

        // Un informe nuevo pendiente no se hereda; el historial sí
        await call('informe_validacion', { game_id: g.game_id, puntos: [{ cambio: 'Pendiente, no se hereda' }] });
        const dupC = (await call('duplicar_juego', { game_id: g.game_id, name: 'Cumple Montessori 2' })).json;
        const vd = (await call('ver_validacion', { game_id: dupC.game_id })).json;
        check('Duplicar desde Claude: la copia hereda el historial (no lo pendiente)', vd.historial.length === 1 && vd.historial[0].heredado_de === 'Cumple Montessori' && !vd.por_responder.length && vd.historial[0].puntos[2].respuesta === 'no', vd);
        const dupB = (await api('/games/' + dupC.game_id + '/duplicate', { method: 'POST' })).data;
        const vb = (await call('ver_validacion', { game_id: dupB.id })).json;
        check('Duplicar desde el backoffice (copia de la copia): conserva el origen', vb.historial.length === 1 && vb.historial[0].heredado_de === 'Cumple Montessori', vb);
        check('La copia sale sin etiqueta en la lista', !(await api('/games')).data.find(x => x.id === dupB.id).claude_pending);

        // Borrar un criterio: deja de salir en la guía y el punto deja de marcarlo
        const c1 = (await api('/claude/criteria')).data.criteria.find(c => /sintonías/.test(c.text));
        const del = await api('/claude/criteria/' + c1.id, { method: 'DELETE' });
        const guia2 = (await call('guia', {})).text;
        const hist = (await call('ver_validacion', { game_id: g.game_id })).json.historial[0].puntos[2];
        check('Borrar criterio: fuera de la guía y del informe del que salió', del.status === 200 && !/No pongas sintonías/.test(guia2) && /acaban en «...»/.test(guia2) && !hist.aplicar_siempre, { guia: guia2.slice(-300), hist });

        // Sin sesión no se ve ni se responde nada
        const saved = cookie; cookie = '';
        const anon = [await api('/claude/reports/' + g.game_id), await api('/claude/reports/' + repId, { method: 'PUT', body: { answers: [] } }), await api('/claude/criteria')];
        cookie = saved;
        check('Sin sesión del backoffice: 401 en informes y criterios', anon.every(r => r.status === 401), anon.map(r => r.status));

        // Al borrar el juego se van sus informes
        await api('/games/' + dupB.id, { method: 'DELETE' });
        const gone = await api('/claude/reports/' + dupB.id);
        check('Juego borrado → sus informes también', gone.status === 200 && !gone.data.reports.length && gone.data.history === 0, gone.data);

        // El backoffice tiene la ventana de validar
        const html = await (await fetch(B + '/admin/', { headers: { cookie } })).text();
        check('Backoffice: ventana de validar, etiqueta y criterios de la casa', /id="modal-validar-overlay"/.test(html) && /function validarBadge/.test(html) && /id="cl-crit"/.test(html));
    } catch (e) { console.error(e); results.push(false); }
    server.kill();
    const ok = results.filter(Boolean).length;
    console.log(`\n${ok}/${results.length} comprobaciones OK`);
    process.exit(ok === results.length ? 0 : 1);
})().catch(e => { console.error(e); if (server) server.kill(); process.exit(1); });
