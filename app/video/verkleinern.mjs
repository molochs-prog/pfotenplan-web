// Anfall-Videos im Browser verkleinern (720p, H.264/AAC, mp4), damit sie
// unter die Grenze des Servers passen und auf jedem Handy laufen. Wird erst
// geladen, wenn jemand ein Video auswählt (lib/core/video_browser_web.dart).
//
// mediabunny.min.mjs: Paket „mediabunny“ 1.66.8 von npm, unverändert,
// Lizenz MPL-2.0 (mediabunny-LICENSE.txt, Quelltext: github.com/Vanilagy/mediabunny).
import {
  ALL_FORMATS, BlobSource, BufferTarget, CanvasSink, Conversion, Input,
  Mp4OutputFormat, Output,
} from './mediabunny.min.mjs';

const gerade = (x) => Math.max(2, Math.round(x / 2) * 2);

/// Ergebnis: {video, vorschau, gekuerzt, ohneTon} oder {fehler}:
/// 'leer', 'zuGross', 'browser' (dieser Browser kann es nicht umwandeln).
/// [fortschritt] bekommt Zahlen von 0 bis 1.
export async function verkleinern(url, z, fortschritt) {
  const blob = await (await fetch(url)).blob();
  if (blob.size === 0) return { fehler: 'leer' };
  const input = new Input({ source: new BlobSource(blob), formats: ALL_FORMATS });
  try {
    return await umwandeln(input, blob, z, fortschritt);
  } finally {
    input.dispose();
  }
}

async function umwandeln(input, blob, z, fortschritt) {
  let bild, dauer;
  try {
    bild = await input.getPrimaryVideoTrack();
    dauer = await input.computeDuration();
  } catch (e) {
    console.warn('Video nicht lesbar', e);
    return { fehler: 'browser' };
  }
  if (!bild || !(dauer > 0)) return { fehler: 'browser' };

  // Neuere iPhones legen neben AAC eine zweite Tonspur ab, die sonst
  // niemand abspielt: Die AAC-Spur hat Vorrang.
  const toene = await input.getAudioTracks();
  const ton = toene.find((t) => t.codec === 'aac') ??
    (await input.getPrimaryAudioTrack());

  const sekunden = Math.min(dauer, z.maxSekunden);
  const gekuerzt = dauer > z.maxSekunden + 0.5;
  const lang = Math.max(bild.displayWidth, bild.displayHeight);
  const rate = (await bild.computePacketStats(200)).averagePacketRate;
  const kleinGenug = bild.codec === 'avc' && lang <= z.kante &&
    blob.size * 8 / dauer <= z.bitrate * 1.6 &&
    blob.size * sekunden / dauer <= z.maxBytes;

  const tonOptionen = (t) => t === ton ? { codec: 'aac' } : { discard: true };
  const lauf = async (videoOptionen) => {
    const output = new Output({
      format: new Mp4OutputFormat({ fastStart: 'in-memory' }),
      target: new BufferTarget(),
    });
    const c = await Conversion.init({
      input, output,
      trim: { start: 0, end: sekunden },
      video: (t) => t === bild ? videoOptionen : { discard: true },
      audio: tonOptionen,
      showWarnings: false,
    });
    if (!c.isValid || !c.utilizedTracks.includes(bild)) return null;
    c.onProgress = (p) => fortschritt(Math.min(1, p));
    await c.execute();
    return {
      video: new Uint8Array(output.target.buffer),
      ohneTon: ton != null && !c.utilizedTracks.includes(ton),
    };
  };

  let r = null;
  if (!kleinGenug) {
    const faktor = Math.min(1, z.kante / lang);
    // Lange Videos bekommen weniger Bitrate, damit sie unter die Grenze
    // passen; für den Ton bleiben 200 kbit/s frei.
    let bitrate = Math.min(z.bitrate, z.maxBytes * 8 / sekunden * 0.95 - 200000);
    for (let versuch = 0; versuch < 3; versuch++) {
      try {
        r = await lauf({
          codec: 'avc',
          width: gerade(bild.displayWidth * faktor),
          height: gerade(bild.displayHeight * faktor),
          fit: 'fill',
          bitrate: Math.round(bitrate),
          forceTranscode: true,
          keyFrameInterval: 2,
          ...(rate > 35 ? { frameRate: 30 } : {}),
        });
      } catch (e) {
        console.warn('Video umwandeln', e);
        r = null;
      }
      if (!r || r.video.length <= z.maxBytes) break;
      bitrate *= 0.85 * z.maxBytes / r.video.length;
      r = { zuGross: true };
    }
    if (r?.zuGross) return { fehler: 'zuGross' };
  }
  // Klein genug, oder der Browser kann nicht umwandeln: Bild unverändert in
  // eine mp4-Datei übernehmen, sofern Handys es abspielen.
  if (!r) {
    if (bild.codec !== 'avc' && bild.codec !== 'hevc') return { fehler: 'browser' };
    if (blob.size * sekunden / dauer > z.maxBytes) return { fehler: 'browser' };
    try {
      r = await lauf({});
    } catch (e) {
      console.warn('Video übernehmen', e);
    }
    if (!r) return { fehler: 'browser' };
    if (r.video.length > z.maxBytes) return { fehler: 'zuGross' };
  }
  if (r.video.length === 0) return { fehler: 'leer' };
  return { ...r, vorschau: await vorschau(bild), gekuerzt };
}

/// Erstes Bild als JPEG; null, wenn der Browser es nicht entschlüsseln kann.
async function vorschau(bild) {
  try {
    if (!(await bild.canDecode())) return null;
    const faktor = Math.min(1, 800 / Math.max(bild.displayWidth, bild.displayHeight));
    const sink = new CanvasSink(bild, {
      width: gerade(bild.displayWidth * faktor),
      height: gerade(bild.displayHeight * faktor),
      fit: 'fill',
    });
    const start = await bild.getFirstTimestamp();
    const w = await sink.getCanvas(Math.max(0, start));
    if (!w) return null;
    const jpeg = w.canvas.convertToBlob
      ? await w.canvas.convertToBlob({ type: 'image/jpeg', quality: 0.8 })
      : await new Promise((ok) => w.canvas.toBlob(ok, 'image/jpeg', 0.8));
    return jpeg ? new Uint8Array(await jpeg.arrayBuffer()) : null;
  } catch (e) {
    console.warn('Vorschaubild', e);
    return null;
  }
}
