// /guerrallena: el que llena TODOS los castillos de una guerra el solo.
//
// Lo pidio Cris el 16 oct 2026. Yoan dona la guerra entera ("yo dono todas
// las guerras siempre completas"), y /castillo solo da puntos por una foto
// por cuenta: llenar cuarenta castillos valia lo mismo que llenar uno.
//
// SIN FOTO, a proposito. Ninguna captura lo prueba: el mapa hace scroll (en
// una caben 5 u 8 bases) y no dice quien dono. La API tampoco ve dentro de
// los castillos de guerra. Lo que se comprueba solo es que la persona esta
// en una guerra abierta y que nadie mas lo pidio para esa guerra; lo demas
// lo confirma un lider con 👍, que en el juego si lo ve: un castillo lleno
// no lleva encima la etiqueta de tropas ("0/60"), los que faltan si.
//
// Uno por guerra, de quien sea: dos personas no pueden haber llenado las
// dos TODOS los castillos. Si la llenaron entre varias, no es guerra llena.
//
// VARIAS GUERRAS A LA VEZ (7 dic 2026). En diciembre x300 y Strange World
// jugaron la liga a la vez y Yoan, con cuentas en los dos, llenaba los
// castillos de los dos clanes. Heraldo miraba solo la PRIMERA guerra que
// encontraba (la de su cuenta principal, en x300): el segundo /guerrallena
// del dia le contestaba "ya la tienes pedida" y Strange World nunca se
// anotaba. Ademas en liga coexisten la ronda en batalla y la siguiente en
// preparacion, y se miraba solo la de preparacion: quien llenaba ayer y lo
// pedia hoy caia en la guerra equivocada. Ahora se miran TODAS las guerras
// abiertas de sus clanes donde esta en el mapa: si queda una sin pedir se
// anota esa; si quedan varias, se pregunta cual con un boton por guerra.

import { pedirPerfil } from './coc-perfil.js';
import { guerrasAbiertas, cuentasDelMismoDueno } from './castillo-foto.js';
import { temporadaDe } from './castillos.js';
import { PUNTOS_GUERRA_LLENA } from './retos-reglas.js';

export { PUNTOS_GUERRA_LLENA };

// Una guerra dura unas 48 horas (preparacion + batalla). Dos guerras
// seguidas contra el mismo rival en tres dias no pasan: con esa ventana la
// firma clan+rival identifica la guerra sin depender de la hora de inicio,
// que la API mueve entre la preparacion y la batalla (16 oct 2026).
const VENTANA_MS = 72 * 3600 * 1000;

/** Prefijo de los botones de "¿cual guerra llenaste?": gll:<clan>:<rival>:<quien>. */
export const DATO_GUERRA_LLENA = 'gll';

const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const mismoTag = (a, b) => String(a ?? '').trim().toUpperCase().replace(/^#?/, '#') === String(b ?? '').trim().toUpperCase().replace(/^#?/, '#');
// NFKD: los nombres de clan vienen en letras de ancho completo ("ＳＴＲＡＮＧＥ - ＷＯＲＬＤ").
const plano = (s) => String(s ?? '').normalize('NFKD').replace(/[̀-ͯ]/g, '').toLowerCase();
/** El nombre del clan para leerlo: sin letras de ancho completo ni espacios de mas. */
const legible = (s) => String(s ?? '').normalize('NFKC').replace(/\s+/g, ' ').trim();

/** La huella de la guerra para no pagarla dos veces: nuestro clan y el rival. */
export function firmaGuerraLlena(clanTag, rivalTag) {
  return `guerra_llena|${String(clanTag ?? '?').toUpperCase()}|${String(rivalTag ?? '?').toUpperCase()}`;
}

/** "la guerra de x300 contra DARKSTAR", para que se sepa de que clan es. */
export function etiquetaGuerra(g) {
  const clan = legible(g?.guerra?.clan?.name ?? g?.clanTag ?? 'tu clan');
  const rival = legible(g?.guerra?.opponent?.name ?? 'el rival');
  return `la guerra de <b>${esc(clan)}</b> contra <b>${esc(rival)}</b>`;
}

/**
 * Lo que se le contesta a quien ya tiene (o ya tiene otro) la guerra llena
 * pedida para esta guerra. `cual` es la etiqueta de la guerra (etiquetaGuerra);
 * sin ella dice "esta guerra". Aparte para poder probarlo.
 */
export function textoYaPedida(otra, tgId, nombre, cual = null) {
  if (Number(otra.tg_user_id) === Number(tgId)) {
    if (cual) {
      return otra.verificado
        ? `🏰 Ya tienes confirmada ${cual}, ${nombre} (+${PUNTOS_GUERRA_LLENA}). 📜`
        : `🏰 Ya pediste ${cual}, ${nombre}. Falta que un líder la confirme con 👍.`;
    }
    return otra.verificado
      ? `🏰 Ya tienes confirmada la guerra llena de esta guerra, ${nombre} (+${PUNTOS_GUERRA_LLENA}). 📜`
      : `🏰 Ya la tienes pedida para esta guerra, ${nombre}. Falta que un líder la confirme con 👍.`;
  }
  return (
    `🏰 <b>${esc(otra.nombre)}</b> ya pidió ${cual ? `como guerra llena ${cual}` : 'la guerra llena de esta guerra'}. ` +
    `Si los dos llenaron castillos, no la llenó uno solo: cada uno manda lo suyo con <code>/castillo</code>.`
  );
}

/**
 * Que guerra anotar. Puro, para poder probarlo sin la API.
 *
 *   abiertas  [{ firma, clanTag, guerra, ... }] las guerras abiertas donde esta
 *             en el mapa, la de preparacion primero
 *   pedidas   Map firma -> fila de retos ya pedida (de quien sea) en la ventana
 *   filtro    lo que escribio despues del comando ("strange", "los 300"):
 *             se queda con las guerras cuyo clan o rival nombra; si no nombra
 *             ninguna, no filtra (asi "/guerrallena llené todo" sigue sirviendo)
 *
 * Devuelve { tipo: 'ninguna' } | { tipo: 'ya', pedidas: [{ g, fila }] }
 *        | { tipo: 'una', guerra } | { tipo: 'varias', libres }.
 */
export function elegirGuerra(abiertas, pedidas, filtro = '') {
  let lista = abiertas ?? [];
  const texto = plano(filtro);
  if (texto.trim()) {
    const nombra = (g) => {
      const palabras = [g.guerra?.clan?.name, g.guerra?.opponent?.name]
        .flatMap((n) => plano(n).split(/[^a-z0-9]+/))
        .filter((p) => p.length >= 4 || /^\d{3,}$/.test(p));
      // "x300" tambien se escribe "los 300": vale la parte de numeros.
      const numeros = palabras.map((p) => p.replace(/\D/g, '')).filter((n) => n.length >= 3);
      const enTexto = texto.split(/[^a-z0-9]+/);
      return palabras.some((p) => enTexto.includes(p)) || numeros.some((n) => enTexto.includes(n) || enTexto.includes('x' + n));
    };
    const nombradas = lista.filter(nombra);
    if (nombradas.length) lista = nombradas;
  }
  if (!lista.length) return { tipo: 'ninguna' };
  const libres = lista.filter((g) => !pedidas.has(g.firma));
  if (!libres.length) return { tipo: 'ya', pedidas: lista.map((g) => ({ g, fila: pedidas.get(g.firma) })) };
  if (libres.length === 1) return { tipo: 'una', guerra: libres[0] };
  return { tipo: 'varias', libres };
}

/** Los botones de "¿cual guerra llenaste?", uno por guerra. */
export function botonesGuerras(libres, tgId) {
  return [
    ...libres.map((g) => {
      const clan = legible(g.guerra?.clan?.name ?? g.clanTag);
      const rival = legible(g.guerra?.opponent?.name ?? 'rival');
      const fase = g.guerra?.state === 'preparation' ? 'preparación' : 'batalla';
      return [{
        text: `🏰 ${clan} vs ${rival} · ${fase}`.slice(0, 60),
        callback_data: `${DATO_GUERRA_LLENA}:${g.clanTag}:${g.guerra?.opponent?.tag ?? '?'}:${tgId}`,
      }];
    }),
    [{ text: '✖️ Cerrar', callback_data: `${DATO_GUERRA_LLENA}:x:x:${tgId}` }],
  ];
}

/**
 * Todas las guerras abiertas (la normal y las rondas de liga, en preparacion
 * o en batalla) de los clanes de estas cuentas en las que alguna esta en el
 * mapa. Una por guerra, la de preparacion primero: ahi se donan los castillos.
 */
async function guerrasDeSusCuentas(tags) {
  // En paralelo: Yoan tiene cinco cuentas en dos clanes, y el boton espera.
  const perfiles = await Promise.all(tags.map((t) => pedirPerfil(t)));
  const clanes = [...new Set(perfiles.map((p) => p?.clan?.tag).filter(Boolean))];
  const porClan = await Promise.all(clanes.map((c) => guerrasAbiertas(c)));
  const vistas = new Map();
  for (const [i, clanTag] of clanes.entries()) {
    const { abiertas } = porClan[i];
    for (const guerra of abiertas) {
      if (!['preparation', 'inWar'].includes(guerra?.state)) continue;
      const tag = tags.find((t) => (guerra.clan?.members ?? []).some((m) => mismoTag(m.tag, t)));
      if (!tag) continue;
      const firma = firmaGuerraLlena(clanTag, guerra.opponent?.tag);
      if (!vistas.has(firma)) vistas.set(firma, { guerra, clanTag, tag, firma });
    }
  }
  const orden = (g) => (g.guerra.state === 'preparation' ? 0 : 1);
  return [...vistas.values()].sort((a, b) => orden(a) - orden(b));
}

/** Las cuentas de esta persona (y las del mismo dueño). [] si no se presento. */
async function cuentasDe(admin, tgId) {
  const { data: vinculos } = await admin.from('tg_vinculos').select('player_tag').eq('tg_user_id', tgId).order('principal', { ascending: false });
  const atadas = (vinculos ?? []).map((v) => v.player_tag).filter(Boolean);
  if (!atadas.length) return [];
  return [...new Set([...atadas, ...(await cuentasDelMismoDueno(admin, atadas))])];
}

/** Las guerras llenas ya pedidas (de quien sea) para estas guerras: Map firma -> fila. */
async function pedidasDe(admin, abiertas) {
  if (!abiertas.length) return new Map();
  const desde = new Date(Date.now() - VENTANA_MS).toISOString();
  const { data } = await admin
    .from('retos')
    .select('id, tg_user_id, nombre, verificado, firma, creado_en')
    .eq('tipo', 'guerra_llena')
    .in('firma', abiertas.map((g) => g.firma))
    .gte('creado_en', desde)
    .order('creado_en');
  const m = new Map();
  for (const f of data ?? []) if (!m.has(f.firma)) m.set(f.firma, f);
  return m;
}

/** Crea la fila pendiente y el aviso al que un lider le pone 👍. */
async function anotar(admin, { tgId, quien, g }) {
  const rival = legible(g.guerra.opponent?.name ?? 'el rival');
  const bases = (g.guerra.clan?.members ?? []).length || g.guerra.teamSize || null;
  const { data: fila, error } = await admin
    .from('retos')
    .insert({
      temporada: temporadaDe(),
      tg_user_id: tgId,
      player_tag: g.tag,
      nombre: quien,
      tipo: 'guerra_llena',
      puntos: 0,
      verificado: false,
      firma: g.firma,
      nota: `${g.guerra.clan?.name ?? g.clanTag} vs ${rival}${bases ? `, ${bases} bases` : ''} (${g.guerra.state === 'preparation' ? 'preparación' : 'batalla'})`,
    })
    .select('id')
    .single();
  if (error || !fila) return { texto: `🏰 No pude anotarlo, ${quien}. Díselo a un líder.` };
  return {
    id: fila.id,
    texto:
      `🏰 <b>${quien}</b> dice que llenó <b>todos</b> los castillos de ${etiquetaGuerra(g)}${bases ? ` (${bases} bases)` : ''}.\n\n` +
      `Un líder lo confirma con un 👍 a este mensaje: <b>+${PUNTOS_GUERRA_LLENA} puntos</b>. ` +
      `Para revisarlo, basta recorrer el mapa: un castillo lleno no lleva encima la etiqueta de tropas ("0/60", "0/55"…), los que faltan sí.`,
  };
}

const SIN_SOY = (quien) => `🏰 No sé quién eres en el juego, ${quien}. Preséntate con <code>/soy TuNombre</code> y vuelve a mandar <code>/guerrallena</code>.`;
const SIN_GUERRA = (quien) => `🏰 No te veo en el mapa de una guerra en preparación o en batalla, ${quien}. La guerra llena se pide mientras la guerra está abierta.`;

/**
 * /guerrallena. Devuelve:
 *   { texto, id }       se anoto: hay que recordar el mensaje del bot para que
 *                       el 👍 de un lider la encuentre (recordarMensajeReto)
 *   { texto, botones }  esta en varias guerras sin pedir: que toque cual
 *   { texto }           nada que anotar (no esta en guerra, ya la pidio...)
 */
export async function anotarGuerraLlena(admin, { tgId, nombre, arg = '' }) {
  const quien = nombre || 'socio';
  const tags = await cuentasDe(admin, tgId);
  if (!tags.length) return { texto: SIN_SOY(quien) };
  const abiertas = await guerrasDeSusCuentas(tags);
  const eleccion = elegirGuerra(abiertas, await pedidasDe(admin, abiertas), arg);

  if (eleccion.tipo === 'ninguna') return { texto: SIN_GUERRA(quien) };
  if (eleccion.tipo === 'una') return await anotar(admin, { tgId, quien, g: eleccion.guerra });
  if (eleccion.tipo === 'ya') {
    return { texto: eleccion.pedidas.map(({ g, fila }) => textoYaPedida(fila, tgId, quien, etiquetaGuerra(g))).join('\n\n') };
  }
  return {
    texto:
      `🏰 Estás en ${eleccion.libres.length} guerras a la vez, ${quien}. Toca la que llenaste <b>tú solo</b>.\n` +
      `Si llenaste las dos, toca una y después la otra: cada una lleva su 👍.`,
    botones: botonesGuerras(eleccion.libres, tgId),
  };
}

/**
 * Lo que dice un boton "gll:<clan>:<rival>:<quien>". Null si no es de estos.
 * clanTag 'x' es el boton de cerrar.
 */
export function leerBotonGuerra(dato) {
  const [prefijo, clanTag, rivalTag, uid] = String(dato ?? '').split(':');
  if (prefijo !== DATO_GUERRA_LLENA || !clanTag || !rivalTag) return null;
  return { clanTag, rivalTag, uid: Number(uid), cerrar: clanTag === 'x' };
}

/**
 * Tocó el boton de una guerra: se anota ESA. Se vuelve a mirar la API (la
 * guerra tiene que seguir abierta y la persona en el mapa) y que nadie la
 * haya pedido entre tanto. Mismo formato de vuelta que anotarGuerraLlena.
 */
export async function anotarEnGuerra(admin, { tgId, nombre, clanTag, rivalTag }) {
  const quien = nombre || 'socio';
  const tags = await cuentasDe(admin, tgId);
  if (!tags.length) return { texto: SIN_SOY(quien) };
  const firma = firmaGuerraLlena(clanTag, rivalTag);
  const g = (await guerrasDeSusCuentas(tags)).find((x) => x.firma === firma);
  if (!g) return { texto: `🏰 Esa guerra ya no está abierta, o ya no te veo en su mapa, ${quien}.` };
  const ya = (await pedidasDe(admin, [g])).get(firma);
  if (ya) return { texto: textoYaPedida(ya, tgId, quien, etiquetaGuerra(g)) };
  return await anotar(admin, { tgId, quien, g });
}
