// Pruebas de las reglas de ruteo de la interfaz (copia de las de `audio/routing.rs`, que sigue siendo la autoridad).
import { proposeRouting, toggleSource, validateRouting, type RoutingConfig } from '../desktop/frontend/routing';

function assert(condition: boolean, msg: string) {
  if (!condition) {
    console.error(`FAIL: ${msg}`);
    process.exit(1);
  }
}
const names = (c: RoutingConfig, i: number) => c.outputs[i].sources.map((e) => e.source).join('+');

// Propuesta según los canales independientes del dispositivo
const c2 = proposeRouting(2);
assert(names(c2, 0) === 'click+guide+monitor' && names(c2, 1) === 'musicMono', '2 salidas: click, guía y monitor a la izquierda; música mono a la derecha');
const c3 = proposeRouting(3);
assert(names(c3, 0) === 'musicL' && names(c3, 1) === 'musicR' && names(c3, 2) === 'click+guide+monitor', '3 salidas: música L/R y click+guía+monitor');
const c6 = proposeRouting(6);
assert(names(c6, 2) === 'click' && names(c6, 3) === 'guide+monitor', '4 o más: click solo; guía con el monitor');
assert(c6.outputs[4].sources.length === 0 && c6.outputs[5].sources.length === 0, 'las salidas extra quedan libres');
for (const n of [2, 3, 4, 6, 8]) assert(validateRouting(proposeRouting(n), n).length === 0, `la propuesta de ${n} salidas es válida`);

// Una sola salida mezclaría el click con la música: exige confirmación
assert(validateRouting(proposeRouting(1), 1).length > 0, '1 salida: inválida hasta confirmar');
assert(validateRouting({ ...proposeRouting(1), allowMixed: true }, 1).length === 0, '1 salida confirmada: válida');

// Click o guía sin destino, y música mezclada con click
const sinGuia = { ...proposeRouting(4), outputs: proposeRouting(4).outputs.map((o, i) => (i === 3 ? { sources: [] } : o)) };
assert(validateRouting(sinGuia, 4).some((m) => m.includes('guía')), 'guía sin salida');
const mezcla = toggleSource(proposeRouting(4), 0, 'click');
assert(validateRouting(mezcla, 4).some((m) => m.includes('salida 1')), 'click mezclado con música en la salida 1');
assert(mezcla.custom, 'editar a mano marca el ruteo como personalizado');

// Monitor («Aur.»): es una fuente de auriculares
const monMezcla = toggleSource(proposeRouting(4), 0, 'monitor');
assert(validateRouting(monMezcla, 4).some((m) => m.includes('salida 1') && m.includes('el monitor')), 'el monitor mezclado con la música en la salida 1 se avisa');
const sinMonitor = { ...proposeRouting(4), outputs: proposeRouting(4).outputs.map((o, i) => (i === 3 ? { sources: o.sources.filter((e) => e.source !== 'monitor') } : o)) };
assert(validateRouting(sinMonitor, 4).some((m) => m.includes('monitor')), 'el monitor sin salida se avisa');

// Otra cantidad de canales nunca es válida (no se recorta ni se rellena en silencio)
assert(validateRouting(proposeRouting(4), 2).length === 1, 'un ruteo de 4 salidas no vale para un dispositivo de 2');
assert(validateRouting(proposeRouting(2), 0).length === 1, 'sin salidas');

// toggleSource no modifica el original
const base = proposeRouting(3);
toggleSource(base, 2, 'musicMono');
assert(names(base, 2) === 'click+guide+monitor', 'toggleSource devuelve una copia');

// ------------------------------------------------------------------ Ruteo modular por instrumentos (v2)
import {
  assignCategoryToBlock,
  canPairBlockWithNext,
  formatBlockLabel,
  proposeInstrumentRouting,
  removeCategoryFromBlock,
  toggleBlockStereo,
  trackRouteCategory,
  validateInstrumentRouting,
} from '../desktop/frontend/routingModel';

// Propuestas dinámicas para cualquier cantidad de salidas (2, 3, 4, 6, 8)
for (const n of [2, 3, 4, 6, 8]) {
  const prop = proposeInstrumentRouting(n);
  assert(validateInstrumentRouting(prop, n).length === 0, `propuesta v2 para ${n} salidas debe ser válida`);
}
assert(proposeInstrumentRouting(4).blocks[0].channels.join(',') === '0,1', '4 salidas: bloque 1-2 es Estéreo');
assert(formatBlockLabel(proposeInstrumentRouting(4).blocks[0]) === 'Salida 1–2', 'etiqueta de par Estéreo');
assert(proposeInstrumentRouting(8).blocks.length === 7, '8 salidas: 1 par estéreo + 6 salidas mono (dinámico)');

// 1 salida exige confirmación allowMixed
assert(validateInstrumentRouting(proposeInstrumentRouting(1), 1).length > 0, 'v2 1 salida: bloquea mezcla de click hasta confirmar');
assert(validateInstrumentRouting({ ...proposeInstrumentRouting(1), allowMixed: true }, 1).length === 0, 'v2 1 salida confirmada: válida');

// Pertenencia única: asignar un instrumento en otro bloque lo mueve sin duplicar
let cfg4 = proposeInstrumentRouting(4);
cfg4 = assignCategoryToBlock(cfg4, 0, 'bajo');
assert(cfg4.blocks[0].items.includes('bajo'), 'bajo añadido a Salida 1–2');
cfg4 = assignCategoryToBlock(cfg4, 1, 'bajo');
assert(!cfg4.blocks[0].items.includes('bajo') && cfg4.blocks[1].items.includes('bajo'), 'al mover bajo a Salida 3 se quita de Salida 1–2');

// Separar Estéreo ↔ Mono y volver a agrupar
assert(cfg4.blocks[0].channels.length === 2, 'Salida 1–2 inicia en Estéreo');
const split = toggleBlockStereo(cfg4, 0);
assert(split.blocks.length === 4 && split.blocks[0].channels.join(',') === '0' && split.blocks[1].channels.join(',') === '1', 'Estéreo se separa en dos salidas Mono');
assert(canPairBlockWithNext(split, 0), 'dos salidas Mono contiguas pueden volver a agruparse');
const rejoined = toggleBlockStereo(split, 0);
assert(rejoined.blocks.length === 3 && rejoined.blocks[0].channels.join(',') === '0,1', 'dos salidas Mono contiguas vuelven a ser Estéreo');

// Protección anti-click en salidas de música y validación de faltantes
const clickEnMusica = assignCategoryToBlock(proposeInstrumentRouting(4), 0, 'click');
assert(validateInstrumentRouting(clickEnMusica, 4).some((m) => m.includes('llegaría al público')), 'detecta click mezclado con música');
const sinClick = removeCategoryFromBlock(proposeInstrumentRouting(4), 1, 'click');
assert(validateInstrumentRouting(sinClick, 4).some((m) => m.includes('Click')), 'detecta click sin salida');

// Clasificación automática de pistas (reutilizando instrumentCatalog.ts)
assert(trackRouteCategory({ name: 'Guitarra 2', role: 'guitar' }) === 'guitarra', 'Guitarra 2 → guitarra');
assert(trackRouteCategory({ name: 'Guitarra acústica', role: 'guitar' }) === 'guitarraAcustica', 'Guitarra acústica → guitarraAcustica');
assert(trackRouteCategory({ name: 'Guitarra eléctrica 1', role: 'guitar' }) === 'guitarraElectrica', 'Guitarra eléctrica 1 → guitarraElectrica');
assert(trackRouteCategory({ name: 'Rhodes', role: 'keys' }) === 'rhodes', 'Rhodes → rhodes');
assert(trackRouteCategory({ name: 'Coros 2', role: 'vox' }) === 'coros', 'Coros 2 → coros');
assert(trackRouteCategory({ name: 'Sintetizador', role: 'synth' }) === 'sintetizador', 'Sintetizador → sintetizador');
assert(trackRouteCategory({ name: 'Teclado', role: 'keys' }) === 'piano', 'Teclado (legado) → piano');
assert(trackRouteCategory({ name: 'Click Track', role: 'custom' }) === 'click', 'Click Track → click');
assert(trackRouteCategory({ name: 'Guía', role: 'guide' }) === 'guia', 'Guía → guia');

// Hallazgo #15: asignar solo Bajo sin «Resto de música» avisa qué categorías quedarían mudas.
const sinResto = assignCategoryToBlock(removeCategoryFromBlock(proposeInstrumentRouting(4), 0, 'restoMusica'), 0, 'bajo');
assert(
  validateInstrumentRouting(sinResto, 4).some((m) => m.includes('Resto de música')),
  'detecta categorías musicales mudas cuando falta Resto de música'
);

console.log('routing: OK');
