use std::sync::atomic::Ordering;
use std::time::Instant;

use crate::audio::output::AudioEngineState;

use super::fade::FADE_MS;

/// Tope de la espera al fundido de salida: si el callback no llega a consumirlo (salida parada, dispositivo
/// bloqueado) se sigue igualmente en lugar de colgar la orden.
const FADE_OUT_WAIT_MAX_MS: u64 = 100;
use super::bus::TrackBus;
use super::types::{LevelPair, MetersSnapshotDto, PlaybackStateSnapshot, TrackControlSnapshot, TrackLevel};
use super::PlaybackEngine;

impl PlaybackEngine {
    /// Libera el stream de salida actual (p. ej. antes de abrir un tono de prueba exclusivo en ASIO).
    pub async fn release_stream(&self) {
        let mut stream_guard = self.stream.lock().await;
        *stream_guard = None;
        self.stream_rate.store(0, Ordering::SeqCst);
        *self.open_device.lock().unwrap() = None;
    }

    pub async fn reopen_stream(&self, engine_state: &AudioEngineState) -> Result<(), String> {
        self.release_stream().await;
        // La marca de desconexión se baja solo cuando la salida se abre (dentro de `ensure_stream`): si el dispositivo
        // sigue ausente y esto falla, el aviso debe seguir puesto (plan 5.3).
        self.ensure_stream(engine_state).await?;
        tracing::info!("[NativeEngine] Audio stream reopened successfully");
        Ok(())
    }

    /// Antes de guardar unos ajustes nuevos: `Ok(true)` si cambian el controlador o dispositivo respecto al abierto
    /// (hay que reabrir la salida), `Ok(false)` si no, y error si el cambio llega con el motor sonando (no se cambia
    /// de salida a mitad de la canción: el click y la guía saltarían a otra salida; se rechaza sin guardar nada).
    pub fn check_device_change(&self, requested_host: &str, requested_name: Option<&str>) -> Result<bool, String> {
        let pending = crate::audio::output::device_change_needs_reopen(
            self.open_device.lock().unwrap().as_ref(),
            requested_host,
            requested_name,
        );
        if pending && self.is_playing.load(Ordering::SeqCst) {
            return Err("Detén la reproducción para cambiar de dispositivo de audio.".to_string());
        }
        Ok(pending)
    }

    /// Reposiciona el metrónomo en `song_frame` y descarta los clics en curso.
    pub(super) fn reposition_metronome(&self, song_frame: u64) {
        let sr = self.sample_rate.load(Ordering::SeqCst).max(1);
        self.metronome.lock().unwrap().seek_to_frame(song_frame, sr);
    }

    pub async fn play(&self, state: &AudioEngineState) -> Result<(), String> {
        {
            let loaded = self.loaded_project_id.lock().await;
            if loaded.is_none() {
                return Err("No hay proyecto cargado en el motor nativo".to_string());
            }
        }

        if self.is_playing.load(Ordering::SeqCst) {
            return Ok(());
        }

        let tot = self.total_frames.load(Ordering::SeqCst);
        if tot > 0 && self.current_frame.load(Ordering::SeqCst) >= tot {
            self.seek(0.0).await;
        }

        self.begin_playback(|| self.ensure_stream(state)).await
    }

    /// Marca el motor como reproduciendo y abre la salida de audio con `open_output`. Si abrirla falla,
    /// deshace el estado: de lo contrario el motor quedaría «reproduciendo» sin salida y los siguientes
    /// Play devolverían Ok sin reintentar abrir el dispositivo.
    pub(super) async fn begin_playback<F, Fut>(&self, open_output: F) -> Result<(), String>
    where
        F: FnOnce() -> Fut,
        Fut: std::future::Future<Output = Result<(), String>>,
    {
        // Start 8 ms fade-in
        self.fade.lock().unwrap().start_fade_in();
        self.is_playing.store(true, Ordering::SeqCst);
        // Si sigue en buffering (canción recién cargada o seek sin salida abierta), la espera cuenta desde ahora y no
        // desde la carga: la interfaz avisa de un atasco cuando pasa de unos segundos.
        if self.is_buffering.load(Ordering::SeqCst) {
            *self.buffering_start_time.lock().unwrap() = Some(Instant::now());
        }

        // Ensure CPAL output stream is active
        if let Err(error) = open_output().await {
            self.is_playing.store(false, Ordering::SeqCst);
            return Err(error);
        }
        Ok(())
    }

    /// Pide el fundido de salida y espera a que el CALLBACK confirme que consumió el último fotograma (antes se
    /// dormía un tiempo fijo: con un búfer grande o un callback retrasado, pausar o reposicionar cortaba el audio
    /// en seco). Sin salida abierta o en buffering no hay callback que lo consuma: se duerme el tiempo del fundido.
    /// Con tope (`FADE_OUT_WAIT_MAX_MS`) por si el callback no llega.
    async fn fade_out_and_wait(&self) {
        // Primero se baja la confirmación y después se pide el fundido: el callback solo puede subirla tras verlo.
        self.fade_out_done.store(false, Ordering::SeqCst);
        self.fade.lock().unwrap().start_fade_out();
        let has_callback = self.stream_rate.load(Ordering::SeqCst) != 0
            && !self.device_disconnected.load(Ordering::SeqCst)
            && !self.is_buffering.load(Ordering::SeqCst);
        if !has_callback {
            tokio::time::sleep(std::time::Duration::from_millis((FADE_MS * 1.5) as u64)).await;
            return;
        }
        let deadline = Instant::now() + std::time::Duration::from_millis(FADE_OUT_WAIT_MAX_MS);
        while !self.fade_out_done.load(Ordering::SeqCst) {
            if Instant::now() >= deadline {
                tracing::warn!("[NativeEngine] El callback no confirmó el fundido de salida en {FADE_OUT_WAIT_MAX_MS} ms; se continúa");
                return;
            }
            tokio::time::sleep(std::time::Duration::from_millis(1)).await;
        }
    }

    pub async fn pause(&self) {
        if !self.is_playing.load(Ordering::SeqCst) {
            return;
        }

        // Fundido de salida de 8 ms antes de pausar, para evitar el clic.
        self.fade_out_and_wait().await;

        self.is_playing.store(false, Ordering::SeqCst);
    }

    pub async fn stop(&self) {
        let _op = self.seek_lock.lock().await;
        self.stop_locked().await;
    }

    async fn stop_locked(&self) {
        if self.is_playing.load(Ordering::SeqCst) {
            self.fade_out_and_wait().await;
            self.is_playing.store(false, Ordering::SeqCst);
        } else if self.pad.is_tail_active() {
            // Segundo Stop mientras el pad decrece suavemente: freno de emergencia (corte limpio en 8 ms).
            self.pad.request_fast_cut();
        }

        // Parar vuelve al inicio: el bucle del vamp (de otra sección) ya no tiene sentido y, con él activo, tras
        // Stop y Play el reloj daría la vuelta al llegar al final de aquella sección (plan 6.6).
        if self.is_vamping.load(Ordering::SeqCst) {
            self.set_vamp_state(Some(false)).await;
        }

        self.is_buffering.store(false, Ordering::SeqCst);
        *self.buffering_start_time.lock().unwrap() = None;
        self.current_frame.store(0, Ordering::SeqCst);
        // El metrónomo vuelve al inicio junto con el transporte; si no, no sonaría ningún clic hasta
        // alcanzar de nuevo la posición anterior.
        self.reposition_metronome(0);
        self.clock_jumps.cancel_jump();
        *self.queued_jump.lock().unwrap() = None;
        let generation = self.seek_generation.fetch_add(1, Ordering::SeqCst) + 1;
        self.rewind_tracks(0, generation).await;
    }

    pub async fn seek(&self, target_sec: f64) {
        let _op = self.seek_lock.lock().await;
        self.seek_locked(target_sec).await;
    }

    /// Reposiciona en el punto actual (cambio de tono, cambio de bus transponible…). La posición se lee DENTRO de la
    /// operación serializada: si otro seek terminó antes, se queda donde él dejó el reloj y no vuelve a la anterior.
    pub(super) async fn seek_in_place(&self) {
        let _op = self.seek_lock.lock().await;
        let sr = self.sample_rate.load(Ordering::SeqCst).max(1);
        let position_sec = self.current_frame.load(Ordering::SeqCst) as f64 / sr as f64;
        self.seek_locked(position_sec).await;
    }

    async fn seek_locked(&self, target_sec: f64) {
        let sr = self.sample_rate.load(Ordering::SeqCst);
        let target_frame = (target_sec * sr as f64).round().max(0.0) as i64;

        let was_playing = self.is_playing.load(Ordering::SeqCst);
        if was_playing {
            self.fade_out_and_wait().await;
        }

        // Si el destino cae fuera del bucle de vamp, el bucle ya no tiene sentido: dejarlo activo devolvería
        // el reloj al inicio de la sección anterior en cuanto pasara su final.
        if self.is_vamping.load(Ordering::SeqCst) {
            let outside = match self.clock_jumps.loop_range() {
                Some((start, end)) => (target_frame as u64) < start || (target_frame as u64) >= end,
                None => true,
            };
            if outside {
                self.set_vamp_state(Some(false)).await;
            }
        }

        // Enter buffering/preparation state. La generación sube antes de activar buffering: el callback
        // no debe ver buffering activo con la generación anterior, o daría por bueno el audio viejo.
        let generation = self.seek_generation.fetch_add(1, Ordering::SeqCst) + 1;
        self.is_buffering.store(true, Ordering::SeqCst);
        *self.buffering_start_time.lock().unwrap() = Some(Instant::now());

        self.current_frame.store(target_frame as u64, Ordering::SeqCst);
        self.reposition_metronome(target_frame as u64);
        self.clock_jumps.cancel_jump();
        *self.queued_jump.lock().unwrap() = None;

        self.rewind_tracks(target_frame, generation).await;

        tracing::info!("[NativeEngine] seek to target_sec={:.2} (frame {})", target_sec, target_frame);
    }

    /// Reposiciona todas las pistas en `target_frame` de forma coordinada con sus feeders:
    ///
    /// 1. Pide a cada feeder que se reposicione (`seek_request`).
    /// 2. Espera a que lo confirme (`seek_ack >= generation`). Desde ese momento el feeder ya no
    ///    empuja audio de la posición anterior y se queda quieto hasta el paso 4.
    /// 3. Vacía el anillo: ahora solo puede contener audio viejo.
    /// 4. Marca `flush_done = generation`. El feeder empieza a producir desde el destino y el callback
    ///    ya puede salir de buffering con ese audio.
    ///
    /// Sin esta espera, vaciar el anillo y reposicionar el feeder son dos acciones independientes y
    /// pueden intercalarse con un empuje del feeder o con el callback (audio viejo tras el seek).
    async fn rewind_tracks(&self, target_frame: i64, generation: u64) {
        let tracks = self.tracks.lock().await;
        for trk in tracks.iter() {
            trk.eof.store(false, Ordering::SeqCst);
            *trk.jump_request.lock().unwrap() = None;
            trk.seek_request.store(target_frame, Ordering::SeqCst);
        }

        let deadline = Instant::now() + std::time::Duration::from_secs(5);
        for trk in tracks.iter() {
            while trk.seek_ack.load(Ordering::SeqCst) < generation
                && trk.feeder_alive.load(Ordering::SeqCst)
                && Instant::now() < deadline
            {
                tokio::time::sleep(std::time::Duration::from_millis(1)).await;
            }
            if trk.seek_ack.load(Ordering::SeqCst) < generation {
                // El feeder terminó (no pudo abrir el archivo, falló) o no responde. Sin él no llegará
                // audio de esta pista: se da por terminada para no dejar toda la canción en buffering.
                tracing::warn!(
                    "[NativeEngine] La pista '{}' no confirmó el seek a {} (feeder activo: {}); se da por terminada",
                    trk.track_id,
                    target_frame,
                    trk.feeder_alive.load(Ordering::SeqCst)
                );
                trk.eof.store(true, Ordering::SeqCst);
            }
            if let Ok(mut c) = trk.consumer.lock() {
                while c.pop().is_ok() {}
            }
            // El hueco anterior pertenece a la posición que se abandona.
            trk.skip_frames.store(0, Ordering::SeqCst);
            // Solo hacia delante: una generación vieja nunca puede bajar lo que ya confirmó una más nueva.
            trk.flush_done.fetch_max(generation, Ordering::SeqCst);
        }
    }

    pub fn get_playback_state(&self) -> PlaybackStateSnapshot {
        let sr = self.sample_rate.load(Ordering::SeqCst).max(1);
        let cur = self.current_frame.load(Ordering::SeqCst);
        let tot = self.total_frames.load(Ordering::SeqCst);
        let cur_sec = cur as f64 / sr as f64;

        let sections_guard = self.sections.lock().unwrap();
        let active_section_id = sections_guard
            .iter()
            .find(|s| cur_sec >= s.start_sec && cur_sec < s.end_sec)
            .map(|s| s.id.clone());

        let mut queued_guard = self.queued_jump.lock().unwrap();
        if let Some(q) = queued_guard.as_ref() {
            // El salto ya se aplicó si el reloj lo alcanzó o si dejó de estar pendiente (tras un salto
            // hacia atrás el reloj queda por debajo de `transition_frame`).
            if cur >= q.transition_frame || !self.clock_jumps.jump_pending() {
                *queued_guard = None;
            }
        }
        let queued_section_id = queued_guard.as_ref().map(|q| q.target_section_id.clone());

        // El callback toma este mismo mutex con `try_lock` y, si está ocupado, ese bloque sale sin click. Por eso solo
        // se copian los tres valores y se suelta enseguida; nunca se retiene mientras se arma el resto de la respuesta.
        let (click_enabled, click_gain, click_subdivision) = {
            let met = self.metronome.lock().unwrap();
            (met.config.enabled, met.config.gain, met.config.subdivision)
        };
        let meters = self.take_meters();

        // `tracks` solo lo tocan las órdenes de control y la carga: el callback usa `stream_tracks`, así que esta
        // lectura no puede quitarle el turno al hilo de audio. Si hay una orden en curso se omite este sondeo.
        let track_controls: Vec<TrackControlSnapshot> = match self.tracks.try_lock() {
            Ok(tracks) => tracks
                .iter()
                .map(|trk| TrackControlSnapshot {
                    track_id: trk.track_id.clone(),
                    gain: f32::from_bits(trk.gain.load(Ordering::Relaxed)),
                    pan: trk.pan.load(Ordering::Relaxed),
                    muted: trk.muted.load(Ordering::Relaxed),
                    soloed: trk.soloed.load(Ordering::Relaxed),
                    bus: TrackBus::from_u8(trk.bus.load(Ordering::Relaxed)).name().to_string(),
                    category: crate::audio::instrument_routing::RouteCategory::from_u8(
                        trk.category.load(Ordering::Relaxed),
                    )
                    .id()
                    .to_string(),
                    monitor: trk.monitor.load(Ordering::Relaxed),
                    monitor_only: trk.monitor_only.load(Ordering::Relaxed),
                    split_sequence: trk.split.load(Ordering::Relaxed),
                    cue_gain: f32::from_bits(trk.cue_gain.load(Ordering::Relaxed)),
                    cue_muted: trk.cue_muted.load(Ordering::Relaxed),
                    feeder_alive: trk.feeder_alive.load(Ordering::Relaxed),
                })
                .collect(),
            Err(_) => Vec::new(),
        };

        self.pad_pack.drain_retired();
        let pad_snap = self.pad.snapshot();
        let pad_pack_id = self.pad_pack.active_pack_id();

        PlaybackStateSnapshot {
            is_playing: self.is_playing.load(Ordering::SeqCst),
            is_buffering: self.is_buffering.load(Ordering::SeqCst),
            prefill_duration_ms: self.last_prefill_duration_ms.load(Ordering::Relaxed),
            device_disconnected: self.device_disconnected.load(Ordering::Relaxed),
            position_sec: cur_sec,
            duration_sec: tot as f64 / sr as f64,
            current_frame: cur,
            total_frames: tot,
            underruns: self.stats.underruns.load(Ordering::Relaxed),
            callbacks: self.stats.callbacks.load(Ordering::Relaxed),
            max_callback_duration_us: self.stats.max_callback_duration_us.load(Ordering::Relaxed),
            max_feeder_block_duration_us: self.stats.max_feeder_block_duration_us.load(Ordering::Relaxed),
            min_ring_buffer_level_ms: {
                let m = self.stats.min_ring_buffer_level_ms.load(Ordering::Relaxed);
                if m == u64::MAX {
                    None
                } else {
                    Some(m)
                }
            },
            active_section_id,
            queued_section_id,
            is_vamping: self.is_vamping.load(Ordering::SeqCst),
            pitch_semitones: self.pitch_semitones.load(Ordering::SeqCst),
            click_enabled,
            click_gain,
            click_subdivision,
            quantize_mode: self.quantize_mode.lock().unwrap().clone(),
            master_gain: f32::from_bits(self.master_gain.load(Ordering::Relaxed)),
            auto_level_gain: f32::from_bits(self.auto_level_gain.load(Ordering::Relaxed)),
            live_level_gain: f32::from_bits(self.live_level_gain.load(Ordering::Relaxed)),
            cue_master_gain: f32::from_bits(self.cue_master_gain.load(Ordering::Relaxed)),
            monitor_gain: f32::from_bits(self.monitor_gain.load(Ordering::Relaxed)),
            meters,
            track_controls,
            open_device: self.open_device.lock().unwrap().clone(),
            pad_active: pad_snap.active_mode,
            pad_enabled: pad_snap.enabled,
            pad_note: pad_snap.note,
            pad_gain: pad_snap.gain,
            pad_monitor: pad_snap.monitor,
            pad_harmony: pad_snap.harmony,
            pad_style: pad_snap.style,
            pad_pack_id,
            // Solo cuenta con la reproducción pedida: sin Play no hay salida abierta ni callback que saque al motor de
            // buffering (la canción recién cargada lo está), y eso no es un atasco.
            buffering_ms: if self.is_buffering.load(Ordering::SeqCst) && self.is_playing.load(Ordering::SeqCst) {
                self.buffering_start_time.lock().unwrap().map_or(0, |t| t.elapsed().as_millis() as u64)
            } else {
                0
            },
        }
    }

    /// Lee y pone a cero los picos de pistas y buses (pico desde la lectura anterior).
    /// Nunca bloquea `stream_tracks` (el callback hace `try_lock` sobre él y emitiría silencio):
    /// recorre la lista de control `tracks`. Si está ocupada (carga en curso), devuelve solo los
    /// buses; los picos de pista no se pierden, se leen en la siguiente consulta.
    pub fn take_meters(&self) -> MetersSnapshotDto {
        let mut tracks = match self.tracks.try_lock() {
            Ok(guard) => guard
                .iter()
                .map(|t| {
                    let (l, r) = t.meter.take();
                    TrackLevel { track_id: t.track_id.clone(), l, r }
                })
                .collect(),
            Err(_) => Vec::new(),
        };
        if self.pad.is_active_mode() || self.pad.is_tail_active() {
            let (l, r) = self.pad.meter.take();
            tracks.push(TrackLevel { track_id: "__pad__".to_string(), l, r });
        }
        let out: LevelPair = self.bus_meters.out.take().into();
        let outputs = self.bus_meters.outputs.take();
        let clipped = out.l > 1.0 || out.r > 1.0 || outputs.iter().any(|&v| v > 1.0);
        MetersSnapshotDto {
            tracks,
            main: self.bus_meters.main.take().into(),
            cue: self.bus_meters.cue.take().into(),
            click: self.bus_meters.click.take().into(),
            monitor: self.bus_meters.monitor.take().into(),
            clipped,
            out,
            outputs,
        }
    }
}
