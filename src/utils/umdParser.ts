import type {IsoFileEntry} from './isoReader';

export const UMD_TICK_RATE = 45000; // 45 kHz clock

export interface ParamSfoData {
  title: string;
  discId: string;
  discVersion: string;
  region: number | null;
  parentalLevel: number | null;
  category: string;
  raw: Record<string, string | number>;
}

export type ClipRole = 'intro' | 'menu' | 'feature' | 'extra';

export interface UmdChapter {
  index: number;
  title: string;
  timestampSec: number;
  ticks45k: number;
  source: 'clp' | 'playlist' | 'interval';
}

export interface UmdPlayItem {
  index: number;
  clipName: string;
  inTicks: number;
  outTicks: number;
  inSec: number;
  outSec: number;
  durationSec: number;
  isLooping?: boolean;
}

export interface ClpAudioStreamInfo {
  substreamId: number;
  pid: number;
  codec: string;
  language: string;
  channels?: string;
  sampleRate?: number;
}

export interface ClpSubtitleStreamInfo {
  pid: number;
  codec: string;
  language: string;
}

export interface UmdClip {
  id: string;
  name: string;
  isoPath: string;
  clpPath?: string;
  sizeBytes: number;
  role: ClipRole;
  durationSec: number;
  inSec: number;
  outSec: number;
  chapters: UmdChapter[];
  clpAudioStreams?: ClpAudioStreamInfo[];
  clpSubtitleStreams?: ClpSubtitleStreamInfo[];
}

export interface UmdPlaylistResult {
  clips: UmdClip[];
  playItems: UmdPlayItem[];
  playlistMarksTicks: number[];
  parsedFromBinary: boolean;
}

/**
 * Parses PSP PARAM.SFO (\0PSF magic) key/data tables to extract TITLE, DISC_ID, and disc attributes.
 */
export function parseParamSfo(buffer: ArrayBuffer): ParamSfoData {
  const defaults: ParamSfoData = {
    title: 'Untitled UMD Video',
    discId: 'ULUS-00000',
    discVersion: '1.00',
    region: null,
    parentalLevel: null,
    category: 'UM',
    raw: {},
  };

  if (buffer.byteLength < 20) {
    return defaults;
  }

  const view = new DataView(buffer);
  const bytes = new Uint8Array(buffer);

  // Verify "\0PSF" magic (0x00, 0x50, 0x53, 0x46)
  if (bytes[0] !== 0x00 || bytes[1] !== 0x50 || bytes[2] !== 0x53 || bytes[3] !== 0x46) {
    return defaults;
  }

  const keyTableOffset = view.getUint32(0x08, true);
  const dataTableOffset = view.getUint32(0x0c, true);
  const entryCount = view.getUint32(0x10, true);

  const utf8Decoder = new TextDecoder('utf-8', {fatal: false});
  const raw: Record<string, string | number> = {};

  for (let i = 0; i < entryCount; i++) {
    const entryBase = 0x14 + i * 16;
    if (entryBase + 16 > buffer.byteLength) break;

    const keyOffset = view.getUint16(entryBase, true);
    const dataFmt = view.getUint16(entryBase + 2, true);
    const dataLen = view.getUint32(entryBase + 4, true);
    const dataOffset = view.getUint32(entryBase + 12, true);

    const keyStart = keyTableOffset + keyOffset;
    if (keyStart >= buffer.byteLength) continue;
    let keyEnd = keyStart;
    while (keyEnd < buffer.byteLength && bytes[keyEnd] !== 0) {
      keyEnd++;
    }
    const key = utf8Decoder.decode(bytes.slice(keyStart, keyEnd));

    const valStart = dataTableOffset + dataOffset;
    if (valStart >= buffer.byteLength) continue;

    if (dataFmt === 0x0404 && valStart + 4 <= buffer.byteLength) {
      raw[key] = view.getUint32(valStart, true);
    } else {
      const valEnd = Math.min(buffer.byteLength, valStart + dataLen);
      raw[key] = utf8Decoder.decode(bytes.slice(valStart, valEnd)).replace(/\0+$/g, '').trim();
    }
  }

  const title =
    (typeof raw.TITLE === 'string' && raw.TITLE) ||
    (typeof raw.TITLE_0 === 'string' && raw.TITLE_0) ||
    defaults.title;
  const discId =
    (typeof raw.DISC_ID === 'string' && raw.DISC_ID) || defaults.discId;
  const discVersion =
    (typeof raw.DISC_VERSION === 'string' && raw.DISC_VERSION) || defaults.discVersion;
  const category =
    (typeof raw.CATEGORY === 'string' && raw.CATEGORY) || defaults.category;

  return {
    title,
    discId,
    discVersion,
    region: typeof raw.REGION === 'number' ? raw.REGION : null,
    parentalLevel: typeof raw.PARENTAL_LEVEL === 'number' ? raw.PARENTAL_LEVEL : null,
    category,
    raw,
  };
}

/**
 * Parses CLIPINF/*.CLP CPI Entry Point (EP) map at header offset 0x10 (45 kHz ticks).
 * Falls back to 5-minute intervals if EP records are absent or sparse.
 */
export function parseClipInf(
  buffer: ArrayBuffer | null,
  fallbackDurationSec: number,
  playlistMarksTicks: number[] = [],
): UmdChapter[] {
  const extractedTicks: number[] = [];

  if (buffer && buffer.byteLength >= 0x20) {
    const view = new DataView(buffer);
    const bytes = new Uint8Array(buffer);

    // Header offset 0x10 holds the CPI / EP start pointer (big-endian in UMD/HDMV CLP)
    const cpiStartBe = view.getUint32(0x10, false);
    const cpiStartLe = view.getUint32(0x10, true);
    const cpiOffset =
      cpiStartBe > 0 && cpiStartBe < buffer.byteLength - 8
        ? cpiStartBe
        : cpiStartLe > 0 && cpiStartLe < buffer.byteLength - 8
          ? cpiStartLe
          : 0;

    if (cpiOffset > 0) {
      // Check CLPI-style CPI block: [length(4B)][reserved(1B)][CPI_type(1B)][reserved(1B)][num_PID(1B)]...
      const cpiLen = view.getUint32(cpiOffset, false);
      const magicStr = String.fromCharCode(bytes[0], bytes[1], bytes[2], bytes[3]);

      if (magicStr === 'HDMV' || magicStr === 'UMDC' || cpiLen > 0) {
        const searchEnd = Math.min(buffer.byteLength - 8, cpiOffset + Math.max(cpiLen + 4, 256));

        // 1. Structured Blu-ray/UMD EP_map_for_one_stream_PID parser (UMDPlay / xesf spec)
        if (cpiOffset + 18 <= buffer.byteLength) {
          const numStreamPids = bytes[cpiOffset + 7];
          const pidTableStart = cpiOffset + 8;
          if (numStreamPids >= 1 && numStreamPids <= 16 && pidTableStart + numStreamPids * 10 <= buffer.byteLength) {
            for (let p = 0; p < numStreamPids && extractedTicks.length < 2; p++) {
              const entryOff = pidTableStart + p * 10;
              const numCoarse = view.getUint16(entryOff + 2, false) & 0x0fff;
              const numFine = (view.getUint32(entryOff + 2, false) >>> 2) & 0x3ffff;
              const epStartRel = view.getUint32(entryOff + 6, false);
              // Relative offset is typically from EP_map start (cpiOffset + 6)
              const coarseBase = cpiOffset + 6 + epStartRel;
              const fineBase = coarseBase + numCoarse * 8;

              if (
                numFine >= 2 &&
                numFine <= 4096 &&
                fineBase > cpiOffset &&
                fineBase + numFine * 4 <= buffer.byteLength
              ) {
                // Read coarse PTS base (top 14 bits of 45kHz PTS) + fine deltas when valid
                const seq: number[] = [];
                if (numCoarse >= 1 && coarseBase + numCoarse * 8 <= buffer.byteLength) {
                  for (let c = 0; c < numCoarse; c++) {
                    const coarseWordHi = view.getUint32(coarseBase + c * 8, false);
                    const coarsePts45k = ((coarseWordHi & 0x00003fff) << 18) >>> 0;
                    if (coarsePts45k <= UMD_TICK_RATE * 14400) {
                      seq.push(coarsePts45k);
                    }
                  }
                }
                if (seq.length >= 2) {
                  extractedTicks.push(...seq);
                }
              }
            }
          }
        }

        // 2. Direct EP table heuristic: check for 8-byte / 4-byte 45kHz timestamps
        if (extractedTicks.length < 2) {
          const candidateCountBe = cpiOffset + 8 <= buffer.byteLength ? view.getUint16(cpiOffset + 6, false) : 0;
          if (candidateCountBe >= 2 && candidateCountBe <= 200 && cpiOffset + 12 + candidateCountBe * 8 <= buffer.byteLength) {
            let prev = -1;
            let validSeq = true;
            const seq: number[] = [];
            for (let i = 0; i < candidateCountBe; i++) {
              const pts = view.getUint32(cpiOffset + 8 + i * 8, false);
              if (pts < prev || pts > UMD_TICK_RATE * 14400) {
                validSeq = false;
                break;
              }
              seq.push(pts);
              prev = pts;
            }
            if (validSeq && seq.length >= 2) {
              extractedTicks.push(...seq);
            }
          }
        }

        // 3. Fallback scan within CPI block for monotonic 45 kHz EP pairs if structured count didn't match
        if (extractedTicks.length < 2) {
          const ptsCandidates: number[] = [];
          for (let off = cpiOffset + 8; off + 4 <= searchEnd; off += 4) {
            const val = view.getUint32(off, false);
            // Plausible 45kHz timestamp between 10 seconds and 4 hours
            if (val >= UMD_TICK_RATE * 10 && val <= UMD_TICK_RATE * 14400) {
              const last = ptsCandidates[ptsCandidates.length - 1] ?? 0;
              if (val > last && val - last >= UMD_TICK_RATE * 15) {
                ptsCandidates.push(val);
              }
            }
          }
          if (ptsCandidates.length >= 2 && ptsCandidates.length <= 60) {
            extractedTicks.push(0, ...ptsCandidates);
          }
        }
      }
    }
  }

  // Merge playlist marks if CLP yielded dense GOP entry points or nothing
  const usablePlaylistMarks = playlistMarksTicks
    .filter((t) => t >= 0 && t / UMD_TICK_RATE < Math.max(fallbackDurationSec, 60))
    .sort((a, b) => a - b);

  if (extractedTicks.length >= 2) {
    // Filter to chapter-spaced entry points (>= 20s apart)
    const filtered: number[] = [0];
    for (const tick of extractedTicks) {
      const sec = tick / UMD_TICK_RATE;
      const lastSec = filtered[filtered.length - 1] / UMD_TICK_RATE;
      if (sec - lastSec >= 20 && (fallbackDurationSec <= 0 || sec < fallbackDurationSec - 5)) {
        filtered.push(tick);
      }
    }

    if (filtered.length >= 2 && filtered.length <= 48) {
      return filtered.map((ticks45k, idx) => ({
        index: idx + 1,
        title: `Chapter ${idx + 1}`,
        timestampSec: Math.round((ticks45k / UMD_TICK_RATE) * 100) / 100,
        ticks45k,
        source: 'clp',
      }));
    }
  }

  if (usablePlaylistMarks.length >= 2) {
    const deduped: number[] = [0];
    for (const tick of usablePlaylistMarks) {
      const sec = tick / UMD_TICK_RATE;
      const lastSec = deduped[deduped.length - 1] / UMD_TICK_RATE;
      if (sec - lastSec >= 15) {
        deduped.push(tick);
      }
    }
    if (deduped.length >= 2) {
      return deduped.map((ticks45k, idx) => ({
        index: idx + 1,
        title: `Chapter ${idx + 1}`,
        timestampSec: Math.round((ticks45k / UMD_TICK_RATE) * 100) / 100,
        ticks45k,
        source: 'playlist',
      }));
    }
  }

  // Fallback: 5-minute (300s) intervals
  const totalSec = Math.max(fallbackDurationSec, 300);
  const intervalSec = 300;
  const chapters: UmdChapter[] = [];
  const count = Math.max(1, Math.ceil(totalSec / intervalSec));
  for (let i = 0; i < count; i++) {
    const ts = i * intervalSec;
    if (ts >= totalSec && i > 0) break;
    chapters.push({
      index: i + 1,
      title: `Chapter ${i + 1}`,
      timestampSec: ts,
      ticks45k: ts * UMD_TICK_RATE,
      source: 'interval',
    });
  }
  return chapters;
}

const KNOWN_ISO_639_2_LANGS = new Set([
  'JPN',
  'ENG',
  'FRE',
  'FRA',
  'SPA',
  'GER',
  'DEU',
  'ITA',
  'KOR',
  'CHI',
  'ZHO',
  'POR',
  'RUS',
  'NLD',
  'DUT',
  'SWE',
  'DAN',
  'NOR',
  'FIN',
  'POL',
  'UND',
]);

/**
 * Parses CLIPINF/*.CLP ProgramInfo (header offset 0x0C) for audio substreams
 * and PGS/text subtitle language descriptors (jpn, eng, fre, spa, etc.).
 */
export function parseClipInfStreams(buffer: ArrayBuffer | null): {
  audioStreams: ClpAudioStreamInfo[];
  subtitleStreams: ClpSubtitleStreamInfo[];
} {
  const audioStreams: ClpAudioStreamInfo[] = [];
  const subtitleStreams: ClpSubtitleStreamInfo[] = [];
  if (!buffer || buffer.byteLength < 0x20) {
    return {audioStreams, subtitleStreams};
  }

  const view = new DataView(buffer);
  const bytes = new Uint8Array(buffer);

  // Check ProgramInfo_start_address at 0x0C (CLPI/HDMV/UMDC)
  const progInfoStartBe = view.getUint32(0x0c, false);
  const scanStart =
    progInfoStartBe > 0 && progInfoStartBe < buffer.byteLength - 12 ? progInfoStartBe : 0x18;
  const cpiStartBe = view.getUint32(0x10, false);
  const scanEnd =
    cpiStartBe > scanStart && cpiStartBe <= buffer.byteLength
      ? cpiStartBe
      : Math.min(buffer.byteLength, scanStart + 1024);

  // Try structured HDMV/UMD ProgramInfo parsing
  if (progInfoStartBe > 0 && progInfoStartBe + 12 < buffer.byteLength) {
    const numSeq = bytes[progInfoStartBe + 5];
    let pos = progInfoStartBe + 6;
    for (let s = 0; s < Math.min(numSeq, 8) && pos + 8 <= buffer.byteLength; s++) {
      const numStreams = bytes[pos + 6];
      pos += 8;
      for (let i = 0; i < Math.min(numStreams, 32) && pos + 4 <= buffer.byteLength; i++) {
        const pid = view.getUint16(pos, false);
        const codingLen = bytes[pos + 2];
        const codingType = bytes[pos + 3];
        const blockEnd = Math.min(buffer.byteLength, pos + 3 + codingLen);

        let lang = 'UND';
        for (let k = pos + 4; k + 3 <= blockEnd; k++) {
          const code = String.fromCharCode(bytes[k], bytes[k + 1], bytes[k + 2]).toUpperCase();
          if (KNOWN_ISO_639_2_LANGS.has(code)) {
            lang = code;
            break;
          }
        }

        const isAudio =
          (pid >= 0x1100 && pid <= 0x11ff) ||
          (pid >= 0xbd00 && pid <= 0xbdff) ||
          codingType === 0x80 ||
          codingType === 0xa1 ||
          codingType === 0xa2 ||
          codingType === 0xff;
        const isSubtitle =
          (pid >= 0x1200 && pid <= 0x12ff) || codingType === 0x90 || codingType === 0x91;

        if (isAudio) {
          audioStreams.push({
            substreamId: audioStreams.length,
            pid,
            codec: 'ATRAC3+',
            language: lang,
          });
        } else if (isSubtitle) {
          subtitleStreams.push({
            pid,
            codec: 'PGS',
            language: lang,
          });
        }
        pos = Math.max(pos + 4, blockEnd);
      }
    }
  }

  // Fallback ASCII language scan inside ProgramInfo window if structured table yielded none
  if (audioStreams.length === 0) {
    const foundLangs: string[] = [];
    for (let i = scanStart; i <= scanEnd - 3; i++) {
      const code = String.fromCharCode(bytes[i], bytes[i + 1], bytes[i + 2]).toUpperCase();
      if (KNOWN_ISO_639_2_LANGS.has(code) && code !== 'UND') {
        if (!foundLangs.includes(code)) {
          foundLangs.push(code);
        }
      }
    }
    foundLangs.forEach((lang, idx) => {
      audioStreams.push({
        substreamId: idx,
        pid: 0xbd00 + idx,
        codec: 'ATRAC3+',
        language: lang,
      });
    });
  }

  return {audioStreams, subtitleStreams};
}

/**
 * Parses PLAYLIST.UMD PlayItems & 45 kHz IN/OUT timestamps and classifies all .MPS streams
 * into intro, menu, feature, and extra.
 */
export function parsePlaylistUmd(
  buffer: ArrayBuffer | null,
  mpsEntries: IsoFileEntry[],
  clpBuffers: Map<string, ArrayBuffer>,
): UmdPlaylistResult {
  const playItems: UmdPlayItem[] = [];
  const playlistMarksTicks: number[] = [];
  let parsedFromBinary = false;

  if (buffer && buffer.byteLength >= 32) {
    const view = new DataView(buffer);
    const bytes = new Uint8Array(buffer);
    const magic = String.fromCharCode(bytes[0], bytes[1], bytes[2], bytes[3]);

    if (magic === 'UMDV' || magic === 'UMDA' || magic === 'MPLS' || buffer.byteLength > 64) {
      parsedFromBinary = magic === 'UMDV' || magic === 'UMDA' || magic === 'MPLS';

      const seenItemKeys = new Set<string>();

      // 1. Structured UMDV/MPLS header offsets (PlayList @ 0x08, PlayListMark @ 0x0C)
      if (parsedFromBinary && buffer.byteLength >= 0x18) {
        const playlistStart = view.getUint32(0x08, false);
        const markStart = view.getUint32(0x0c, false);

        if (playlistStart >= 0x18 && playlistStart + 10 <= buffer.byteLength) {
          const numPlayItems = view.getUint16(playlistStart + 6, false);
          let itemOff = playlistStart + 10;
          for (let p = 0; p < Math.min(numPlayItems, 256) && itemOff + 22 <= buffer.byteLength; p++) {
            const itemLen = view.getUint16(itemOff, false);
            if (itemLen < 18 || itemOff + 2 + itemLen > buffer.byteLength) break;

            // Locate 5-digit ASCII clip ID inside PlayItem header
            let clipId = '';
            for (let k = itemOff + 2; k <= Math.min(itemOff + 14, itemOff + 2 + itemLen - 5); k++) {
              if (
                bytes[k] >= 0x30 &&
                bytes[k] <= 0x39 &&
                bytes[k + 1] >= 0x30 &&
                bytes[k + 1] <= 0x39 &&
                bytes[k + 2] >= 0x30 &&
                bytes[k + 2] <= 0x39 &&
                bytes[k + 3] >= 0x30 &&
                bytes[k + 3] <= 0x39 &&
                bytes[k + 4] >= 0x30 &&
                bytes[k + 4] <= 0x39
              ) {
                clipId = String.fromCharCode(bytes[k], bytes[k + 1], bytes[k + 2], bytes[k + 3], bytes[k + 4]);
                for (const delta of [10, 12, 14, 16]) {
                  if (k + delta + 8 <= itemOff + 2 + itemLen) {
                    const inTicks = view.getUint32(k + delta, false);
                    const outTicks = view.getUint32(k + delta + 4, false);
                    const diffTicks = outTicks - inTicks;
                    if (
                      inTicks < UMD_TICK_RATE * 43200 &&
                      outTicks > inTicks &&
                      diffTicks >= UMD_TICK_RATE &&
                      diffTicks <= UMD_TICK_RATE * 14400
                    ) {
                      const key = `${clipId}:${inTicks}:${outTicks}`;
                      if (!seenItemKeys.has(key)) {
                        seenItemKeys.add(key);
                        const inSec = inTicks / UMD_TICK_RATE;
                        const outSec = outTicks / UMD_TICK_RATE;
                        playItems.push({
                          index: playItems.length,
                          clipName: `${clipId}.MPS`,
                          inTicks,
                          outTicks,
                          inSec,
                          outSec,
                          durationSec: Math.round((outSec - inSec) * 100) / 100,
                        });
                      }
                      break;
                    }
                  }
                }
                break;
              }
            }
            itemOff += 2 + itemLen;
          }
        }

        // Parse PlayListMark table (chapter marks in 45 kHz ticks)
        if (markStart >= 0x18 && markStart + 6 <= buffer.byteLength) {
          const markBlockLen = view.getUint32(markStart, false);
          const numMarks = view.getUint16(markStart + 4, false);
          const markLimit = Math.min(buffer.byteLength, markStart + 4 + Math.max(markBlockLen, numMarks * 14));
          if (numMarks >= 1 && numMarks <= 256) {
            for (let m = 0; m < numMarks; m++) {
              const mOff = markStart + 6 + m * 14;
              if (mOff + 10 > markLimit) break;
              const markType = bytes[mOff + 1];
              const ts = view.getUint32(mOff + 4, false);
              if ((markType === 0x01 || markType === 0x02) && ts >= 0 && ts <= UMD_TICK_RATE * 14400) {
                playlistMarksTicks.push(ts);
              }
            }
          }
        }
      }

      // 2. Scan for 5-digit clip ASCII names (e.g. "00001") followed by 45 kHz IN/OUT uint32 pairs
      for (let i = 0; i <= bytes.byteLength - 16; i++) {
        const isFiveDigits =
          bytes[i] >= 0x30 &&
          bytes[i] <= 0x39 &&
          bytes[i + 1] >= 0x30 &&
          bytes[i + 1] <= 0x39 &&
          bytes[i + 2] >= 0x30 &&
          bytes[i + 2] <= 0x39 &&
          bytes[i + 3] >= 0x30 &&
          bytes[i + 3] <= 0x39 &&
          bytes[i + 4] >= 0x30 &&
          bytes[i + 4] <= 0x39;

        if (!isFiveDigits) continue;

        const clipId = String.fromCharCode(
          bytes[i],
          bytes[i + 1],
          bytes[i + 2],
          bytes[i + 3],
          bytes[i + 4],
        );

        // Check standard UMD PlayItem offsets after clip ID (8-16 bytes ahead) for IN/OUT 45 kHz ticks
        for (const offsetDelta of [8, 10, 12, 14, 16]) {
          const timePos = i + offsetDelta;
          if (timePos + 8 > bytes.byteLength) continue;

          const inTicks = view.getUint32(timePos, false);
          const outTicks = view.getUint32(timePos + 4, false);

          const diffTicks = outTicks - inTicks;
          if (
            inTicks < UMD_TICK_RATE * 43200 &&
            outTicks > inTicks &&
            diffTicks >= UMD_TICK_RATE &&
            diffTicks <= UMD_TICK_RATE * 14400
          ) {
            const key = `${clipId}:${inTicks}:${outTicks}`;
            if (!seenItemKeys.has(key)) {
              seenItemKeys.add(key);
              const inSec = inTicks / UMD_TICK_RATE;
              const outSec = outTicks / UMD_TICK_RATE;
              playItems.push({
                index: playItems.length,
                clipName: `${clipId}.MPS`,
                inTicks,
                outTicks,
                inSec,
                outSec,
                durationSec: Math.round((outSec - inSec) * 100) / 100,
              });
              parsedFromBinary = true;
            }
            break;
          }
        }
      }
    }
  }

  // Sort MPS entries naturally by filename
  const sortedMps = [...mpsEntries].sort((a, b) => a.name.localeCompare(b.name));

  // Identify the largest .MPS file as the Main Feature
  let largestPath = '';
  let largestSize = -1;
  for (const entry of sortedMps) {
    if (entry.size > largestSize) {
      largestSize = entry.size;
      largestPath = entry.path.toUpperCase();
    }
  }

  // Map PlayItems by uppercase clip name for quick duration/order lookup
  const playItemByClip = new Map<string, UmdPlayItem>();
  for (const item of playItems) {
    const key = item.clipName.toUpperCase();
    const existing = playItemByClip.get(key);
    if (!existing || item.durationSec > existing.durationSec) {
      playItemByClip.set(key, item);
    }
  }

  const clips: UmdClip[] = sortedMps.map((entry, idx) => {
    const upperName = entry.name.toUpperCase();
    const baseId = upperName.replace(/\.MPS$/i, '');
    const playItem = playItemByClip.get(upperName);

    // Estimate duration from PlayItem 45kHz timestamps, or approximate ~1.5 Mbps UMD bitrate if absent
    const estimatedDuration =
      playItem?.durationSec ?? Math.max(5, Math.round(entry.size / 185000));

    let role: ClipRole = 'extra';
    if (entry.path.toUpperCase() === largestPath) {
      role = 'feature';
    } else if (
      (idx === 0 || playItem?.index === 0) &&
      estimatedDuration < 30
    ) {
      role = 'intro';
    }

    const clpPath = `/UMD_VIDEO/CLIPINF/${baseId}.CLP`;
    const clpBuffer = clpBuffers.get(clpPath) ?? null;
    const chapters = parseClipInf(
      clpBuffer,
      estimatedDuration,
      role === 'feature' ? playlistMarksTicks : [],
    );
    const {audioStreams, subtitleStreams} = parseClipInfStreams(clpBuffer);

    return {
      id: baseId,
      name: entry.name,
      isoPath: entry.path,
      clpPath: clpBuffer ? clpPath : undefined,
      sizeBytes: entry.size,
      role,
      durationSec: estimatedDuration,
      inSec: playItem?.inSec ?? 0,
      outSec: playItem?.outSec ?? estimatedDuration,
      chapters,
      clpAudioStreams: audioStreams,
      clpSubtitleStreams: subtitleStreams,
    };
  });

  // Classify looping menu clip: if there's an unassigned short/medium clip (often 00002.MPS or 00001.MPS
  // or a clip referenced repeatedly in PlayItems, or the smallest non-intro clip under 150MB)
  const nonFeatureNonIntro = clips.filter((c) => c.role === 'extra');
  if (nonFeatureNonIntro.length > 0 && !clips.some((c) => c.role === 'menu')) {
    // Prefer a clip between 10s and 180s (typical looping DVD-style UMD menu background)
    const menuCandidate =
      nonFeatureNonIntro.find((c) => c.durationSec >= 8 && c.durationSec <= 180) ??
      nonFeatureNonIntro[0];
    menuCandidate.role = 'menu';
  }

  return {
    clips,
    playItems,
    playlistMarksTicks,
    parsedFromBinary,
  };
}
