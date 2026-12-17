// La foto del castillo: leerla y dar los puntos sin molestar a un lider.
//
// El aviso "ya doné mi castillo" lo confirmaba un lider mirando el juego.
// Con una captura del mapa de guerra la IA lee que castillo esta a cuanto,
// y la API de Clash dice quien esta debajo de quien: si el castillo del de
// abajo del que avisa esta lleno, los puntos se dan solos. Si no se ve, no
// cuadra, o la foto es de otra guerra, queda como antes: un lider con ✅.
//
// Lo que se cruza con la API y NO con la foto: la posicion del que avisa
// en el mapa, el nombre del de abajo, el rival de esta guerra. La foto solo
// aporta lo que la API no enseña: cuantas tropas hay en ese castillo. Asi
// una captura vieja, de otra guerra o de otro castillo no cuela, y el
// modelo no tiene que adivinar nada que ya sepamos.
//
// Lo que sigue sin poder comprobarse: QUIEN lleno el castillo. El juego no
// enseña el nombre del donante en el castillo de guerra (es una peticion
// de la comunidad desde 2014). Si el de abajo esta lleno, se da por hecho
// que fue el de arriba, que es su deber; si otro lo lleno por el, los
// puntos se los lleva igual, y eso lo arregla un ❌ de un lider.

// sharp con import normal: asi el rastreo de Vercel lo ve y lo mete en la
// funcion. Con el import invisible de antes (webpackIgnore) no lo metia, y
// el recorte fallo SIEMPRE en produccion con "Cannot find package 'sharp'"
// (16 oct 2026). Este modulo es solo de servidor: el panel lee las reglas
// de retos-reglas.js, no de aqui.
import sharp from 'sharp';
import { leerImagen, MODELOS_VISION } from './vision.js';
import { pedirPerfil } from './coc-perfil.js';
import { PUNTOS_CASTILLO, temporadaDe } from './castillos.js';
import { plano, parecidos } from './nombres.js';

const BASE = process.env.COC_BASE_URL || 'https://cocproxy.royaleapi.dev/v1';
const COC = process.env.COC_TOKEN;

const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

// Groq acepta imagenes en base64 hasta 4 MB; en bytes crudos, unos 3 MB.
const MAX_BYTES = 3 * 1024 * 1024;

/**
 * La imagen que trae un mensaje de Telegram, si trae: la foto (el tamaño
 * mayor de los que manda Telegram) o un archivo de imagen mandado sin
 * comprimir. { fileId, mime } o null.
 */
export function fotoDe(msg) {
  if (!msg) return null;
  if (Array.isArray(msg.photo) && msg.photo.length) {
    const mayor = msg.photo.reduce((a, b) => ((b.width ?? 0) * (b.height ?? 0) > (a.width ?? 0) * (a.height ?? 0) ? b : a));
    return { fileId: mayor.file_id, mime: 'image/jpeg', bytes: mayor.file_size ?? null };
  }
  const d = msg.document;
  if (d?.file_id && /^image\/(jpeg|png|webp)$/i.test(d.mime_type ?? '')) {
    return { fileId: d.file_id, mime: d.mime_type.toLowerCase(), bytes: d.file_size ?? null };
  }
  return null;
}

/** Descarga la imagen de Telegram y la devuelve en base64, o null. */
export async function bajarFoto(token, { fileId, mime, bytes }) {
  if (!token || !fileId) return null;
  if (bytes && bytes > MAX_BYTES) return null;
  try {
    const r = await fetch(`https://api.telegram.org/bot${token}/getFile?file_id=${encodeURIComponent(fileId)}`, {
      signal: AbortSignal.timeout(6000),
    });
    const j = await r.json();
    const ruta = j?.result?.file_path;
    if (!ruta) return null;
    const f = await fetch(`https://api.telegram.org/file/bot${token}/${ruta}`, { signal: AbortSignal.timeout(10000) });
    if (!f.ok) return null;
    const buf = Buffer.from(await f.arrayBuffer());
    if (buf.length > MAX_BYTES) return null;
    return { base64: buf.toString('base64'), mime };
  } catch (e) {
    console.error(`[castillo-foto] no pude bajar la foto: ${e?.message ?? e}`);
    return null;
  }
}

// ---------- La guerra, por la API ----------

async function coc(ruta, { crudo = false } = {}) {
  if (!COC) return crudo ? { status: 0, data: null } : null;
  try {
    const r = await fetch(`${BASE}${ruta}`, {
      headers: { Authorization: `Bearer ${COC}`, Accept: 'application/json' },
      signal: AbortSignal.timeout(8000),
    });
    const data = r.ok ? await r.json() : null;
    // crudo: tambien el status, para distinguir "no esta en guerra" de
    // "no me dejan verlo" (403: registro de guerra privado).
    return crudo ? { status: r.status, data } : data;
  } catch {
    return crudo ? { status: 0, data: null } : null;
  }
}

const tagUrl = (t) => encodeURIComponent(String(t ?? '').trim().toUpperCase().replace(/^#?/, '#'));

/** El clan tal cual lo da la API (/clans/{tag}), o null. */
export async function clanDe(clanTag) {
  return coc(`/clans/${tagUrl(clanTag)}`);
}

/**
 * La guerra en curso del clan, con NUESTRO clan siempre en `clan`. Primero
 * la guerra normal; si el clan esta en liga, la guerra de la ronda en
 * curso (en CWL /currentwar dice notInWar y hay que ir por el grupo de
 * liga). Null si no hay ninguna en preparacion o batalla.
 */
export async function guerraDe(clanTag) {
  const normal = await coc(`/clans/${tagUrl(clanTag)}/currentwar`);
  if (normal && ['preparation', 'inWar'].includes(normal.state)) return normal;
  return (await rondasAbiertas(clanTag))[0] ?? null;
}

/**
 * TODAS las guerras abiertas del clan, la normal y las rondas de liga, con
 * nuestro clan siempre en `clan`. En CWL coexisten un dia la ronda en
 * batalla y la siguiente en preparacion: guerraDe() se queda con la de
 * preparacion (es donde se dona el castillo); para "¿quien falta por
 * atacar?" hace falta la que esta en batalla, o sea, las dos.
 */
export async function guerrasAbiertas(clanTag) {
  const { status, data: normal } = await coc(`/clans/${tagUrl(clanTag)}/currentwar`, { crudo: true });
  const lista = normal && ['preparation', 'inWar'].includes(normal.state) ? [normal] : [];
  const abiertas = lista.concat(await rondasAbiertas(clanTag));
  // 403: el clan tiene el registro de guerra privado y la API no enseña su
  // guerra normal (las rondas de liga si se ven). Se avisa, no se calla.
  return { abiertas, privado: status === 403 };
}

/** Las rondas de liga en preparacion o batalla, la ultima primero: 0, 1 o 2. */
async function rondasAbiertas(clanTag) {
  const grupo = await coc(`/clans/${tagUrl(clanTag)}/currentwar/leaguegroup`);
  if (!grupo?.rounds?.length) return [];
  const rondas = grupo.rounds.filter((r) => (r.warTags ?? []).some((t) => t && t !== '#0'));
  const mio = tagUrl(clanTag);
  const abiertas = [];
  // De la ultima ronda con guerras hacia atras, como mucho dos: la que
  // esta en batalla y la que esta en preparacion coexisten un dia.
  for (const ronda of rondas.slice(-2).reverse()) {
    for (const tag of ronda.warTags) {
      if (!tag || tag === '#0') continue;
      const g = await coc(`/clanwarleagues/wars/${tagUrl(tag)}`);
      if (!g || !['preparation', 'inWar'].includes(g.state)) continue;
      if (tagUrl(g.clan?.tag) === mio) {
        abiertas.push(g);
        break;
      }
      if (tagUrl(g.opponent?.tag) === mio) {
        abiertas.push({ ...g, clan: g.opponent, opponent: g.clan });
        break;
      }
    }
  }
  return abiertas;
}

/**
 * Quien esta debajo de quien en el mapa. Devuelve { mia, abajo } con
 * { posicion, nombre, tag, th } cada uno, o null si el jugador no esta en
 * esta guerra. El ultimo del mapa dona al primero: la rueda cierra.
 */
export function castilloDeAbajo(guerra, playerTag) {
  const gente = [...(guerra?.clan?.members ?? [])].sort((a, b) => (a.mapPosition ?? 0) - (b.mapPosition ?? 0));
  if (!gente.length) return null;
  const mio = tagUrl(playerTag);
  const i = gente.findIndex((m) => tagUrl(m.tag) === mio);
  if (i < 0) return null;
  const ficha = (m) => ({ posicion: m.mapPosition, nombre: m.name, tag: m.tag, th: m.townhallLevel });
  return { mia: ficha(gente[i]), abajo: ficha(gente[(i + 1) % gente.length]) };
}

// ---------- Lo que se le pide al modelo ----------

/** Los nombres de la lista, sin la seña entre parentesis, en minusculas. */
const NOMBRE_LISTA = (s) => String(s).replace(/\s*\(.*\)\s*$/, '').trim();
const nombresValidos = () => new Set([...TROPAS_CASTILLO.tropas, ...TROPAS_CASTILLO.hechizos, ...TROPAS_CASTILLO.asedio].map((s) => NOMBRE_LISTA(s).toLowerCase()));

/** El nombre tal como va en la lista, o null si el modelo dijo algo que no existe aqui. */
export function tropaValida(nombre) {
  const q = String(nombre ?? '').replace(/\s*\(.*\)\s*$/, '').trim().toLowerCase();
  if (!q) return null;
  for (const s of [...TROPAS_CASTILLO.tropas, ...TROPAS_CASTILLO.hechizos, ...TROPAS_CASTILLO.asedio]) {
    if (NOMBRE_LISTA(s).toLowerCase() === q) return NOMBRE_LISTA(s);
  }
  return null;
}

// Lo que se puede donar a un castillo del clan. El modelo NO sabe los
// nombres de las tropas de Clash of Clans: sin esta lista leyo "Dark
// Wizard" y "Royal Giant" (de Clash Royale) donde habia Headhunters y un
// Furnace (15 sep 2026). Con la lista cerrada delante, y una seña de las que
// se confunden, acierta mas y, si no encaja, deja null en vez de inventar.
export const TROPAS_CASTILLO = {
  tropas: [
    'Barbarian (hombre rubio con espada)', 'Archer (mujer de pelo rosa con arco)', 'Giant (gigante barbudo naranja)', 'Goblin (verde con saco)', 'Wall Breaker (esqueleto con bomba)',
    'Balloon (globo con esqueleto)', 'Wizard (túnica azul, bola de fuego)', 'Healer (ángel con alas)', 'Dragon', 'P.E.K.K.A (robot con armadura y espada)', 'Baby Dragon',
    'Miner (con pala y casco)', 'Electro Dragon', 'Yeti (blanco peludo)', 'Dragon Rider', 'Electro Titan', 'Root Rider (sobre una raíz)', 'Thrower (gigante que lanza lanzas)',
    'Minion (murciélago azul)', 'Hog Rider (sobre un jabalí)', 'Valkyrie (pelirroja con hacha)', 'Golem (de piedra)', 'Witch (túnica morada, invoca esqueletos)', 'Lava Hound',
    'Bowler (lanza una bola de piedra)', 'Ice Golem', 'Headhunter (mujer de pelo morado, cerbatana/lanza, fondo morado)', 'Apprentice Warden', 'Druid (anciano de verde con cuernos)',
    'Furnace (un horno de piedra oscuro y achaparrado con la boca llena de fuego naranja, sin cara ni cuerpo: no es una persona)', 'Ruin Witch',
    'Super Barbarian', 'Super Archer', 'Super Giant', 'Sneaky Goblin', 'Super Wall Breaker', 'Rocket Balloon', 'Super Wizard', 'Super Dragon', 'Inferno Dragon', 'Super Minion',
    'Super Hog Rider', 'Super Valkyrie', 'Super Witch (bruja grande de morado con sombrero enorme; sí es una persona)', 'Ice Hound', 'Super Bowler', 'Super Miner', 'Super Yeti',
  ],
  hechizos: ['Lightning Spell', 'Healing Spell', 'Rage Spell', 'Jump Spell', 'Freeze Spell', 'Clone Spell', 'Invisibility Spell', 'Recall Spell', 'Revive Spell', 'Overgrowth Spell', 'Ice Block Spell', 'Totem Spell', 'Poison Spell', 'Earthquake Spell', 'Haste Spell', 'Skeleton Spell', 'Bat Spell'],
  asedio: ['Wall Wrecker', 'Battle Blimp', 'Stone Slammer', 'Siege Barracks', 'Log Launcher', 'Flame Flinger', 'Battle Drill', 'Troop Launcher', 'Sky Wagon'],
};

const LISTA_TROPAS =
  `Tropas: ${TROPAS_CASTILLO.tropas.join(', ')}.\n` +
  `Hechizos: ${TROPAS_CASTILLO.hechizos.join(', ')}.\n` +
  `Máquinas de asedio: ${TROPAS_CASTILLO.asedio.join(', ')}.`;

export const INSTRUCCIONES_MAPA = `Esta imagen debería ser una captura de pantalla de Clash of Clans con el mapa de una guerra de clanes, en el lado de las bases aliadas.

Cómo se ve ese mapa: arriba, una cabecera con los dos clanes ("CLAN A vs CLAN B"), el tiempo que queda y la fase ("Preparation Day" / "Día de preparación" o "Battle Day"). Cada base aliada tiene encima una etiqueta pequeña con "N/M" (tropas donadas al castillo del clan / capacidad, por ejemplo "0/60" o "60/60"; el segundo número depende del nivel de ese castillo: 60, 55, 50 o menos) y debajo su número de posición y el nombre del jugador ("22. Axe"). Si se tocó una base, abajo se abre una ventana con su número y nombre ("23. davinder"), el mensaje del jugador pidiendo tropas ("¡Necesito refuerzos!"), una barra con "N/M" junto al botón "Donate"/"Donar", un botón "Scout"/"Explorar" y los iconos de las tropas que YA TIENE DENTRO ese castillo, con su cantidad ("x1") y su nivel.

CUIDADO CON ESTO, es el fallo más común: las etiquetas "N/M" de OTRAS bases del mapa se cuelan por detrás de la ventana de abajo y parecen suyas. La barra de la ventana es la que está PEGADA al botón "Donate"/"Donar", en su misma línea; cualquier otro "N/M" que veas por encima o al lado pertenece a otra base y va con el número y el nombre de ESA base. Si ves "0/60" arriba a la derecha y "60/60" junto a "Donar", el castillo de la ventana es el de 60/60.

Devuelve SOLO un objeto JSON con esta forma, compacto (en una sola línea, sin espacios ni saltos de línea), sin comentarios:
{
  "es_mapa_de_guerra": true o false,
  "fase": "preparacion" | "batalla" | "desconocida",
  "clan_enemigo": "el clan de la derecha de la cabecera, tal como se lee, o null",
  "bases": [
    { "posicion": número de la base o null, "nombre": "nombre del jugador tal como se lee", "tropas": número o null, "capacidad": número o null, "ventana": true si es la base de la ventana de abajo, false si es una etiqueta del mapa }
  ],
  "tropas_donadas": [ { "tropa": "nombre si lo reconoces, o null", "cantidad": número o null, "nivel": número o null } ],
  "pedido": "el mensaje que el jugador escribió debajo de su nombre en la ventana de abajo pidiendo tropas, tal cual, o null"
}

Reglas:
- Una entrada por cada etiqueta "N/M" que se lea en el mapa (con el nombre de la base que tiene debajo) y otra para la ventana de abajo si la hay.
- "tropas" es el número de la izquierda de la barra "N/M"; "capacidad", el de la derecha. Si solo se lee uno, pon el otro en null.
- La barra de la VENTANA de abajo es la que vale y hay que leerla con cuidado: si no distingues el número de la izquierda con seguridad, pon null, NO pongas 0. Un 0 solo se pone si el castillo se ve claramente vacío, sin ningún icono de tropa dentro.
- Copia los nombres letra a letra, con sus símbolos. No traduzcas nada.
- Si algo no se lee con claridad, pon null. No adivines ni completes con lo que sería normal.
- Si la imagen no es del juego o no es el mapa de guerra, devuelve {"es_mapa_de_guerra": false, "fase": "desconocida", "clan_enemigo": null, "bases": [], "tropas_donadas": []}.

Las tropas donadas (los iconos de la ventana de abajo, con "xN" encima y el nivel en un número pequeño en la esquina) SOLO pueden ser de esta lista de Clash of Clans; escribe el nombre en inglés tal como está aquí, sin lo que va entre paréntesis (eso es una seña para reconocer el dibujo). Si un icono no encaja claramente con ninguno, pon "tropa": null. Este juego NO tiene Royal Giant, Dark Prince, Mini P.E.K.K.A, Musketeer, Knight ni Mega Knight (eso es Clash Royale): nunca uses esos nombres.
Las versiones "Super" son raras en un castillo: solo di "Super X" si el icono es claramente el súper (más grande, con brillo dorado); si dudas entre Archer y Super Archer, es Archer. Un nivel alto (12 o más) es señal de tropa normal, no súper.
Pista importante: debajo del nombre del jugador, en la ventana de abajo, suele haber un mensaje escrito por él pidiendo tropas (por ejemplo "2 Furnace 1 HH", "solo brujas y arqueras", "I need reinforcements"). Léelo y devuélvelo en "pedido". Lo donado casi siempre es lo que pidió: si un icono te deja dudas, usa ese texto para decidir ("HH" es Headhunter; "brujas" es Witch; "arqueras" es Archer; "furnace" u "horno" es Furnace; "edrag" es Electro Dragon; "valks" es Valkyrie).
${LISTA_TROPAS}`;

/**
 * Segunda pasada, solo para las tropas: la mitad de abajo de la captura
 * (donde esta la ventana de donacion) recortada y ampliada al doble. En la
 * captura entera los iconos quedan de 40 px y el modelo confunde
 * Headhunter con Witch y Furnace con Super Witch (16 sep 2026); ampliados
 * los distingue. Cuesta otra llamada, asi que solo se hace cuando la foto
 * ya valio (lleno) o en la prueba de lectura.
 */
export const INSTRUCCIONES_TROPAS = `Esta imagen es la parte de abajo de una captura del mapa de guerra de Clash of Clans, ampliada: la ventana de donación de una base aliada. En ella se ve el número y el nombre de la base, debajo un mensaje escrito por el jugador pidiendo tropas, una barra "N/M" junto al botón "Donate", y los iconos de las tropas donadas, cada uno con "xN" (la cantidad) encima y el nivel en un número pequeño en la esquina.

Devuelve SOLO un objeto JSON compacto, sin comentarios:
{"posicion": número de la base de la ventana o null, "nombre": "el nombre de la base de la ventana tal como se lee, o null", "pedido": "el mensaje del jugador tal cual, o null", "tropas": número o null, "capacidad": número o null, "numeros": [ { "texto": "N/M tal como se lee", "junto_a_donar": true o false, "de_que_base": "el nombre o el número de la base a la que pertenece ese N/M, si se ve cuál, o null" } ], "barra_llena": true o false o null, "boton_donar": "activo" o "apagado" o "no_se_ve", "tropas_donadas": [ { "tropa": "nombre de la lista, o null", "cantidad": número o null, "nivel": número o null } ]}

En la imagen puede haber VARIOS números "N/M": el de la ventana y los de las etiquetas de otras bases del mapa, que se cuelan por detrás. Apúntalos TODOS en "numeros", y de cada uno di si está pegado al botón "Donate"/"Donar" (ese es el de la ventana) y de qué base es si se ve.
- "tropas" y "capacidad" son los del número que está junto a "Donate"/"Donar". Si ves "0/60" suelto arriba y "60/60" junto a "Donar", entonces tropas=60 y capacidad=60. Si no distingues con seguridad cuál es el de la ventana, pon null en los dos: es mejor null que equivocarse de base.
- "barra_llena": true si la barra de color llega hasta el final (el castillo está lleno), false si queda hueco, null si no la ves.
- "boton_donar": "apagado" si el botón "Donate" está gris, apagado o no está (el castillo no admite más), "activo" si se puede pulsar, "no_se_ve" si no aparece en la imagen.
- Los iconos de tropas que salen debajo de la barra SON lo que hay dentro del castillo, con su cantidad ("x2") y su nivel. Son la prueba de que el castillo no está vacío: si ves iconos de tropas, "tropas" NO puede ser 0. Cuéntalos.

Identifica cada icono SOLO con esta lista de Clash of Clans (nombre en inglés tal como está, sin lo que va entre paréntesis, que es una seña del dibujo). Si un icono no encaja claramente con ninguno, pon "tropa": null. No existen aquí Royal Giant, Dark Prince, Mini P.E.K.K.A, Musketeer ni Mega Knight (eso es Clash Royale).
Las versiones "Super" son raras en un castillo: solo si el icono es claramente el súper (más grande, con brillo dorado); entre Archer y Super Archer, es Archer. Nivel 12 o más es tropa normal.
El pedido del jugador es una pista fuerte: "HH" es Headhunter, "brujas" es Witch, "arqueras" es Archer, "furnace" u "horno" es Furnace, "IG" es Ice Golem, "edrag" es Electro Dragon, "valks" es Valkyrie. Fíjate bien: Headhunter es una mujer joven de pelo morado con una lanza corta, sobre fondo morado; Witch es una hechicera encapuchada de morado oscuro con bastón y calaveras verdes; Furnace es un horno de piedra con fuego, sin cara.
${LISTA_TROPAS}`;

// Por que fallo el ultimo recorte, para la nota del castillo: en Vercel
// el recorte fallaba siempre y solo se veia en un log que no estaba a mano.
let errorDelRecorte = null;

async function recortarVentana(base64) {
  errorDelRecorte = null;
  try {
    const img = sharp(Buffer.from(base64, 'base64'));
    const { width, height } = await img.metadata();
    if (!width || !height) return null;
    const top = Math.round(height * 0.5);
    const out = await img
      .extract({ left: 0, top, width, height: height - top })
      .resize({ width: Math.min(width * 2, 2400), kernel: 'lanczos3' })
      .jpeg({ quality: 88 })
      .toBuffer();
    return { base64: out.toString('base64'), mime: 'image/jpeg' };
  } catch (e) {
    errorDelRecorte = String(e?.message ?? e).slice(0, 160);
    console.error(`[castillo] no pude recortar la ventana: ${errorDelRecorte}`);
    return null;
  }
}

/** Las tropas de la segunda pasada; si no se pudo, { error: 'recorte' | 'lectura' }. */
export async function leerTropasAmpliadas(admin, imagen) {
  const recorte = await recortarVentana(imagen.base64);
  if (!recorte) return { error: 'recorte' };
  const lectura = await leerImagen(admin, { base64: recorte.base64, mime: recorte.mime, instrucciones: INSTRUCCIONES_TROPAS, max_tokens: TOKENS_VENTANA });
  const j = lectura?.json;
  if (!j || !Array.isArray(j.tropas_donadas) || !j.tropas_donadas.length) return { error: 'lectura' };
  return j;
}

// Lo que puede escribir el modelo en cada lectura. Con 350 la ventana se
// quedaba corta: el JSON lleva todos los "N/M" que se cuelan y cada tropa,
// y nombres como ⚡Killer⚡ o ØVERHAMMER gastan muchos tokens. Pero Groq
// gratis descuenta max_tokens ENTERO de 1.000 por minuto y modelo, y la
// segunda lectura puede caer en el mismo modelo que la primera: 450 + 500
// caben en un minuto; 700 + 700 no.
const TOKENS_MAPA = 450;
const TOKENS_VENTANA = 500;

// Delante de INSTRUCCIONES_TROPAS cuando no se pudo recortar: esas
// instrucciones hablan de "la parte de abajo, ampliada", y la imagen es
// la captura entera.
const AVISO_ENTERA =
  'OJO: esta vez la imagen NO está recortada: es la captura entera del mapa de guerra. Fíjate SOLO en la ventana de donación que está abierta abajo (la que tiene el número y el nombre de la base, el botón "Donate"/"Donar" y los iconos de tropas) e ignora las etiquetas del resto del mapa.';

/**
 * De los "N/M" que hay en la imagen, el del castillo de la ventana: el que
 * está pegado al botón "Donar", o el que el modelo atribuye a esa base.
 *
 * Nunca se coge "el más grande": el 24 sep 2026, en la foto de Deivis, la
 * ventana de la #7 (llena, 55/55 junto a "Donar") tenía encima la etiqueta
 * de la #8 (0/55) colada por detrás. Coger el que no toca da puntos por el
 * castillo de otro. Si no se sabe cuál es cuál, se devuelve null y un
 * líder lo confirma con 👍.
 *
 * @param {object} j        lo que devolvio el modelo
 * @param {{posicion:number, nombre:string}} abajo  la base que toca
 */
export function barraDelCastillo(j, abajo = null) {
  const pares = (Array.isArray(j?.numeros) ? j.numeros : [])
    .map((n) => {
      const m = /(\d+)\s*\/\s*(\d+)/.exec(String(n?.texto ?? ''));
      if (!m || Number(m[2]) <= 0) return null;
      return { tropas: Number(m[1]), capacidad: Number(m[2]), donar: n?.junto_a_donar === true, de: n?.de_que_base == null ? null : String(n.de_que_base) };
    })
    .filter(Boolean);
  const limpio = (p) => ({ tropas: p.tropas, capacidad: p.capacidad });

  const juntoADonar = pares.find((p) => p.donar);
  if (juntoADonar) return limpio(juntoADonar);

  // Sin esa seña, el que el modelo le atribuye a la base de abajo.
  if (abajo) {
    const suyo = pares.find((p) => p.de && (parecidos(p.de, abajo.nombre) || String(abajo.posicion) === String(p.de).replace(/\D/g, '')));
    if (suyo) return limpio(suyo);
  }
  // Un solo número en la imagen: no hay con qué confundirlo.
  if (pares.length === 1) return limpio(pares[0]);
  // Varios y sin saber cuál es cuál: no se adivina.
  if (pares.length > 1) return { tropas: null, capacidad: null };
  return { tropas: numero(j?.tropas), capacidad: numero(j?.capacidad) };
}

/**
 * La segunda lectura, la de Valquiria: la misma ventana ampliada pero con
 * el OTRO modelo de vision, cuando la primera no dio por bueno el castillo.
 * Lo pidio Cris el 24 sep 2026: "los lideres estamos casi sin tiempo" -una
 * foto buena se quedo sin puntos desde las 8 de la mañana hasta las 5 de
 * la tarde-, asi que en vez de esperar a un lider se mira otra vez sola.
 *
 * Devuelve { tropas, capacidad, donado, nombre, posicion } o null.
 */
export async function segundaOpinion(admin, imagen, abajo = null, notas = null) {
  // Sin recorte (en Vercel fallo siempre hasta el 16 oct 2026 y nadie lo
  // vio), la captura entera: se pierde el zoom pero no la segunda lectura,
  // que vale por el otro modelo y por la regla del "N/M" junto a "Donar".
  let recorte = await recortarVentana(imagen.base64);
  if (!recorte) {
    if (Array.isArray(notas)) notas.push(`sin recorte${errorDelRecorte ? ` (${errorDelRecorte})` : ''}, leo la captura entera`);
    recorte = { base64: imagen.base64, mime: imagen.mime, entera: true };
  }
  // El otro modelo primero, si hay otro (hoy Groq deja uno solo: entonces
  // es el mismo, con la ventana ampliada y unas instrucciones solo para
  // ella, que es lo que de verdad la lee mejor). Acaba de leer la captura
  // entera, asi que lo normal es chocar con el limite por minuto: se le
  // deja esperar hasta 25 s, que caben en los 60 de la funcion de Heraldo.
  const otro = [...MODELOS_VISION].reverse();
  const lectura = await leerImagen(admin, {
    base64: recorte.base64,
    mime: recorte.mime,
    instrucciones: recorte.entera ? `${AVISO_ENTERA}\n\n${INSTRUCCIONES_TROPAS}` : INSTRUCCIONES_TROPAS,
    max_tokens: TOKENS_VENTANA,
    modelos: otro,
    rastro: notas,
    esperaMax: 25000,
  });
  const j = lectura?.json;
  if (!j || typeof j !== 'object') return null;
  const barra = barraDelCastillo(j, abajo);
  return {
    tropas: barra.tropas,
    capacidad: barra.capacidad,
    barraLlena: j.barra_llena === true ? true : j.barra_llena === false ? false : null,
    botonDonar: typeof j.boton_donar === 'string' ? j.boton_donar : null,
    donado: textoDonado(j),
    nombre: j.nombre != null ? String(j.nombre) : null,
    posicion: numero(j.posicion),
    tropasDonadas: Array.isArray(j.tropas_donadas) ? j.tropas_donadas.filter((t) => t && tropaValida(t.tropa)).length : 0,
    // Lo que devolvio el modelo, por si hay que volver a sacar la barra
    // con otra base (la ventana resulto ser de otra cuenta del jugador).
    crudo: j,
  };
}

/**
 * Si la segunda lectura da el castillo por lleno Y es la base que toca.
 * Sin lo segundo, la foto del castillo de otro valdria: la ventana
 * ampliada no sabe de quien es el mapa, solo lo que dice la ventana.
 */
export function confirmaSegunda(segunda, abajo) {
  return esDeLaBase(segunda, abajo) && estaLleno(segunda);
}

/**
 * Si la ventana de la segunda lectura es la de la base de abajo. Hace
 * falta leer la posicion o el nombre, y que sean los suyos: sin ninguno de
 * los dos no vale (una captura de la aldea propia con el castillo lleno no
 * puede colar), y lo que diga de OTRA ventana no dice nada de esta base.
 */
export function esDeLaBase(segunda, abajo) {
  if (!segunda || !abajo) return false;
  const { nombre, posicion } = segunda;
  return posicion != null ? posicion === abajo.posicion : nombre ? parecidos(nombre, abajo.nombre) : false;
}

/**
 * Si la ventana dice que el castillo esta lleno. Los numeros de la barra
 * se leen mal a menudo (el 24 sep 2026 Heraldo le dijo "0/55" a Deivis con
 * el castillo lleno), asi que vale cualquiera de las tres señas: los
 * numeros, la barra de color entera, o el boton "Donate" apagado (el juego
 * lo apaga cuando ya no cabe nada). Un 0 con iconos de tropas dentro es
 * una lectura rota y no cuenta como "vacio".
 */
export function estaLleno(v) {
  if (!v) return false;
  if (v.tropas != null && v.capacidad) return v.tropas >= v.capacidad;
  if (v.barraLlena === true) return true;
  if (v.botonDonar === 'apagado' && (v.tropasDonadas ?? 0) > 0) return true;
  return false;
}

/**
 * Una lectura que no sirve para decidir.
 *
 * Los iconos que salen debajo de la ventana SON lo que hay dentro del
 * castillo (lo aclaro Cris el 24 sep 2026). Por eso un "0" con iconos al
 * lado es imposible: el numero vino de otra base, no de esta. Cuando pasa
 * eso, o cuando no se leyeron los numeros, no se decide: lo confirma un
 * lider con 👍.
 */
export function lecturaDudosa(v) {
  if (!v) return true;
  if (v.tropas == null || v.capacidad == null) return true;
  return v.tropas === 0 && (v.tropasDonadas ?? 0) > 0;
}

/**
 * Las bases LLENAS que no son la que tocaba. Con esto, cuando alguien dona
 * al castillo equivocado (Deivis lleno el de la #8 en vez del de la #7, su
 * base de abajo), el bot se lo dice en vez de dejarlo en "no esta lleno" y
 * que se arme la discusion.
 */
export function otrasLlenas(lectura, abajo) {
  const bases = Array.isArray(lectura?.json?.bases) ? lectura.json.bases : [];
  return bases
    .map((b) => ({ posicion: numero(b?.posicion), nombre: b?.nombre == null ? null : String(b.nombre), tropas: numero(b?.tropas), capacidad: numero(b?.capacidad) }))
    .filter((b) => b.tropas != null && b.capacidad > 0 && b.tropas >= b.capacidad)
    .filter((b) => !(b.posicion === abajo.posicion || (b.nombre && parecidos(b.nombre, abajo.nombre))));
}

/**
 * Cuantos iconos de tropa vio el modelo en la ventana: los que tienen
 * nombre o cantidad. Un hueco vacio del castillo no cuenta.
 */
export function iconosDe(j) {
  return (Array.isArray(j?.tropas_donadas) ? j.tropas_donadas : []).filter((t) => t && (tropaValida(t.tropa) || numero(t.cantidad) > 0)).length;
}

/** "7× Archer n14, 5× Headhunter n4": solo las que reconocio y existen. */
export function textoDonado(j) {
  return (Array.isArray(j?.tropas_donadas) ? j.tropas_donadas : [])
    .map((t) => (t ? { ...t, tropa: tropaValida(t.tropa) } : null))
    .filter((t) => t && t.tropa)
    .map((t) => `${numero(t.cantidad) ?? '?'}× ${t.tropa}${numero(t.nivel) != null ? ` n${numero(t.nivel)}` : ''}`)
    .join(', ');
}

// ---------- El juicio ----------

// Los nombres, con sus adornos («ΛVΞNTUS» es AVENTUS), se comparan con lo
// de nombres.js, en los dos lados: lo que leyo el modelo y lo que dice la API.
export { plano, parecidos };

const numero = (v) => {
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 ? n : null;
};

/**
 * Si lo que el modelo dio por "clan enemigo" puede serlo. En la cabecera
 * del mapa, al lado de los dos clanes, van el reloj ("21M", "2D 4H") y el
 * marcador; el modelo los coge a veces. Un nombre de clan tiene letras y
 * no es un puro numero con una letra de unidad detras.
 */
export function pareceNombreDeClan(s) {
  const t = String(s ?? '').trim();
  if (!t) return false;
  if (/^\d+\s*[dhms]$/i.test(t)) return false;         // 21M, 2D, 45S: el reloj
  if (/^\d+\s*[dhms]\s*\d+\s*[dhms]$/i.test(t)) return false; // "2D 4H"
  if (/^[\d\s:/.%-]+$/.test(t)) return false;           // 0/55, 12:30, 45%
  // Tres letras: «龙之城» es un clan de verdad y «21M» o «x300» (una letra
  // y numeros) son el reloj o nuestro propio nombre mal cogido.
  return (t.match(/\p{L}/gu) ?? []).length >= 3;
}

/**
 * Cruza lo que leyo el modelo con lo que dice la API y decide.
 *
 * @returns {{ veredicto: 'lleno'|'incompleto'|'no_se_ve'|'otra_guerra'|'no_es_mapa'|'ilegible', tropas?:number, capacidad?:number, leido?:string }}
 */
export function juzgar({ lectura, abajo, oponente, propio = null }) {
  const j = lectura?.json;
  if (!j || typeof j !== 'object') return { veredicto: 'ilegible' };
  if (j.es_mapa_de_guerra === false) return { veredicto: 'no_es_mapa' };

  // El rival no pinta nada en la donacion -el castillo es el del aliado de
  // abajo-; su nombre solo sirve de sello de QUE guerra es la captura. Si
  // se lee un nombre de clan de verdad y no es el de esta guerra, la
  // captura es de otra. Si el modelo leyo el nombre de nuestro propio clan
  // (la cabecera dice "x300 vs Rival" y puede coger el lado equivocado),
  // no se le hace caso. Y si lo que leyo no parece un nombre -"21M", que
  // es el reloj de la guerra (24 sep 2026: rechazo una captura buena de
  // Pepe)- tampoco: se sigue con las bases, que es la prueba de verdad.
  if (j.clan_enemigo && oponente && pareceNombreDeClan(j.clan_enemigo) && !parecidos(j.clan_enemigo, oponente) && !(propio && parecidos(j.clan_enemigo, propio))) {
    return { veredicto: 'otra_guerra', leido: String(j.clan_enemigo) };
  }

  // La base de abajo, entre lo leido: por posicion (si el nombre no lo
  // contradice) o por nombre. Puede salir dos veces -la etiqueta del mapa
  // y la ventana de abajo-; la ventana es la que esta al dia, y si no hay
  // ventana, la etiqueta con mas tropas (la otra sera una lectura peor).
  const bases = Array.isArray(j.bases) ? j.bases : [];
  const esElla = (b) =>
    (numero(b?.posicion) === abajo.posicion && (b?.nombre == null || parecidos(b.nombre, abajo.nombre) || bases.length === 1)) ||
    parecidos(b?.nombre, abajo.nombre);
  const candidatas = bases.filter(esElla);
  if (!candidatas.length) return { veredicto: 'no_se_ve' };
  const base =
    candidatas.find((b) => b?.ventana === true && numero(b.tropas) != null) ??
    [...candidatas].sort((x, y) => (numero(y?.tropas) ?? -1) - (numero(x?.tropas) ?? -1))[0];

  const tropas = numero(base.tropas);
  const capacidad = numero(base.capacidad);
  if (tropas == null || capacidad == null || capacidad === 0) return { veredicto: 'no_se_ve', leido: base.nombre };
  // Solo las tropas que reconocio: un "?" en el mensaje del grupo no
  // aporta nada, y si no reconocio ninguna, no se lista nada.
  const donado = textoDonado(j);
  if (tropas >= capacidad) return { veredicto: 'lleno', tropas, capacidad, leido: base.nombre, donado };
  // Un 0 en la ventana con tropas dentro es imposible: los iconos SON lo
  // que tiene el castillo. Ese 0 es la etiqueta de la base de detras, que
  // se cuela dentro de la ventana justo debajo del pedido. Paso con Deivis
  // el 10 y el 16 oct 2026: dos castillos 55/55 leidos como "0/55" y
  // contestados con "todavia no esta lleno". Eso no se le dice a nadie con
  // las tropas a la vista: es dudoso, y lo resuelve la segunda lectura o un
  // lider.
  if (tropas === 0 && base.ventana === true && iconosDe(j) > 0) {
    return { veredicto: 'dudoso', tropas, capacidad, leido: base.nombre, donado };
  }
  return { veredicto: 'incompleto', tropas, capacidad, leido: base.nombre, donado };
}

// ---------- Todo junto ----------

/**
 * La fila de castillos a la que va una foto: la del aviso al que
 * responde (por el id del mensaje del bot), o la de hoy del que la manda.
 */
export async function filaParaFoto(admin, { tgId, mensajeBotId = null }) {
  if (mensajeBotId) {
    const { data } = await admin
      .from('castillos')
      .select('id, tg_user_id, player_tag, nombre, verificado, puntos, mensaje_bot_id')
      .eq('mensaje_bot_id', mensajeBotId)
      .maybeSingle();
    return data && data.tg_user_id === tgId ? data : null;
  }
  const hoy = new Date().toLocaleDateString('en-CA', { timeZone: 'America/Havana' });
  const { data } = await admin
    .from('castillos')
    .select('id, tg_user_id, player_tag, nombre, verificado, puntos, mensaje_bot_id')
    .eq('tg_user_id', tgId)
    .gte('creado_en', `${hoy}T00:00:00-04:00`)
    .order('creado_en', { ascending: false })
    .limit(1)
    .maybeSingle();
  return data ?? null;
}

// Un lider lo confirma con 👍: sirve la reaccion (Telegram gratis no
// tiene ✅ entre las reacciones, 👍 si) y sirve contestar al mensaje.
/**
 * Las otras cuentas de la persona dueña de estas (players.owner_id), las
 * activas. Hoy solo los lideres tienen dueño apuntado; para los demas no
 * devuelve nada y manda lo que ataron con /soy, como siempre.
 */
export async function cuentasDelMismoDueno(admin, tags) {
  if (!tags?.length) return [];
  const { data: suyas } = await admin.from('players').select('owner_id').in('player_tag', tags).not('owner_id', 'is', null);
  const duenos = [...new Set((suyas ?? []).map((p) => p.owner_id))];
  if (!duenos.length) return [];
  const { data: todas } = await admin.from('players').select('player_tag').in('owner_id', duenos).eq('activo', true);
  return (todas ?? []).map((p) => p.player_tag);
}

/**
 * La base de la ventana de abajo, si el modelo la leyo: la que va con
 * `ventana: true`. Sirve para decir DE QUIEN es la foto cuando no es de
 * ningun castillo que le toque, en vez de un "no distingo" que no ayuda.
 */
export function baseDeLaVentana(lectura) {
  const bases = Array.isArray(lectura?.json?.bases) ? lectura.json.bases : [];
  const v = bases.find((b) => b?.ventana === true && (numero(b.posicion) != null || b.nombre));
  return v ? { posicion: numero(v.posicion), nombre: v.nombre == null ? null : String(v.nombre) } : null;
}

const MANUAL = 'Mientras, un líder puede confirmarlo con un 👍 a este mensaje.';

/**
 * Lee la foto de un aviso y, si cuadra, lo confirma. Devuelve { texto,
 * verificado } para el grupo. Nunca tira: cualquier tropiezo acaba en el
 * camino manual de siempre.
 *
 * @param {object} admin
 * @param {{ token:string, msg:object, fila:object, quien:string }} p  fila: la de castillos; quien: nombre ya escapado
 */
export async function verificarCastilloConFoto(admin, { token, msg, fila, quien }) {
  const anota = async (nota) => {
    // 400: con el por qué de cada intento de lectura, 200 se quedaba corto.
    await admin.from('castillos').update({ nota: String(nota).slice(0, 400) }).eq('id', fila.id);
  };

  // Las cuentas que YA tienen el castillo de hoy confirmado no cuentan
  // otra vez: cada cuenta suma una vez al dia.
  const hoy = new Date().toLocaleDateString('en-CA', { timeZone: 'America/Havana' });
  const { data: confirmadosHoy } = await admin
    .from('castillos')
    .select('id, player_tag, puntos')
    .eq('tg_user_id', fila.tg_user_id)
    .eq('verificado', true)
    .gte('creado_en', `${hoy}T00:00:00-04:00`);
  const yaConfirmadas = new Set((confirmadosHoy ?? []).map((c) => c.player_tag).filter(Boolean));

  // Quien es en el juego: sin /soy no hay con que cruzar la foto. Con
  // varias cuentas se prueba cada una: la que este en el mapa de una
  // guerra en curso es la que dono.
  const { data: vinculos } = await admin
    .from('tg_vinculos')
    .select('player_tag')
    .eq('tg_user_id', fila.tg_user_id)
    .order('principal', { ascending: false });
  const atadas = [fila.player_tag, ...(vinculos ?? []).map((v) => v.player_tag)].filter(Boolean);
  // Y las demas cuentas de la misma persona (players.owner_id), aunque no
  // las haya atado con /soy. El 16 oct 2026 Cris lleno el castillo de
  // abajo de Axe, su cuenta, y como Axe no estaba atada a su Telegram el
  // bot le contesto "no distingo el castillo" con la foto perfecta.
  const delMismoDueno = await cuentasDelMismoDueno(admin, atadas);
  const todas = [...new Set([...atadas, ...delMismoDueno])];
  const tags = todas.filter((t) => !yaConfirmadas.has(t));
  if (todas.length && !tags.length) {
    const puntos = (confirmadosHoy ?? []).reduce((s, c) => s + (c.puntos ?? 0), 0);
    return {
      texto:
        todas.length > 1
          ? `Ya tienes confirmado el castillo de hoy de tus ${todas.length} cuentas, ${quien} (+${puntos}). Mañana otra vez. 📜`
          : `Ese castillo ya estaba confirmado, ${quien} (+${puntos}). 📜`,
      verificado: true,
    };
  }
  if (!tags.length) {
    return {
      texto: `📷 Recibí la foto, ${quien}, pero no sé quién eres en el juego. Preséntate con <code>/soy TuNombre</code> y vuelve a mandarla. ${MANUAL}`,
      verificado: false,
    };
  }

  // TODAS las cuentas que estan en el mapa de una guerra: con varias
  // cuentas en la misma guerra (Cris tiene dos en x300) la foto puede ser
  // del castillo de abajo de cualquiera. Antes se cogia la primera y la
  // foto de la segunda cuenta salia como "no distingo el castillo de X".
  const sitios = [];
  let hayGuerra = false;
  const guerrasPorClan = new Map();
  for (const candidato of tags) {
    const perfil = await pedirPerfil(candidato);
    const clanTag = perfil?.clan?.tag;
    if (!clanTag) continue;
    if (!guerrasPorClan.has(clanTag)) guerrasPorClan.set(clanTag, await guerraDe(clanTag));
    const g = guerrasPorClan.get(clanTag);
    if (!g) continue;
    hayGuerra = true;
    const s = castilloDeAbajo(g, candidato);
    if (s) sitios.push({ tag: candidato, guerra: g, sitio: s });
  }
  if (!hayGuerra) {
    await anota('foto: sin guerra en curso en la API');
    return { texto: `📷 No encuentro una guerra en curso para tu clan, ${quien}, así que no puedo cruzar la foto. ${MANUAL}`, verificado: false };
  }
  if (!sitios.length) {
    await anota('foto: no esta en el mapa de esta guerra');
    return { texto: `📷 No te veo en el mapa de esta guerra, ${quien}. Si estás fuera de la alineación, no hay castillo que donar. ${MANUAL}`, verificado: false };
  }

  const foto = fotoDe(msg);
  const imagen = foto ? await bajarFoto(token, foto) : null;
  if (!imagen) {
    return { texto: `📷 No pude bajar la foto (¿muy grande?). Mándala como foto normal, no como archivo. ${MANUAL}`, verificado: false };
  }

  const lectura = await leerImagen(admin, { base64: imagen.base64, mime: imagen.mime, instrucciones: INSTRUCCIONES_MAPA, max_tokens: TOKENS_MAPA });
  // Se juzga contra el castillo de abajo de cada cuenta y se queda el mejor
  // veredicto: lleno, si no incompleto, si no lo que sea de la principal.
  // 'dudoso' encontro la base que toca (con tropas dentro): vale mas que
  // un 'no_se_ve' de otra cuenta, que ni la encontro.
  const RANGO = { lleno: 4, dudoso: 3, incompleto: 2 };
  let mejor = null;
  for (const c of sitios) {
    const f = juzgar({ lectura, abajo: c.sitio.abajo, oponente: c.guerra.opponent?.name, propio: c.guerra.clan?.name });
    const rango = RANGO[f.veredicto] ?? 1;
    if (!mejor || rango > mejor.rango) mejor = { ...c, fallo: f, rango };
  }

  // Heraldo no lo dio por bueno: antes de mandar a nadie a esperar a un
  // lider, Valquiria mira la ventana ampliada con el otro modelo. Si ella
  // lo ve lleno y es la base de abajo que toca, vale igual.
  // (En 'otra_guerra' no: ahi la captura es de otra guerra y da igual lo
  // llena que salga la ventana.)
  //
  // Y la ventana ampliada es la que dice DE QUIEN es el castillo. En la
  // captura entera el nombre de la ventana se confunde con las etiquetas
  // que asoman por debajo: el 16 oct 2026 leyo "#23 PpSilva91" en una
  // ventana que decia "20. JTCM VEGITO". Si la ventana ampliada es la de
  // abajo de OTRA de sus cuentas, se juzga esa.
  const porQue = [];
  let segunda = null;
  if (mejor.fallo.veredicto !== 'lleno' && mejor.fallo.veredicto !== 'otra_guerra') {
    segunda = await segundaOpinion(admin, imagen, mejor.sitio.abajo, porQue);
    if (segunda && !esDeLaBase(segunda, mejor.sitio.abajo)) {
      const otra = sitios.find((c) => esDeLaBase(segunda, c.sitio.abajo));
      if (otra) {
        const f = juzgar({ lectura, abajo: otra.sitio.abajo, oponente: otra.guerra.opponent?.name, propio: otra.guerra.clan?.name });
        mejor = { ...otra, fallo: f, rango: RANGO[f.veredicto] ?? 1 };
        // La barra, otra vez, ahora sabiendo de que base es cada "N/M".
        segunda = { ...segunda, ...barraDelCastillo(segunda.crudo, otra.sitio.abajo) };
      }
    }
  }

  const { tag, guerra, sitio } = mejor;
  let { fallo } = mejor;
  if (!fila.verificado && fila.player_tag !== tag) {
    // La cuenta que dono, por si la fila se anoto con la principal.
    await admin.from('castillos').update({ player_tag: tag }).eq('id', fila.id);
    fila = { ...fila, player_tag: tag };
  }
  // La fila que se confirma: la del aviso si esta libre. Si esa ya es de
  // otra cuenta confirmada hoy, para esta cuenta se abre una nueva, pero
  // solo cuando la foto vale: un intento fallido no deja filas sueltas.
  // (Antes solo se hacia con "lleno" a la primera; con la 2ª lectura se
  // re-confirmaba la fila de la otra cuenta y esta se quedaba sin puntos.)
  const filaParaPuntos = async () => {
    if (!fila.verificado) return true;
    const { data: nueva } = await admin
      .from('castillos')
      .insert({ temporada: temporadaDe(), tg_user_id: fila.tg_user_id, player_tag: tag, nombre: fila.nombre ?? quien, mensaje: 'foto (otra cuenta)' })
      .select('id')
      .single();
    if (!nueva) return false;
    fila = { ...fila, id: nueva.id, player_tag: tag, verificado: false, puntos: 0 };
    return true;
  };
  const sinFila = { texto: `📷 No pude anotar el castillo de tu otra cuenta, ${quien}. Díselo a un líder.`, verificado: false };
  const { abajo } = sitio;
  const quienAbajo = `<b>${esc(abajo.nombre)}</b> (#${abajo.posicion})`;
  // Para el "no lo veo": todos los castillos que valdrian, no solo uno.
  const losDeAbajo = sitios.map((c) => `<b>${esc(c.sitio.abajo.nombre)}</b> (#${c.sitio.abajo.posicion})`).join(' o ');

  if (fallo.veredicto !== 'lleno' && fallo.veredicto !== 'otra_guerra') {
    if (confirmaSegunda(segunda, abajo)) {
      if (!(await filaParaPuntos())) return sinFila;
      await admin
        .from('castillos')
        .update({ verificado: true, puntos: PUNTOS_CASTILLO, verificado_por: 'Valquiria (2ª lectura)' })
        .eq('id', fila.id);
      await anota(`2ª lectura: ${abajo.nombre} ${segunda.tropas}/${segunda.capacidad} (Heraldo dijo ${fallo.veredicto})`);
      return {
        texto:
          `✅ Lo miré otra vez y sí está: el castillo de ${quienAbajo}, el de abajo de ${quien}, va ${segunda.tropas}/${segunda.capacidad}` +
          (segunda.donado ? ` (${esc(segunda.donado)})` : '') +
          `. +${PUNTOS_CASTILLO} puntos este mes. 📜`,
        verificado: true,
      };
    }
    // Lo que leyeron las dos, en la nota: sin esto no hay forma de saber
    // cual de las dos pasadas falló cuando alguien se queja.
    const dosLecturas =
      `1ª ${fallo.veredicto} ${fallo.tropas ?? '?'}/${fallo.capacidad ?? '?'} · ` +
      `2ª ${segunda ? `${segunda.tropas ?? '?'}/${segunda.capacidad ?? '?'} barra:${segunda.barraLlena ?? '?'} donar:${segunda.botonDonar ?? '?'} iconos:${segunda.tropasDonadas ?? 0}` : 'no leyó'}` +
      // Por que fallo cada intento ("qwen3.6-27b: sin JSON (cortado)"): es
      // lo unico que dice que paso cuando los logs de Vercel no estan a mano.
      (porQue.length ? ` (${porQue.join('; ')})` : '');
    // Lo que vio la segunda solo cuenta si es la ventana de SU base: si es
    // la de otra (la foto de Cris del 16 oct era del castillo de la #20),
    // decir "va 55/55: todavia no esta lleno" seria de la base equivocada.
    // Y como aqui confirmaSegunda ya fallo, la de su base no esta llena.
    const deSuBase = esDeLaBase(segunda, abajo);
    if (deSuBase && !lecturaDudosa(segunda)) {
      // La vio clara y no esta llena: eso ya es una respuesta, y mas
      // fiable que "no distingo nada".
      fallo = { ...fallo, veredicto: 'incompleto', tropas: segunda.tropas, capacidad: segunda.capacidad, donado: segunda.donado, dosLecturas };
    } else if (deSuBase) {
      // Su ventana, pero con varios "N/M" y sin saber cuál es el suyo, o
      // un 0 con tropas dentro: antes de llamar mentiroso a nadie, que lo
      // confirme un líder.
      fallo = { ...fallo, veredicto: 'dudoso', dosLecturas };
    } else {
      // La segunda no leyó, o leyó otra ventana: queda lo de la primera.
      fallo = { ...fallo, dosLecturas };
    }
  }

  switch (fallo.veredicto) {
    case 'lleno': {
      if (!(await filaParaPuntos())) return sinFila;
      // Los puntos primero y la nota aparte: la nota es una columna de la
      // migracion 028 y, si faltara, no puede tumbar la confirmacion.
      await admin
        .from('castillos')
        .update({ verificado: true, puntos: PUNTOS_CASTILLO, verificado_por: 'Heraldo (foto)' })
        .eq('id', fila.id);
      await anota(`foto: ${abajo.nombre} ${fallo.tropas}/${fallo.capacidad}`);
      // Las tropas, con la ventana ampliada: si la segunda pasada falla,
      // se quedan las de la primera.
      const ampliadas = await leerTropasAmpliadas(admin, imagen);
      const donado = ampliadas && !ampliadas.error ? textoDonado(ampliadas) : fallo.donado;
      return {
        texto:
          `✅ Foto verificada: el castillo de ${quienAbajo}, el de abajo de ${quien}, está ${fallo.tropas}/${fallo.capacidad}` +
          (donado ? ` (${esc(donado)})` : '') +
          `. +${PUNTOS_CASTILLO} puntos este mes. 📜`,
        verificado: true,
      };
    }
    // En la captura hay varios "N/M" (las etiquetas de las bases vecinas se
    // cuelan por detrás de la ventana) y no se sabe cuál es el del castillo
    // que toca. No se acusa a nadie: lo confirma un líder.
    case 'dudoso':
      await anota(`foto: no se distingue la barra de ${abajo.nombre} entre las de las bases vecinas${fallo.dosLecturas ? ` [${fallo.dosLecturas}]` : ''}`);
      return {
        texto:
          `📷 Veo el castillo de ${quienAbajo} con tropas dentro, pero en la captura hay varias barras "N/M" (las de las bases de al lado) y no me arriesgo a leer la que no es. ` +
          `No te voy a decir que no donaste cuando puede que sí. ${MANUAL}`,
        verificado: false,
      };

    case 'incompleto': {
      await anota(`foto: ${abajo.nombre} ${fallo.tropas}/${fallo.capacidad}, incompleto${fallo.dosLecturas ? ` [${fallo.dosLecturas}]` : ''}`);
      // Si en la misma foto hay OTRA base llena, casi siempre es que donó
      // a la de al lado: decirlo ahorra la discusión.
      const llenas = otrasLlenas(lectura, abajo);
      const equivocada = llenas.length
        ? `\n\nOjo: en esa misma captura el castillo lleno es el de <b>${esc(llenas[0].nombre ?? '?')}</b>${llenas[0].posicion != null ? ` (#${llenas[0].posicion})` : ''}. ` +
          `A ti te toca el de abajo, ${quienAbajo}.`
        : '';
      return {
        texto: `📷 En la foto el castillo de ${quienAbajo} va ${fallo.tropas}/${fallo.capacidad}: todavía no está lleno.${equivocada}\n\nCuando lo esté, manda otra captura. ${MANUAL}`,
        verificado: false,
      };
    }
    case 'otra_guerra':
      await anota(`foto: parece de otra guerra (rival leido: ${fallo.leido})`);
      return {
        texto: `📷 Esa captura parece de otra guerra: leo "${esc(fallo.leido)}" y el rival de ahora es <b>${esc(guerra.opponent?.name ?? '?')}</b>. Manda una de esta guerra. ${MANUAL}`,
        verificado: false,
      };
    case 'no_es_mapa':
      await anota('foto: no es el mapa de guerra');
      return {
        texto: `📷 Eso no parece el mapa de guerra. Abre la guerra, toca la base de ${quienAbajo}, que es la tuya de abajo, y manda la captura donde se vea su castillo. ${MANUAL}`,
        verificado: false,
      };
    case 'no_se_ve': {
      await anota(`foto: no se distingue el castillo de ${sitios.map((c) => c.sitio.abajo.nombre).join(' / ')}${fallo.dosLecturas ? ` [${fallo.dosLecturas}]` : ''}`);
      // Si la ventana es de OTRA base, se dice cual y de quien es la de
      // encima: casi siempre es una cuenta suya que no ato con /soy.
      // De quien es la ventana: la ampliada lo lee mejor que la captura entera.
      const ventana = segunda && (segunda.posicion != null || segunda.nombre) ? { posicion: segunda.posicion, nombre: segunda.nombre } : baseDeLaVentana(lectura);
      const esDeOtra = ventana && !sitios.some((c) => c.sitio.abajo.posicion === ventana.posicion || (ventana.nombre && parecidos(ventana.nombre, c.sitio.abajo.nombre)));
      if (esDeOtra) {
        // La de encima, con la misma vuelta que castilloDeAbajo: a la #1 le
        // dona la ultima del mapa.
        const miembros = [...(guerra.clan?.members ?? [])].sort((a, b) => (a.mapPosition ?? 0) - (b.mapPosition ?? 0));
        const i = ventana.posicion != null ? miembros.findIndex((m) => m.mapPosition === ventana.posicion) : -1;
        const deArriba = i >= 0 && miembros.length > 1 ? miembros[(i - 1 + miembros.length) % miembros.length] : null;
        const cual = `<b>${esc(ventana.nombre ?? '?')}</b>${ventana.posicion != null ? ` (#${ventana.posicion})` : ''}`;
        // Si la de encima ya es suya, es que esa cuenta tiene hoy el
        // castillo confirmado (por eso no entraba): no se le pide un /soy.
        const yaEsSuya = deArriba && todas.some((t) => String(t).toUpperCase() === String(deArriba.tag).toUpperCase());
        const pista = !deArriba
          ? ''
          : yaEsSuya
            ? ` Es el de abajo de <b>${esc(deArriba.name)}</b> (#${deArriba.mapPosition}), que ya tiene confirmado el castillo de hoy.`
            : ` Si <b>${esc(deArriba.name)}</b> (#${deArriba.mapPosition}) es tuya, átala con <code>/soy ${esc(deArriba.name)}</code> y vuelve a mandar la foto.`;
        return {
          texto: `📷 La foto es del castillo de ${cual}, y ese no es el de abajo de ninguna de tus cuentas: a ti te tocan ${losDeAbajo}.${pista} ${MANUAL}`,
          verificado: false,
        };
      }
      return {
        texto: `📷 En la foto no distingo el castillo de ${losDeAbajo}, que es el de abajo de ${quien}. Manda una captura del mapa de guerra donde se lea su nombre y el castillo (N/M). ${MANUAL}`,
        verificado: false,
      };
    }
    default:
      return { texto: `📷 Ahora mismo no puedo leer la foto, ${quien}. ${MANUAL}`, verificado: false };
  }
}


/**
 * Modo prueba, para administradores: que ve el modelo en una captura del
 * mapa de guerra, sin cruzarlo con nada ni anotar nada. Sirve para afinar
 * las instrucciones con pantallas reales.
 */
export async function leerMapaDePrueba(admin, { token, msg }) {
  const foto = fotoDe(msg);
  const imagen = foto ? await bajarFoto(token, foto) : null;
  if (!imagen) return '🔍 No pude bajar la captura.';
  const lectura = await leerImagen(admin, { base64: imagen.base64, mime: imagen.mime, instrucciones: INSTRUCCIONES_MAPA, max_tokens: TOKENS_MAPA });
  const j = lectura?.json;
  if (!j) return `🔍 No pude leerla (${lectura ? 'no devolvió JSON' : 'la IA no contestó'}).`;
  const bases = (Array.isArray(j.bases) ? j.bases : [])
    .map((b) => `${b.posicion ?? '?'} ${esc(b.nombre ?? '?')} ${b.tropas ?? '?'}/${b.capacidad ?? '?'}${b.ventana ? ' (ventana)' : ''}`)
    .join(' · ');
  const listar = (x) =>
    (Array.isArray(x?.tropas_donadas) ? x.tropas_donadas : [])
      .map((t) => `${t.cantidad ?? '?'}× ${esc(tropaValida(t.tropa) ?? (t.tropa ? `${t.tropa} (no existe, se descarta)` : '?'))} n${t.nivel ?? '?'}`)
      .join(', ');
  const ampliadas = await leerTropasAmpliadas(admin, imagen);
  return (
    `🔍 <b>Prueba de lectura (mapa de guerra)</b> · ${esc(lectura.modelo)}\n` +
    `¿Mapa de guerra? ${j.es_mapa_de_guerra ? 'sí' : 'no'} · fase: ${esc(j.fase ?? '?')} · rival leído: ${esc(j.clan_enemigo ?? '—')}\n` +
    `Bases: ${bases || '—'}\n` +
    `Pedido leído: ${esc((!ampliadas?.error && ampliadas?.pedido) || j.pedido || '—')}\n` +
    `Tropas (captura entera): ${listar(j) || '—'}\n` +
    `Tropas (ventana ampliada): ${ampliadas?.error ? `no se pudo (${ampliadas.error})` : listar(ampliadas) || '—'}`
  );
}
