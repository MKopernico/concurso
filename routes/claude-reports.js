// Informe para validar: lo que Claude cambia o quiere cambiar en un juego, punto por punto, para que el
// usuario responda Sí / No / Corrección en el backoffice y Claude lo lea de vuelta.
//
//   Claude:  «informe_validacion» deja el informe en el juego · «ver_validacion» lee las respuestas, el
//            historial (también el heredado al duplicar) y los criterios de la casa, y cierra el informe.
//   Usuario: la etiqueta «N por validar» del juego abre la ventana de validar (PUT /api/claude/reports/:id).
//            Con «Aplicar siempre», la respuesta pasa a los «criterios de la casa» (settings.claude_criterios),
//            que la guía de Claude enseña a cualquier cuenta. Se ven y se borran en ⚙ Configuración › Claude.
//
// Estados: pending (faltan respuestas) → answered (todas respondidas) → applied (Claude ya lo aplicó).
// Al duplicar un juego se copia su historial (answered/applied → applied, con «inherited_from»).

const crypto = require('crypto');
const express = require('express');
const { db } = require('../db');

const MAX_POINTS = 100;
const MAX_CRITERIA = 200;
const ANSWERS = ['si', 'no', 'correccion'];
const router = express.Router();

const str = (v) => (v === undefined || v === null ? '' : String(v)).trim();
const cut = (v, n) => str(v).slice(0, n);
const parse = (s, fb) => { try { return s ? JSON.parse(s) : fb; } catch { return fb; } };
const newId = (p) => p + '_' + crypto.randomBytes(4).toString('hex');

function readSetting(key, fallback) {
    const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(key);
    try { return row ? JSON.parse(row.value) : fallback; } catch { return fallback; }
}
function writeSetting(key, value) {
    db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, JSON.stringify(value));
}

function rowToReport(r) {
    return {
        id: r.id, game_id: r.game_id, title: r.title, status: r.status, created_by: r.created_by || null,
        created_at: r.created_at, answered_at: r.answered_at || null, applied_at: r.applied_at || null,
        inherited_from: r.inherited_from || null, items: parse(r.items, []),
    };
}
function reportsOf(gameId) {
    return db.prepare('SELECT * FROM claude_reports WHERE game_id = ? ORDER BY created_at, rowid').all(gameId).map(rowToReport);
}
function getReport(id) {
    const r = db.prepare('SELECT * FROM claude_reports WHERE id = ?').get(str(id));
    return r ? rowToReport(r) : null;
}
const unanswered = (rep) => rep.items.filter(i => !i.respuesta).length;

// Para la lista de juegos: puntos sin responder y si hay informes respondidos que Claude aún no ha aplicado
function pendingByGame() {
    const out = {};
    for (const r of db.prepare("SELECT game_id, status, items FROM claude_reports WHERE status != 'applied'").all()) {
        const o = out[r.game_id] || (out[r.game_id] = { pending: 0, answered: 0 });
        if (r.status === 'answered') o.answered++;
        else o.pending += parse(r.items, []).filter(i => !i.respuesta).length;
    }
    return out;
}

// ── crear (Claude)
function createReport({ gameId, title, points, by }) {
    if (!Array.isArray(points) || !points.length) throw new Error('«puntos» es una lista con al menos un punto.');
    if (points.length > MAX_POINTS) throw new Error(`Como mucho ${MAX_POINTS} puntos por informe: agrupa lo repetido (todas las erratas juntas…).`);
    const items = points.map((p, i) => {
        const cambio = cut(p && p.cambio, 600);
        if (!cambio) throw new Error(`Punto ${i + 1}: falta «cambio» (antes → después, o la decisión que hay que tomar).`);
        return { n: i + 1, donde: cut(p.donde, 160), cambio, motivo: cut(p.motivo, 400), regla: cut(p.regla, 300), respuesta: null, nota: '', siempre: false };
    });
    const id = newId('inf');
    db.prepare('INSERT INTO claude_reports (id, game_id, title, status, items, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
        .run(id, gameId, cut(title, 160) || 'Cambios de Claude', 'pending', JSON.stringify(items), cut(by, 60) || null, new Date().toISOString());
    return getReport(id);
}

// ── responder (backoffice)
function answerReport(id, answers) {
    const rep = getReport(id);
    if (!rep) { const e = new Error('Ese informe ya no existe'); e.status = 404; throw e; }
    if (rep.status === 'applied') { const e = new Error('Claude ya aplicó este informe'); e.status = 409; throw e; }
    if (!Array.isArray(answers)) { const e = new Error('Faltan las respuestas'); e.status = 400; throw e; }
    const game = db.prepare('SELECT name FROM games WHERE id = ?').get(rep.game_id) || { name: '' };
    let crit = readSetting('claude_criterios', []);
    for (const a of answers) {
        const it = rep.items.find(x => x.n === Number(a && a.n));
        if (!it) continue;
        it.respuesta = ANSWERS.includes(a.respuesta) ? a.respuesta : null;
        it.nota = cut(a.nota, 600);
        it.siempre = !!(a.siempre && it.respuesta);
        const ref = rep.id + '#' + it.n;
        crit = crit.filter(c => c.ref !== ref);
        if (it.siempre) {
            // La «regla» de Claude solo vale si dijo que sí (con un «no» sería justo la contraria)
            const text = cut(a.criterio, 300) || (it.respuesta === 'si' && it.regla) || (it.respuesta === 'correccion' && it.nota) || '';
            if (!text) { const e = new Error(`Punto ${it.n}: escribe el criterio que quieres aplicar siempre`); e.status = 400; throw e; }
            it.criterio = text;
            crit.push({ id: newId('crit'), text, ref, game: game.name, at: Date.now() });
        } else delete it.criterio;
    }
    if (crit.length > MAX_CRITERIA) crit = crit.slice(-MAX_CRITERIA);
    const done = unanswered(rep) === 0;
    db.transaction(() => {
        db.prepare('UPDATE claude_reports SET items = ?, status = ?, answered_at = ? WHERE id = ?')
            .run(JSON.stringify(rep.items), done ? 'answered' : 'pending', done ? new Date().toISOString() : null, rep.id);
        writeSetting('claude_criterios', crit);
    })();
    return getReport(rep.id);
}

// ── cerrar (Claude, cuando ya ha aplicado lo respondido)
function markApplied(id, gameId) {
    const rep = getReport(id);
    if (!rep || rep.game_id !== gameId) throw new Error('Ese informe no es de este juego.');
    if (rep.status === 'applied') return rep;
    if (rep.status !== 'answered') throw new Error(`El usuario aún no ha respondido ${unanswered(rep)} puntos: espera a que termine de validar.`);
    db.prepare("UPDATE claude_reports SET status = 'applied', applied_at = ? WHERE id = ?").run(new Date().toISOString(), rep.id);
    return getReport(rep.id);
}

// ── heredar al duplicar (dentro de la transacción de la copia)
function copyHistory(srcGameId, newGameId) {
    const src = db.prepare('SELECT name FROM games WHERE id = ?').get(srcGameId);
    const ins = db.prepare('INSERT INTO claude_reports (id, game_id, title, status, items, created_by, created_at, answered_at, applied_at, inherited_from) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
    for (const r of db.prepare("SELECT * FROM claude_reports WHERE game_id = ? AND status != 'pending' ORDER BY created_at, rowid").all(srcGameId)) {
        ins.run(newId('inf'), newGameId, r.title, 'applied', r.items, r.created_by, r.created_at, r.answered_at, r.applied_at || r.answered_at, r.inherited_from || (src && src.name) || null);
    }
}

function criteria() { return readSetting('claude_criterios', []); }
function criteriaText() {
    const c = criteria();
    if (!c.length) return '';
    return '\n\n## Criterios de la casa\nLos ha marcado el usuario con «Aplicar siempre» al validar informes: síguelos en todos los juegos, aunque contradigan un consejo general de esta guía.\n'
        + c.map(x => '- ' + x.text).join('\n');
}

// Lo que ve Claude de un informe: sin campos vacíos
function forClaude(rep) {
    return {
        report_id: rep.id, titulo: rep.title, estado: rep.status, creado: rep.created_at, ...(rep.inherited_from ? { heredado_de: rep.inherited_from } : {}),
        puntos: rep.items.map(i => ({
            n: i.n, ...(i.donde ? { donde: i.donde } : {}), cambio: i.cambio, ...(i.motivo ? { motivo: i.motivo } : {}),
            respuesta: i.respuesta || 'sin responder', ...(i.nota ? { nota: i.nota } : {}), ...(i.criterio ? { aplicar_siempre: i.criterio } : {}),
        })),
    };
}

// ───────────────── herramientas de Claude ─────────────────
// Se registran desde routes/claude.js (necesitan su getGame y ToolError)
function makeTools({ getGame, ToolError }) {
    const wrap = (fn) => { try { return fn(); } catch (e) { if (e instanceof ToolError) throw e; throw new ToolError(e.message); } };
    return [
        {
            name: 'informe_validacion', title: 'Dejar un informe para validar',
            description: 'Deja en el juego un informe para que el usuario valide punto por punto (Sí / No / Corrección) en el backoffice: úsalo al terminar de crear, pasar (PPT, juego base) o revisar un juego, con TODO lo que has cambiado y lo que quieres cambiar o tiene que decidir. Un punto por cambio o decisión (agrupa lo repetido). En el juego sale la etiqueta «N por validar»; cuando el usuario te diga que ha terminado, lee sus respuestas con «ver_validacion».',
            inputSchema: {
                type: 'object', properties: {
                    game_id: { type: 'string', description: 'id del juego' },
                    titulo: { type: 'string', description: 'De qué va (p. ej. «Paso del PPT del cliente», «Revisión antes del evento»)' },
                    puntos: {
                        type: 'array', description: `Lista de puntos (1-${MAX_POINTS})`, items: {
                            type: 'object', properties: {
                                donde: { type: 'string', description: 'Ronda y pregunta («Ronda 2, pregunta 3», «Escaleta», «Tema»)' },
                                cambio: { type: 'string', description: 'Antes → después, o la decisión que tiene que tomar' },
                                motivo: { type: 'string', description: 'Por qué, en pocas palabras' },
                                regla: { type: 'string', description: 'Opcional: el criterio general que se sacaría si el usuario lo quiere «aplicar siempre» (p. ej. «Los enunciados de 50x15 acaban en ...»)' },
                            }, required: ['cambio'],
                        },
                    },
                }, required: ['game_id', 'puntos'],
            },
            mutates: true,
            run: (a, ctx) => wrap(() => {
                const g = getGame(a.game_id);
                const rep = createReport({ gameId: g.id, title: a.titulo, points: a.puntos, by: ctx.key && ctx.key.name });
                ctx.log = { gameId: g.id, gameName: g.name, summary: `Informe para validar: ${rep.items.length} puntos` };
                return {
                    ok: true, report_id: rep.id, puntos: rep.items.length,
                    siguiente: `Dile al usuario que en el backoffice el juego «${g.name}» tiene la etiqueta «${rep.items.length} por validar»: al pulsarla responde Sí, No o Corrección a cada punto y te avisa. Mientras tanto no apliques los cambios propuestos. Luego lee las respuestas con «ver_validacion».`,
                };
            }),
        },
        {
            name: 'ver_validacion', title: 'Leer lo validado y el historial del juego', readOnly: true,
            description: 'Devuelve los informes del juego con las respuestas del usuario (sí / no / corrección y su nota), el historial ya aplicado (también el heredado del juego del que se copió) y los criterios de la casa. Léelo antes de trabajar en un juego para no volver a proponer lo que ya rechazó. Después de aplicar un informe respondido (los «sí» tal cual, las correcciones como diga la nota, los «no» se deshacen o no se hacen), llama con «aplicado» = su report_id para cerrarlo.',
            inputSchema: { type: 'object', properties: { game_id: { type: 'string', description: 'id del juego' }, aplicado: { type: 'string', description: 'Opcional: report_id del informe que ya has aplicado (lo cierra y quita la etiqueta del juego)' } }, required: ['game_id'] },
            run: (a, ctx) => wrap(() => {
                const g = getGame(a.game_id);
                let cerrado;
                if (str(a.aplicado)) {
                    cerrado = markApplied(str(a.aplicado), g.id).id;
                    ctx.mutated = true;
                    ctx.log = { gameId: g.id, gameName: g.name, summary: 'Informe aplicado y cerrado' };
                }
                const reps = reportsOf(g.id);
                const open = reps.filter(r => r.status !== 'applied');
                const hist = reps.filter(r => r.status === 'applied');
                return {
                    game: g.name,
                    ...(cerrado ? { cerrado } : {}),
                    por_responder: open.filter(r => r.status === 'pending').map(forClaude),
                    respondidos: open.filter(r => r.status === 'answered').map(forClaude),
                    historial: hist.map(forClaude),
                    criterios_de_la_casa: criteria().map(c => c.text),
                    siguiente: open.some(r => r.status === 'answered')
                        ? 'Aplica los informes respondidos: los «sí» tal cual, las correcciones como dice su nota, los «no» se deshacen (o no se hacen). Luego cierra cada uno con «aplicado» y cuenta al usuario qué has hecho.'
                        : open.length ? 'El usuario aún está validando: espera a que te avise.' : 'No hay nada pendiente. Ten en cuenta el historial y los criterios: no vuelvas a proponer lo que ya rechazó.',
                };
            }),
        },
    ];
}

// ───────────────── backoffice (con sesión) ─────────────────

router.get('/claude/reports/:gameId', (req, res) => {
    res.json({ reports: reportsOf(req.params.gameId).filter(r => r.status !== 'applied'), history: reportsOf(req.params.gameId).filter(r => r.status === 'applied').length });
});
router.put('/claude/reports/:id', (req, res) => {
    try { res.json(answerReport(req.params.id, req.body && req.body.answers)); }
    catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});
router.get('/claude/criteria', (req, res) => res.json({ criteria: criteria() }));
router.delete('/claude/criteria/:id', (req, res) => {
    const c = criteria();
    const i = c.findIndex(x => x.id === req.params.id);
    if (i < 0) return res.status(404).json({ error: 'No existe' });
    const [gone] = c.splice(i, 1);
    writeSetting('claude_criterios', c);
    // El informe del que salió deja de marcarlo como «siempre»
    if (gone.ref) {
        const [rid, n] = gone.ref.split('#');
        const rep = getReport(rid);
        if (rep) {
            const it = rep.items.find(x => x.n === Number(n));
            if (it) { it.siempre = false; delete it.criterio; db.prepare('UPDATE claude_reports SET items = ? WHERE id = ?').run(JSON.stringify(rep.items), rid); }
        }
    }
    res.json({ ok: true });
});

module.exports = { router, makeTools, pendingByGame, copyHistory, criteriaText, criteria, createReport, answerReport };
