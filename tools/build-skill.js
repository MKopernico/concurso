// Monta la skill de GameShow para Claude (skill/gameshow/SKILL.md) en un zip listo para subir
// a claude.ai o a la app de escritorio (Configuración › Capacidades › Skills).
// Deja el zip en public/descargas/skill-gameshow.zip (se descarga desde ⚙ Configuración › Claude)
// y, si existe la carpeta ../skill-gameshow (fuera del repo), deja allí también una copia.
// Uso: node tools/build-skill.js
const fs = require('fs');
const path = require('path');
const archiver = require('archiver');

const REPO = path.resolve(__dirname, '..');
const SRC = path.join(REPO, 'skill', 'gameshow');
const OUT = path.join(REPO, 'public', 'descargas', 'skill-gameshow.zip');
const COPY = path.resolve(REPO, '..', 'skill-gameshow');

function check() {
    const md = fs.readFileSync(path.join(SRC, 'SKILL.md'), 'utf8');
    const m = /^---\r?\n([\s\S]*?)\r?\n---/.exec(md);
    if (!m) throw new Error('SKILL.md sin cabecera (---)');
    const name = (/^name:\s*(.+)$/m.exec(m[1]) || [])[1];
    const desc = (/^description:\s*(.+)$/m.exec(m[1]) || [])[1];
    if (name !== 'gameshow') throw new Error('name debe ser «gameshow»');
    if (!desc || desc.length > 1024) throw new Error('description vacía o de más de 1024 caracteres');
}

function zip(file) {
    return new Promise((resolve, reject) => {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        const out = fs.createWriteStream(file);
        const a = archiver('zip', { zlib: { level: 9 } });
        out.on('close', () => resolve(a.pointer()));
        a.on('error', reject);
        a.pipe(out);
        // Carpeta «gameshow/» con SKILL.md dentro, como piden las skills
        a.directory(SRC, 'gameshow', { date: new Date('2026-01-01T00:00:00Z') });
        a.finalize();
    });
}

(async () => {
    check();
    const n = await zip(OUT);
    console.log('Skill: ' + path.relative(REPO, OUT) + ' (' + n + ' bytes)');
    if (fs.existsSync(COPY)) {
        fs.mkdirSync(path.join(COPY, 'gameshow'), { recursive: true });
        fs.copyFileSync(path.join(SRC, 'SKILL.md'), path.join(COPY, 'gameshow', 'SKILL.md'));
        fs.copyFileSync(OUT, path.join(COPY, 'skill-gameshow.zip'));
        console.log('Copia en ' + COPY);
    }
})().catch(e => { console.error('Error: ' + e.message); process.exit(1); });
