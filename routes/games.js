// CRUD de juegos + rondas + preguntas (spec §10.3).
// Diseño: una sola "router factory" para que server.js sólo monte /api -> require('./routes/games').

const express = require('express');
const crypto = require('crypto');
const { db, DEFAULT_GAME_ID } = require('../db');
const auth = require('../auth');

const QuestionValidation = require('../public/shared/question-validation.js');
const Cifras = require('../public/shared/cifras.js');
const Letras = require('../public/shared/letras.js');
const LetrasDict = require('../letras-dict.js');
const ClaudeReports = require('./claude-reports');

const router = express.Router();

// Escaleta en directo: cuando el backoffice cambia las rondas o sus preguntas (orden, nuevas,
// borradas, nombres, importar Excel), los coordinadores abiertos recargan su lista de rondas solos.
router.use((req, res, next) => {
    if (req.method === 'GET') return next();
    let gameId = null;
    try {
        let m;
        if ((m = /^\/games\/([^/]+)\/(rounds|import-excel)/.exec(req.path))) gameId = m[1];
        else if ((m = /^\/rounds\/([^/]+)/.exec(req.path))) gameId = (db.prepare('SELECT game_id FROM rounds WHERE id = ?').get(m[1]) || {}).game_id;
        else if ((m = /^\/questions\/([^/]+)/.exec(req.path))) gameId = (db.prepare('SELECT r.game_id FROM questions q JOIN rounds r ON r.id = q.round_id WHERE q.id = ?').get(m[1]) || {}).game_id;
    } catch (e) { gameId = null; }
    if (gameId) res.on('finish', () => { if (res.statusCode < 400) require('../sockets/game').roundsChanged(gameId); });
    // Fotos que cambiaron de formato con «Reducir fotos pesadas»: la URL vieja no vuelve a entrar
    if (/^\/(games|rounds|questions|import)/.test(req.path)) res.on('finish', () => {
        if (res.statusCode < 400) { try { require('./media-reduce').fixMovedRefs(); } catch (e) { console.error('[fotos] ' + e.message); } }
    });
    next();
});

// Genera un ID corto, legible y sin colisiones para juegos/rondas/preguntas.
const newId = (prefix) => `${prefix}_${crypto.randomBytes(4).toString('hex')}`;

// Parsea JSON guardado en columnas TEXT sin reventar si está vacío o malformado.
function parseJsonField(value, fallback = null) {
    if (value == null || value === '') return fallback;
    try { return JSON.parse(value); } catch { return fallback; }
}

// Celdas de opciones → lista sin huecos + correspondencia columna → posición en la lista
function compactColumns(cells) {
    const list = [], colToIdx = {};
    cells.forEach((v, col) => {
        const t = String(v === undefined || v === null ? '' : v).trim();
        if (t) { colToIdx[col] = list.length; list.push(t); }
    });
    return { list, colToIdx };
}

// Código de acceso: sin espacios; vacío = sin código
function cleanCode(v) {
    const s = String(v === undefined || v === null ? '' : v).trim();
    return s || null;
}

// Lista de posiciones de una celda de Excel ("1,3", "1;3", "1 3"…) → índices base 0 válidos.
// En un Excel en español "1,3" se guarda como el NÚMERO 1,3 (1.3): también se acepta.
// Cada posición es de una cifra (máximo 5 opciones), así que cualquier no-dígito separa.
function parseIndexList(cell, max) {
    if (cell === '' || cell === null || cell === undefined) return [];
    const nums = String(cell).split(/\D+/).filter(Boolean).map(n => Number(n) - 1);
    return [...new Set(nums)].filter(n => Number.isInteger(n) && n >= 0 && n < max);
}

// Hidrata un juego con sus rondas/preguntas en una sola estructura anidada (usado por GET /api/games/:id).
function loadGameTree(gameId) {
    const game = db.prepare('SELECT * FROM games WHERE id = ?').get(gameId);
    if (!game) return null;
    game.theme = parseJsonField(game.theme, null);

    const rounds = db.prepare('SELECT * FROM rounds WHERE game_id = ? ORDER BY sort_order, id').all(gameId);
    for (const r of rounds) {
        r.config = parseJsonField(r.config, {});
        r.questions = db.prepare('SELECT * FROM questions WHERE round_id = ? ORDER BY sort_order, id').all(r.id);
        for (const q of r.questions) {
            q.content = parseJsonField(q.content, {});
            q.config = parseJsonField(q.config, {});
        }
    }
    game.rounds = rounds;
    return game;
}

// ───────────────── GAMES ─────────────────

router.get('/games', (req, res) => {
    const rows = db.prepare('SELECT id, name, date, status, note, theme, access_code, created_at, created_by FROM games ORDER BY created_at DESC').all();
    // Informes de Claude por validar (etiqueta «N por validar» / «Validado» en la lista)
    const pend = ClaudeReports.pendingByGame();
    rows.forEach(r => {
        r.theme = parseJsonField(r.theme, null);
        if (pend[r.id]) { r.claude_pending = pend[r.id].pending; r.claude_answered = pend[r.id].answered; }
    });
    res.json(rows);
});

router.post('/games', (req, res) => {
    const { name, date, status, note, theme, access_code } = req.body || {};
    if (!name || !name.trim()) return res.status(400).json({ error: 'name requerido' });
    const id = newId('g');
    db.prepare(`
        INSERT INTO games (id, name, date, status, note, theme, access_code)
        VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(
        id,
        name.trim(),
        date || null,
        status || 'draft',
        note || null,
        theme ? JSON.stringify(theme) : null,
        cleanCode(access_code)
    );
    res.status(201).json(loadGameTree(id));
});

router.get('/games/:id', (req, res) => {
    const game = loadGameTree(req.params.id);
    if (!game) return res.status(404).json({ error: 'no encontrado' });
    res.json(game);
});

router.put('/games/:id', (req, res) => {
    const existing = db.prepare('SELECT id FROM games WHERE id = ?').get(req.params.id);
    if (!existing) return res.status(404).json({ error: 'no encontrado' });
    const { name, date, status, note, theme, access_code } = req.body || {};

    if (status === 'published') {
        const game = loadGameTree(req.params.id);
        const incompleteList = [];
        for (const round of (game.rounds || [])) {
            (round.questions || []).forEach((q, qIdx) => {
                const content = typeof q.content === 'string' ? parseJsonField(q.content, {}) : (q.content || {});
                const v = QuestionValidation.isComplete(round.type, content);
                if (!v.complete) {
                    // Número por posición (como en el backoffice), no por sort_order (puede tener huecos)
                    incompleteList.push({ round: round.name, question: qIdx + 1, type: round.type, missing: v.missing });
                }
            });
        }
        if (incompleteList.length > 0) {
            return res.status(400).json({ error: 'incomplete_questions', incomplete: incompleteList });
        }
    }

    db.prepare(`
        UPDATE games SET
            name   = COALESCE(?, name),
            status = COALESCE(?, status),
            theme  = COALESCE(?, theme)
        WHERE id = ?
    `).run(
        name ?? null,
        status ?? null,
        theme !== undefined ? JSON.stringify(theme) : null,
        req.params.id
    );
    // Fecha, nota y código: si vienen en la petición se guardan tal cual (vacío = quitarlos)
    const body = req.body || {};
    if ('date' in body) db.prepare('UPDATE games SET date = ? WHERE id = ?').run(date || null, req.params.id);
    if ('note' in body) db.prepare('UPDATE games SET note = ? WHERE id = ?').run(note || null, req.params.id);
    if ('access_code' in body) db.prepare('UPDATE games SET access_code = ? WHERE id = ?').run(cleanCode(access_code), req.params.id);
    res.json(loadGameTree(req.params.id));
});

router.delete('/games/:id', (req, res) => {
    if (req.params.id === DEFAULT_GAME_ID) {
        return res.status(400).json({ error: 'No se puede eliminar el juego por defecto' });
    }
    const info = db.prepare('DELETE FROM games WHERE id = ?').run(req.params.id);
    if (info.changes === 0) return res.status(404).json({ error: 'no encontrado' });
    res.status(204).end();
});

// Duplicar juego completo: copia game + rondas + preguntas con nuevos IDs (spec §5.1).
// Se hace en una sola transacción para que sea atómico.
router.post('/games/:id/duplicate', (req, res) => {
    const sourceId = req.params.id;
    const source = db.prepare('SELECT * FROM games WHERE id = ?').get(sourceId);
    if (!source) return res.status(404).json({ error: 'no encontrado' });

    const newGameId = newId('g');
    const insertGame = db.prepare(`
        INSERT INTO games (id, name, date, status, note, theme, access_code)
        VALUES (?, ?, ?, 'draft', ?, ?, ?)
    `);
    const insertRound = db.prepare(`
        INSERT INTO rounds (id, game_id, name, type, sort_order, config)
        VALUES (?, ?, ?, ?, ?, ?)
    `);
    const insertQ = db.prepare(`
        INSERT INTO questions (id, round_id, sort_order, content, media_url, config)
        VALUES (?, ?, ?, ?, ?, ?)
    `);
    const rounds = db.prepare('SELECT * FROM rounds WHERE game_id = ? ORDER BY sort_order, id').all(sourceId);

    db.transaction(() => {
        insertGame.run(newGameId, `${source.name} (copia)`, source.date, source.note, source.theme, source.access_code);
        for (const r of rounds) {
            const newRoundId = newId('r');
            insertRound.run(newRoundId, newGameId, r.name, r.type, r.sort_order, r.config);
            const qs = db.prepare('SELECT * FROM questions WHERE round_id = ? ORDER BY sort_order, id').all(r.id);
            for (const q of qs) {
                insertQ.run(newId('q'), newRoundId, q.sort_order, q.content, q.media_url, q.config);
            }
        }
        ClaudeReports.copyHistory(sourceId, newGameId); // lo validado con Claude sigue valiendo en la copia
    })();

    res.status(201).json(loadGameTree(newGameId));
});

// ───────────────── EXPORT EXCEL ─────────────────

function contentToRow(typeDef, roundName, question, round) {
    const c = question.content || {};
    const qCfg = question.config || {};

    switch (typeDef.type) {
        case 'multirespuesta': {
            const opts = c.options || [];
            const rawCorrect = Array.isArray(c.correct) ? c.correct : (c.correct !== undefined ? [c.correct] : []);
            const correct = rawCorrect.map(i => i + 1).join(',');
            return [roundName, c.statement || '', opts[0] || '', opts[1] || '', opts[2] || '', opts[3] || '', opts[4] || '', correct, c.explanation || '', qCfg.time || '', ownPts(typeDef.type, qCfg, round), ownExtra(qCfg), qCfg.penalty || ''];
        }
        case 'pulsador': {
            const hints = c.hints || [];
            return [roundName, c.statement || '', c.answer || '', hints[0] || '', hints[1] || '', qCfg.time || '', ownPts(typeDef.type, qCfg, round), qCfg.penalty || ''];
        }
        case 'precio':
            return [roundName, c.statement || '', c.correct_value ?? '', c.image || '', qCfg.time || '', ownPts(typeDef.type, qCfg, round)];
        case 'boom': {
            const items = c.items || [];
            const rawOrder = Array.isArray(c.correct_order) ? c.correct_order : (c.correct_order !== undefined ? [c.correct_order] : []);
            const order = rawOrder.map(i => i + 1).join(',');
            return [roundName, c.statement || '', items[0] || '', items[1] || '', items[2] || '', items[3] || '', items[4] || '', order, qCfg.time || '', ownPts(typeDef.type, qCfg, round), ownExtra(qCfg)];
        }
        case 'ruleta':
            return [roundName, c.hint || '', c.phrase || '', ownPts(typeDef.type, qCfg, round), ownExtra(qCfg)];
        case 'imagen':
            return [roundName, c.statement || '', c.answer || '', c.image || '', ownPts(typeDef.type, qCfg, round)];
        case 'imagen_fija': {
            const hasVideo = !!c.video;
            return [roundName, c.statement || '', hasVideo ? '' : (c.image || ''), hasVideo ? c.video : '', c.answer || '', c.buzzer_enabled === false ? 'no' : 'si', hasVideo ? (c.autoplay === false ? 'no' : 'si') : '', hasVideo ? (c.loop ? 'si' : 'no') : '', qCfg.time || '', ownPts(typeDef.type, qCfg, round)];
        }
        case 'cancion':
            return [roundName, c.statement || '', c.answer || '', c.image || '', c.audio || '', c.initial_chaos ?? 100, c.chaos ? 'si' : 'no', ownPts(typeDef.type, qCfg, round)];
        case 'aclara':
            return [roundName, c.statement || '', c.image || '', c.answer || '', c.effect === 'blur' ? 'desenfoque' : 'pixelado', c.mode === 'manual' ? 'a mano' : 'sola', c.duration || 30, ownPts(typeDef.type, qCfg, round)];
        case 'letras':
            return [roundName, Array.isArray(c.letters) ? c.letters.join(' ') : '', Array.isArray(c.letters) ? c.letters.length : '', qCfg.time || '', ownPts(typeDef.type, qCfg, round), ownExtra(qCfg)];
        case 'cifras':
            return [roundName, c.target ?? '', Array.isArray(c.numbers) ? c.numbers.join(' ') : '', c.level || '', c.useAll ? 'si' : 'no', qCfg.time || '', ownPts(typeDef.type, qCfg, round), ownExtra(qCfg)];
        case 'pictionary': {
            const rc = (round && round.config) || {};
            return [roundName, c.word || '', c.category || '', rc.picMode === 'ipad' ? 'ipad' : 'equipo', rc.picTurns === 'manual' ? 'coordinador' : 'auto',
                rc.picDrawerPoints || 0, qCfg.time || '', ownPts(typeDef.type, qCfg, round), ownExtra(qCfg)];
        }
        case 'tabu': {
            const rc = (round && round.config) || {};
            return [roundName, c.word || '', Array.isArray(c.taboo) ? c.taboo.join(', ') : '', c.category || '', rc.picMode === 'ipad' ? 'organizacion' : 'equipo', rc.picTurns === 'manual' ? 'coordinador' : 'auto',
                rc.picDrawerPoints ?? '', qCfg.time || '', ownPts(typeDef.type, qCfg, round), ownExtra(qCfg)];
        }
        case 'otras':
            return [roundName, c.statement || '', c.image || '', c.answer || '', c.answer_image || '', ownPts(typeDef.type, qCfg, round)];
        case 'identidad': {
            const pairs = Array.isArray(c.pairs) ? c.pairs : [];
            if (pairs.length === 0) return [[roundName, c.statement || '', '', '', '', '', c.explanation || '', ownPts(typeDef.type, qCfg, round), qCfg.time || '']];
            return pairs.map((p, idx) => {
                const l = p.left || {}, r = p.right || {};
                if (idx === 0) return [roundName, c.statement || '', l.image || '', l.text || '', r.image || '', r.text || '', c.explanation || '', ownPts(typeDef.type, qCfg, round), qCfg.time || ''];
                return [roundName, '', l.image || '', l.text || '', r.image || '', r.text || '', '', '', ''];
            });
        }
        case 'abierta': {
            const subs = Array.isArray(c.subs) ? c.subs : [];
            const head = [roundName, c.statement || ''];
            const cfgCols = [c.time || '', ownPts(typeDef.type, qCfg, round), ownExtra(qCfg)];
            if (subs.length === 0) return [[...head, '', '', '', ...cfgCols]];
            return subs.map((s, idx) => idx === 0
                ? [...head, s.text || '', s.answer || '', s.alts || '', ...cfgCols]
                // sin enunciado en las siguientes: si la pregunta no tiene enunciado general, la fila
                // vacía de enunciado sigue siendo de la misma pregunta
                : [roundName, '', s.text || '', s.answer || '', s.alts || '', '', '', '']);
        }
        default:
            return [roundName];
    }
}

// ── Shared instruction rows for template & export ──
const ALL_TYPES = ['multirespuesta', 'pulsador', 'precio', 'boom', 'ruleta', 'imagen', 'imagen_fija', 'cancion', 'identidad', 'aclara', 'abierta', 'pictionary', 'tabu', 'cifras', 'letras', 'otras'];

function buildInstructionRows() {
    const rows = [
        ['INSTRUCCIONES — Plantilla de importación GameShow'],
        [],
        ['ESTRUCTURA DEL FICHERO:'],
        ['  - Hoja "Configuración" (opcional): tema del juego (logo, colores, fondos, logos/fondos por tipo).'],
        ['    Si se incluye, REEMPLAZA el tema del juego destino al importar.'],
        ['  - Hoja "Rondas" (opcional pero recomendada): define rondas con tipo, config, logo y fondo.'],
        ['    Columnas: nombre, tipo, tiempo, puntos, extra_mas_rapido, penalizacion, logo, fondo.'],
        ['    Si no se incluye, las rondas se crean automáticamente desde las pestañas de preguntas.'],
        ['  - Pestañas de prueba: una por tipo. La columna "ronda" referencia la ronda por nombre.'],
        [],
        ['REGLAS GENERALES:'],
        ['1. La columna "ronda" es OBLIGATORIA en cada pestaña: cada nombre único crea una ronda nueva.'],
        ['2. Reimportar el mismo fichero DUPLICA las rondas (no machaca las existentes).'],
        ['3. Las columnas de media (imagen, audio, video) esperan la ruta del archivo'],
        ['   ya subido en el servidor (ej: /uploads/images/foto.jpg).'],
        ['   Suba los archivos desde el admin ANTES de importar el Excel.'],
        ['4. Los campos de configuración (tiempo, puntos, etc.) son opcionales.'],
        ['   Si se omiten, se usan los valores por defecto.'],
        ['5. Las filas sin datos obligatorios (ej: imagen sin respuesta) se omiten silenciosamente.'],
        [],
        ['PUNTOS:'],
        ['  "puntos" = lo máximo que da acertar (por defecto 500). En las pruebas con tiempo, la mitad es fija y la otra mitad'],
        ['  según la rapidez. Pulsador y pruebas sin tiempo dan los puntos enteros.'],
        ['  "extra_mas_rapido" = si/no: +10 % para el más rápido de los que aciertan (por defecto si). En una pregunta, vacío = el de la ronda.'],
        ['  Los Excel antiguos (columnas "puntos_base" y "bonus_max") se siguen pudiendo importar: los puntos se suman.'],
        [],
        ['HOJA "CONFIGURACIÓN" — campos (col A) y valores (col B):'],
        ['  logo — URL del logo del juego (ej: /uploads/images/logo.png)'],
        ['  color_primario — color hex (ej: #00d4ff)'],
        ['  color_secundario — color hex (ej: #fbbf24)'],
        ['  fondo_tipo — none, color, gradient o image'],
        ['  fondo_color — color hex (si fondo_tipo=color)'],
        ['  fondo_gradiente — preset (nightSky, ocean, etc.) o CSS custom (si fondo_tipo=gradient)'],
        ['  fondo_imagen — URL de imagen (si fondo_tipo=image)'],
        ['  fondo_aplicar_a_todo — si/no: aplica el fondo global a todas las pruebas'],
        ['  fondo_home — URL de imagen de fondo del Home'],
        ['  tipo_{tipo}_logo — logo por tipo de prueba (ej: tipo_pulsador_logo)'],
        ['  tipo_{tipo}_fondo — fondo por tipo de prueba (ej: tipo_pulsador_fondo)'],
        [],
        ['TIPOS DE PRUEBA:'],
    ];
    EXCEL_TYPE_DEFS.forEach(d => {
        rows.push(['  - ' + d.sheet + ' (' + d.type + ')']);
    });
    rows.push([], ['NOTAS POR TIPO:']);
    rows.push(['  Multirespuesta: "correctas" = números de opción separados por coma (ej: 1,3). Opciones 4 y 5 son opcionales.']);
    rows.push(['  Pulsador: pistas son opcionales.']);
    rows.push(['  Boom: "orden_correcto" = orden de los elementos separado por coma (ej: 3,1,2,4).']);
    rows.push(['  Ruleta: "pista" es la categoría/pista mostrada al público. "frase" se revela letra a letra.']);
    rows.push(['  Imagen: solo enunciado + respuesta + ruta imagen. La cuadrícula se ajusta en el admin.']);
    rows.push(['  Imagen Fija: usar columna "imagen" O "video" (no ambas). "pulsador": "no" para desactivar.']);
    rows.push(['  Imagen se aclara: "efecto" pixelado o desenfoque; "modo" sola (se aclara en los "segundos" indicados) o a mano.']);
    rows.push(['    "autoplay" y "loop": "si"/"no" (solo aplican con vídeo).']);
    rows.push(['  Cancion: audio = mp3 de la biblioteca; caos si/no (defecto no: suena tal cual); caos_inicial = intensidad al encenderlo (0-100, defecto 100).']);
    rows.push(['  Identidad: una fila por pareja. La 1ª fila lleva enunciado, explicación y config; las siguientes dejan enunciado vacío.']);
    rows.push(['    Cada lado (izq/der) necesita imagen O texto (o ambos). Las imágenes son rutas ya subidas.']);
    rows.push(['  Respuesta abierta: una fila por subpregunta (todas se lanzan a la vez). La 1ª fila lleva el enunciado general (opcional), tiempo, puntos y extra.']);
    rows.push(['    "otras_validas": todas en una celda separadas por / (ej: Miguel de Cervantes / el manco de Lepanto). Da igual mayúsculas, tildes y signos.']);
    rows.push(['    "tiempo" vacío = sin cuenta atrás (modo «Lo sabe no lo sabe»). Para otra pregunta en la misma ronda, escribe su enunciado general.']);
    rows.push(['    Puntos: cada equipo se lleva la parte proporcional de lo que acierta; el que más acierta (empate: el que envió antes) gana además el extra (+10 %).']);
    rows.push(['  Letras: una fila por pregunta. "letras" = de 4 a 12 letras (ej: A E R T S O L M N o AERTSOLMN). Con "letras" vacía y "num_letras" (4-12), el programa las inventa al importar.']);
    rows.push(['    Vale cualquier palabra del diccionario (también plurales y femeninos; no los verbos conjugados). El coordinador confirma cada palabra al corregir.']);
    rows.push(['    Puntos: (mitad fija + mitad por rapidez) × letras ÷ letras de la palabra válida más larga; la más larga gana el extra. "tiempo" vacío = el de la ronda (60 s por defecto).']);
    rows.push(['  Cifras: una fila por pregunta. "objetivo" = número al que hay que llegar; "numeros" = de 2 a 7 números separados por espacio o coma (ej: 1 4 7 9 25 100).']);
    rows.push(['    Con "objetivo" y "numeros" vacíos y "nivel" (facil, medio o dificil), el programa los inventa al importar (siempre con solución exacta).']);
    rows.push(['    "usar_todas": si = hay que usar todos los números (por defecto no). "tiempo" vacío = el de la ronda (por defecto 60; en la hoja Rondas, 0 = sin límite).']);
    rows.push(['    Puntos: exacto = todos (mitad fija + mitad por rapidez); cada unidad de distancia quita un 10 % (a 10 o más, nada). El más cercano gana el extra.']);
    rows.push(['  Pictionary: una fila por palabra (cada pregunta es una palabra y dibuja un equipo distinto). "categoria" es opcional y la ven todos.']);
    rows.push(['    "quien_dibuja": equipo (cada palabra la dibuja un equipo en su iPad; los demás adivinan) o ipad (una pizarra fija enlazada por QR; adivinan todos y quien dibuja no suma).']);
    rows.push(['    "turnos": auto (el programa propone a quién le toca: todos dibujan antes de repetir) o coordinador (lo elige el coordinador en cada palabra).']);
    rows.push(['    "puntos_dibuja": puntos para el equipo que dibuja cuando alguien acierta (0 = ninguno). quien_dibuja, turnos y puntos_dibuja son de la ronda: vale lo de la 1ª fila que los tenga.']);
    rows.push(['    "tiempo": segundos por palabra (vacío = el de la ronda; en la hoja Rondas, 0 = sin límite; por defecto 60). Mientras alguien responde, el tiempo se para.']);
    rows.push(['  Tabú: una fila por palabra. "prohibidas" = las palabras tabú en una celda separadas por comas (ej: blanco, frío, invierno, copo). "categoria" es opcional.']);
    rows.push(['    "quien_explica": equipo (un equipo explica desde su iPad; los demás pulsan) u organizacion (lee una persona de la organización desde un iPad fijo; pulsan todos).']);
    rows.push(['    "turnos" como en Pictionary. "puntos_explica": puntos para el equipo que explica si alguien acierta (vacío = la mitad de los puntos); con «¡Tabú!» los pierde.']);
    rows.push(['  Otras pruebas: pruebas de sala sin iPads (patata caliente, refranes…). Una fila por pregunta; todo opcional: "instrucciones", "imagen", "respuesta", "imagen_respuesta" y "puntos" (vacío = los de la ronda).']);
    rows.push(['    Una ronda sin preguntas (solo el logo) se crea desde la hoja Rondas. En el coordinador se marca quién gana y se le suman los puntos de la pregunta o de la ronda.']);
    return rows;
}

// ── Theme ↔ Config sheet helpers ──

function themeToConfigRows(theme) {
    if (!theme) return [];
    const rows = [];
    const add = (field, val) => { if (val !== undefined && val !== null && val !== '') rows.push([field, val]); };
    add('logo', theme.logo);
    add('logo_cliente', theme.clientLogo);
    add('color_primario', theme.primaryColor);
    add('color_secundario', theme.secondaryColor);
    add('fondo_tipo', theme.backgroundType);
    add('fondo_color', theme.backgroundColor);
    add('fondo_gradiente', theme.backgroundGradient);
    add('fondo_imagen', theme.backgroundImage);
    add('fondo_aplicar_a_todo', theme.backgroundApplyToAll ? 'si' : 'no');
    add('fondo_home', theme.homeBackground);
    if (theme.types) {
        for (const t of ALL_TYPES) {
            const td = theme.types[t];
            if (!td) continue;
            add('tipo_' + t + '_logo', td.logo);
            add('tipo_' + t + '_fondo', td.background);
        }
    }
    return rows;
}

function configRowsToTheme(rows) {
    const map = {};
    for (const row of rows) {
        const field = String(row[0] || '').trim();
        const val = String(row[1] || '').trim();
        if (field && val) map[field] = val;
    }
    const theme = {};
    if (map.logo) theme.logo = map.logo;
    if (map.logo_cliente) theme.clientLogo = map.logo_cliente;
    if (map.color_primario) theme.primaryColor = map.color_primario;
    if (map.color_secundario) theme.secondaryColor = map.color_secundario;
    if (map.fondo_tipo && map.fondo_tipo !== 'none') {
        theme.backgroundType = map.fondo_tipo;
        if (map.fondo_tipo === 'color' && map.fondo_color) theme.backgroundColor = map.fondo_color;
        if (map.fondo_tipo === 'gradient' && map.fondo_gradiente) theme.backgroundGradient = map.fondo_gradiente;
        if (map.fondo_tipo === 'image' && map.fondo_imagen) theme.backgroundImage = map.fondo_imagen;
    }
    if (map.fondo_aplicar_a_todo === 'si') theme.backgroundApplyToAll = true;
    if (map.fondo_home) theme.homeBackground = map.fondo_home;
    const types = {};
    for (const t of ALL_TYPES) {
        const logo = map['tipo_' + t + '_logo'];
        const bg = map['tipo_' + t + '_fondo'];
        if (logo || bg) {
            types[t] = {};
            if (logo) types[t].logo = logo;
            if (bg) types[t].background = bg;
        }
    }
    if (Object.keys(types).length) theme.types = types;
    return Object.keys(theme).length ? theme : null;
}

router.get('/games/:id/export-excel', (req, res) => {
    let XLSX;
    try { XLSX = require('xlsx'); } catch { return res.status(500).json({ error: 'Módulo xlsx no instalado' }); }

    const game = loadGameTree(req.params.id);
    if (!game) return res.status(404).json({ error: 'juego no encontrado' });

    const wb = XLSX.utils.book_new();

    // Sheet 1: Instructions
    const wsInstr = XLSX.utils.aoa_to_sheet(buildInstructionRows());
    wsInstr['!cols'] = [{ wch: 90 }];
    XLSX.utils.book_append_sheet(wb, wsInstr, 'Instrucciones');

    // Sheet 2: Configuration (game theme)
    const configRows = themeToConfigRows(game.theme);
    const wsConfig = XLSX.utils.aoa_to_sheet([
        ['Configuración del juego'],
        [],
        ['campo', 'valor'],
        ...configRows,
    ]);
    wsConfig['!cols'] = [{ wch: 30 }, { wch: 50 }];
    XLSX.utils.book_append_sheet(wb, wsConfig, 'Configuración');

    // Sheet 3: Rounds
    const ROUND_COLUMNS = ['nombre', 'tipo', 'tiempo', 'puntos', 'extra_mas_rapido', 'penalizacion', 'logo', 'fondo'];
    const roundRows = game.rounds.map(r => {
        const cfg = r.config || {};
        return [r.name, r.type, cfg.time ?? '', QuestionValidation.roundPoints(r.type, cfg), QuestionValidation.fastestExtraOf({}, cfg) ? 'si' : 'no', cfg.penalty ?? '', cfg.logo || '', cfg.background || ''];
    });
    const wsRondas = XLSX.utils.aoa_to_sheet([
        ['Rondas'],
        [],
        ROUND_COLUMNS,
        ...roundRows,
    ]);
    wsRondas['!cols'] = ROUND_COLUMNS.map(() => ({ wch: 18 }));
    XLSX.utils.book_append_sheet(wb, wsRondas, 'Rondas');

    // Sheets 4+: one per type with question data
    const byType = {};
    for (const round of game.rounds) {
        if (!byType[round.type]) byType[round.type] = [];
        byType[round.type].push(round);
    }

    EXCEL_TYPE_DEFS.forEach(d => {
        const dataRows = [];
        const rounds = byType[d.type] || [];
        for (const round of rounds) {
            for (const q of (round.questions || [])) {
                const row = contentToRow(d, round.name, q, round);
                if (Array.isArray(row[0])) dataRows.push(...row); else dataRows.push(row);
            }
        }
        const wsData = XLSX.utils.aoa_to_sheet([
            [d.sheet + ' (' + d.type + ')'],
            [],
            d.columns,
            ...dataRows,
        ]);
        wsData['!cols'] = d.columns.map(() => ({ wch: 18 }));
        XLSX.utils.book_append_sheet(wb, wsData, d.sheet);
    });

    const buf = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
    const safeName = (game.name || 'juego').replace(/[^a-zA-Z0-9áéíóúñÁÉÍÓÚÑ _-]/g, '').trim() || 'juego';
    res.setHeader('Content-Disposition', `attachment; filename="${safeName}.xlsx"`);
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.send(buf);
});

// ───────────────── ROUNDS ─────────────────

router.get('/games/:id/rounds', (req, res) => {
    const rounds = db.prepare('SELECT * FROM rounds WHERE game_id = ? ORDER BY sort_order, id').all(req.params.id);
    for (const r of rounds) r.config = parseJsonField(r.config, {});
    res.json(rounds);
});

router.post('/games/:id/rounds', (req, res) => {
    const game = db.prepare('SELECT id FROM games WHERE id = ?').get(req.params.id);
    if (!game) return res.status(404).json({ error: 'juego no encontrado' });

    const { name, type, sort_order, config } = req.body || {};
    if (!name || !type) return res.status(400).json({ error: 'name y type son obligatorios' });

    const id = newId('r');
    // Si no llega sort_order, ponemos la nueva ronda al final.
    const order = Number.isFinite(sort_order)
        ? sort_order
        : (db.prepare('SELECT COALESCE(MAX(sort_order), -1) + 1 AS next FROM rounds WHERE game_id = ?').get(req.params.id).next);

    db.prepare(`
        INSERT INTO rounds (id, game_id, name, type, sort_order, config)
        VALUES (?, ?, ?, ?, ?, ?)
    `).run(id, req.params.id, name, type, order, config ? JSON.stringify(config) : null);

    res.status(201).json({ ...db.prepare('SELECT * FROM rounds WHERE id = ?').get(id), config: config || {} });
});

router.put('/rounds/:id', (req, res) => {
    const existing = db.prepare('SELECT id FROM rounds WHERE id = ?').get(req.params.id);
    if (!existing) return res.status(404).json({ error: 'no encontrada' });

    const { name, type, sort_order, config } = req.body || {};
    if (type) {
        const cur = db.prepare('SELECT type FROM rounds WHERE id = ?').get(req.params.id);
        const nQ = db.prepare('SELECT COUNT(*) AS n FROM questions WHERE round_id = ?').get(req.params.id).n;
        if (cur && cur.type !== type && nQ > 0) {
            return res.status(400).json({ error: 'No se puede cambiar el tipo de una ronda que ya tiene preguntas (serían incompatibles). Crea una ronda nueva o borra antes sus preguntas.' });
        }
    }
    db.prepare(`
        UPDATE rounds SET
            name       = COALESCE(?, name),
            type       = COALESCE(?, type),
            sort_order = COALESCE(?, sort_order),
            config     = COALESCE(?, config)
        WHERE id = ?
    `).run(
        name ?? null,
        type ?? null,
        sort_order ?? null,
        config !== undefined ? JSON.stringify(config) : null,
        req.params.id
    );
    const row = db.prepare('SELECT * FROM rounds WHERE id = ?').get(req.params.id);
    row.config = parseJsonField(row.config, {});
    res.json(row);
});

router.delete('/rounds/:id', (req, res) => {
    const info = db.prepare('DELETE FROM rounds WHERE id = ?').run(req.params.id);
    if (info.changes === 0) return res.status(404).json({ error: 'no encontrada' });
    res.status(204).end();
});

// Puntos de todo el juego de golpe: todas las rondas pasan a { points, fastestExtra } (fuera los
// puntos antiguos, base + bonus) y las preguntas dejan sus puntos propios para heredar los de la
// ronda. Con { allGames: true } se aplica a todos los juegos. La penalización y lo demás no se tocan.
router.put('/games/:id/points', (req, res) => {
    const { points, fastestExtra, allGames } = req.body || {};
    const pts = Math.round(Number(points));
    if (!isFinite(pts) || pts < 0 || pts > 100000) return res.status(400).json({ error: 'puntos no válidos' });
    const ids = allGames
        ? db.prepare('SELECT id FROM games').all().map(g => g.id)
        : (db.prepare('SELECT id FROM games WHERE id = ?').get(req.params.id) ? [req.params.id] : []);
    if (!ids.length) return res.status(404).json({ error: 'juego no encontrado' });
    const upR = db.prepare('UPDATE rounds SET config = ? WHERE id = ?');
    const upQ = db.prepare('UPDATE questions SET config = ? WHERE id = ?');
    let nRounds = 0, nQuestions = 0;
    db.transaction(() => {
        for (const gid of ids) {
            for (const r of db.prepare('SELECT id, config FROM rounds WHERE game_id = ?').all(gid)) {
                const cfg = parseJsonField(r.config, {}) || {};
                delete cfg.basePoints; delete cfg.bonusMax;
                cfg.points = pts;
                cfg.fastestExtra = fastestExtra !== false;
                upR.run(JSON.stringify(cfg), r.id);
                nRounds++;
                for (const q of db.prepare('SELECT id, config FROM questions WHERE round_id = ?').all(r.id)) {
                    const qc = parseJsonField(q.config, null);
                    if (!qc || !['basePoints', 'bonusMax', 'points', 'fastestExtra'].some(k => k in qc)) continue;
                    delete qc.basePoints; delete qc.bonusMax; delete qc.points; delete qc.fastestExtra;
                    upQ.run(Object.keys(qc).length ? JSON.stringify(qc) : null, q.id);
                    nQuestions++;
                }
            }
        }
    })();
    for (const gid of ids) require('../sockets/game').roundsChanged(gid);
    res.json({ games: ids.length, rounds: nRounds, questions: nQuestions });
});

// Reordenar rondas: recibe un array de IDs en el nuevo orden.
router.put('/games/:id/rounds/reorder', (req, res) => {
    const { order } = req.body || {};
    if (!Array.isArray(order)) return res.status(400).json({ error: 'order debe ser un array de IDs' });
    const update = db.prepare('UPDATE rounds SET sort_order = ? WHERE id = ? AND game_id = ?');
    db.transaction(() => {
        order.forEach((id, idx) => update.run(idx, id, req.params.id));
    })();
    const rounds = db.prepare('SELECT * FROM rounds WHERE game_id = ? ORDER BY sort_order, id').all(req.params.id);
    for (const r of rounds) r.config = parseJsonField(r.config, {});
    res.json(rounds);
});

// ───────────────── QUESTIONS ─────────────────

router.post('/rounds/:id/questions', (req, res) => {
    const round = db.prepare('SELECT id FROM rounds WHERE id = ?').get(req.params.id);
    if (!round) return res.status(404).json({ error: 'ronda no encontrada' });

    const { content, media_url, sort_order, config } = req.body || {};
    if (!content) return res.status(400).json({ error: 'content requerido' });

    const id = newId('q');
    const order = Number.isFinite(sort_order)
        ? sort_order
        : (db.prepare('SELECT COALESCE(MAX(sort_order), -1) + 1 AS next FROM questions WHERE round_id = ?').get(req.params.id).next);

    db.prepare(`
        INSERT INTO questions (id, round_id, sort_order, content, media_url, config)
        VALUES (?, ?, ?, ?, ?, ?)
    `).run(
        id,
        req.params.id,
        order,
        typeof content === 'string' ? content : JSON.stringify(content),
        media_url || null,
        config ? JSON.stringify(config) : null
    );

    const row = db.prepare('SELECT * FROM questions WHERE id = ?').get(id);
    row.content = parseJsonField(row.content, {});
    row.config = parseJsonField(row.config, {});
    res.status(201).json(row);
});

router.put('/questions/:id', (req, res) => {
    const existing = db.prepare('SELECT id FROM questions WHERE id = ?').get(req.params.id);
    if (!existing) return res.status(404).json({ error: 'no encontrada' });

    const { content, media_url, sort_order, config } = req.body || {};
    db.prepare(`
        UPDATE questions SET
            content    = COALESCE(?, content),
            sort_order = COALESCE(?, sort_order)
        WHERE id = ?
    `).run(
        content !== undefined ? (typeof content === 'string' ? content : JSON.stringify(content)) : null,
        sort_order ?? null,
        req.params.id
    );
    // Si vienen en la petición se guardan tal cual: así se puede quitar la imagen, el premio o los overrides
    const body = req.body || {};
    if ('media_url' in body) db.prepare('UPDATE questions SET media_url = ? WHERE id = ?').run(media_url || null, req.params.id);
    if ('config' in body) db.prepare('UPDATE questions SET config = ? WHERE id = ?').run(config && Object.keys(config).length ? JSON.stringify(config) : null, req.params.id);

    const row = db.prepare('SELECT * FROM questions WHERE id = ?').get(req.params.id);
    row.content = parseJsonField(row.content, {});
    row.config = parseJsonField(row.config, {});
    res.json(row);
});

router.delete('/questions/:id', (req, res) => {
    const info = db.prepare('DELETE FROM questions WHERE id = ?').run(req.params.id);
    if (info.changes === 0) return res.status(404).json({ error: 'no encontrada' });
    res.status(204).end();
});

// Reordenar preguntas dentro de una ronda.
router.put('/rounds/:id/questions/reorder', (req, res) => {
    const { order } = req.body || {};
    if (!Array.isArray(order)) return res.status(400).json({ error: 'order debe ser un array de IDs' });
    const update = db.prepare('UPDATE questions SET sort_order = ? WHERE id = ? AND round_id = ?');
    db.transaction(() => {
        order.forEach((id, idx) => update.run(idx, id, req.params.id));
    })();
    const qs = db.prepare('SELECT * FROM questions WHERE round_id = ? ORDER BY sort_order, id').all(req.params.id);
    for (const q of qs) { q.content = parseJsonField(q.content, {}); q.config = parseJsonField(q.config, {}); }
    res.json(qs);
});

// ───────────────── EXCEL IMPORT ─────────────────

const multer = require('multer');
const xlsxUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 10 * 1024 * 1024 } });

// Canonical type definitions: sheet name, type key, and columns.
// Single source of truth for importer (SHEET_TYPE_MAP + parseExcelSheet) AND template generator.
// NOTE: 'karaoke' se omite intencionalmente del round-trip Excel.
// La estructura de content (lyrics + colores + puntos) no encaja en el modelo
// tabular de las demás pruebas y su volumen es bajo. Si se importa un Excel
// con una hoja "karaoke_*", se ignorará silenciosamente igual que 'config.premio'.
const EXCEL_TYPE_DEFS = [
    { sheet: 'Multirespuesta', type: 'multirespuesta', columns: ['ronda', 'enunciado', 'opcion_1', 'opcion_2', 'opcion_3', 'opcion_4', 'opcion_5', 'correctas', 'explicacion', 'tiempo', 'puntos', 'extra_mas_rapido', 'penalizacion'] },
    { sheet: 'Pulsador',       type: 'pulsador',       columns: ['ronda', 'enunciado', 'respuesta', 'pista_1', 'pista_2', 'tiempo', 'puntos', 'penalizacion'] },
    { sheet: 'Precio Justo',   type: 'precio',         columns: ['ronda', 'enunciado', 'valor_correcto', 'imagen', 'tiempo', 'puntos'] },
    { sheet: 'Boom',           type: 'boom',            columns: ['ronda', 'enunciado', 'elemento_1', 'elemento_2', 'elemento_3', 'elemento_4', 'elemento_5', 'orden_correcto', 'tiempo', 'puntos', 'extra_mas_rapido'] },
    { sheet: 'Ruleta',         type: 'ruleta',          columns: ['ronda', 'pista', 'frase', 'puntos', 'sin_uso'] },
    { sheet: 'Imagen',         type: 'imagen',          columns: ['ronda', 'enunciado', 'respuesta', 'imagen', 'puntos'] },
    { sheet: 'Imagen Fija',    type: 'imagen_fija',     columns: ['ronda', 'enunciado', 'imagen', 'video', 'respuesta', 'pulsador', 'autoplay', 'loop', 'tiempo', 'puntos'] },
    { sheet: 'Cancion',        type: 'cancion',         columns: ['ronda', 'enunciado', 'respuesta', 'imagen', 'audio', 'caos_inicial', 'caos', 'puntos'] },
    { sheet: 'Identidad',      type: 'identidad',       columns: ['ronda', 'enunciado', 'izq_imagen', 'izq_texto', 'der_imagen', 'der_texto', 'explicacion', 'puntos', 'tiempo'] },
    { sheet: 'Imagen se aclara', type: 'aclara',        columns: ['ronda', 'enunciado', 'imagen', 'respuesta', 'efecto', 'modo', 'segundos', 'puntos'] },
    { sheet: 'Respuesta abierta', type: 'abierta',      columns: ['ronda', 'enunciado', 'subpregunta', 'respuesta', 'otras_validas', 'tiempo', 'puntos', 'extra_mas_rapido'] },
    { sheet: 'Letras',         type: 'letras',          columns: ['ronda', 'letras', 'num_letras', 'tiempo', 'puntos', 'extra_mas_rapido'] },
    { sheet: 'Cifras',         type: 'cifras',          columns: ['ronda', 'objetivo', 'numeros', 'nivel', 'usar_todas', 'tiempo', 'puntos', 'extra_mas_rapido'] },
    { sheet: 'Pictionary',     type: 'pictionary',      columns: ['ronda', 'palabra', 'categoria', 'quien_dibuja', 'turnos', 'puntos_dibuja', 'tiempo', 'puntos', 'sin_uso'] },
    { sheet: 'Tabu',           type: 'tabu',            columns: ['ronda', 'palabra', 'prohibidas', 'categoria', 'quien_explica', 'turnos', 'puntos_explica', 'tiempo', 'puntos', 'extra_mas_rapido'] },
    { sheet: 'Otras pruebas',  type: 'otras',           columns: ['ronda', 'instrucciones', 'imagen', 'respuesta', 'imagen_respuesta', 'puntos'] },
];

// Puntos en el Excel: «puntos» (lo máximo por acertar) y «extra_mas_rapido» (si/no). Los Excel de
// antes traían «puntos_base» y «bonus_max» (número) en las mismas columnas: se guardan como estaban
// (basePoints / bonusMax) y la app los convierte al jugar (QuestionValidation.questionPoints).
function setExtraCell(cfg, v) {
    const t = String(v == null ? '' : v).trim().toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
    if (t === 'si' || t === 's' || t === 'yes') cfg.fastestExtra = true;
    else if (t === 'no' || t === 'n') cfg.fastestExtra = false;
    else if (t !== '' && isFinite(Number(t))) cfg.bonusMax = Number(t);
}
function isLegacyPointsHeader(header) {
    return Array.isArray(header) && header.some(h => ['puntos_base', 'bonus_max'].includes(String(h).trim()));
}
// Excel nuevo: la columna de puntos ya es «puntos» (el parser la deja en basePoints)
function toNewPointsKeys(cfg) {
    if (cfg && cfg.basePoints !== undefined) { cfg.points = cfg.basePoints; delete cfg.basePoints; }
}
// Al exportar: puntos propios de la pregunta (vacío = hereda de la ronda) y su extra (vacío = hereda)
function ownPts(type, qCfg, round) {
    const has = ['points', 'basePoints', 'bonusMax'].some(k => qCfg[k] !== undefined && qCfg[k] !== null && qCfg[k] !== '');
    return has ? QuestionValidation.questionPoints(type, qCfg, (round && round.config) || {}) : '';
}
function ownExtra(qCfg) {
    return typeof qCfg.fastestExtra === 'boolean' ? (qCfg.fastestExtra ? 'si' : 'no') : '';
}

const SHEET_TYPE_MAP = {};
EXCEL_TYPE_DEFS.forEach(d => { SHEET_TYPE_MAP[d.sheet] = d.type; });

// Tipo de ronda escrito a mano en la hoja Rondas → tipo interno (admite el nombre de la pestaña,
// mayúsculas y acentos). null si no se reconoce.
const VALID_ROUND_TYPES = new Set([...EXCEL_TYPE_DEFS.map(d => d.type), 'karaoke']);
function normalizeRoundType(v) {
    const plain = (s) => String(s || '').trim().toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/\s+/g, '_');
    const t = plain(v);
    if (VALID_ROUND_TYPES.has(t)) return t;
    for (const [sheet, type] of Object.entries(SHEET_TYPE_MAP)) if (plain(sheet) === t) return type;
    return null;
}

function parseIdentidadSheet(rows) {
    const rounds = {};
    let skipped = 0;
    const incomplete = [];
    let currentQuestion = null;
    let currentRound = null;

    function flushQuestion() {
        if (!currentQuestion || !currentRound) return;
        const validation = QuestionValidation.isComplete('identidad', currentQuestion.content);
        if (!validation.complete) {
            incomplete.push({ row: currentQuestion.startRow, round: currentRound, missing: validation.missing });
        }
        const qConfig = currentQuestion.config;
        Object.keys(qConfig).forEach(k => { if (qConfig[k] === undefined) delete qConfig[k]; });
        rounds[currentRound].questions.push({ content: currentQuestion.content, config: Object.keys(qConfig).length ? qConfig : undefined });
        currentQuestion = null;
    }

    for (let i = 3; i < rows.length; i++) {
        const r = rows[i];
        if (!r || r.every(c => c === '' || c === undefined || c === null)) continue;

        const roundName = String(r[0] || '').trim();
        if (!roundName) continue;

        if (!rounds[roundName]) rounds[roundName] = { questions: [], config: {} };

        const enunciado = String(r[1] || '').trim();
        const lImg = String(r[2] || '').trim() || undefined;
        const lTxt = String(r[3] || '').trim() || undefined;
        const rImg = String(r[4] || '').trim() || undefined;
        const rTxt = String(r[5] || '').trim() || undefined;

        if (enunciado) {
            flushQuestion();
            currentRound = roundName;
            const qConfig = {};
            if (r[7]) qConfig.basePoints = Number(r[7]) || undefined;
            if (r[8]) qConfig.time = Number(r[8]) || undefined;
            currentQuestion = {
                startRow: i + 1,
                content: { statement: enunciado, pairs: [], explanation: String(r[6] || '').trim() || undefined },
                config: qConfig,
            };
        }

        if (!currentQuestion) { skipped++; continue; }

        if (!lImg && !lTxt && !rImg && !rTxt) { skipped++; continue; }

        currentQuestion.content.pairs.push({ left: { image: lImg, text: lTxt }, right: { image: rImg, text: rTxt } });
    }
    flushQuestion();

    return { rounds, skipped, incomplete };
}

// Respuesta abierta: una fila por subpregunta. Empieza una pregunta nueva al cambiar de ronda o
// al escribir un enunciado general; tiempo, puntos y bonus se toman de la primera fila que los
// tenga. Tiempo vacío = sin cuenta atrás.
function parseAbiertaSheet(rows) {
    const rounds = {};
    let skipped = 0;
    const incomplete = [];
    let cur = null;

    function flush() {
        if (!cur) return;
        const v = QuestionValidation.isComplete('abierta', cur.content);
        if (!v.complete) incomplete.push({ row: cur.startRow, round: cur.round, missing: v.missing });
        const qConfig = cur.config;
        Object.keys(qConfig).forEach(k => { if (qConfig[k] === undefined) delete qConfig[k]; });
        rounds[cur.round].questions.push({ content: cur.content, config: Object.keys(qConfig).length ? qConfig : undefined });
        cur = null;
    }

    for (let i = 3; i < rows.length; i++) {
        const r = rows[i];
        if (!r || r.every(c => c === '' || c === undefined || c === null)) continue;
        const roundName = String(r[0] || '').trim();
        if (!roundName) continue;
        if (!rounds[roundName]) rounds[roundName] = { questions: [], config: {} };

        const enunciado = String(r[1] || '').trim();
        const sub = String(r[2] || '').trim();
        const answer = String(r[3] || '').trim();
        const alts = String(r[4] || '').trim();

        if (!cur || cur.round !== roundName || enunciado) {
            flush();
            cur = { round: roundName, startRow: i + 1, content: { statement: enunciado || undefined, subs: [] }, config: {} };
        }
        const time = Number(r[5]);
        if (cur.content.time === undefined && r[5] !== '' && r[5] != null && isFinite(time) && time > 0) cur.content.time = Math.round(time);
        if (cur.config.basePoints === undefined && r[6] !== '' && r[6] != null && isFinite(Number(r[6]))) cur.config.basePoints = Number(r[6]);
        if (cur.config.bonusMax === undefined && cur.config.fastestExtra === undefined) setExtraCell(cur.config, r[7]);

        if (!sub && !answer && !alts) { if (!enunciado) skipped++; continue; }
        cur.content.subs.push({ text: sub, answer, alts: alts || undefined });
    }
    flush();
    return { rounds, skipped, incomplete };
}

function parseExcelSheet(rows, type) {
    if (type === 'identidad') return parseIdentidadSheet(rows);
    if (type === 'abierta') return parseAbiertaSheet(rows);

    // rows: array of arrays, data starts at row index 3 (row 4 in Excel, 0-indexed)
    const rounds = {}; // roundName → { questions: [], config from first row }
    let skipped = 0;
    const incomplete = []; // { row, round, missing: [] }

    for (let i = 3; i < rows.length; i++) {
        const r = rows[i];
        if (!r || r.every(c => c === '' || c === undefined || c === null)) continue;

        const roundName = String(r[0] || '').trim();
        if (!roundName) continue;

        if (!rounds[roundName]) rounds[roundName] = { questions: [], config: {} };

        let content, qConfig = {};

        switch (type) {
            case 'multirespuesta': {
                const statement = String(r[1] || '').trim();
                const { list: options, colToIdx } = compactColumns([r[2], r[3], r[4], r[5], r[6]]);
                // 'correctas' se refiere a las columnas opcion_1..5: se traduce a la lista sin huecos
                const correct = parseIndexList(r[7], 5).map(col => colToIdx[col]).filter(i => i !== undefined);
                if (!statement && options.length === 0) break; // truly empty
                content = { statement: statement || undefined, options, correct, explanation: String(r[8] || '').trim() || undefined };
                if (r[9]) qConfig.time = Number(r[9]) || undefined;
                if (r[10]) qConfig.basePoints = Number(r[10]) || undefined;
                setExtraCell(qConfig, r[11]);
                if (r[12]) qConfig.penalty = Number(r[12]) || undefined;
                if (String(r[13] || '').trim()) rounds[roundName].config.background = String(r[13]).trim();
                break;
            }
            case 'pulsador': {
                const statement = String(r[1] || '').trim();
                const answer = String(r[2] || '').trim();
                const hints = [r[3], r[4]].map(h => String(h || '').trim()).filter(Boolean);
                if (!statement && !answer && hints.length === 0) break;
                content = { statement: statement || undefined, answer: answer || undefined, hints: hints.length ? hints : undefined };
                if (r[5]) qConfig.time = Number(r[5]) || undefined;
                if (r[6]) qConfig.basePoints = Number(r[6]) || undefined;
                if (r[7]) qConfig.penalty = Number(r[7]) || undefined;
                if (String(r[8] || '').trim()) rounds[roundName].config.background = String(r[8]).trim();
                break;
            }
            case 'precio': {
                const statement = String(r[1] || '').trim();
                // Celda vacía = sin valor (incompleta), no «0»; el 0 escrito sí vale
                const rawVal = r[2] === undefined || r[2] === null ? '' : String(r[2]).trim();
                const correctVal = rawVal === '' ? NaN : Number(rawVal);
                if (!statement && !isFinite(correctVal)) break;
                content = { statement: statement || undefined, correct_value: isFinite(correctVal) ? correctVal : undefined, image: String(r[3] || '').trim() || undefined };
                if (r[4]) qConfig.time = Number(r[4]) || undefined;
                if (r[5]) qConfig.basePoints = Number(r[5]) || undefined;
                if (String(r[6] || '').trim()) rounds[roundName].config.background = String(r[6]).trim();
                break;
            }
            case 'boom': {
                const statement = String(r[1] || '').trim();
                const { list: items, colToIdx } = compactColumns([r[2], r[3], r[4], r[5], r[6]]);
                let correct_order = parseIndexList(r[7], 5).map(col => colToIdx[col]).filter(i => i !== undefined);
                // Sin orden indicado: el orden en que están escritos los elementos
                if (!correct_order.length) correct_order = items.map((_, i) => i);
                if (!statement && items.length === 0) break;
                content = { statement: statement || undefined, items, correct_order };
                if (r[8]) qConfig.time = Number(r[8]) || undefined;
                if (r[9]) qConfig.basePoints = Number(r[9]) || undefined;
                setExtraCell(qConfig, r[10]);
                if (String(r[11] || '').trim()) rounds[roundName].config.background = String(r[11]).trim();
                break;
            }
            case 'ruleta': {
                const hint = String(r[1] || '').trim();
                const phrase = String(r[2] || '').trim();
                if (!phrase && !hint) break;
                content = { hint: hint || undefined, phrase: phrase || undefined };
                if (r[3]) qConfig.basePoints = Number(r[3]) || undefined;
                setExtraCell(qConfig, r[4]);
                if (String(r[5] || '').trim()) rounds[roundName].config.background = String(r[5]).trim();
                break;
            }
            case 'imagen_fija': {
                const image = String(r[2] || '').trim();
                const video = String(r[3] || '').trim();
                const statement = String(r[1] || '').trim();
                const answer = String(r[4] || '').trim();
                if (!image && !video && !statement && !answer) break;
                const buzzerVal = String(r[5] || '').trim().toLowerCase();
                content = {
                    statement: statement || undefined,
                    answer: answer || undefined,
                    buzzer_enabled: buzzerVal !== 'no',
                };
                if (video) {
                    content.video = video;
                    const apVal = String(r[6] || '').trim().toLowerCase();
                    const loopVal = String(r[7] || '').trim().toLowerCase();
                    content.autoplay = apVal !== 'no';
                    content.loop = loopVal === 'si' || loopVal === 'sí' || loopVal === 'yes';
                } else if (image) {
                    content.image = image;
                }
                if (r[8]) qConfig.time = Number(r[8]) || undefined;
                if (r[9]) qConfig.basePoints = Number(r[9]) || undefined;
                if (String(r[10] || '').trim()) rounds[roundName].config.background = String(r[10]).trim();
                break;
            }
            case 'imagen': {
                const statement = String(r[1] || '').trim();
                const answer = String(r[2] || '').trim();
                if (!statement && !answer) break;
                content = {
                    statement: statement || undefined,
                    answer: answer || undefined,
                    image: String(r[3] || '').trim() || undefined,
                };
                if (r[4]) qConfig.basePoints = Number(r[4]) || undefined;
                if (String(r[5] || '').trim()) rounds[roundName].config.background = String(r[5]).trim();
                break;
            }
            case 'aclara': {
                const statement = String(r[1] || '').trim();
                const image = String(r[2] || '').trim();
                const answer = String(r[3] || '').trim();
                if (!statement && !image && !answer) break;
                const ef = String(r[4] || '').trim().toLowerCase();
                const mo = String(r[5] || '').trim().toLowerCase();
                content = {
                    statement: statement || undefined,
                    image: image || undefined,
                    answer: answer || undefined,
                    effect: /desenf|blur/.test(ef) ? 'blur' : 'pixel',
                    mode: /mano|manual/.test(mo) ? 'manual' : 'auto',
                    duration: Math.max(5, Math.min(600, Number(r[6]) || 30)),
                };
                if (r[7]) qConfig.basePoints = Number(r[7]) || undefined;
                if (String(r[8] || '').trim()) rounds[roundName].config.background = String(r[8]).trim();
                break;
            }
            case 'letras': {
                const letters = Letras.cleanLetters(r[1]);
                const n = Number(r[2]);
                if (!letters.length && !(n > 0)) break;
                content = { letters };
                // Sin letras pero con cuántas: el programa las inventa (con una buena palabra posible)
                if (!letters.length && n >= 4) {
                    const g = LetrasDict.generate(n);
                    if (g) Object.assign(content, { letters: g.letters, best: g.best });
                } else if (Letras.validLetters(letters)) content.best = LetrasDict.best(letters, 6);
                if (r[3] !== '' && r[3] != null && Number(r[3]) > 0) qConfig.time = Number(r[3]);
                if (r[4] !== '' && r[4] != null && isFinite(Number(r[4]))) qConfig.basePoints = Number(r[4]);
                setExtraCell(qConfig, r[5]);
                break;
            }
            case 'cifras': {
                const plain = (v) => String(v == null ? '' : v).trim().toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '');
                const nums = String(r[2] == null ? '' : r[2]).split(/[^0-9]+/).filter(Boolean).map(Number);
                const lvRaw = plain(r[3]);
                const level = /^f/.test(lvRaw) ? 'facil' : /^m/.test(lvRaw) ? 'medio' : /^d/.test(lvRaw) ? 'dificil' : '';
                const useAll = /^s/.test(plain(r[4]));
                if (String(r[1] == null ? '' : r[1]).trim() === '' && !nums.length && !level) break;
                content = { target: Number(r[1]) || undefined, numbers: nums, useAll: useAll || undefined, level: level || undefined };
                // Sin números ni objetivo pero con nivel: el programa se los inventa (con solución exacta)
                if (!content.target && !nums.length && level) {
                    const g = Cifras.generate(level);
                    if (g) Object.assign(content, { target: g.target, numbers: g.numbers, solution: g.solution });
                } else if (Cifras.cleanNumbers(nums) && Cifras.validTarget(content.target)) {
                    const sol = Cifras.solve(nums, content.target, useAll, 1500000);
                    if (sol) content.solution = sol.steps;
                }
                if (r[5] !== '' && r[5] != null && Number(r[5]) > 0) qConfig.time = Number(r[5]);
                if (r[6] !== '' && r[6] != null && isFinite(Number(r[6]))) qConfig.basePoints = Number(r[6]);
                setExtraCell(qConfig, r[7]);
                break;
            }
            case 'pictionary': {
                const word = String(r[1] || '').trim();
                const category = String(r[2] || '').trim();
                if (!word && !category) break;
                content = { word: word || undefined, category: category || undefined };
                // Opciones de la ronda: las de la primera fila que las tenga
                const pic = rounds[roundName].config.pic || (rounds[roundName].config.pic = {});
                const plain = (v) => String(v == null ? '' : v).trim().toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
                const quien = plain(r[3]), turnos = plain(r[4]);
                if (pic.picMode === undefined && quien) pic.picMode = /ipad|pizarra|fij/.test(quien) ? 'ipad' : 'equipos';
                if (pic.picTurns === undefined && turnos) pic.picTurns = /coord|manual|mano/.test(turnos) ? 'manual' : 'auto';
                if (pic.picDrawerPoints === undefined && r[5] !== '' && r[5] != null && isFinite(Number(r[5]))) pic.picDrawerPoints = Math.max(0, Number(r[5]));
                if (r[6] !== '' && r[6] != null && Number(r[6]) > 0) qConfig.time = Number(r[6]);
                if (r[7] !== '' && r[7] != null && isFinite(Number(r[7]))) qConfig.basePoints = Number(r[7]);
                setExtraCell(qConfig, r[8]);
                break;
            }
            case 'tabu': {
                const word = String(r[1] || '').trim();
                const taboo = String(r[2] == null ? '' : r[2]).split(/[,;\/\n]/).map(t => t.trim()).filter(Boolean).slice(0, 8);
                const category = String(r[3] || '').trim();
                if (!word && !taboo.length) break;
                content = { word: word || undefined, taboo: taboo.length ? taboo : undefined, category: category || undefined };
                const pic = rounds[roundName].config.pic || (rounds[roundName].config.pic = {});
                const plain = (v) => String(v == null ? '' : v).trim().toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
                const quien = plain(r[4]), turnos = plain(r[5]);
                if (pic.picMode === undefined && quien) pic.picMode = /ipad|organiz|atril|monitor|fij/.test(quien) ? 'ipad' : 'equipos';
                if (pic.picTurns === undefined && turnos) pic.picTurns = /coord|manual|mano/.test(turnos) ? 'manual' : 'auto';
                if (pic.picDrawerPoints === undefined && r[6] !== '' && r[6] != null && isFinite(Number(r[6]))) pic.picDrawerPoints = Math.max(0, Number(r[6]));
                if (r[7] !== '' && r[7] != null && Number(r[7]) > 0) qConfig.time = Number(r[7]);
                if (r[8] !== '' && r[8] != null && isFinite(Number(r[8]))) qConfig.basePoints = Number(r[8]);
                setExtraCell(qConfig, r[9]);
                break;
            }
            case 'otras': {
                const cell = (v) => String(v == null ? '' : v).trim() || undefined;
                content = { statement: cell(r[1]), image: cell(r[2]), answer: cell(r[3]), answer_image: cell(r[4]) };
                if (!content.statement && !content.image && !content.answer && !content.answer_image) content = undefined;
                else if (r[5] !== '' && r[5] != null && isFinite(Number(r[5]))) qConfig.basePoints = Number(r[5]); // «puntos» del que gana
                break;
            }
            case 'cancion': {
                const statement = String(r[1] || '').trim();
                const answer = String(r[2] || '').trim();
                if (!statement && !answer) break;
                content = {
                    statement: statement || undefined,
                    answer: answer || undefined,
                    image: String(r[3] || '').trim() || undefined,
                    audio: String(r[4] || '').trim() || undefined,
                    initial_chaos: String(r[5] ?? '').trim() !== '' && Number.isFinite(Number(r[5])) ? Math.max(0, Math.min(100, Math.round(Number(r[5])))) : 100,
                    // Columna «caos» (antes «preset»: un «default» antiguo cuenta como apagado)
                    chaos: /^(s[ií]|si|true|1|x)$/i.test(String(r[6] || '').trim()) || undefined,
                };
                if (r[7]) qConfig.basePoints = Number(r[7]) || undefined;
                if (String(r[8] || '').trim()) rounds[roundName].config.background = String(r[8]).trim();
                break;
            }
            default: break;
        }

        if (!content) { skipped++; continue; }

        const validation = QuestionValidation.isComplete(type, content);
        if (!validation.complete) {
            incomplete.push({ row: i + 1, round: roundName, missing: validation.missing });
        }

        // Clean empty config
        Object.keys(qConfig).forEach(k => { if (qConfig[k] === undefined) delete qConfig[k]; });

        rounds[roundName].questions.push({ content, config: Object.keys(qConfig).length ? qConfig : undefined });
    }

    return { rounds, skipped, incomplete };
}

// Import from Excel: creates rounds + questions for a game
router.post('/games/:id/import-excel', xlsxUpload.single('file'), (req, res) => {
    if (!req.file) return res.status(400).json({ error: 'No se recibió archivo' });

    const game = db.prepare('SELECT id FROM games WHERE id = ?').get(req.params.id);
    if (!game) return res.status(404).json({ error: 'juego no encontrado' });

    let XLSX;
    try { XLSX = require('xlsx'); } catch { return res.status(500).json({ error: 'Módulo xlsx no instalado' }); }

    const wb = XLSX.read(req.file.buffer, { type: 'buffer' });

    console.log('[Excel Import] Hojas encontradas:', wb.SheetNames);
    console.log('[Excel Import] Hojas reconocidas:', wb.SheetNames.filter(s => SHEET_TYPE_MAP[s] || s === 'Rondas').map(s => s));
    console.log('[Excel Import] Hojas ignoradas:', wb.SheetNames.filter(s => !SHEET_TYPE_MAP[s] && s !== 'Rondas' && s !== 'Instrucciones' && s !== 'Configuración'));

    const results = { rounds: 0, questions: 0, skipped: 0, errors: [], incomplete: [] };

    // ── Read "Configuración" sheet if present → replace game theme ──
    if (wb.SheetNames.includes('Configuración')) {
        const wsC = wb.Sheets['Configuración'];
        const cRows = XLSX.utils.sheet_to_json(wsC, { header: 1, defval: '' });
        const dataRows = cRows.slice(3); // skip title, empty, headers
        const theme = configRowsToTheme(dataRows);
        const prev = parseJsonField((db.prepare('SELECT theme FROM games WHERE id = ?').get(req.params.id) || {}).theme, {}) || {};
        const merged = theme ? { ...prev, ...theme, types: { ...(prev.types || {}), ...(theme.types || {}) } } : prev;
        db.prepare('UPDATE games SET theme = ? WHERE id = ?').run(Object.keys(merged).length ? JSON.stringify(merged) : null, req.params.id);
        console.log('[Excel Import] Hoja Configuración: tema actualizado');
    }

    // ── Read "Rondas" sheet if present (new format) ──
    const roundDefs = {}; // roundName → { type, config }
    const hasRoundsSheet = wb.SheetNames.includes('Rondas');
    if (hasRoundsSheet) {
        const wsR = wb.Sheets['Rondas'];
        const rRows = XLSX.utils.sheet_to_json(wsR, { header: 1, defval: '' });
        const legacyR = isLegacyPointsHeader(rRows[2]);
        for (let i = 3; i < rRows.length; i++) {
            const row = rRows[i];
            if (!row || row.every(c => c === '' || c === undefined || c === null)) continue;
            const name = String(row[0] || '').trim();
            if (!name) continue;
            const type = normalizeRoundType(row[1]);
            if (!type) {
                results.errors.push(`Ronda "${name}": tipo "${String(row[1] || '').trim()}" no reconocido. Ronda ignorada.`);
                continue;
            }
            const cfg = {};
            const num = (v, dflt) => (v === '' || v === undefined || v === null || !isFinite(Number(v))) ? dflt : Number(v);
            if (row[2] !== '' && row[2] !== undefined) cfg.time = num(row[2], 30);
            if (row[3] !== '' && row[3] !== undefined) cfg[legacyR ? 'basePoints' : 'points'] = num(row[3], legacyR ? 100 : QuestionValidation.DEFAULT_POINTS);
            if (row[4] !== '' && row[4] !== undefined) setExtraCell(cfg, row[4]);
            if (row[5] !== '' && row[5] !== undefined) cfg.penalty = num(row[5], 0);
            const logo = String(row[6] || '').trim();
            if (logo) cfg.logo = logo;
            const bg = String(row[7] || '').trim();
            if (bg) cfg.background = bg;
            roundDefs[name] = { type, config: cfg, order: Object.keys(roundDefs).length };
        }
        console.log('[Excel Import] Hoja Rondas: ' + Object.keys(roundDefs).length + ' rondas definidas');
    }

    // Get max sort_order for existing rounds
    const maxSort = db.prepare('SELECT COALESCE(MAX(sort_order), -1) as m FROM rounds WHERE game_id = ?').get(req.params.id);
    const sortBase = (maxSort ? maxSort.m : -1) + 1;
    let extraSort = Object.keys(roundDefs).length;
    // Con hoja Rondas, el orden de sus filas manda; lo demás va detrás
    const sortFor = (roundName) => sortBase + (roundDefs[roundName] ? roundDefs[roundName].order : extraSort++);

    const insertRound = db.prepare('INSERT INTO rounds (id, game_id, name, type, config, sort_order) VALUES (?, ?, ?, ?, ?, ?)');
    const insertQuestion = db.prepare('INSERT INTO questions (id, round_id, content, config, sort_order) VALUES (?, ?, ?, ?, ?)');

    // Track which round names from the Rondas sheet got questions (to create empty ones later)
    const roundsWithQuestions = new Set();
    // Track created round IDs by name+type to reuse within this import
    const createdRounds = {}; // `${name}__${type}` → roundId

    db.transaction(() => {
        for (const sheetName of wb.SheetNames) {
            const type = SHEET_TYPE_MAP[sheetName];
            if (!type) continue;

            const ws = wb.Sheets[sheetName];
            const rows = XLSX.utils.sheet_to_json(ws, { header: 1, defval: '' });

            const parsed = parseExcelSheet(rows, type);
            if (!isLegacyPointsHeader(rows[2])) for (const rd of Object.values(parsed.rounds)) rd.questions.forEach(q => toNewPointsKeys(q.config));
            results.skipped += parsed.skipped;
            parsed.incomplete.forEach(inc => results.incomplete.push({ sheet: sheetName, ...inc }));

            for (const [roundName, roundData] of Object.entries(parsed.rounds)) {
                if (roundData.questions.length === 0) continue;

                // Coherence check: if Rondas sheet defines this round as a different type, skip with error
                if (hasRoundsSheet && roundDefs[roundName] && roundDefs[roundName].type !== type) {
                    results.errors.push(`Ronda "${roundName}" definida como ${roundDefs[roundName].type} en hoja Rondas, pero tiene preguntas en pestaña ${sheetName} (${type}). Preguntas ignoradas.`);
                    continue;
                }

                roundsWithQuestions.add(roundName);

                // Reuse round if already created in this import (same name, same type)
                const roundKey = `${roundName}__${type}`;
                let roundId = createdRounds[roundKey];

                if (!roundId) {
                    // Build round config: prefer Rondas sheet, fallback to old behavior
                    let roundConfig;
                    if (hasRoundsSheet && roundDefs[roundName]) {
                        roundConfig = { ...roundDefs[roundName].config };
                    } else {
                        // Legacy: build config from first question + fondo_ronda from parser
                        roundConfig = { time: (type === 'pictionary' || type === 'tabu' || type === 'cifras' || type === 'letras') ? 60 : 30, penalty: 0 };
                        const firstQ = roundData.questions[0];
                        if (firstQ.config) {
                            if (firstQ.config.time) roundConfig.time = firstQ.config.time;
                            for (const k of ['points', 'basePoints', 'bonusMax', 'fastestExtra']) if (firstQ.config[k] !== undefined) roundConfig[k] = firstQ.config[k];
                            if (firstQ.config.penalty) roundConfig.penalty = firstQ.config.penalty;
                        }
                        if (roundData.config.background) roundConfig.background = roundData.config.background;
                    }
                    // Pictionary: quién dibuja, turnos y puntos para el que dibuja (de su pestaña)
                    if (roundData.config.pic) Object.assign(roundConfig, roundData.config.pic);

                    roundId = newId('r');
                    insertRound.run(roundId, req.params.id, roundName, type, JSON.stringify(roundConfig), sortFor(roundName));
                    createdRounds[roundKey] = roundId;
                    results.rounds++;
                }

                roundData.questions.forEach((q, qIdx) => {
                    const qId = newId('q');
                    insertQuestion.run(qId, roundId, JSON.stringify(q.content), q.config ? JSON.stringify(q.config) : null, qIdx);
                    results.questions++;
                });
            }
        }

        // Create empty rounds from Rondas sheet that had no questions in any tab
        if (hasRoundsSheet) {
            for (const [name, def] of Object.entries(roundDefs)) {
                if (!roundsWithQuestions.has(name)) {
                    const roundId = newId('r');
                    insertRound.run(roundId, req.params.id, name, def.type, JSON.stringify(def.config), sortFor(name));
                    results.rounds++;
                }
            }
        }
    })();

    results.demoted = false;
    if (results.incomplete.length > 0) {
        const gameStatus = db.prepare('SELECT status FROM games WHERE id = ?').get(req.params.id);
        if (gameStatus && gameStatus.status === 'published') {
            db.prepare('UPDATE games SET status = ? WHERE id = ?').run('draft', req.params.id);
            results.demoted = true;
        }
    }

    console.log(`[Excel Import] Resultado: ${results.rounds} rondas, ${results.questions} preguntas importadas`);
    if (results.incomplete.length) console.log(`[Excel Import] Incompletas: ${results.incomplete.length}`, results.incomplete);
    if (results.demoted) console.log('[Excel Import] Juego degradado a borrador por preguntas incompletas');
    if (results.errors.length) console.log('[Excel Import] Errores:', results.errors);
    res.json(results);
});

// ───────────────── SESSIONS ─────────────────

// Start a live session for a published game
router.post('/games/:id/session', (req, res) => {
    const game = db.prepare('SELECT id, status FROM games WHERE id = ?').get(req.params.id);
    if (!game) return res.status(404).json({ error: 'juego no encontrado' });
    if (game.status !== 'published') return res.status(400).json({ error: 'el juego debe estar publicado' });

    // Si ya hay una partida en marcha se reutiliza (reabrir el coordinador no debe dejar a los
    // iPads sin equipo). Solo con { nueva: true } se cierra y se empieza otra desde cero.
    const active = db.prepare('SELECT id FROM sessions WHERE game_id = ? AND ended_at IS NULL ORDER BY started_at DESC LIMIT 1').get(req.params.id);
    if (active && !(req.body && req.body.nueva)) return res.json({ sessionId: active.id, gameId: req.params.id, resumed: true });

    db.prepare('UPDATE sessions SET ended_at = datetime(\'now\') WHERE game_id = ? AND ended_at IS NULL').run(req.params.id);
    const sessionId = newId('s');
    db.prepare('INSERT INTO sessions (id, game_id) VALUES (?, ?)').run(sessionId, req.params.id);
    require('../sockets/game').resetGameForNewSession(req.params.id, sessionId);
    res.status(201).json({ sessionId, gameId: req.params.id });
});

// Stop the active session
router.delete('/games/:id/session', (req, res) => {
    const info = db.prepare('UPDATE sessions SET ended_at = datetime(\'now\') WHERE game_id = ? AND ended_at IS NULL').run(req.params.id);
    if (info.changes === 0) return res.status(404).json({ error: 'no hay sesión activa' });
    res.json({ ok: true });
});

// Get active session for a game (if any)
router.get('/games/:id/session', (req, res) => {
    const session = db.prepare('SELECT * FROM sessions WHERE game_id = ? AND ended_at IS NULL ORDER BY started_at DESC LIMIT 1').get(req.params.id);
    if (!session) return res.status(404).json({ error: 'no hay sesión activa' });
    const teams = db.prepare('SELECT * FROM teams WHERE session_id = ?').all(session.id);
    res.json({ ...session, teams });
});

// List published games with active sessions (for /play)
router.get('/active-games', (req, res) => {
    const rows = db.prepare(`
        SELECT g.id, g.name, g.date, g.theme, g.access_code, s.id as session_id, s.started_at
        FROM games g
        JOIN sessions s ON s.game_id = g.id AND s.ended_at IS NULL
        WHERE g.status = 'published'
        ORDER BY s.started_at DESC
    `).all();
    // El código nunca sale del servidor: el iPad solo sabe si hace falta.
    res.json(rows.map(({ access_code, ...r }) => ({ ...r, theme: parseJsonField(r.theme, null), has_code: !!access_code })));
});

// Datos mínimos de un juego para /screen y para el iPad que entra por QR (sin preguntas ni respuestas).
router.get('/games/:id/public', (req, res) => {
    const g = db.prepare('SELECT id, name, theme FROM games WHERE id = ?').get(req.params.id);
    if (!g) return res.status(404).json({ error: 'no encontrado' });
    res.json({ id: g.id, name: g.name, theme: parseJsonField(g.theme, null) });
});

// El iPad valida el código de acceso y recibe un pase para conectarse al juego.
const joinLimiter = auth.makeLimiter(20, 5 * 60 * 1000); // 20 fallos por IP y juego cada 5 min
router.post('/games/:id/join', (req, res) => {
    const game = db.prepare('SELECT id, access_code FROM games WHERE id = ?').get(req.params.id);
    if (!game) return res.status(404).json({ error: 'juego no encontrado' });
    const key = req.ip + '|' + game.id;
    if (joinLimiter.blocked(key)) return res.status(429).json({ error: 'Demasiados intentos. Espera unos minutos.' });
    const code = String((req.body && req.body.code) || '').trim();
    if (game.access_code && code !== game.access_code) {
        joinLimiter.fail(key);
        return res.status(403).json({ error: 'Código incorrecto' });
    }
    joinLimiter.reset(key);
    res.json({ pass: auth.gamePass(game.id, game.access_code) });
});

// Create a team in the active session (player self-registration)
router.post('/games/:id/teams', (req, res) => {
    const session = db.prepare('SELECT id FROM sessions WHERE game_id = ? AND ended_at IS NULL LIMIT 1').get(req.params.id);
    if (!session) return res.status(400).json({ error: 'no hay sesión activa' });

    const { name, photo_url, device_id } = req.body || {};
    if (!name || !name.trim()) return res.status(400).json({ error: 'name requerido' });

    // Check if this device already has a team in this session
    if (device_id) {
        const existing = db.prepare('SELECT * FROM teams WHERE session_id = ? AND device_id = ?').get(session.id, device_id);
        if (existing) return res.json(existing);
    }

    const teamId = newId('t');
    db.prepare('INSERT INTO teams (id, session_id, name, photo_url, device_id) VALUES (?, ?, ?, ?, ?)')
        .run(teamId, session.id, name.trim(), photo_url || null, device_id || null);
    const team = db.prepare('SELECT * FROM teams WHERE id = ?').get(teamId);
    res.status(201).json(team);
});

// Update a team (name, photo)
router.put('/teams/:id', (req, res) => {
    const existing = db.prepare('SELECT id FROM teams WHERE id = ?').get(req.params.id);
    if (!existing) return res.status(404).json({ error: 'equipo no encontrado' });
    const { name, photo_url } = req.body || {};
    db.prepare('UPDATE teams SET name = COALESCE(?, name), photo_url = COALESCE(?, photo_url) WHERE id = ?')
        .run(name ?? null, photo_url !== undefined ? photo_url : null, req.params.id);
    res.json(db.prepare('SELECT * FROM teams WHERE id = ?').get(req.params.id));
});

// Get team by device_id for reconnection
router.get('/games/:id/team-by-device/:deviceId', (req, res) => {
    const session = db.prepare('SELECT id FROM sessions WHERE game_id = ? AND ended_at IS NULL LIMIT 1').get(req.params.id);
    if (!session) return res.status(404).json({ error: 'no session' });
    const team = db.prepare('SELECT * FROM teams WHERE session_id = ? AND device_id = ?').get(session.id, req.params.deviceId);
    if (!team) return res.status(404).json({ error: 'no team' });
    res.json(team);
});

// ── Letras (backoffice): inventar letras y ver la palabra más larga posible ──
router.post('/letras/generate', (req, res) => {
    const n = Math.max(4, Math.min(12, Math.round(Number(req.body && req.body.count) || 9)));
    const g = LetrasDict.generate(n);
    if (!g) return res.status(500).json({ error: 'no se pudieron generar' });
    res.json({ letters: g.letters, best: g.best });
});
router.post('/letras/check', (req, res) => {
    const letters = Letras.cleanLetters(req.body && req.body.letters);
    if (!Letras.validLetters(letters)) return res.status(400).json({ error: 'De 4 a 12 letras' });
    res.json({ letters, best: LetrasDict.best(letters, 6) });
});

module.exports = router;
module.exports.EXCEL_TYPE_DEFS = EXCEL_TYPE_DEFS;
module.exports.buildInstructionRows = buildInstructionRows;
