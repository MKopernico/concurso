// Guía que lee Claude al conectarse (herramienta «guia» y resumen en «initialize»).
// Es la referencia de los formatos que acepta routes/claude.js: si cambia un tipo de prueba en la
// app (backoffice, Excel, validación), hay que contarlo aquí también.

const TYPES = {
    multirespuesta: {
        label: 'Multirespuesta',
        what: 'Pregunta con opciones. Cada equipo elige en su iPad antes de que acabe el tiempo; cuanto antes acierta, más puntos. Con varias correctas, vale cualquiera de ellas.',
        content: '{ statement: "enunciado", options: ["A", "B", "C", "D"], correct: [índices desde 0], explanation?: "se ve al revelar" }',
        example: { statement: '¿Cuál es el planeta más grande del sistema solar?', options: ['Marte', 'Júpiter', 'Saturno', 'Neptuno'], correct: [1], explanation: 'Júpiter es más de 1.300 veces la Tierra.' },
        tips: 'De 2 a 6 opciones (4 es lo ideal en el iPad). Opciones cortas (menos de ~40 caracteres) y parecidas de largo: si la correcta es mucho más larga, se adivina sin saber. Varía la posición de la correcta entre preguntas. No numeres los enunciados («1. ¿…?»): la app ya numera.',
    },
    pulsador: {
        label: 'Pulsador rápido',
        what: 'Pregunta con buzzer, sin opciones: los equipos pulsan, el primero responde de viva voz y el coordinador marca acierto o fallo. Quien falla no puede volver a pulsar en esa pregunta. Sin cuenta atrás: el acierto da los puntos enteros.',
        content: '{ statement: "enunciado", answer: "respuesta (la ve el coordinador)", hints?: ["pista 1", "pista 2"] }',
        example: { statement: '¿Qué científica ganó dos premios Nobel en disciplinas distintas?', answer: 'Marie Curie', hints: ['Física y Química'] },
        tips: 'Respuestas que se puedan decir en voz alta en pocas palabras. Las pistas las lee el coordinador si nadie lo sabe.',
    },
    precio: {
        label: 'Precio justo',
        what: 'Cada equipo escribe un número; gana quien más se acerca sin pasarse (empate: todos los de la mejor cifra; el extra, el más rápido).',
        content: '{ statement: "enunciado", correct_value: número, image?: "/uploads/images/…" }',
        example: { statement: '¿Cuántos metros mide la Torre Eiffel (con antenas)?', correct_value: 330 },
        tips: 'Sirve para cualquier cifra (años, alturas, distancias, precios), no solo precios. Sin imagen se usa una genérica.',
    },
    boom: {
        label: 'Boom (ordenar)',
        what: 'Ordenar elementos: en el iPad se arrastran a huecos numerados. Se revela paso a paso.',
        content: '{ statement: "enunciado", items: ["en el orden CORRECTO", …], correct_order?: [0,1,2,…] }',
        example: { statement: 'Ordena de más antiguo a más moderno', items: ['Pirámides de Guiza', 'Coliseo de Roma', 'Alhambra', 'Torre Eiffel'] },
        tips: 'Escribe los elementos ya en el orden bueno: la app los baraja para los equipos (correct_order se rellena solo). De 3 a 6 elementos; textos cortos.',
    },
    ruleta: {
        label: 'Ruleta de la suerte',
        what: 'Una frase oculta que el coordinador destapa letra a letra; los equipos pulsan para resolver. Sin cuenta atrás.',
        content: '{ phrase: "FRASE EN MAYÚSCULAS", hint?: "pista o categoría que ve la sala" }',
        example: { hint: 'Refrán', phrase: 'A QUIEN MADRUGA DIOS LE AYUDA' },
        tips: 'Frases de 2 a 6 palabras, conocidas por la edad del público. La pista orienta (Refrán, Película, Lugar…).',
    },
    imagen: {
        label: 'Adivina la imagen',
        what: 'Una imagen tapada por una cuadrícula que el coordinador destapa casilla a casilla mientras los equipos pulsan. Sin cuenta atrás.',
        content: '{ image: "/uploads/images/…", answer?: "respuesta", grid?: número de casillas (por defecto 24) }',
        example: { image: '/uploads/images/torre-de-pisa.jpg', answer: 'Torre de Pisa' },
        tips: 'La cuadrícula se calcula sola con las medidas de la foto, pero una foto vertical o cuadrada queda con bandas y un encuadre raro: si el motivo cabe, encuádrala a 16:9 con «editar_imagen» antes de usarla. Fotos donde un detalle no lo regale todo.',
    },
    aclara: {
        label: 'Imagen que se aclara',
        what: 'Una imagen pixelada o desenfocada que se va aclarando; los equipos pulsan y cuanto menos nítida estaba, más puntos (mínimo 20 %).',
        content: '{ image: "/uploads/images/…", answer: "respuesta", statement?: "enunciado", effect?: "pixel"|"blur", mode?: "auto"|"manual", duration?: segundos (5-600, por defecto 30) }',
        example: { statement: '¿Qué animal es?', image: '/uploads/images/koala.jpg', answer: 'Koala', effect: 'pixel', mode: 'auto', duration: 30 },
        tips: '"auto" se aclara sola en «duration» segundos; "manual" la aclara el coordinador con una barra.',
    },
    imagen_fija: {
        label: 'Imagen fija',
        what: 'Una imagen o un vídeo en la pantalla que el coordinador gestiona de viva voz, con pulsador o sin él.',
        content: '{ image: "/uploads/images/…" | video: "/uploads/videos/…", statement?: "texto", answer?: "respuesta", buzzer_enabled?: true, autoplay?: true, loop?: false }',
        example: { statement: '¿En qué película sale esta escena?', image: '/uploads/images/escena.jpg', answer: 'El Rey León', buzzer_enabled: true },
        tips: 'Imagen o vídeo, no los dos. También sirve para separadores (portadas de ronda, «descanso»), con buzzer_enabled: false.',
    },
    cancion: {
        label: 'Adivina la canción',
        what: 'Suena una canción en el coordinador; el ▶ abre el pulsador y el primero que pulsa la para; los demás pueden ponerse 2º, 3º y, si falla, responde el siguiente. Si no queda nadie, ▶ sigue y reabre el pulsador. El Caos es un filtro opcional al final (apagado de serie).',
        content: '{ answer: "título - artista", audio: "/uploads/audio/…", statement?: "texto", image?: "/uploads/images/…", chaos?: false, initial_chaos?: 0-100 (100) }',
        example: { statement: '¿Qué canción es?', answer: 'Despacito - Luis Fonsi', audio: '/uploads/audio/despacito.mp3' },
        tips: 'Pon siempre el mp3 de la biblioteca en audio (sin él, el coordinador tiene que elegir una en directo). Las melodías ya distorsionadas van tal cual (chaos apagado). chaos: true solo si el mp3 es limpio y se quiere distorsionar en directo; initial_chaos es la intensidad con la que empieza (el coordinador la mueve). En directo se puede cambiar la canción y la respuesta solo para esa partida.',
    },
    identidad: {
        label: 'Identidad (emparejar)',
        what: 'Emparejar elementos: arriba los fijos con un hueco; debajo las respuestas desordenadas que se arrastran. Cada pareja acertada puntúa.',
        content: '{ statement: "enunciado", pairs: [{ left: { text?, image? }, right: { text?, image? } }, …], explanation?: "texto" }',
        example: { statement: 'Une cada país con su capital', pairs: [{ left: { text: 'Francia' }, right: { text: 'París' } }, { left: { text: 'Italia' }, right: { text: 'Roma' } }, { left: { text: 'Portugal' }, right: { text: 'Lisboa' } }, { left: { text: 'Grecia' }, right: { text: 'Atenas' } }] },
        tips: 'Cada lado con texto, imagen o ambos. De 3 a 6 parejas. Las respuestas se barajan solas.',
    },
    abierta: {
        label: 'Respuesta abierta',
        what: 'Un enunciado general (opcional) y varias subpreguntas a la vez; cada equipo escribe sus respuestas. Corrección automática (da igual mayúsculas, tildes y signos) y el coordinador valida lo dudoso. Estilo «Lo sabe no lo sabe» sin cuenta atrás, o con tiempo.',
        content: '{ statement?: "enunciado general", subs: [{ text: "subpregunta", answer: "respuesta", alts?: "otra válida / otra más" }], time?: segundos (vacío = sin cuenta atrás) }',
        example: { statement: 'Escribe la respuesta de cada una', subs: [{ text: 'Autor del Quijote', answer: 'Miguel de Cervantes', alts: 'Cervantes' }, { text: 'Capital de Australia', answer: 'Canberra' }], time: 90 },
        tips: 'Lo normal es una pregunta por ronda con 4-10 subpreguntas. En «alts», todas las variantes aceptables separadas por «/». La corrección ignora mayúsculas, tildes y signos, pero «6.440» y «6440» son distintas: en cifras pon con y sin punto de miles, con y sin unidad («6440 / 6.440 / 6440 m2»); en nombres, también la forma corta («Cervantes»).',
    },
    pictionary: {
        label: 'Pictionary',
        what: 'Una palabra por pregunta que alguien dibuja mientras los demás adivinan con el pulsador. La ronda decide quién dibuja (config de ronda picMode).',
        content: '{ word: "palabra", category?: "categoría visible" }',
        example: { word: 'Faro', category: 'Lugares' },
        tips: 'Palabras dibujables (objetos, animales, acciones) acordes a la edad. Config de ronda: picMode "equipos" (cada palabra la dibuja un equipo en su iPad) o "ipad" (una pizarra fija); picTurns "auto"|"manual"; picDrawerPoints (puntos al que dibuja si aciertan). Tiempo por palabra: 60 s.',
    },
    tabu: {
        label: 'Tabú',
        what: 'Una palabra por pregunta que alguien explica sin decir las palabras prohibidas; los demás adivinan con el pulsador. Si acierta alguien, suman el que acierta y el equipo que explica. Si quien explica dice una prohibida, el coordinador pulsa «¡Tabú!»: se acaba la palabra y ese equipo pierde lo que habría ganado.',
        content: '{ word: "palabra", taboo: ["prohibida 1", …] (lo normal, 4 o 5), category?: "categoría visible" }',
        example: { word: 'Nieve', taboo: ['Blanco', 'Frío', 'Invierno', 'Copo', 'Esquí'], category: 'Naturaleza' },
        tips: 'Las prohibidas, las palabras que más ayudarían a explicarla (no sinónimos rebuscados). Config de ronda: picMode "equipos" (explica un equipo desde su iPad; los demás pulsan) o "ipad" (lee una persona de la organización desde un iPad fijo; pulsan todos y nadie pierde con «¡Tabú!»); picTurns "auto"|"manual"; picDrawerPoints (puntos para quien explica si aciertan y lo que pierde con «¡Tabú!»; sin poner, la mitad de los puntos). Tiempo por palabra: 60 s.',
    },
    letras: {
        label: 'Letras (la palabra más larga)',
        what: 'Unas letras (4-12) y gana la palabra válida más larga del diccionario usando cada letra una vez.',
        content: '{ letters: ["A","E",…] } o, para que las invente la app, { count: número de letras (4-12) }',
        example: { count: 9 },
        tips: 'Mejor { count } para que la app elija letras con buena palabra posible. 9 como en la tele; 6-7 para primaria.',
    },
    cifras: {
        label: 'Cifras (llegar al número)',
        what: 'Un número objetivo y 2-7 números para acercarse con + − × ÷. La app calcula y guarda la solución.',
        content: '{ target: número, numbers: [2-7 números], useAll?: false } o, para que los invente la app, { level: "facil"|"medio"|"dificil" }',
        example: { level: 'medio' },
        tips: 'Mejor { level }: siempre tiene solución exacta. Fácil = 4 números y objetivo de 2 cifras (primaria); difícil = como en la tele.',
    },
    otras: {
        label: 'Otras pruebas',
        what: 'Pruebas que se juegan en la sala sin iPads (patata caliente, adivina el refrán, mímica…) o fuera del programa. La ronda es la prueba: sale en el menú con su logo y, al lanzarla, en la pantalla. Cada pregunta (de 0 a N) enseña unas instrucciones o una foto, y la respuesta (texto y/o foto) queda oculta hasta «Mostrar respuesta». Sin cuenta atrás. En cada pregunta el coordinador puede abrir el pulsador (1º, 2º… y rebote si alguien falla; el fallo resta config.penalty, si la ronda la tiene); el acierto suma los puntos y cuenta como ganador. También marca a mano quién gana (uno o varios) y se le suman los puntos de la pregunta (config.points) o, si no tiene, los de la ronda (500 por defecto; también en una ronda sin preguntas).',
        content: '{ statement?: "instrucciones o enunciado", image?: "/uploads/images/…", answer?: "respuesta", answer_image?: "/uploads/images/… (foto de la respuesta)" } (al menos uno)',
        example: { statement: 'Refrán 3: «A quien madruga…»', answer: 'Dios le ayuda' },
        tips: 'Pon el logo de cada prueba en su ronda (config.logo): así cada prueba de sala sale con el suyo sin gastar tipos. Una ronda sin preguntas vale (solo se ve el logo): no la rellenes con preguntas vacías. Un refrán, una pista o una ronda de mímica por pregunta.',
    },
    karaoke: {
        label: 'Karaoke',
        what: 'La letra de una canción en la pantalla; cada equipo tiene un color y solo cantan los colores que salen en pantalla. Los puntos los da el coordinador a mano.',
        content: '{ lyrics: "bloque 1 línea 1\\nlínea 2\\n---\\nbloque 2…", numColors: 1|2|4, colors: ["rojo","amarillo","azul","verde"] (tantos como numColors), basePoints: entero }',
        example: { lyrics: 'Primera estrofa\nsegunda línea\n---\nEstribillo\nque todos cantan', numColors: 2, colors: ['rojo', 'azul'], basePoints: 100 },
        tips: 'Bloques separados por una línea con solo «---». Es una prueba de animación más que de conocimiento.',
    },
};

const TYPE_LIST = Object.keys(TYPES);

const GENERAL = `# GameShow: cómo está hecho un juego

Concurso en directo para eventos escolares y de grupos: un coordinador dirige desde una tablet, cada equipo juega en un iPad y un proyector muestra la sala.
- **Juego** → contiene **rondas** (en orden: la escaleta) → cada ronda es de UN tipo de prueba y contiene **preguntas**.
- El juego tiene un tema visual (logo, colores, fondos, sintonías).
- Puntos por defecto: 500 por pregunta (ver sección «puntos»).

## Flujo recomendado para encargar un juego
0. Si vas a trabajar sobre un juego que ya existe (o duplicas uno), lee antes «ver_validacion»: lo que el usuario ya aprobó o rechazó en él no se vuelve a proponer.
1. Pregunta (si no lo sabes): edad o curso, número de equipos, duración aproximada, temática y si hay proyector.
2. Mira los medios disponibles con «listar_medios» si vas a usar fotos o audios.
3. Crea todo de golpe con «crear_juego» (rondas y preguntas dentro). Si algo no vale, no se crea nada y te digo qué corregir.
4. Revisa con «revisar_juego» (incluye «comprobar_juego»). Arregla sola lo obvio (numeración, signos, espacios, mayúsculas, variantes de cifras) y te devuelve:
   - «arreglado»: cuéntaselo al usuario, antes → después.
   - «proponer»: cambios razonables que decide él. Redacta tú la propuesta concreta (el enunciado o la opción más corta, el nuevo orden…; si trae «propuesta», ya está calculada) y pregúntale. Aplícala solo con su sí.
   - «avisar»: fallos sin propuesta automática: díselos (y propón tú algo si lo ves claro).
   - «a_ojo»: compruébalo tú mirando (fotos frente a respuestas, órdenes de Boom, cifras) y cuenta lo que encuentres.
   Si el usuario pide solo revisar sin tocar nada, usa arreglar: false (te dice qué arreglaría).
5. Deja un **informe para validar** con «informe_validacion» (ver abajo) y aplica solo lo que el usuario apruebe.
6. Los juegos se crean como **borrador**: el usuario los revisa y los publica en el backoffice.

## Informe para validar (sí / no / corrección)
Cada vez que crees un juego, lo pases desde otro documento o lo revises, termina con un informe de lo que has cambiado o quieres cambiar y de lo que tiene que decidir el usuario:
- Déjalo con «informe_validacion»: un punto por cambio o decisión, con dónde (ronda y pregunta), cambio (antes → después) y motivo en pocas palabras. Agrupa lo repetido (todas las erratas juntas, todas las fotos de una ronda juntas) para que sea corto. Si de un punto sale un criterio general, ponlo en «regla» (el usuario puede marcarlo «Aplicar siempre»).
- Dile al usuario que en el backoffice el juego tiene la etiqueta «N por validar»: ahí responde Sí, No o Corrección a cada punto. Mientras tanto no apliques lo propuesto.
- Cuando te avise, lee las respuestas con «ver_validacion»: aplica los «sí» y las correcciones tal cual (la nota dice cómo), deshaz los «no» (o no los hagas), cierra el informe con «aplicado» y cuéntale qué has hecho.
- No vuelvas a proponer lo que ya rechazó: está en el historial del juego (también en el del juego del que se copió).
- Si la herramienta no está disponible, haz lo mismo con una lista numerada en el chat: el usuario responde «3 sí», «4 no», «5: mejor “…”».
- Los **criterios de la casa** (al final de esta guía, si hay) los ha marcado el usuario para todos los juegos: síguelos siempre.

## Si partes de un documento o de otro juego (PPT, Excel, juego base)
- Respeta el texto original: pásalo tal cual y no reescribas para «pulirlo». Si ves erratas, tildes, signos («¿?») o datos que estén mal, no los cambies: proponlos en el informe (antes → después y por qué) y aplícalos solo con su sí. Revisa con «revisar_juego» y arreglar: false, y lleva al informe lo que arreglaría.
- Si el original no trae un texto que la app necesita (enunciado de Precio, nombres de Identidad, respuestas alternativas…), escríbelo y dilo en el informe.
- Las frases para completar son válidas («El prefijo “EPI” significa…», con sus opciones): no las conviertas en pregunta.
- Copia solo las pruebas que te piden. Lo habitual es partir de una batidora base y añadirle las pruebas personalizadas del cliente que te indiquen. Las rondas de prueba o de ejemplo del juego base («Pictionary prueba», «Prueba vídeos»…), las sintonías, la música y los bonos no se añaden si no se piden; pregunta antes.
- Si te piden quitar pruebas, confirma la lista completa de las que se quedan antes de borrar nada: rehacer una ronda borrada cuesta más que preguntar.
- Los carteles de película, las portadas y otras imágenes verticales a propósito se dejan verticales.

## Reglas
- Escribe en castellano correcto, con tildes. Textos cortos: se leen en un proyector y en iPads.
- Un juego con el coordinador o la pantalla abiertos está **en directo**: no se puede tocar (trabaja en una copia con «duplicar_juego»).
- No se pueden borrar juegos; sí rondas y preguntas.
- Los medios se citan por su dirección en la biblioteca (/uploads/images/…, /uploads/audio/…, /uploads/videos/…).
- Duración orientativa: una pregunta de multirespuesta o Precio ≈ 1 min en directo; pulsador ≈ 40 s; Boom, Identidad, Cifras, Letras ≈ 2 min; Respuesta abierta ≈ 4-6 min; Pictionary ≈ 1,5 min por palabra.
- Un juego de 1 hora suele tener 5-7 rondas de 4-8 preguntas, alternando tipos tranquilos (multirespuesta) con tipos de pulsador o movimiento.
- Contenido: no repitas preguntas ni respuestas correctas (la sala se da cuenta), comprueba los datos que no vengan del usuario y avísale de los dudosos o contradictorios en vez de inventar. Si te pide dificultad creciente, ordena de fácil a difícil dentro de cada ronda (y de ronda en ronda).
- Pruebas que se juegan fuera de la app (en sala, sin iPads) pero que deben salir en la escaleta con su logo: una ronda de tipo «otras» por prueba, con su logo en la ronda (config.logo, que manda sobre el logo del tipo). Puede no tener preguntas (solo se ve el logo) o tener una por paso, con instrucciones y respuesta opcionales (texto y/o foto). No uses «imagen_fija» ni otros tipos para esto.`;

const POINTS = `# Puntos

- Config de ronda: { points: 500, fastestExtra: true, penalty: 0, time: segundos }. Una pregunta puede llevar los suyos en su config ({ points, fastestExtra, time, penalty }).
- Pruebas con tiempo (multirespuesta, Precio, Boom, Identidad, Cifras, Letras, abierta con tiempo): acertar da la mitad fija y la otra mitad según la rapidez; +10 % (fastestExtra) al más rápido de los que lo aciertan todo.
- Pulsador, Ruleta, Adivina la imagen, Imagen fija, Canción: los puntos enteros al acertar (sin tiempo). Imagen que se aclara: según lo nítida que estaba.
- Otras pruebas: los puntos enteros a cada equipo que el coordinador marque como ganador (sin extra ni penalización).
- Identidad: parte proporcional a las parejas acertadas. Respuesta abierta: proporcional a las subpreguntas acertadas + extra al que más acierta.
- penalty: puntos que se restan al fallar (sobre todo en pulsador). Por defecto 0.
- Premio (bono) en una pregunta, en su config: premio: { tipo: "freeze" } (congelar a un rival), { tipo: "lock_all" } (congelar a todos), { tipo: "puntos", cantidad: 50 }, { tipo: "anuncio", texto?: "…", imagenUrl?: "/uploads/images/…" }. Úsalo con moderación (1-2 por juego).
- Tiempos por defecto de la ronda: 30 s; Pictionary, Cifras y Letras 60 s (0 = sin límite); pulsador, imagen y abierta no usan el tiempo de la ronda.`;

const THEME = `# Tema del juego (theme)

Todo opcional:
- logo: "/uploads/images/logo.png" → logo del juego (portada, menús, cabecera del iPad fuera de ronda)
- clientLogo: "/uploads/images/logo-cliente.png" → logo del cliente (empresa o colegio que contrata): pequeño y fijo arriba a la izquierda de la pantalla de sala y en la barra del iPad durante todo el juego (salvo karaoke). Mejor con fondo transparente y apaisado. Sin clientLogo no sale nada.
- primaryColor / secondaryColor: "#rrggbb" (el secundario se aclara solo si es oscuro)
- backgroundType: "none" | "color" | "gradient" | "image", con backgroundColor ("#rrggbb"), backgroundGradient (nightSky, deepOcean, sunset, aurora, neon, forest, fire o un CSS) o backgroundImage ("/uploads/images/…")
- backgroundApplyToAll: true → el fondo del juego en todas las pruebas
- homeBackground: imagen de fondo de la portada
- types: { <tipo>: { logo?, background?, jingle? } } → logo, fondo y sintonía por tipo de prueba
- music: ["/uploads/audio/…", …] música de fondo; sound: { max: segundos de sintonía (20), fadeIn: true, fadeOut: true }
- noScreen: true → juego sin proyector (los iPads muestran la sala); audio: "ipads" → el sonido sale de los iPads
- musicSource: "spotify" y spotifyPlaylist: enlace o "spotify:playlist:ID"
- freezeMode: "pregunta" → las congelaciones se quitan solas en la pregunta siguiente
Config de ronda (además de los puntos): logo, background ("/uploads/images/…"), jingle ("/uploads/audio/…" o "none").
- Sin sintonías ni música: no pongas nada (no hay ninguna por defecto; solo suenan los pitidos cortos de la pantalla al pulsar, acertar o en la cuenta atrás). jingle "none" solo hace falta para quitar en UNA ronda la sintonía que tenga su tipo.
- Colores: sácalos del logo o de los logos de las pruebas. Un color muy oscuro como secundario la app lo aclara (se usa como letra sobre fondo oscuro).`;

const MEDIA = `# Medios

La biblioteca tiene imágenes (/uploads/images/), audios (/uploads/audio/) y vídeos (/uploads/videos/). En preguntas y tema se usan SIEMPRE direcciones de la biblioteca (se precargan en los iPads y funcionan sin internet), nunca enlaces de fuera.

## Buscar y ver
- «listar_medios»: busca por nombre (todas las palabras, sin tildes). «hoja_miniaturas»: una imagen con miniaturas numeradas para elegir de un vistazo. «ver_medio»: ves una imagen en grande, sus medidas y qué juegos la usan.
- Mira las imágenes antes de usarlas en «imagen», «aclara» o «precio»: que se entienda la respuesta y que no aparezca escrita en la foto.

## Conseguir archivos
- El usuario te da fotos, audios o vídeos en el chat → tú no puedes subir esos adjuntos: crea un enlace con «enlace_subida» y pásaselo; los arrastra (o una carpeta entera) y te avisa; luego «ver_subidas» te dice qué dirección tiene cada uno. Nombra el enlace con una «nota» clara.
- Trabajas con archivos del ordenador (Claude Code, Cowork) → súbelos tú al mismo enlace con curl (el comando viene en la respuesta de «enlace_subida»). Si curl no llega a internet, dale el enlace al usuario.
- Necesitas un juego entero en el ordenador (ensayo completo con «tools/tests/ensayo-juego.js», copia de seguridad) → «exportar_juego» da un enlace temporal al .zip (con «sin_medios» pesa kilobytes). Bájalo con curl a una carpeta temporal y bórralo al acabar.
- Imagen de internet, de Canva (exporta el diseño y usa su enlace de descarga), de Google Drive o Dropbox («cualquiera con el enlace») → «descargar_medio». Usa solo imágenes que se puedan usar (las del usuario, las que crees, o de bancos libres); ante la duda, pregunta.
- Gráficos sencillos (carteles de ronda, fondos, rótulos, marcadores de posición, iconos) → escríbelos en SVG con «crear_grafico». No ves cómo queda: diseños limpios, texto grande y centrado (text-anchor="middle"), Arial/Helvetica en negrita, buen contraste. Para algo vistoso o fotográfico, mejor Canva.
- Nombres de archivo descriptivos («torre-eiffel», «logo-colegio-san-jose»): así se encuentran luego.

## Editar
- «editar_imagen» guarda siempre un archivo nuevo (la original no se toca) y te enseña el resultado: recortar, encuadrar a 16:9, redimensionar, rellenar con bandas, girar, voltear, brillo, contraste, grises, desenfocar o pixelar (entera o una zona), tapar una zona, quitar bordes, quitar la transparencia. Después pon la dirección nueva en la pregunta o el tema.
- Si en la foto se lee la respuesta (un rótulo, un nombre): recórtala, o «pixelar»/«desenfocar» con «zona», o «tapar» ese rectángulo. Mira el resultado.

## Limpiar la biblioteca (borrar, renombrar, duplicados)
Nunca borras nada de verdad: lo que quitas va a una **papelera** (30 días; luego se vacía sola) y «recuperar_medio» lo devuelve. Aun así, estas herramientas cambian lo que ven los juegos: sigue este orden.
1. **Mira antes de tocar**: «uso_medios» dice en qué juego, ronda y pregunta se usa cada archivo (y si está en la playlist de música por defecto o en un juego en directo). «uso_medios» con «sin_uso: true» lista lo que nadie usa y con «rotas: true» lo que los juegos citan y ya no existe. «duplicados_medios» agrupa los idénticos (mismo contenido, aunque se llamen «1781092….mp3») y propone cuál conservar; con «parecidas: true» busca también fotos parecidas (otro tamaño o compresión): esas pueden ser fotos distintas, míralas con «hoja_miniaturas» y pregunta.
2. **Todo lo que cambia hace primero una simulación**: «borrar_medios», «renombrar_medio» y «unificar_duplicados» sin «confirmar: true» solo cuentan qué pasaría. Enséñale al usuario el plan (qué archivos, en qué juegos se usan, cuánto espacio) y espera su **sí explícito** a ESE plan; solo entonces repite la llamada con «confirmar: true». Un «limpia lo que sobre» no basta: enséñale la lista. Si cambia la lista, vuelve a preguntar.
3. **Duplicados**: usa «unificar_duplicados» (no «borrar_medios»): cambia en todos los juegos la dirección de los sobrantes por la del que se conserva y manda los sobrantes a la papelera; sus direcciones viejas siguen funcionando (redirigen). Conserva el que ya usan los juegos o el de nombre descriptivo. Con fotos solo parecidas hace falta «aunque_distintos: true», y solo si el usuario las ha visto y lo ha dicho.
4. **En uso**: «borrar_medios» no borra un archivo que usa un juego. «forzar: true» solo si el usuario lo ha pedido expresamente sabiendo que el juego se queda con esa referencia rota; lo normal es sustituirlo antes (otra foto, o «unificar_duplicados»). Un archivo usado por un juego **en directo** no se toca (ni forzando): pide que cierren la partida.
5. **Renombrar**: «renombrar_medio» pone un nombre descriptivo («torre-eiffel») y cambia la dirección en todos los juegos y en la playlist; la vieja redirige. Úsalo con los archivos de nombre raro que sí se usan; con los que no se usan, mejor borrarlos si el usuario quiere.
6. «ver_papelera» enseña lo quitado y cuándo se vacía; «recuperar_medio» lo devuelve (si era un duplicado unificado, los juegos siguen con el que se conservó). Todo queda en el registro del conector.
7. Al subir o descargar un archivo idéntico a uno que ya está, no se guarda otra copia: la respuesta trae «ya_existia: true» y la dirección del que ya estaba: usa esa. Para no acumular nombres raros, pon siempre «nombre» en «descargar_medio» y una «nota» clara en «enlace_subida».

## Medidas recomendadas
- Pantalla (fondos, imagen fija, «imagen», «aclara», «precio»): horizontal 16:9, 1920×1080 (mínimo ~1280 de ancho). Las fotos verticales o cuadradas, pásalas a 16:9 aunque la app las ajuste (si no, quedan bandas y encuadres raros): «encuadrar» con el foco donde esté el motivo; si al recortar se pierde algo importante, «rellenar» con bandas del color del fondo. Mira siempre el resultado.
- Fondo del juego: sin logo ni texto en el centro (queda detrás de las preguntas). Si solo hay versiones con logo, recorta una parte limpia o usa otra versión del mismo diseño.
- Logos (del juego, de tipo de prueba): PNG con fondo transparente, ~800 px de ancho.
- Identidad (parejas con imagen): cuadradas o 4:3, todas parecidas.
- Las fotos se guardan como mucho a 1920 px (se reducen solas). Audio: mp3. Vídeo: mp4 (máx. 50 MB).
- Si citas un archivo que no existe, la pregunta se guarda igual pero te aviso: díselo al usuario.`;

function typeSection(t) {
    const d = TYPES[t];
    if (!d) return null;
    return `## ${d.label} (tipo "${t}")\n${d.what}\n- content: ${d.content}\n- Ejemplo: ${JSON.stringify(d.example)}\n- Consejos: ${d.tips}`;
}

function typesSection() {
    return '# Tipos de prueba\n\n' + TYPE_LIST.map(typeSection).join('\n\n');
}

const SECTIONS = ['general', 'tipos', 'puntos', 'tema', 'medios'];

function guide(section) {
    const s = String(section || 'todo').toLowerCase().trim();
    if (TYPES[s]) return typeSection(s);
    switch (s) {
        case 'general': return GENERAL;
        case 'tipos': return typesSection();
        case 'puntos': return POINTS;
        case 'tema': return THEME;
        case 'medios': return MEDIA;
        default: return [GENERAL, typesSection(), POINTS, THEME, MEDIA].join('\n\n');
    }
}

// Lo que recibe Claude al conectarse (corto: el detalle está en «guia»)
const INSTRUCTIONS = `GameShow es la plataforma de concursos en directo de Kopérnico (eventos escolares y de grupos): coordinador en una tablet, un iPad por equipo y un proyector.
Con estas herramientas puedes crear y editar juegos (rondas y preguntas de ${TYPE_LIST.length} tipos: ${TYPE_LIST.join(', ')}).
Antes de crear o editar, lee la guía con la herramienta «guia» (una vez por conversación basta): tiene el formato exacto de cada tipo, los puntos, el tema y consejos.
También puedes ver, subir (enlace de subida o descarga de internet), editar y crear imágenes: sección «medios» de la guía.
Antes de dar un juego por terminado, revísalo con «revisar_juego». Termina dejando un informe para validar con «informe_validacion» (cada cambio o decisión, antes → después): el usuario responde sí, no o su corrección en el backoffice y tú lo lees con «ver_validacion». Antes de trabajar en un juego que ya existe, mira «ver_validacion» para no proponer lo ya rechazado, y sigue los criterios de la casa de la guía. Si partes de un PPT u otro juego, pásalo tal cual: los cambios de texto (también erratas y datos) se proponen en el informe y no se hacen sin preguntar. Los juegos se crean en borrador; el usuario los publica. No se pueden borrar juegos ni tocar uno que esté en directo. Escribe en castellano con tildes y textos cortos.`;

module.exports = { TYPES, TYPE_LIST, SECTIONS, guide, INSTRUCTIONS };
