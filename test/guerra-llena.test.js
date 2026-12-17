// /guerrallena: llenar todos los castillos de una guerra (web/lib/guerra-llena.js).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  firmaGuerraLlena,
  textoYaPedida,
  PUNTOS_GUERRA_LLENA,
  elegirGuerra,
  etiquetaGuerra,
  botonesGuerras,
  leerBotonGuerra,
} from '../web/lib/guerra-llena.js';
import { tablaPuntos } from '../web/lib/castillos.js';
import { comandoDelPie, modoDeFoto } from '../web/lib/fotos.js';

test('los puntos de la guerra llena son 50, como fijo Cris', () => {
  assert.equal(PUNTOS_GUERRA_LLENA, 50);
});

test('firmaGuerraLlena: la guerra por nuestro clan y el rival, sin la hora', () => {
  // La API mueve la hora de inicio entre preparacion y batalla: no va en la firma.
  assert.equal(firmaGuerraLlena('#2gc', '#abc123'), 'guerra_llena|#2GC|#ABC123');
  assert.equal(firmaGuerraLlena('#2GC', '#ABC123'), firmaGuerraLlena('#2gc', '#abc123'));
  assert.notEqual(firmaGuerraLlena('#2GC', '#ABC123'), firmaGuerraLlena('#2GC', '#OTRO'));
});

test('textoYaPedida: la suya pendiente, la suya confirmada, o la de otro', () => {
  assert.match(textoYaPedida({ tg_user_id: 7, verificado: false }, 7, 'Yoan'), /Falta que un líder/);
  assert.match(textoYaPedida({ tg_user_id: 7, verificado: true }, 7, 'Yoan'), /Ya tienes confirmada/);
  const otro = textoYaPedida({ tg_user_id: 9, nombre: 'Pepe', verificado: false }, 7, 'Yoan');
  assert.match(otro, /Pepe/);
  assert.match(otro, /\/castillo/);
});

test('tablaPuntos: la guerra llena suma 50, se cuenta aparte y gana el desempate', () => {
  const filas = [
    { tg_user_id: 1, nombre: 'Yoan', tipo: 'guerra_llena', puntos: 50, verificado: true },
    // Pendiente de un lider: no cuenta todavia.
    { tg_user_id: 1, nombre: 'Yoan', tipo: 'guerra_llena', puntos: 0, verificado: false },
    // Cinco castillos = 50 tambien.
    ...[1, 2, 3, 4, 5].map(() => ({ tg_user_id: 2, nombre: 'Pepe', puntos: 10, verificado: true })),
  ];
  const t = tablaPuntos(filas);
  assert.equal(t[0].nombre, 'Yoan');
  assert.equal(t[0].puntos, 50);
  assert.equal(t[0].guerras, 1);
  assert.equal(t[1].puntos, 50);
  assert.equal(t[1].castillos, 5);
});

test('/guerrallena en el pie de una foto va a la guerra llena, no al castillo', () => {
  assert.equal(comandoDelPie('/guerrallena'), 'guerrallena');
  assert.equal(comandoDelPie('/guerrallena@Strange_godz_heraldo_bot'), 'guerrallena');
  assert.equal(comandoDelPie('/guerracompleta'), 'guerrallena');
  assert.equal(modoDeFoto('/guerrallena llené todos los castillos'), 'guerrallena');
  // Y /castillo sigue siendo castillo.
  assert.equal(modoDeFoto('/castillo'), 'castillo');
});

// ---- Varias guerras a la vez: x300 y Strange World en liga (Yoan, dic 2026) ----
// Una guerra abierta tal como la arma guerra-llena.js: con NUESTRO clan en `clan`.
const X300 = { tag: '#2GC', name: 'x300' };
const SW = { tag: '#2CCJYG2YL', name: 'ＳＴＲＡＮＧＥ - ＷＯＲＬＤ' };
const guerra = (clan, rival, state = 'preparation') => ({
  clanTag: clan.tag,
  tag: '#LV08VP92C',
  firma: firmaGuerraLlena(clan.tag, rival.tag),
  guerra: { state, clan: { ...clan, members: Array.from({ length: 15 }, (_, i) => ({ tag: '#M' + i })) }, opponent: rival },
});
const darkstar = guerra(X300, { tag: '#2U0U8PC99', name: 'DARKSTAR ★☆★☆' });
const segfault = guerra(X300, { tag: '#2RVJV8YRQ', name: 'SEGFAULT' }, 'inWar');
const dragon = guerra(SW, { tag: '#2YUU80JQ', name: 'DRAGONFLOWER' });
const civil = guerra(SW, { tag: '#2LP92V2P9', name: 'CivilClan' }, 'inWar');
const pedida = (g, extra = {}) => [g.firma, { id: 1, tg_user_id: 992505577, nombre: 'Yoan', verificado: true, firma: g.firma, ...extra }];

test('el fallo del 2 dic: con x300 ya pedida, el segundo /guerrallena va a Strange World', () => {
  // Antes Heraldo miraba solo la primera guerra (x300) y contestaba "ya la tienes".
  const r = elegirGuerra([darkstar, dragon], new Map([pedida(darkstar)]));
  assert.equal(r.tipo, 'una');
  assert.equal(r.guerra.firma, dragon.firma);
  assert.match(etiquetaGuerra(r.guerra), /STRANGE - WORLD/);
  assert.match(etiquetaGuerra(r.guerra), /DRAGONFLOWER/);
});

test('las dos sin pedir: pregunta cual, con un boton por guerra', () => {
  const r = elegirGuerra([darkstar, dragon], new Map());
  assert.equal(r.tipo, 'varias');
  const botones = botonesGuerras(r.libres, 992505577);
  assert.equal(botones.length, 3); // dos guerras y cerrar
  for (const [b] of botones) assert.ok(Buffer.byteLength(b.callback_data) <= 64, b.callback_data); // tope de Telegram
  assert.match(botones[1][0].text, /STRANGE - WORLD vs DRAGONFLOWER/); // sin letras de ancho completo
  const leido = leerBotonGuerra(botones[1][0].callback_data);
  assert.deepEqual(leido, { clanTag: '#2CCJYG2YL', rivalTag: '#2YUU80JQ', uid: 992505577, cerrar: false });
  assert.equal(leerBotonGuerra(botones[2][0].callback_data).cerrar, true);
  assert.equal(leerBotonGuerra('base:#X:-:1'), null);
});

test('la ronda en batalla tambien se puede pedir: se llena la vispera', () => {
  // Hoy (7 dic): x300 ya tiene sus dos rondas pedidas; Strange World, ninguna.
  const r = elegirGuerra([darkstar, dragon, segfault, civil], new Map([pedida(darkstar), pedida(segfault)]));
  assert.equal(r.tipo, 'varias');
  assert.deepEqual(r.libres.map((g) => g.firma), [dragon.firma, civil.firma]);
});

test('"/guerrallena strange" o "los 300" elige por el nombre del clan', () => {
  const todas = [darkstar, dragon];
  assert.equal(elegirGuerra(todas, new Map(), 'strange').guerra.firma, dragon.firma);
  assert.equal(elegirGuerra(todas, new Map(), 'llene todos los castillos hoy en strange world').guerra.firma, dragon.firma);
  assert.equal(elegirGuerra(todas, new Map(), 'los 300').guerra.firma, darkstar.firma);
  assert.equal(elegirGuerra(todas, new Map(), 'x300').guerra.firma, darkstar.firma);
  // Lo que no nombra ningun clan no filtra: sigue preguntando.
  assert.equal(elegirGuerra(todas, new Map(), 'llene todo hoy').tipo, 'varias');
});

test('todas pedidas: dice de cual es cada una, y la de otro lo nombra', () => {
  const r = elegirGuerra([darkstar, dragon], new Map([pedida(darkstar), pedida(dragon, { tg_user_id: 1553574357, nombre: 'Pepe', verificado: false })]));
  assert.equal(r.tipo, 'ya');
  const textos = r.pedidas.map(({ g, fila }) => textoYaPedida(fila, 992505577, 'Yoan', etiquetaGuerra(g)));
  assert.match(textos[0], /Ya tienes confirmada la guerra de <b>x300<\/b> contra <b>DARKSTAR/);
  assert.match(textoYaPedida({ tg_user_id: 992505577, verificado: false }, 992505577, 'Yoan', etiquetaGuerra(dragon)), /Ya pediste la guerra de <b>STRANGE - WORLD<\/b> contra <b>DRAGONFLOWER<\/b>, Yoan\. Falta/);
  assert.match(textos[1], /Pepe/);
  assert.match(textos[1], /STRANGE - WORLD/);
});

test('sin guerras abiertas donde este en el mapa: ninguna', () => {
  assert.equal(elegirGuerra([], new Map()).tipo, 'ninguna');
  assert.equal(elegirGuerra([], new Map(), 'strange').tipo, 'ninguna');
});
