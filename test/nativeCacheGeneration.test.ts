// Pruebas del flujo de caché nativa (añadir al setlist, avance real, sin decodificación doble).
// El backend Rust se simula con un invoke/listen falsos que respetan el contrato real:
// - audio_get_project_cache_status EXIGE trackIds (como el comando Rust) y responde `isReady`.
// - audio_import_tracks emite audio://import-progress por pista (track_index 0-based) y un `completed`.

function assert(condition: boolean, msg: string) {
  if (!condition) {
    console.error(`FAIL: ${msg}`);
    process.exit(1);
  }
}

type Handler = (payload: any) => void;
let progressHandler: Handler | null = null;
let cacheReady = false;
let importCalls = 0;
let failNextImport = false;
let failAllTracksWithErrors: string[] | null = null;
let filesMissing = false;
let dialogCalls = 0;
let dialogAnswer: string | null = null;
let reopenFails = false;
let statusTracks: any[] | null = null;
const statusArgs: any[] = [];

const emit = (payload: any) => progressHandler?.({ payload });
const tick = () => new Promise((r) => setTimeout(r, 5));

const fakeInvoke = async (cmd: string, args: any = {}) => {
  switch (cmd) {
    case 'audio_get_project_cache_status': {
      statusArgs.push(args);
      if (!Array.isArray(args.trackIds)) throw new Error('missing required key trackIds');
      return {
        isReady: cacheReady,
        cachedTracksCount: statusTracks ? statusTracks.length : cacheReady ? 3 : 0,
        totalTracksCount: 3,
        ...(statusTracks ? { tracks: statusTracks } : {}),
      };
    }
    case 'audio_check_files_exist':
      return (args.paths || []).map(() => !filesMissing);
    case 'plugin:dialog|open':
      dialogCalls++;
      return dialogAnswer;
    case 'audio_import_tracks': {
      importCalls++;
      const total = args.files.length;
      if (failNextImport) {
        failNextImport = false;
        emit({ project_id: args.projectId, track_index: 0, total_tracks: total, track_name: 't', percent: 0, completed: false });
        throw new Error('disco desconectado');
      }
      if (failAllTracksWithErrors) {
        const errs = failAllTracksWithErrors;
        failAllTracksWithErrors = null;
        emit({ project_id: args.projectId, track_index: total, total_tracks: total, track_name: 'Completado', percent: 100, completed: true });
        cacheReady = false;
        return { tracks: [], errors: errs };
      }
      for (let i = 0; i < total; i++) {
        emit({
          project_id: args.projectId,
          track_index: i,
          total_tracks: total,
          track_name: args.files[i].trackId,
          percent: (i / total) * 100,
          completed: false,
        });
        await tick();
      }
      emit({ project_id: args.projectId, track_index: total, total_tracks: total, track_name: 'Completado', percent: 100, completed: true });
      cacheReady = true;
      return { tracks: args.files.map((f: any) => ({ trackId: f.trackId })), errors: [] };
    }
    case 'audio_reopen_stream':
      if (reopenFails) throw new Error('el dispositivo sigue ausente');
      return null;
    default:
      return null;
  }
};

(globalThis as any).window = {
  __TAURI__: {
    core: { invoke: fakeInvoke },
    event: { listen: async (_name: string, cb: Handler) => { progressHandler = cb; return () => {}; } },
  },
  setInterval: () => 0,
  clearInterval: () => {},
};

// IndexedDB mínimo y vacío (la canción no tiene audio copiado ahí): el flujo llega al "intento 3" de la caché.
const fakeIdbRequest = (result: unknown) => {
  const req: any = { result };
  setTimeout(() => req.onsuccess?.(), 0);
  return req;
};
(globalThis as any).IDBKeyRange = { only: (v: unknown) => v };
(globalThis as any).indexedDB = {
  open: () =>
    fakeIdbRequest({
      onclose: null,
      objectStoreNames: { contains: () => true },
      transaction: () => ({ objectStore: () => ({ index: () => ({ getAll: () => fakeIdbRequest([]) }) }) }),
    }),
};

const project: any = {
  id: 'song-1',
  title: 'Eres Bendito',
  tracks: [1, 2, 3].map((n) => ({ id: `stem-0${n}`, name: `T${n}`, filePath: `C:\\x\\t${n}.mp3` })),
};

async function main() {
  const { NativeAudioEngine } = await import('../src/audio/nativeAudioEngine');
  const engine = new NativeAudioEngine();
  await tick();
  const notices: string[] = [];
  engine.setOnNotice((m) => notices.push(m));

  console.log('=== PRUEBAS: caché nativa (setlist, progreso real, sin doble decodificación) ===');

  // 1. checkProjectCacheStatus envía trackIds y lee isReady (bug: se llamaba solo con projectId).
  let st = await engine.checkProjectCacheStatus(project);
  assert(statusArgs[0].trackIds.length === 3, 'checkProjectCacheStatus debe enviar trackIds');
  assert(st.isReady === false, 'sin caché -> isReady false');
  console.log('OK 1: estado de caché consultado con trackIds, isReady=false');

  // 2. Generar: avance real "pista N de M" y una sola decodificación.
  const seen: string[] = [];
  const ok = await engine.generateNativeCacheForProject(project, (_p, text) => seen.push(text));
  assert(ok === true, 'generate devuelve true');
  assert(importCalls === 1, `una sola importación (fueron ${importCalls})`);
  assert(seen.some((t) => t.startsWith('Pista 1 de 3')), 'muestra "Pista 1 de 3"');
  assert(seen.some((t) => t.startsWith('Pista 3 de 3')), 'muestra "Pista 3 de 3"');
  assert(engine.isProjectImporting(project.id) === false, 'al terminar ya no está importando');
  assert((await engine.checkProjectCacheStatus(project)).isReady === true, 'caché lista tras generar');
  console.log('OK 2: avance real mostrado:', seen.join(' | '));

  // 3. Quitar del setlist (caché borrada) y volver a añadir -> se regenera.
  cacheReady = false;
  assert((await engine.checkProjectCacheStatus(project)).isReady === false, 'tras borrar, no está lista');
  assert((await engine.generateNativeCacheForProject(project)) === true, 'regenera');
  assert(importCalls === 2, `regeneración = 2ª importación (fueron ${importCalls})`);
  console.log('OK 3: quitar y volver a añadir regenera la caché');

  // 4. Doble pulsación simultánea: una sola decodificación.
  cacheReady = false;
  importCalls = 0;
  const [a, b] = await Promise.all([
    engine.generateNativeCacheForProject(project),
    engine.generateNativeCacheForProject(project),
  ]);
  assert(a === true && b === true, 'ambas llamadas terminan bien');
  assert(importCalls === 1, `pulsar dos veces solo decodifica una (fueron ${importCalls})`);
  console.log('OK 4: dos llamadas simultáneas -> 1 decodificación');

  // 5. Importación ya en curso por otro camino (isProjectImporting): no lanzar otra.
  cacheReady = false;
  importCalls = 0;
  engine.markImportStarted(project.id, 'externa', 3);
  const waiting = engine.generateNativeCacheForProject(project);
  await tick();
  assert(importCalls === 0, 'no lanza importación mientras hay una en curso');
  cacheReady = true;
  emit({ project_id: project.id, track_index: 3, total_tracks: 3, track_name: 'Completado', percent: 100, completed: true });
  assert((await waiting) === true, 'al terminar la externa devuelve true sin decodificar de nuevo');
  assert(importCalls === 0, 'sigue sin decodificar');
  console.log('OK 5: con isProjectImporting no se lanza una segunda decodificación');

  // 6. Fallo: se avisa, devuelve false y no queda "importando" para siempre.
  cacheReady = false;
  failNextImport = true;
  notices.length = 0;
  assert((await engine.generateNativeCacheForProject(project)) === false, 'fallo -> false');
  assert(notices.some((n) => n.includes('disco desconectado')), 'el error se muestra al usuario (no se traga)');
  assert(engine.isProjectImporting(project.id) === false, 'tras el fallo no queda importando');
  console.log('OK 6: fallo notificado y estado limpio:', notices[0]);

  // 7. Estado síncrono de la caché nativa para pintar las tarjetas del setlist/En vivo.
  //    - null hasta que se consulta; luego true/false según el backend.
  //    - se notifica a los suscriptores solo cuando el valor cambia.
  //    - al terminar de generar queda en true sin que nadie tenga que volver a consultar.
  const p2: any = { ...project, id: 'song-2' };
  assert(engine.isNativeCacheReady(p2.id) === null, '7a: sin consulta previa -> null');
  let notified = 0;
  const unsub = engine.subscribeCache(() => notified++);

  cacheReady = false;
  await engine.checkProjectCacheStatus(p2);
  assert(engine.isNativeCacheReady(p2.id) === false, '7b: tras consultar sin caché -> false');
  assert(notified >= 1, '7b: el cambio null->false se notifica');

  assert((await engine.generateNativeCacheForProject(p2)) === true, '7c: genera');
  assert(engine.isNativeCacheReady(p2.id) === true, '7c: tras generar -> true sin consultar de nuevo');

  const antes = notified;
  await engine.checkProjectCacheStatus(p2);
  assert(notified === antes, '7d: consultar sin cambios NO notifica (evita redibujados en bucle)');

  cacheReady = false;
  await engine.checkProjectCacheStatus(p2);
  assert(engine.isNativeCacheReady(p2.id) === false, '7e: caché borrada -> false');
  assert(notified > antes, '7e: el cambio true->false se notifica');

  await engine.refreshCacheStatuses([p2, { ...project, id: 'song-3' } as any]);
  assert(engine.isNativeCacheReady('song-3') === false, '7f: refreshCacheStatuses consulta varias canciones');
  unsub();
  console.log('OK 7: estado nativo síncrono, notificación solo al cambiar, refresco múltiple');

  // 8. Eventos cruzados (llegan de varios hilos): el avance nunca retrocede; un import nuevo vuelve a 0.
  engine.markImportStarted(project.id, 'orden', 10);
  const seenPct: number[] = [];
  const seenPista: number[] = [];
  const unsub8 = engine.subscribeCache(() => {
    const p = engine.getImportProgress(project.id);
    if (p) { seenPct.push(p.percent); seenPista.push(p.trackNumber); }
  });
  for (const [pct, hechas] of [[30, 3], [20, 2], [45, 4], [40, 3]] as const) {
    emit({ project_id: project.id, track_index: hechas, total_tracks: 10, track_name: 'x', percent: pct, completed: false });
  }
  assert(seenPct.join(',') === '30,30,45,45', `porcentaje monótono (fue ${seenPct.join(',')})`);
  assert(seenPista.join(',') === '4,4,5,5', `pista monótona (fue ${seenPista.join(',')})`);
  emit({ project_id: project.id, track_index: 10, total_tracks: 10, track_name: 'Completado', percent: 100, completed: true });
  assert(engine.getImportProgress(project.id)?.percent === 100, 'el evento final marca 100');
  engine.markImportStarted(project.id, 'otra vez', 10);
  assert(engine.getImportProgress(project.id)?.percent === 0, 'nueva importación vuelve a 0');
  emit({ project_id: project.id, track_index: 1, total_tracks: 10, track_name: 'x', percent: 10, completed: false });
  assert(engine.getImportProgress(project.id)?.percent === 10, 'tras reiniciar, el avance vuelve a contar desde 0');
  unsub8();
  console.log('OK 8: porcentaje y pista no retroceden con eventos cruzados; reinicio vuelve a 0');

  // 9. Archivos originales ausentes (plan 5.2): montar la canción NO abre el selector de carpetas por su cuenta.
  engine.markImportCompleted(project.id); // el test 8 la dejó marcada como importando
  filesMissing = true;
  cacheReady = false;
  importCalls = 0;
  dialogCalls = 0;
  notices.length = 0;
  assert((await engine.generateNativeCacheForProject(project)) === false, 'sin archivos y sin pedir carpeta, falla');
  assert(dialogCalls === 0, `no se abre el selector de carpetas sin que el usuario lo pida (se abrió ${dialogCalls} vez/veces)`);
  assert(notices.some((n) => n.includes('Generar caché nativa') || n.includes('Reubicar')), 'el aviso dice qué hacer: ' + JSON.stringify(notices));
  assert(importCalls === 0, 'no decodifica nada');
  assert(engine.isProjectImporting(project.id) === false, 'no queda importando');
  // loadProject (lo que hace montar la canción al abrir la app) tampoco lo abre.
  await engine.loadProject(project);
  assert(dialogCalls === 0, 'loadProject con archivos ausentes no abre el selector');
  console.log('OK 9: archivos ausentes -> sin selector automático, con aviso');

  // 10. Con la orden explícita del usuario (botón), sí se pide la carpeta; cancelar es un fallo avisado, no un cuelgue.
  dialogAnswer = null;
  notices.length = 0;
  assert((await engine.generateNativeCacheForProject(project, undefined, { askForFolder: true })) === false, 'cancelar el selector da false');
  assert(dialogCalls === 1, `con askForFolder se abre el selector una vez (fueron ${dialogCalls})`);
  assert(notices.some((n) => n.includes('cancelada')), 'cancelar se avisa');
  console.log('OK 10: con askForFolder el selector se abre una vez');

  // 11. Reabrir el dispositivo (plan 5.3): si falla, el aviso de desconexión NO se apaga; si funciona, sí.
  const disconnectedEvents: boolean[] = [];
  engine.setOnDeviceDisconnected((d) => disconnectedEvents.push(d));
  notices.length = 0;
  reopenFails = true;
  await engine.reopenDevice();
  assert(disconnectedEvents.length === 0, 'reabrir con fallo no apaga el aviso de desconexión');
  assert(notices.some((n) => n.includes('sigue ausente')), 'el fallo al reabrir se muestra al usuario');
  reopenFails = false;
  await engine.reopenDevice();
  assert(disconnectedEvents.join() === 'false', 'reabrir con éxito apaga el aviso');
  console.log('OK 11: reabrir con fallo mantiene el aviso; con éxito lo quita');

  // 12. Si fallan TODAS las pistas (`tracks: []`, `errors: [...]`), NO se traga `res.errors`, queda en
  //     `getLastCacheError` y se registra en `debugMode` (Diagnóstico), y `loadProject` no pisa el aviso.
  const { debugMode } = await import('../src/utils/debugMode');
  debugMode.clear();
  filesMissing = false;
  cacheReady = false;
  notices.length = 0;
  failAllTracksWithErrors = ['Bass: archivo dañado (mpa: test)'];
  const ok12 = await engine.generateNativeCacheForProject(project);
  assert(ok12 === false, 'con todas las pistas fallidas devuelve false');
  const lastErr = engine.getLastCacheError(project.id);
  assert(Boolean(lastErr && lastErr.includes('mpa: test')), `getLastCacheError debe guardar el motivo real: ${lastErr}`);
  assert(notices.some((n) => n.includes('mpa: test')), `el aviso al usuario incluye el motivo real: ${JSON.stringify(notices)}`);
  assert(debugMode.all().some((e) => e.category === 'error' && e.detail.includes('mpa: test')), 'el error queda anotado en Diagnóstico');
  // `loadProject` con fallo de caché no pisa el aviso real con el genérico "no dispone de caché PCM nativa".
  notices.length = 0;
  failAllTracksWithErrors = ['Guide: fallo concreto'];
  await engine.loadProject(project);
  assert(notices.length === 1 && notices[0].includes('fallo concreto'), `loadProject no debe pisar el error real: ${JSON.stringify(notices)}`);
  console.log('OK 12: fallo total de pistas conserva res.errors, avisa con detalle y registra en Diagnóstico');

  // 13. Tamaño real de caché PCM en disco: estéreo = 4 bytes/fotograma, mono = 2 bytes/fotograma (antes contaba todo ×2).
  cacheReady = true;
  statusTracks = [
    { trackId: 't1', frameCount: 1024 * 1024, channels: 2 }, // 4 MB
    { trackId: 't2', frameCount: 1024 * 1024, channels: 1 }, // 2 MB
  ];
  await engine.checkProjectCacheStatus(project);
  const info13 = engine.getNativeCacheInfo(project.id);
  assert(info13?.cachedCount === 2 && info13.sizeBytes === 6 * 1024 * 1024, `bytes reales esperados 6 MB, obtuve ${JSON.stringify(info13)}`);
  assert(engine.getProjectPcmEstimatedMB(project) === 6, `MB reales esperados 6, obtuve ${engine.getProjectPcmEstimatedMB(project)}`);
  statusTracks = null;
  console.log('OK 13: tamaño real de caché PCM diferencia mono (2 B) y estéreo (4 B)');

  console.log('\nTODAS LAS PRUEBAS PASARON');
  process.exit(0);
}

main().catch((e) => {
  console.error('FAIL (excepción):', e);
  process.exit(1);
});
