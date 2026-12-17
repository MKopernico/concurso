// GameShow — entry point.
// Express sirve estáticos (/, /play, /director, /screen, /admin) + API REST en /api.
// Socket.io aísla cada juego en una room `game:<gameId>` (spec §7.3, §10.4).
// La lógica de tiempo real (pulsador, precio justo, bloqueos, bonos, escenas) está en sockets/game.js.

const path = require('path');
const fs = require('fs');

// Config local opcional (.env junto a server.js: ADMIN_PASSWORD=...). En Render se usan sus variables de entorno.
const ENV_FILE = path.join(__dirname, '.env');
if (fs.existsSync(ENV_FILE) && typeof process.loadEnvFile === 'function') process.loadEnvFile(ENV_FILE);
const express = require('express');
const http = require('http');
const { Server: SocketIOServer } = require('socket.io');

// Directorio de uploads: disco persistente en Render (/data/uploads) o local (./uploads)
const { UPLOADS_DIR } = require('./paths');

require('./db'); // arranca la BD e inserta el juego 'default' si no existe (efecto colateral)
const apiRoutes = require('./routes/games');
const uploadRoutes = require('./routes/uploads');
const authRoutes = require('./routes/auth');
const transferRoutes = require('./routes/transfer');
const kitRoutes = require('./routes/kit');
const mediaReduceRoutes = require('./routes/media-reduce');
const spotifyRoutes = require('./routes/spotify');
const deckRoutes = require('./routes/deck');
const claudeRoutes = require('./routes/claude');
const claudeMedia = require('./routes/claude-media');
const auth = require('./auth');
const { attachSocketHandlers } = require('./sockets/game');

const app = express();
const server = http.createServer(app);
const io = new SocketIOServer(server, { cors: { origin: '*' } });

// Render va detrás de proxy (req.secure/req.ip correctos). En el kit no hay proxy: confiar en
// X-Forwarded-For permitiría saltarse los límites de intentos falseando esa cabecera.
if (process.env.GAMESHOW_KIT !== '1') app.set('trust proxy', 1);
app.use(express.json({ limit: '2mb' }));

// API REST (CRUD de juegos/rondas/preguntas + uploads — spec §10.3).
// Todo exige sesión salvo las rutas públicas de iPads/pantalla (ver auth.PUBLIC_API).
app.use('/api', auth.requireStaffApi);
app.use('/api', authRoutes);
app.use('/api', apiRoutes);
app.use('/api', transferRoutes); // exportar/importar juego completo (.zip)
app.use('/api', kitRoutes.router); // kit offline descargable (⬇ Descargas del backoffice)
app.use('/api', mediaReduceRoutes); // «🗜 Reducir fotos pesadas» de la biblioteca
app.use('/api', spotifyRoutes.router); // Spotify (añadido opcional del panel 🎵; no en el kit)
app.use('/api', deckRoutes.router); // Stream Deck: claves del complemento «GameShow»
app.use('/api', claudeRoutes.router); // Conexión con Claude: claves y registro (⚙ Configuración)
app.use('/api', uploadRoutes);

// Conexión con Claude (MCP): entra con su clave, no con la sesión (ver routes/claude.js)
app.use('/mcp', claudeRoutes.mcpRouter);
// Enlaces de subida que crea Claude («enlace_subida»): entran con el código del enlace, sin sesión
app.use('/subir', claudeMedia.linkRouter);
// Descarga de un juego (.zip) que crea Claude («exportar_juego»): entra con el código del enlace, sin sesión
app.use('/descargar-juego', claudeMedia.exportRouter);

// Health-check para keepalive en Render (los WebSockets no cuentan como tráfico HTTP).
app.get('/ping', (req, res) => res.send('ok'));

// Vistas estáticas. Cada rol tiene su carpeta (spec §10.2).
// El monolítico legacy sigue en /public para no perder funcionalidad.
app.use('/login',    express.static(path.join(__dirname, 'public', 'login')));
// Kit offline: página de bienvenida con el QR para los iPads (solo cuando arranca desde el kit)
if (process.env.GAMESHOW_KIT === '1') {
    const { localIps } = require('./kit/net');
    app.get('/kit/info', (req, res) => res.json({ ips: localIps().map(i => i.ip), port: Number(process.env.PORT) || 3000 }));
    app.use('/kit', express.static(path.join(__dirname, 'public', 'kit')));
}
// Service worker de contenido precargado: se publica dentro de cada vista para que su ámbito la cubra.
app.get(['/screen/media-sw.js', '/director/media-sw.js'], (req, res) => {
    res.set('Cache-Control', 'no-cache');
    res.sendFile(path.join(__dirname, 'public', 'shared', 'media-sw.js'));
});
// Backoffice, coordinador y portada (enlaces a coordinadores) exigen sesión. /play y /screen son públicos.
app.use(['/admin', '/director'], auth.requireStaffPage);
app.get(['/', '/index.html'], auth.requireStaffPage);
app.use('/play',     express.static(path.join(__dirname, 'public', 'play')));
app.use('/director', express.static(path.join(__dirname, 'public', 'director')));
// Catch-all: /director/:gameId sirve el mismo index.html (el client extrae gameId de la URL).
app.get('/director/:gameId', (req, res) => {
    res.sendFile(path.join(__dirname, 'public', 'director', 'index.html'));
});
app.use('/screen',   express.static(path.join(__dirname, 'public', 'screen')));
app.get('/screen/:gameId', (req, res) => {
    res.sendFile(path.join(__dirname, 'public', 'screen', 'index.html'));
});
app.use('/admin',    express.static(path.join(__dirname, 'public', 'admin')));
app.use('/shared',   express.static(path.join(__dirname, 'public', 'shared')));
app.use('/uploads',  claudeMedia.uploadsHeaders, express.static(UPLOADS_DIR), mediaReduceRoutes.movedRedirect); // foto reducida con otro formato → URL nueva
app.use(express.static(path.join(__dirname, 'public'))); // legacy `/` y assets sueltos (espera.jpg, etc.)

// Handlers de Socket.io (los listeners se enganchan al objeto io una sola vez al arrancar).
attachSocketHandlers(io);

// Durante un evento es peor caerse que seguir: un error inesperado (p. ej. en un temporizador)
// se registra y el servidor sigue en marcha con el marcador intacto.
process.on('uncaughtException', (err) => console.error('[uncaughtException]', err && err.stack || err));
process.on('unhandledRejection', (err) => console.error('[unhandledRejection]', err && err.stack || err));

// Arranque robusto: si el puerto está ocupado, abortar limpio (Render reintenta).
const port = process.env.PORT || 3000;
const listener = server.listen(port, '0.0.0.0', () => {
    console.log('🚀 GameShow ON · puerto', listener.address().port, '· uploads:', UPLOADS_DIR);
    kitRoutes.prepareInBackground();
    if (!auth.isConfigured()) console.warn('⚠️  Sin contraseña: define ADMIN_PASSWORD para poder entrar al backoffice/coordinador.');
});
listener.on('error', (e) => {
    if (e.code === 'EADDRINUSE') process.exit(1);
    throw e;
});
