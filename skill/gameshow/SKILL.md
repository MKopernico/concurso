---
name: gameshow
description: Cómo trabaja Kopérnico con GameShow (su app de concursos en directo) a través del conector «GameShow». Úsala siempre que te pidan crear, montar, duplicar, pasar, revisar o corregir un juego o concurso de GameShow; pasar un PowerPoint (PPT) de Google Drive a juego; partir de una batidora y añadir pruebas personalizadas de un cliente; o aplicar lo que el usuario ha validado («ya lo he validado», «N por validar»). También si nombran 50x15, Boom, Identity, Precio justo, Cifras, Letras, Pictionary u otra prueba del concurso.
---

# GameShow: cómo trabajamos

GameShow es la app de concursos en directo de Kopérnico. Con el conector «GameShow» puedes crear y editar juegos; esta skill dice **cómo** se encargan, se pasan y se revisan en la casa. El **formato** de cada prueba, los puntos, el tema y los criterios de la casa están en la guía del conector: esta skill no los repite.

## 0. Antes de nada

1. **Comprueba que tienes el conector.** Si no ves las herramientas de GameShow (`guia`, `listar_juegos`, `duplicar_juego`…), para y explica: «Falta conectar GameShow: en el backoffice, ⚙ Configuración › Claude › Crear clave, y pega la dirección en Claude › Configuración › Conectores › Añadir conector personalizado». No intentes montar el juego de otra forma.
2. **Lee la guía** con `guia` (sin sección, una vez por conversación). Al final trae los **criterios de la casa**: síguelos siempre, aunque esta skill no los mencione.
3. **Si vas a tocar un juego que ya existe** (o a duplicarlo), lee antes `ver_validacion` de ese juego: lo que el usuario ya aprobó o rechazó no se vuelve a proponer. Si tiene un informe a medias o validado sin aplicar, díselo antes de seguir.

## 1. Qué preguntar antes de empezar

Además de lo que pide la guía (edad, equipos, duración, temática, proyector), aclara lo que falte de esto, en un solo mensaje y sin agobiar:

- **De qué juego se parte**: qué batidora base (búscala con `listar_juegos`) o qué PPT (enlace de Drive). Si hay varias parecidas, enséñale los nombres y que elija.
- **Qué pruebas personalizadas** lleva el cliente: cuántas, de qué tipo y su contenido (preguntas, fotos, respuestas). No las inventes: si el usuario no da el contenido, pregunta si quiere que lo propongas tú.
- **Qué rondas se quedan** del juego base, si no se quedan todas.
- **Nombre del juego** (cliente y año) y **fecha** del evento.

Si el encargo es claro (por ejemplo «duplica la Batidora X y añade una ronda de Boom con estas 3 preguntas»), no preguntes: hazlo.

## 2. Encargo habitual: batidora base + pruebas del cliente

1. `duplicar_juego` del juego base con el nombre que toque. **Nunca trabajes sobre el original**: ni la batidora base ni un juego de un cliente.
2. `ver_validacion` de la copia: trae el historial heredado del original.
3. La copia **hereda la fecha, el código de acceso y la nota interna** del original. Pon la fecha del evento si te la han dado (`editar_juego`); si no, llévalo al informe.
4. Añade **solo** las pruebas personalizadas que te indiquen (`crear_ronda` con sus preguntas) y colócalas donde diga el usuario (`ordenar_rondas`); si no lo dice, al final y avísalo en el informe.
5. **El logo de prueba va por tipo**: si la prueba nueva es de un tipo que ya usa otra prueba del juego (por ejemplo, pulsador = Trivial), saldrá con ese logo. Avísalo en el informe y pregunta si hay logo propio.
6. **Pruebas que se juegan en la sala, sin iPads** (patata caliente, adivina el refrán, juegos propios…): una ronda de tipo «otras» (Otras pruebas) por prueba, con su logo en la ronda (`config.logo`). Puede ir sin preguntas (solo el logo) o con una pregunta por paso (instrucciones y respuesta opcionales, texto y foto). Nada de imagen fija para esto.
7. Lo que no se pide no se añade: **ni sintonías, ni bonos, ni rondas de prueba o de ejemplo**. Si crees que harían falta, pregúntalo o propónlo en el informe.
8. Si piden quitar pruebas del juego base, confirma antes **la lista completa de las que se quedan**.

## 3. Pasar un PPT de Google Drive a juego

- Necesitas el **conector de Google Drive** activado. Si no está, pide que lo activen o que te pasen el archivo; no trabajes de memoria.
- Lee el PPT entero y **localiza las respuestas** de cada pregunta: suelen ir marcadas por el formato (otro color, un recuadro, la diapositiva siguiente, el orden en la solución de Boom). Si en alguna no está claro cuál es, **no la adivines**: pregúntalo o déjalo como punto del informe.
- El texto pasa **tal cual**: enunciados, opciones y nombres. Las erratas, tildes, signos o datos que veas mal **no los cambies**: van al informe (antes → después y por qué) y se aplican solo con su sí.
- Si la app necesita un texto que el PPT no trae, escríbelo y dilo en el informe.
- **Imágenes**: súbelas con las herramientas de medios (`descargar_medio` si tienen enlace; si no, `enlace_subida` y que el usuario arrastre los archivos). Las fotos verticales se encuadran a 16:9 como dice la guía; **los carteles de película, portadas y otras imágenes verticales a propósito se quedan verticales**.
- **Limpiar la biblioteca** (borrar, renombrar, duplicados): sigue la sección «Limpiar la biblioteca» de la guía. Resumen: mira primero con `uso_medios`, enséñale la lista al usuario y **no confirmes nada sin su sí** (`confirmar: true`); un medio en uso no se borra salvo que lo pida expresamente.
- Respeta el orden del PPT salvo que te digan otra cosa.

## 4. Revisar

- Antes de dar un juego por terminado, `revisar_juego`.
- Si el juego viene de un original (PPT, juego base, juego del cliente), usa **`arreglar: false`**: no toques nada y lleva al informe lo que arreglaría y lo que propone.
- Lo que la revisión marca «a ojo» (fotos frente a respuestas, órdenes de Boom, cifras) míralo tú y cuéntalo.
- La revisión no ve las tildes que faltan («¿Como se llama…?») ni las faltas de ortografía: lee tú los textos nuevos y lleva lo que veas al informe.
- Si te piden **solo revisar** un juego, también `arreglar: false`, y todo al informe.
- Sobre una batidora base, la revisión también avisa de cosas del juego base (carteles verticales, rondas con distinto número de preguntas…). Eso ya estaba así y validado: no lo metas en el informe salvo que sea un fallo claro. Céntrate en lo que has añadido o cambiado.

## 5. Informe para validar: SIEMPRE

Cada vez que crees, pases, completes o revises un juego, termina con `informe_validacion` en ese juego: un punto por cambio o decisión (dónde, antes → después, motivo), agrupando lo repetido. Incluye también lo que hiciste sin preguntar (dónde pusiste las rondas nuevas, textos que tuviste que escribir) para que el usuario pueda decir que no.

Después dile al usuario, con estas palabras o parecidas:

> «En el backoffice, el juego tiene la etiqueta **N por validar**. Ábrela y responde **Sí**, **No** o **Corrección** a cada punto (puedes guardar a medias). Si algo te sirve para todos los juegos, marca **Aplicar siempre**. Cuando acabes, dime "ya lo he validado".»

Mientras tanto **no apliques nada de lo propuesto**.

## 6. Cuando el usuario dice «ya lo he validado»

1. `ver_validacion` del juego.
2. Aplica los **sí** tal cual y las **correcciones** como diga su nota. **Deshaz** lo que recibió un **no** (o no lo hagas, si era una propuesta).
3. Si algo de una nota no se entiende, pregunta antes de aplicarlo.
4. Cierra con `ver_validacion` y `aplicado` = el id del informe.
5. Cuéntale en pocas líneas qué has hecho. Si al aplicar has cambiado algo nuevo que no estaba en el informe, déjalo en un informe nuevo.

## 7. Lo que nunca se hace

- **Publicar** un juego: lo publica el usuario en el backoffice cuando lo ha revisado.
- **Tocar un juego en directo** (con el coordinador o la pantalla abiertos): se duplica y se trabaja en la copia, o se espera.
- **Borrar** juegos, o rondas y preguntas que no te hayan pedido quitar.
- **Reescribir** textos que no están mal para «pulirlos»: si se puede decir mejor, va al informe como propuesta.
- **Inventar** datos, respuestas o contenido del cliente: pregunta o avisa.

## Cómo hablar con el usuario

Quien encarga suele ser un compañero de Kopérnico que prepara eventos, no un programador. Escribe en castellano, claro y corto, sin jerga técnica ni ids largos (di «la ronda de Boom», no «r_3f2a…»). Al terminar cada encargo: qué has hecho, qué queda pendiente de él (validar, publicar, pasar fotos o canciones) y el nombre exacto del juego.
