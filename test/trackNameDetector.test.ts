// Pruebas del detector inteligente de instrumentos con nombres reales de multitracks (Inventario MT).
import { detectInstrumentFromFileName } from '../src/utils/trackNameDetector';

function assert(condition: boolean, msg: string) {
  if (!condition) {
    console.error(`FAIL: ${msg}`);
    process.exit(1);
  }
}

const cases: Array<[string, string | null]> = [
  // Click y Guía
  ['1 Click 63 bpm.mp3', 'click'],
  ['Click Track.mp3', 'click'],
  ['Oceans_Click 132_04.mp3', 'click'],
  ['click guia.mp3', 'click'],
  ['metronomo.mp3', 'click'],
  ['1 Guia.mp3', 'guia'],
  ['Guía.flac', 'guia'],
  ['CUES.mp3', 'guia'],
  ['Guide.mp3', 'guia'],
  // Falso positivo conocido: «CUEST» NO es «cues»
  ['15-CUEST-250906_1522-01.flac', null],

  // Bajo, Batería, Percusión
  ['3 Bass.mp3', 'bajo'],
  ['Synth Bass.mp3', 'bajo'],
  ['Angeles Cantando Estan by Ingrid Rosario _Bass Synth .cm-St.mp3', 'bajo'],
  ['Lead Bass Up.flac', 'bajo'],
  ['Oceans Bass2_01.mp3', 'bajo'],
  ['4 Drums.mp3', 'bateria'],
  ['Drums (Live).flac', 'bateria'],
  ['Indomable SNARE_DIABARA.mp3', 'bateria'],
  ['Perc (Live).flac', 'percusion'],
  ['4 Percucion.mp3', 'percusion'],
  ['- Congas.flac', 'percusion'],
  ['Tambourine 1.flac', 'percusion'],
  ['-Pandero-1 (8).flac', 'percusion'],
  ['Indomable DJEMBE.mp3', 'percusion'],
  ['-Woodblock-8 (12).flac', 'percusion'],

  // Teclados: Rhodes, Órgano, Piano, Keys
  ['RHODES.mp3', 'rhodes'],
  ['ELC. PIANO.flac', 'rhodes'],
  ['Piano Electrico.mp3', 'rhodes'],
  ['EP ABRE MIS OJOS RCBV.mp3', 'rhodes'],
  ['Rhodes_Piano.mp3', 'rhodes'],
  ['- Organo.flac', 'organo'],
  ['B3 CLB.mp3', 'organo'],
  ['2 Piano.mp3', 'piano'],
  ['AC. PIANO.flac', 'piano'],
  ['Keys 1.mp3', 'piano'],
  ['KEYS2.mp3', 'piano'],
  ['Teclados 1.mp3', 'piano'],

  // Guitarras: eléctrica, acústica y genérica
  ['EG 1.mp3', 'guitarra-electrica'],
  ['EG2.flac', 'guitarra-electrica'],
  ['1EG.wav', 'guitarra-electrica'],
  ['GE 2.mp3', 'guitarra-electrica'],
  ['ELC. GTR LEAD.flac', 'guitarra-electrica'],
  ['5 Gtr Clean.mp3', 'guitarra-electrica'],
  ['5 Gtr Distor.mp3', 'guitarra-electrica'],
  ['OVERDRIVE GT.mp3', 'guitarra-electrica'],
  ['04-GRT ELE-consolidated.flac', 'guitarra-electrica'],
  ['EBow.mp3', 'guitarra-electrica'],
  ['05 EG Solo.mp3', 'guitarra-electrica'],
  ['AG.mp3', 'guitarra-acustica'],
  ['AG 2.mp3', 'guitarra-acustica'],
  ['AC. GTR.flac', 'guitarra-acustica'],
  ['5 Gtr Acustica.mp3', 'guitarra-acustica'],
  ['AGUITAR.mp3', 'guitarra-acustica'],
  ['En tu habitación Acus.flac', 'guitarra-acustica'],
  ['02-GTR1-consolidated.flac', 'guitarra'],
  ['Oceans GTRS_01.mp3', 'guitarra'],
  ['Guitar solo.wav', 'guitarra'],

  // Pad, Sintetizador, Strings, Metales
  ['Warm Pad.mp3', 'pad'],
  ['Pads y FX.flac', 'pad'],
  ['Synth.wav', 'sintetizador'],
  ['Synth arp.mp3', 'sintetizador'],
  ['6 Bells.mp3', 'sintetizador'],
  ['Synth lead for instrumentals.mp3', 'sintetizador'],
  ['6 Strings.mp3', 'strings'],
  ['Cuerdas.mp3', 'strings'],
  ['Violines.mp3', 'strings'],
  ['Violin Solo.mp3', 'strings'],
  ['Cello.mp3', 'strings'],
  ['Horns.flac', 'metales'],
  ['Trompeta, Saxofon, Trombom, brasses - Secuencia.mp3', 'metales'],
  ['Celebrad a Cristo Multitrack-Frech Horn-8.mp3', 'metales'],
  ['MI DIOS CUAN GRANDE-wind-D major-72bpm-441hz.mp3', 'metales'],

  // Coros y Voz
  ['BGVS.mp3', 'coros'],
  ['Oceans BV_01-03.mp3', 'coros'],
  ['BGVS FX 1.flac', 'coros'],
  ['Choir.flac', 'coros'],
  ['Tenor.flac', 'coros'],
  ['Alto.flac', 'coros'],
  ['Soprano.flac', 'coros'],
  ['Oohs.flac', 'coros'],
  ['Coros.mp3', 'coros'],
  ['En tu habitación LV.flac', 'voz'],
  ['Vox FX.flac', 'voz'],
  ['Voz.mp3', 'voz'],

  // Loop / FX / Otros
  ['Loop.mp3', 'loop'],
  ['Synth Loop.flac', 'loop'],
  ['FX.flac', 'loop'],
  ['effects.mp3', 'loop'],
  ['MI DIOS CUAN GRANDE-other-D major-72bpm-441hz.mp3', 'otros'],
  ['Marimba.flac', 'otros'],

  // «Secuencia» en el título NO debe marcarse como secuencia dividida L/R
  ['Bajo - Secuencia.mp3', 'bajo'],
  ['02-Admirable Danilo Montero Multitrack y Secuencia-piano-D minor-133bpm-440hz-consolidated.flac', 'piano'],
  ['04-Admirable Danilo Montero Multitrack y Secuencia-guitars-D minor-133bpm-440hz-consolidated.flac', 'guitarra'],
  ['Secuencia.wav', 'secuencia'],
  ['Seq.wav', 'secuencia'],

  // Ambiguos → null (elección manual)
  ['Ruido.wav', null],
  ['1 solo.flac', null],
];

for (const [fileName, expected] of cases) {
  const got = detectInstrumentFromFileName(fileName);
  assert(got === expected, `«${fileName}»: esperado ${String(expected)}, dio ${String(got)}`);
}

console.log(`trackNameDetector: OK (${cases.length} casos)`);
