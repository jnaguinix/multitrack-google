/**
 * Detección inteligente de instrumento a partir del nombre del archivo de una pista.
 *
 * Afinada contra un inventario real de 340 canciones multitrack (3 944 archivos de audio).
 * Solo **sugiere** el instrumento en el asistente de importación (etiqueta «· sugerido»):
 * la prioridad siempre es 1) pista previa al reimportar, 2) memoria exacta del usuario,
 * 3) detección automática, 4) elección manual.
 */
import { canonicalInstrumentId, getInstrument } from './instrumentCatalog';

const AUDIO_EXT_RE = /\.(wav|mp3|flac|m4a|aiff?|ogg|wma|aac|opus)$/i;

/**
 * Normaliza el nombre de archivo: quita extensión y acentos, pasa a minúsculas y
 * separa por espacios cualquier separador común (`_`, `-`, `.`, paréntesis, etc.).
 * También separa números pegados a palabras típicas (`KEYS1` → `keys 1`, `EG2` → `eg 2`, `1EG` → `1 eg`).
 */
export function normalizeTrackFileName(fileName: string): string {
  const withoutExt = (fileName || '').replace(AUDIO_EXT_RE, '');
  return withoutExt
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[_\-.()\[\]{},/\\:+&]+/g, ' ')
    .replace(/\b(\d+)(eg|ag|ge|ga|keys?|gtrs?|vox)\b/g, '$1 $2')
    .replace(/\b(eg|ag|ge|ga|keys?|key|bass|drums?|gtrs?|pads?|strings?|brass|vox)(\d+)\b/g, '$1 $2')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Si el archivo proviene de un separador de stems (ej. `Canción-piano-D minor-133bpm-440hz.flac`),
 * devuelve primero la etiqueta del stem para evitar falsos positivos con el título de la canción
 * (p. ej. títulos que contienen la palabra «Secuencia» o «Grande»).
 */
const STEM_TAG_RE =
  /-(other|piano|keys|bass|drums?|guitars?|gtrs?|strings?|vocals?|vox|lead|electric|acoustic|rhythm|wind|synth|pad)-(?:[a-g][#b]?\s*(?:maj|major|min|minor)|[0-9]+\s*bpm|[0-9]+hz)/i;

function extractStemTag(fileName: string): string | null {
  const withoutExt = (fileName || '').replace(AUDIO_EXT_RE, '');
  const m = STEM_TAG_RE.exec(withoutExt);
  return m ? m[1].toLowerCase() : null;
}

const DETECTION_RULES: ReadonlyArray<{ id: string; test: RegExp }> = [
  // 1) Click y Guía primero: nunca deben confundirse con música.
  {
    id: 'click',
    test: /\b(click|clic|clik|clicks|metronomo|metronome|metro|trackclick|clicktrack)\b/,
  },
  {
    // Nota: `\b` evita falsos positivos como «15-CUEST-...».
    id: 'guia',
    test: /\b(guia|guias|guide|guides|cue|cues)\b/,
  },

  // 2) Sección rítmica (Synth Bass / Lead Bass → Bajo para ruteo de graves seguro).
  {
    id: 'bajo',
    test: /\b(synth bass|bass synth|sub bass|subbass|lead bass|bass|bajo|bajos|bs)\b/,
  },
  {
    id: 'bateria',
    test: /\b(drums?|drumm|bateria|baterias|kick|bombo|snare|caja|tarola|toms?|hihat|hi hat|hh|overheads?|cymbals?|platillos|kit)\b/,
  },
  {
    id: 'percusion',
    test: /\b(perc|percusion|percucion|percusiones|percussion|shakers?|congas?|bongos?|tambourines?|tamb|panderos?|palmas|claps?|timbales?|timbal|cajon|maracas?|cowbell|cencerro|guira|guiro|djembe|woodblock)\b/,
  },

  // 3) Teclados: Rhodes / Piano eléctrico antes que Piano acústico; Piano acústico antes que Guitarra acústica.
  {
    id: 'rhodes',
    test: /\b(rhodes|elc piano|elec piano|electric piano|piano electrico|pianoelectrico|pianoelectric|e piano|epiano|ep|wurlitzer|wurli|clavinet|clav)\b/,
  },
  {
    id: 'organo',
    test: /\b(organ|organo|hammond|b3)\b/,
  },
  {
    id: 'piano',
    test: /\b(ac piano|acoustic piano|grand piano|upright piano|piano|pianos)\b/,
  },

  // 4) Loops rítmicos (antes de Sintetizador para que «Synth Loop» sea Loop).
  {
    id: 'loop',
    test: /\b(synth loop|drum loop|loops?)\b/,
  },

  // 5) Guitarras (específicas antes que genérica y antes que «lead»/«solo»/«acoustic»).
  {
    id: 'guitarra-electrica',
    test: /\b(eg|ge|egtr|e gtr|elc gtr|elec gtr|electric gtr|elc guitar|elec guitar|electric guitar|guitarra electrica|gtr electrica|electricas?|electrico|electric|elecs|elc|grt ele|clean gt|gtr clean|clean gtr|distor|distortion|overdrive|od gt|crunch|ebow|eg lead|eg solo|gtr lead|gtr solo|rhythm)\b/,
  },
  {
    id: 'guitarra-acustica',
    test: /\b(ag|ga|agtr|a gtr|ac gtr|ac gt|ac guitar|acoustic gtr|acoustic guitar|guitarra acustica|gtr acustica|acusticas?|acoustic|acus|aguitar|nylon|steel guitar)\b/,
  },
  {
    id: 'guitarra',
    test: /\b(guitars?|guitarras?|gtrs?|gt|grt)\b/,
  },

  // 6) Cuerdas y metales.
  {
    id: 'strings',
    test: /\b(strings?|cuerdas?|violines?|violin|viola|cello|chelo|fiddle|orch|orchestra|orquesta)\b/,
  },
  {
    id: 'metales',
    test: /\b(brasses|brass|horns?|metales?|metal|saxofon|saxophone|saxo|sax|trompeta|trumpet|trombon|trombom|trombone|french horn|frech horn|tuba|fliscorno|winds?|vientos)\b/,
  },

  // 7) Pad, Sintetizador y Keys genérico (Keys/Teclado caen a Piano porque comparten categoría de tecla).
  {
    id: 'pad',
    test: /\b(pads?|warm pad|shimmer|drone|swell|atmosphere|atmo)\b/,
  },
  {
    id: 'sintetizador',
    test: /\b(synths?|sintes?|synthesizer|arp|arpeggio|bells?|campanillas?|campanita|synth lead|lead synth)\b/,
  },
  {
    id: 'piano',
    test: /\b(keys?|teclados?|kbd|kb)\b/,
  },

  // 8) Voces: Coros/BGVs antes que FX y Voz principal.
  {
    id: 'coros',
    test: /\b(bgvs?|bvs?|bv|choirs?|coros?|vocales?|vocals?|soprano|alto|tenor|baritono|oohs?|aahs?|harmony|armonia|backing)\b/,
  },
  {
    id: 'voz',
    test: /\b(voz|vozes|voces|vox|vocal|lv|lead vocal|lead vox)\b/,
  },

  // 9) Efectos sueltos (ambience / fx / noise) → Loop.
  {
    id: 'loop',
    test: /\b(fx|sfx|effects?|efectos?|ambience|ambient|riser|noise|whoosh|impact|boom)\b/,
  },

  // 10) Otros instrumentos explícitos (flauta, acordeón, marimba, «other», «extras»).
  {
    id: 'otros',
    test: /\b(other|others|otros?|extras?|marimba|glockenspiel|flauta|flute|acordeon|accordion|oboe|clarinete)\b/,
  },
];

/** Solo sugiere `secuencia` cuando el nombre limpio es claramente una secuencia completa y no un stem con «Secuencia» en el título. */
const STRICT_SEQUENCE_RE = /^(?:\d+\s+)*(?:secuencia|sequence|seq|split)(?:\s+(?:full|completa|l\s*r|\d+\s*bpm|[a-g][#b]?(?:\s*(?:maj|major|min|minor))?|\d+))*$/;

/**
 * Sugiere un id válido del catálogo para un nombre de archivo de pista, o `null` si no hay coincidencia clara.
 */
export function detectInstrumentFromFileName(fileName: string): string | null {
  if (!fileName || !fileName.trim()) return null;

  // Paso 1: si es un archivo exportado con etiqueta de stem (`-piano-D minor-133bpm-`), mandar esa etiqueta primero.
  const stemTag = extractStemTag(fileName);
  if (stemTag) {
    const fromTag = matchNormalized(stemTag);
    if (fromTag) return fromTag;
  }

  // Paso 2: analizar el nombre completo normalizado.
  const norm = normalizeTrackFileName(fileName);
  if (!norm) return null;

  const matched = matchNormalized(norm);
  if (matched) return matched;

  if (STRICT_SEQUENCE_RE.test(norm)) {
    return getInstrument('secuencia') ? 'secuencia' : null;
  }

  return null;
}

function matchNormalized(norm: string): string | null {
  for (const rule of DETECTION_RULES) {
    if (rule.test.test(norm)) {
      const canonical = canonicalInstrumentId(rule.id);
      if (canonical && getInstrument(canonical)) return canonical;
    }
  }
  return null;
}
