(() => {
  'use strict';

  const isHome = location.pathname === '/' || location.pathname === '';
  const role = location.pathname === '/mezclador' ? 'mezclador' : 'monitor';
  const canMix = role === 'mezclador';
  const sessionUrl = '/session/' + role;
  const byId = (id) => document.getElementById(id);
  const connectionBar = byId('connection-bar');
  const connection = byId('connection');
  const reconnectBtn = byId('reconnect-btn');
  const rolePicker = byId('role-picker');
  const pinGate = byId('pin-gate');
  const pinForm = byId('pin-form');
  const pinInput = byId('pin-input');
  const pinSubmit = byId('pin-submit');
  const pinError = byId('pin-error');
  const appLayout = byId('app-layout');
  const notice = byId('notice');
  const masterList = byId('masters');
  const trackList = byId('tracks');
  const progress = byId('progress');
  const time = byId('time');
  const remaining = byId('remaining');
  const remainingProgress = byId('remaining-progress');
  const totalDuration = byId('duration');
  const songLabel = (song) => song ? song.title : '—';

  function setStatus(message, showReconnect = false) {
    connection.textContent = message || '';
    reconnectBtn.hidden = !showReconnect;
    connectionBar.hidden = !message && !showReconnect;
  }

  if (isHome) {
    document.title = 'OmniTracks — Conexión remota';
    byId('title').textContent = 'Conexión remota';
    byId('link').hidden = true;
    appLayout.hidden = true;
    rolePicker.hidden = false;
    return;
  }

  // <closeAction>
  // Qué hacer cuando el portátil cierra el socket (plan 3.2, H20). Función pura: se prueba en test/remoteClose.test.ts.
  //  - 1008: el servidor cortó por comandos rechazados seguidos. La sesión sigue vigente: se reconecta.
  //  - 4403: sesión revocada o cerrada. Se pregunta al servidor si la cookie sigue vigente (`sessionStatus`):
  //      401/403 = el portátil la quitó (expulsado o reiniciado): fin de esa sesión (re-autentica o pide PIN).
  //      vigente y el socket duró menos de 3 s = otro dispositivo o pestaña con la misma sesión tomó el relevo.
  //      vigente y llevaba rato abierto = se reconecta.
  //  - cualquier otro código (red, suspensión): se reconecta con espera creciente.
  const SUPERSEDED_MS = 3000;
  function closeAction({ code, sessionStatus, livedMs }) {
    if (code === 1008) return { action: 'retry', message: 'Se pausó el envío por demasiados comandos seguidos. Reconectando…' };
    if (code !== 4403) return { action: 'retry', message: 'Sin conexión. Intentando reconectar…' };
    if (sessionStatus === 401 || sessionStatus === 403) {
      return { action: 'ended', message: 'Sesión cerrada por el portátil.' };
    }
    if (sessionStatus === 204 && livedMs < SUPERSEDED_MS) {
      return { action: 'superseded', message: 'Esta sesión se abrió en otra pestaña o dispositivo. Cierra la otra o recarga esta página para volver aquí.' };
    }
    return { action: 'retry', message: 'Sin conexión. Intentando reconectar…' };
  }
  // </closeAction>
  // <resumeAction>
  // Al volver el móvil a la pantalla o a la red (plan 6.9): un socket que se quedó «abierto» tras apagar la pantalla
  // puede estar muerto y no avisar hasta 20 s después. Se reconecta de inmediato si no está abierto, si volvió la red o
  // si lleva rato sin recibir nada. Una sesión detenida a propósito no se reconecta sola.
  function resumeAction({ event, socketState, silentMs, stopped }) {
    if (stopped) return 'none';
    if (socketState !== 1) return 'reconnect';
    if (event === 'online') return 'reconnect';
    if (silentMs > 3000) return 'reconnect';
    return 'none';
  }
  // </resumeAction>
  // <sessionRecovery>
  // Qué hacer cuando /session/{role} devuelve 401/403 (cookie descartada al suspender o servidor reiniciado)
  // y el cliente intentó re-autenticar (sin PIN en Músicos, o con el PIN guardado en Sonidista).
  function sessionRecovery({ repair }) {
    if (repair === 'paired') return { action: 'continue', message: '' };
    if (repair === 'full') {
      return {
        action: 'ended',
        message: 'El portátil no admite más dispositivos en este momento. Libera un cupo y pulsa Reconectar.',
      };
    }
    if (repair === 'blocked') {
      return {
        action: 'pin',
        message: 'Demasiados intentos de PIN. Espera un minuto y vuelve a intentarlo.',
      };
    }
    return { action: 'pin', message: 'Ingresa el PIN actual de Sonidista para entrar.' };
  }
  // </sessionRecovery>
  const PIN_STORAGE_KEY = 'omnitracks_mixer_pin';
  function readStoredPin() {
    if (!canMix) return '';
    for (const store of [localStorage, sessionStorage]) {
      try {
        const saved = store.getItem(PIN_STORAGE_KEY);
        if (saved) return saved;
      } catch {
        // catch-ok: modo privado o almacenamiento restringido en el navegador móvil
      }
    }
    return '';
  }
  function saveStoredPin(value) {
    if (!canMix) return;
    for (const store of [localStorage, sessionStorage]) {
      try {
        if (value) store.setItem(PIN_STORAGE_KEY, value);
        else store.removeItem(PIN_STORAGE_KEY);
      } catch {
        // catch-ok: modo privado o almacenamiento restringido en el navegador móvil
      }
    }
  }
  let savedPin = readStoredPin();
  let state = {};
  let controls = [];
  let masters = null;
  let clock = null;
  let socket = null;
  let retryMs = 500;
  let connected = false;
  let openedAt = 0;
  let lastMessageAt = 0;
  let retryTimer = null;
  let connectSeq = 0;
  let stopped = false;

  document.title = byId('title').textContent = canMix ? 'Mezclador' : 'Monitor';
  if (canMix) {
    const cues = byId('cues');
    const details = document.createElement('details');
    const summary = document.createElement('summary');
    summary.textContent = 'Detalles de reproducción';
    byId('live-beat').hidden = false;
    byId('performance').append(details);
    details.append(summary, cues);
    byId('mix').classList.add('is-mixer');
  }
  if (location.hash) history.replaceState(null, '', location.pathname);

  function showPinGate(errorMessage = '') {
    stopped = true;
    clearTimeout(retryTimer);
    setStatus('', false);
    appLayout.hidden = true;
    pinGate.hidden = false;
    pinError.textContent = errorMessage;
    pinInput.value = '';
    pinInput.focus();
  }

  function hidePinGate() {
    pinGate.hidden = true;
    pinError.textContent = '';
    appLayout.hidden = false;
  }

  // En el teléfono el setlist empieza plegado para que lo esencial quepa sin hacer scroll.
  const wide = matchMedia('(min-width: 60rem)');
  const syncQueue = () => { byId('queue').open = wide.matches; };
  syncQueue();
  wide.addEventListener('change', syncQueue);

  function mmss(seconds) {
    const safe = Math.max(0, Math.floor(seconds));
    return String(Math.floor(safe / 60)).padStart(2, '0') + ':' + String(safe % 60).padStart(2, '0');
  }

  function position() {
    if (!clock) return 0;
    const elapsed = connected && clock.playing ? (performance.now() - clock.receivedAt) / 1000 : 0;
    return Math.min(clock.durationSec, Math.max(0, clock.positionSec + elapsed * clock.rate));
  }

  const COLOR = /^#(?:[\da-f]{3}|[\da-f]{6})$/i;
  const map = byId('map');
  let mapItems = [];
  let mapIndex = -2;

  function buildMap() {
    const sections = state.sections ?? [];
    byId('map-wrap').hidden = sections.length === 0;
    mapIndex = -2;
    byId('map-label').textContent = '';
    mapItems = sections.map((section) => {
      const item = document.createElement('li');
      const name = document.createElement('span');
      const fill = document.createElement('i');
      name.textContent = section.name;
      item.append(name, fill);
      item.style.flexGrow = String(Math.max(0.5, section.endSec - section.startSec));
      item.style.setProperty('--c', COLOR.test(section.color) ? section.color : '#8dd6cd');
      item.title = section.name;
      return { item, fill, section };
    });
    map.replaceChildren(...mapItems.map(({ item }) => item));
  }

  /** Marca la sección que suena según la posición interpolada y rellena su avance. */
  function renderMap(current) {
    if (!mapItems.length) return;
    let index = mapItems.findIndex(({ section }) => current >= section.startSec && current < section.endSec);
    if (index < 0) index = current >= (mapItems.at(-1).section.endSec) ? mapItems.length - 1 : -1;
    if (index !== mapIndex) {
      mapIndex = index;
      byId('map-label').textContent = index >= 0 ? 'Sección ' + (index + 1) + ' de ' + mapItems.length : '';
      mapItems.forEach(({ item }, i) => {
        item.toggleAttribute('aria-current', i === index);
        item.dataset.past = String(i < index);
      });
    }
    if (index >= 0) {
      const { section, fill } = mapItems[index];
      const span = Math.max(0.001, section.endSec - section.startSec);
      fill.style.width = (Math.min(1, Math.max(0, (current - section.startSec) / span)) * 100).toFixed(1) + '%';
      const left = byId('section-left');
      const text = 'Quedan ' + mmss(Math.ceil(Math.max(0, section.endSec - current))) + ' en esta sección';
      if (left.textContent !== text) left.textContent = text;
    }
  }

  function renderClock() {
    const duration = clock?.durationSec || 0;
    const current = position();
    progress.max = duration || 1;
    progress.value = current;
    time.textContent = mmss(current) + ' / ' + mmss(duration);
    renderMap(current);
    if (canMix) {
      const song = state.currentSong;
      const beat = song ? Math.floor(current * song.bpm / 60) : 0;
      byId('bar').textContent = song ? (Math.floor(beat / song.beatsPerBar) + 1) + ' · ' + (beat % song.beatsPerBar + 1) : '—';
    } else {
      const left = Math.max(0, duration - current);
      const label = duration > 0 ? mmss(Math.ceil(left)) : '--:--';
      if (remaining.textContent !== label) remaining.textContent = label;
      remainingProgress.max = duration || 1;
      remainingProgress.value = left;
    }
  }

  function renderLink() {
    const link = byId('link');
    link.dataset.state = connected ? 'on' : 'off';
    link.setAttribute('aria-label', connected ? 'Conectado' : 'Sin conexión');
    byId('link-text').textContent = connected ? 'Conectado' : 'Sin conexión';
  }

  function renderPlayState() {
    const icon = byId('play-state');
    if (!connected) {
      icon.textContent = '—';
      icon.setAttribute('aria-label', 'Sin conexión');
      return;
    }
    const playing = clock?.playing;
    icon.textContent = playing ? 'Ⅱ' : state.currentSong ? '▶' : '■';
    icon.setAttribute('aria-label', playing ? 'Reproduciendo' : state.currentSong ? 'Sin reproducción' : 'Sin canción');
  }

  function send(command) {
    if (!connected || !state.acceptingCommands || socket?.readyState !== WebSocket.OPEN) return;
    if (socket.bufferedAmount > 1024) return;
    socket.send(JSON.stringify({ ...command, revision: state.revision }));
  }

  const MIN_DB = -40;
  const MAX_DB = 10;
  const MUTE_TRAVEL = 0.04;

  function gainToDb(gain) {
    if (!Number.isFinite(gain) || gain <= 0) return -Infinity;
    return Math.round(200 * Math.log10(gain)) / 10;
  }

  function dbToGain(db) {
    if (!Number.isFinite(db)) return 0;
    const clamped = Math.max(MIN_DB, Math.min(MAX_DB, db));
    return Number((10 ** (clamped / 20)).toFixed(4));
  }

  function posFromDb(db) {
    if (!Number.isFinite(db)) return 0;
    const normalized = Math.max(0, Math.min(1, (db - MIN_DB) / (MAX_DB - MIN_DB)));
    return MUTE_TRAVEL + normalized * (1 - MUTE_TRAVEL);
  }

  function dbFromPos(pos) {
    if (pos < MUTE_TRAVEL) return -Infinity;
    return MIN_DB + (pos - MUTE_TRAVEL) / (1 - MUTE_TRAVEL) * (MAX_DB - MIN_DB);
  }

  function gainToPos(gain) {
    return Number(posFromDb(gainToDb(gain)).toFixed(3));
  }

  function posToGain(pos) {
    const db = dbFromPos(Math.max(0, Math.min(1, pos)));
    return !Number.isFinite(db) ? 0 : dbToGain(Math.round(db * 10) / 10);
  }

  function gainText(gain) {
    const db = gainToDb(gain);
    if (!Number.isFinite(db)) return ['−∞ dB', 'Silencio'];
    const decibels = (db > 0 ? '+' : '') + db.toFixed(1) + ' dB';
    return [decibels, decibels];
  }

  function newRange(index, kind, min, step, format, commit, toSlider = (v) => v, fromSlider = (v) => v) {
    const slider = document.createElement('input');
    slider.id = 'track-' + kind + '-' + index;
    slider.className = 'track-' + kind;
    slider.type = 'range';
    slider.min = String(min);
    slider.max = '1';
    slider.step = String(step);
    const value = document.createElement('output');
    value.setAttribute('for', slider.id);
    value.setAttribute('aria-live', 'off');
    const updateText = (next) => {
      const [visible, accessible] = format(next);
      value.textContent = visible;
      slider.setAttribute('aria-valuetext', accessible);
    };
    const control = {
      slider, value, dragging: false,
      update(next, label, disabled) {
        if (!control.dragging || disabled) {
          slider.value = String(toSlider(next));
          updateText(next);
        }
        slider.setAttribute('aria-label', label);
        slider.disabled = disabled;
      },
    };
    slider.addEventListener('pointerdown', () => { control.dragging = true; });
    for (const event of ['pointerup', 'pointercancel', 'blur']) {
      slider.addEventListener(event, () => { control.dragging = false; });
    }
    slider.addEventListener('input', () => updateText(fromSlider(Number(slider.value))));
    slider.addEventListener('change', () => commit(fromSlider(Number(slider.value))));
    return control;
  }

  function newGainFader(gain) {
    const { slider } = gain;
    const fader = document.createElement('div');
    fader.className = 'track-fader';
    const lane = document.createElement('div');
    lane.className = 'track-fader-lane';
    const thumb = document.createElement('span');
    thumb.className = 'track-fader-thumb';
    lane.setAttribute('aria-hidden', 'true');
    lane.append(thumb);
    fader.append(slider, lane);
    let drag = null;
    const sync = () => {
      if (slider.disabled && drag) {
        drag = null;
        gain.dragging = false;
      }
      lane.style.setProperty('--position', (Number(slider.value) * 100).toFixed(1) + '%');
    };
    slider.addEventListener('input', sync);
    thumb.addEventListener('pointerdown', (event) => {
      if (slider.disabled || event.button !== 0 || drag) return;
      const width = lane.getBoundingClientRect().width;
      if (!width) return;
      if (event.pointerType === 'mouse') slider.focus({ preventScroll: true });
      thumb.setPointerCapture(event.pointerId);
      drag = { id: event.pointerId, x: event.clientX, width, value: Number(slider.value), moved: false };
      gain.dragging = true;
    });
    thumb.addEventListener('pointermove', (event) => {
      if (drag?.id !== event.pointerId || slider.disabled) return;
      const distance = event.clientX - drag.x;
      if (!drag.moved && Math.abs(distance) < 5) return;
      drag.moved = true;
      const next = Math.max(0, Math.min(1, drag.value + distance / drag.width)).toFixed(3);
      if (Number(slider.value) === Number(next)) return;
      slider.value = next;
      slider.dispatchEvent(new Event('input'));
    });
    function end(event) {
      if (drag?.id !== event.pointerId) return;
      const changed = drag.moved && Number(slider.value) !== drag.value;
      gain.dragging = false;
      drag = null;
      if (event.type === 'pointerup' && changed && !slider.disabled) slider.dispatchEvent(new Event('change'));
      else renderTracks(false);
    }
    for (const event of ['pointerup', 'pointercancel', 'lostpointercapture']) thumb.addEventListener(event, end);
    return { fader, sync };
  }

  function panText(pan) {
    const amount = Math.round(Math.abs(pan) * 100) + '%';
    if (pan < 0) return ['L ' + amount, 'Izquierda ' + amount];
    if (pan > 0) return ['R ' + amount, 'Derecha ' + amount];
    return ['C', 'Centrado'];
  }

  function newMasterCard(key, label, sub, color, commandType) {
    const card = document.createElement('div');
    card.className = 'master-card';
    card.style.setProperty('--track-color', color);
    const head = document.createElement('div');
    head.className = 'master-head';
    const titleWrap = document.createElement('div');
    const name = document.createElement('span');
    name.className = 'master-name';
    name.textContent = label + ' ';
    const desc = document.createElement('span');
    desc.className = 'master-sub';
    desc.textContent = sub;
    titleWrap.append(name, desc);
    const gain = newRange(key, 'gain', 0, 0.001, gainText,
      (value) => send({ type: commandType, gain: value }), gainToPos, posToGain);
    gain.value.className = 'track-level';
    const fader = newGainFader(gain);
    head.append(titleWrap, gain.value);
    card.append(head, fader.fader);
    return { card, gain, fader, label };
  }

  function renderMasters() {
    if (!canMix) return;
    if (!masters) {
      masters = {
        main: newMasterCard('master', 'Main', 'Sala', '#8dd6cd', 'setMasterGain'),
        monitor: newMasterCard('monitor', 'Monitor', 'Aur. / Int.', '#a78bfa', 'setMonitorGain'),
      };
      masterList.replaceChildren(masters.main.card, masters.monitor.card);
    }
    const disabled = !connected || !state.acceptingCommands;
    const masterGain = Number.isFinite(state.masterGain) ? state.masterGain : 1;
    const monitorGain = Number.isFinite(state.monitorGain) ? state.monitorGain : 1;
    masters.main.gain.update(masterGain, 'Volumen maestro Main', disabled);
    masters.main.fader.sync();
    masters.monitor.gain.update(monitorGain, 'Volumen general de Monitor', disabled);
    masters.monitor.fader.sync();
  }

  function newTrack(index) {
    const row = document.createElement('div');
    row.className = 'track';
    const name = document.createElement('div');
    name.className = 'track-name';
    const gain = newRange(index, 'gain', 0, 0.001, gainText,
      (gain) => send({ type: 'setTrackGain', trackIndex: index, gain }), gainToPos, posToGain);
    const gainFader = newGainFader(gain);
    const pan = newRange(index, 'pan', -1, 0.01, panText,
      (pan) => send({ type: 'setTrackPan', trackIndex: index, pan }));
    const panToggle = document.createElement('button');
    panToggle.type = 'button';
    panToggle.className = 'track-pan-toggle';
    panToggle.append('Pan ', pan.value);
    panToggle.setAttribute('aria-controls', pan.slider.id);
    panToggle.setAttribute('aria-expanded', 'false');
    pan.slider.hidden = true;
    panToggle.addEventListener('click', () => {
      pan.slider.hidden = !pan.slider.hidden;
      panToggle.setAttribute('aria-expanded', String(!pan.slider.hidden));
    });
    const meter = document.createElement('meter');
    meter.className = 'track-meter';
    meter.max = 100;
    const buttons = document.createElement('div');
    buttons.className = 'track-buttons';
    const aur = document.createElement('button');
    const internal = document.createElement('button');
    const mute = document.createElement('button');
    const solo = document.createElement('button');
    aur.type = internal.type = mute.type = solo.type = 'button';
    aur.className = 'track-aur';
    internal.className = 'track-int';
    mute.className = 'track-mute';
    solo.className = 'track-solo';
    aur.textContent = 'Aur.';
    internal.textContent = 'Int.';
    mute.textContent = 'M';
    solo.textContent = 'S';
    aur.addEventListener('click', () => send({ type: 'setTrackMonitor', trackIndex: index, monitor: !state.tracks[index].monitor }));
    internal.addEventListener('click', () => send({ type: 'setTrackMonitorOnly', trackIndex: index, monitorOnly: !state.tracks[index].monitorOnly }));
    mute.addEventListener('click', () => send({ type: 'setTrackMute', trackIndex: index, muted: !state.tracks[index].muted }));
    solo.addEventListener('click', () => send({ type: 'setTrackSolo', trackIndex: index, soloed: !state.tracks[index].soloed }));
    buttons.append(aur, internal, mute, solo);
    gain.value.className = 'track-level';
    const controlsRow = document.createElement('div');
    controlsRow.className = 'track-controls-row';
    controlsRow.append(panToggle, buttons);
    const heading = document.createElement('div');
    heading.className = 'track-heading';
    heading.append(name, gain.value, controlsRow);
    row.append(heading, gainFader.fader, meter, pan.slider);
    trackList.append(row);
    return { row, name, gain, gainFader, pan, panToggle, meter, aur, internal, mute, solo };
  }

  function renderTracks(rebuild) {
    if (!canMix) return;
    renderMasters();
    const tracks = state.tracks ?? [];
    if (rebuild || controls.length !== tracks.length) {
      trackList.replaceChildren();
      controls = tracks.map((_, index) => newTrack(index));
    }
    tracks.forEach((track, index) => {
      const { row, name, gain, gainFader, pan, panToggle, meter, aur, internal, mute, solo } = controls[index];
      name.textContent = track.name;
      row.style.setProperty('--track-color', /^#(?:[\da-f]{3}|[\da-f]{6})$/i.test(track.color) ? track.color : '');
      const disabled = !connected || !state.acceptingCommands;
      const canMonitor = track.canMonitor !== false;
      gain.update(track.gain, 'Volumen de ' + track.name, disabled);
      gainFader.sync();
      pan.update(track.pan ?? 0, 'Paneo de ' + track.name, disabled);
      panToggle.setAttribute('aria-label', 'Paneo de ' + track.name + ', ' + panText(track.pan ?? 0)[1]);
      meter.setAttribute('aria-label', 'Nivel de señal de ' + track.name);
      aur.hidden = !canMonitor;
      internal.hidden = !canMonitor;
      aur.setAttribute('aria-label', 'Enviar ' + track.name + ' también a auriculares');
      aur.setAttribute('aria-pressed', String(Boolean(track.monitor)));
      internal.setAttribute('aria-label', 'Enviar ' + track.name + ' solo a auriculares');
      internal.setAttribute('aria-pressed', String(Boolean(track.monitorOnly)));
      mute.setAttribute('aria-label', 'Mute de ' + track.name);
      mute.setAttribute('aria-pressed', String(track.muted));
      solo.setAttribute('aria-label', 'Solo de ' + track.name);
      solo.setAttribute('aria-pressed', String(Boolean(track.soloed)));
      aur.disabled = internal.disabled = mute.disabled = solo.disabled = panToggle.disabled = disabled;
    });
    if (!state.acceptingCommands) notice.textContent = 'Espera a que el portátil cargue una canción.';
  }

  function renderMeters() {
    controls.forEach(({ meter }, index) => {
      meter.value = connected ? state.levels?.[index] ?? 0 : 0;
    });
  }

  function apply(message) {
    if (message.type === 'rejected') {
      notice.textContent = 'El portátil no aceptó el ajuste. Inténtalo de nuevo.';
      return;
    }
    if (message.type !== 'snapshot' && message.type !== 'delta') return;
    const changes = message.state;
    state = message.type === 'snapshot' ? changes : { ...state, ...changes };
    if ('clock' in changes) {
      const anchor = state.clock;
      // Both timestamps come from the laptop. Interpolation uses the phone's monotonic clock.
      const transit = Math.max(0, message.sentAtMs - anchor.sampledAtMs) / 1000;
      clock = { ...anchor, receivedAt: performance.now(), positionSec: anchor.positionSec + transit * anchor.rate };
      if (!canMix) {
        totalDuration.textContent = 'Duración total ' + (clock.durationSec > 0 ? mmss(clock.durationSec) : '--:--');
      }
      renderClock();
    }
    if ('sections' in changes) {
      buildMap();
      renderMap(position());
    }
    if ('currentSong' in changes || 'nextSong' in changes || 'setlist' in changes) {
      const song = state.currentSong;
      byId('song').textContent = song ? song.title : 'Sin canción cargada';
      byId('details').textContent = song
        ? song.key + ' · ' + song.bpm + ' BPM' + (canMix ? ' · ' + song.beatsPerBar + '/' + song.beatUnit : '') : '';
      byId('next-song').textContent = songLabel(state.nextSong);
      const currentIndex = state.setlist.findIndex((entry) => entry.id === song?.id);
      byId('songs').replaceChildren(...state.setlist.map((entry, index) => {
        const item = document.createElement('li');
        const songInfo = document.createElement('div');
        const title = document.createElement('span');
        const key = document.createElement('span');
        title.textContent = entry.title;
        key.textContent = entry.key;
        key.className = 'song-key';
        const meta = document.createElement('div');
        meta.className = 'song-meta';
        meta.append(key);
        const cue = index === currentIndex ? 'Actual'
          : index === currentIndex + 1 && entry.id === state.nextSong?.id ? 'Sigue' : '';
        if (cue) {
          const status = document.createElement('span');
          status.className = 'song-status';
          status.textContent = cue;
          meta.append(status);
        }
        songInfo.append(title, meta);
        item.append(songInfo);
        if (index === currentIndex) item.setAttribute('aria-current', 'true');
        return item;
      }));
    }
    if ('currentSection' in changes || 'vamping' in changes) {
      byId('section').textContent = state.currentSection ? state.currentSection.name + (state.vamping ? ' · En bucle' : '') : '—';
    }
    if ('nextSection' in changes) byId('next-section').textContent = state.nextSection?.name || '—';
    if ('queuedJump' in changes) {
      const jump = state.queuedJump;
      byId('jump').parentElement.hidden = !jump;
      byId('jump').textContent = jump ? jump.section.name + (canMix && jump.targetBar ? ' · Compás ' + jump.targetBar : '') : '—';
    }
    if ('tracks' in changes || 'masterGain' in changes || 'monitorGain' in changes || 'acceptingCommands' in changes || 'revision' in changes) {
      notice.textContent = '';
      renderTracks('revision' in changes);
    }
    if ('levels' in changes || 'tracks' in changes || 'revision' in changes) renderMeters();
    byId('performance').hidden = false;
    byId('monitor').hidden = canMix;
    byId('mix').hidden = !canMix;
    byId('queue').hidden = false;
    byId('map-wrap').hidden = !(state.sections ?? []).length;
    if ('clock' in changes || 'currentSong' in changes) renderPlayState();
  }

  async function tryPair(pinOverride) {
    const pin = canMix ? (pinOverride ?? savedPin) : '';
    if (canMix && !pin) return 'no-pin';
    const response = await fetch(sessionUrl, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(canMix ? { pin } : {}),
      cache: 'no-store',
    });
    if (response.ok) {
      if (canMix) {
        savedPin = pin;
        saveStoredPin(pin);
      }
      return 'paired';
    }
    if (response.status === 503) return 'full';
    if (response.status === 429) return 'blocked';
    if (response.status === 401 || response.status === 403) {
      if (canMix) {
        savedPin = '';
        saveStoredPin('');
      }
      return 'rejected';
    }
    throw new Error('pair unavailable');
  }

  async function connect() {
    const seq = ++connectSeq;
    try {
      const session = await fetch(sessionUrl, { cache: 'no-store', credentials: 'same-origin' });
      if (seq !== connectSeq) return; // otra conexión más reciente tomó el relevo
      if (session.status === 401 || session.status === 403) {
        const repair = await tryPair();
        if (seq !== connectSeq) return;
        const recovery = sessionRecovery({ repair });
        if (recovery.action === 'pin' && canMix) {
          showPinGate(repair === 'no-pin' ? '' : recovery.message);
          return;
        }
        if (recovery.action !== 'continue') {
          stopped = true;
          setStatus(recovery.message, true);
          return;
        }
      } else if (!session.ok) {
        throw new Error('session unavailable');
      }
      hidePinGate();
      const ws = new WebSocket('ws://' + location.host + '/ws/' + role);
      socket = ws;
      ws.onopen = () => {
        if (seq !== connectSeq || ws !== socket) return;
        connected = true;
        openedAt = Date.now();
        lastMessageAt = openedAt;
        renderLink();
        retryMs = 500;
        setStatus('', false);
      };
      ws.onmessage = (event) => {
        if (seq !== connectSeq || ws !== socket) return;
        lastMessageAt = Date.now();
        apply(JSON.parse(event.data));
      };
      ws.onclose = async (event) => {
        if (seq !== connectSeq || ws !== socket) return;
        if (clock) clock = { ...clock, positionSec: position(), playing: false };
        connected = false;
        renderLink();
        renderPlayState();
        renderTracks(false);
        renderMeters();
        let sessionStatus = null;
        if (event.code === 4403) {
          try {
            sessionStatus = (await fetch(sessionUrl, { cache: 'no-store', credentials: 'same-origin' })).status;
          } catch {
            // catch-ok: sin respuesta del portátil no se sabe si la sesión sigue; closeAction reintenta
          }
          if (seq !== connectSeq || ws !== socket) return;
        }
        const next = closeAction({ code: event.code, sessionStatus, livedMs: Date.now() - openedAt });
        if (next.action === 'ended') {
          if (canMix) {
            // Si OmniTracks se reinició con el mismo PIN, reconecta solo; si cambió el PIN o hubo expulsión, pide PIN.
            try {
              const repair = await tryPair();
              if (seq !== connectSeq || ws !== socket) return;
              if (repair === 'paired') {
                retry('Reconectando…');
                return;
              }
              const recovery = sessionRecovery({ repair });
              if (recovery.action === 'pin') {
                showPinGate(recovery.message);
                return;
              }
              stopped = true;
              setStatus(recovery.message, true);
              return;
            } catch {
              // catch-ok: servidor momentáneamente caído; retry() espera a que OmniTracks vuelva
              if (seq !== connectSeq || ws !== socket) return;
              retry('Esperando a OmniTracks…');
              return;
            }
          }
          // En Músicos (sin PIN), una expulsión deliberada detiene el bucle y ofrece «Reconectar».
          stopped = true;
          setStatus(next.message, true);
          return;
        }
        if (next.action === 'retry') retry(next.message);
        else {
          stopped = true;
          setStatus(next.message, true);
        }
      };
    } catch {
      if (seq !== connectSeq) return;
      // catch-ok: retry() muestra «Esperando a OmniTracks…» y vuelve a intentarlo
      retry('Esperando a OmniTracks…');
    }
  }

  function retry(message = 'Sin conexión. Intentando reconectar…') {
    setStatus(message, true);
    clearTimeout(retryTimer);
    retryTimer = setTimeout(connect, retryMs);
    retryMs = Math.min(5000, retryMs * 2);
  }

  // Reconecta ya: descarta el socket viejo (sin que su cierre programe otro reintento) y abre uno nuevo.
  function reconnectNow() {
    stopped = false;
    clearTimeout(retryTimer);
    const old = socket;
    if (old) {
      old.onopen = old.onmessage = old.onclose = null;
      try {
        old.close();
      } catch {
        // catch-ok: el socket viejo ya estaba cerrado o muerto; se abre uno nuevo igualmente
      }
    }
    if (clock) clock = { ...clock, positionSec: position(), playing: false };
    connected = false;
    renderLink();
    renderPlayState();
    renderTracks(false);
    renderMeters();
    retryMs = 500;
    setStatus('Reconectando…', false);
    void connect();
  }

  reconnectBtn.addEventListener('click', () => reconnectNow());

  pinForm.addEventListener('submit', async (event) => {
    event.preventDefault();
    const entered = pinInput.value.trim();
    if (!/^\d{4,8}$/.test(entered)) {
      pinError.textContent = 'Escribe el PIN numérico (4 a 8 dígitos).';
      return;
    }
    pinSubmit.disabled = true;
    pinError.textContent = '';
    try {
      const result = await tryPair(entered);
      if (result === 'paired') {
        stopped = false;
        hidePinGate();
        setStatus('Conectando…', false);
        await connect();
      } else if (result === 'blocked') {
        pinError.textContent = 'Demasiados intentos. Espera 1 minuto y vuelve a probar.';
      } else if (result === 'full') {
        pinError.textContent = 'No hay cupos libres en el portátil en este momento.';
      } else {
        pinError.textContent = 'PIN incorrecto. Revisa el número en OmniTracks.';
        pinInput.select();
      }
    } catch {
      // catch-ok: el portátil no respondió al validar el PIN
      pinError.textContent = 'No se pudo conectar con OmniTracks. Comprueba que esté abierto en la misma Wi-Fi.';
    } finally {
      pinSubmit.disabled = false;
    }
  });

  function onResume(event) {
    const action = resumeAction({
      event,
      socketState: socket ? socket.readyState : -1,
      silentMs: Date.now() - lastMessageAt,
      stopped,
    });
    if (action === 'reconnect') reconnectNow();
  }
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') onResume('visible');
  });
  window.addEventListener('pageshow', (e) => {
    if (e.persisted) onResume('pageshow');
  });
  window.addEventListener('online', () => onResume('online'));

  async function start() {
    setStatus('Conectando…', false);
    setInterval(renderClock, 200);
    await connect();
  }

  void start();
})();
