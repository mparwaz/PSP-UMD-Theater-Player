import {readEntrySlice, type IsoFileEntry} from './isoReader';
import type {ProbedAudioTrack, ProbedSubtitleTrack} from './ffmpegPipeline';
import type {ClpAudioStreamInfo, ClpSubtitleStreamInfo} from './umdParser';
import {
  AnnexBToAccessUnitStream,
  type H264AccessUnit,
  type H264SpsInfo,
  parseH264Sps,
} from './h264AuParser';

export interface PsmfHeaderInfo {
  isPsmf: boolean;
  version: string;
  mpegOffset: number;
  mpegSize: number;
  durationSec: number;
  startPts90k: number;
  endPts90k: number;
  audioTracks: ProbedAudioTrack[];
  subtitleTracks: ProbedSubtitleTrack[];
  spsPpsHeader: Uint8Array | null;
}

export interface PsmfDemuxResult {
  videoH264: Uint8Array;
  videoPesMpeg: Uint8Array | null;
  audioEa3: Uint8Array | null;
  audioOffsetSec: number;
  firstVideoPtsSec: number;
  lastVideoPtsSec: number;
  baseVideoTs90k: number | null;
  detectedFps: number;
  atracFrameCount: number;
  nextPackOffset: number;
  eofReached: boolean;
  avcCodecString?: string | null;
}

const OMA_SAMPLE_RATES = [32000, 44100, 48000, 88200, 96000, 0, 0, 0];
const PSMF_LANG_CODES = new Set([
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
]);

function readPts90k(bytes: Uint8Array, pos: number): number {
  const b0 = bytes[pos];
  const b1 = bytes[pos + 1];
  const b2 = bytes[pos + 2];
  const b3 = bytes[pos + 3];
  const b4 = bytes[pos + 4];
  const hi = ((b0 >> 1) & 0x07) * 0x40000000;
  const lo =
    ((b1 & 0xff) << 22) |
    ((b2 & 0xfe) << 14) |
    ((b3 & 0xff) << 7) |
    ((b4 & 0xfe) >> 1);
  return hi + (lo >>> 0);
}

function writePts90k(buf: Uint8Array, pos: number, pts90k: number, topNibble: number): void {
  const v = Math.max(0, Math.floor(pts90k));
  const hi3 = Math.floor(v / 0x40000000) & 0x07;
  const lo30 = v >>> 0;
  buf[pos] = ((topNibble & 0x0f) << 4) | (hi3 << 1) | 0x01;
  buf[pos + 1] = (lo30 >>> 22) & 0xff;
  buf[pos + 2] = (((lo30 >>> 15) & 0x7f) << 1) | 0x01;
  buf[pos + 3] = (lo30 >>> 7) & 0xff;
  buf[pos + 4] = ((lo30 & 0x7f) << 1) | 0x01;
}

function writePackHeader90k(scr90k: number): Uint8Array {
  const v = Math.max(0, Math.floor(scr90k));
  const hi3 = Math.floor(v / 0x40000000) & 0x07;
  const lo30 = v >>> 0;
  const b0 = 0x44 | (hi3 << 3) | ((lo30 >>> 28) & 0x03);
  const b1 = (lo30 >>> 20) & 0xff;
  const b2 = (((lo30 >>> 15) & 0x1f) << 3) | 0x04 | ((lo30 >>> 13) & 0x03);
  const b3 = (lo30 >>> 5) & 0xff;
  const b4 = ((lo30 & 0x1f) << 3) | 0x04;
  return new Uint8Array([
    0x00,
    0x00,
    0x01,
    0xba,
    b0,
    b1,
    b2,
    b3,
    b4,
    0x01,
    0x01,
    0x89,
    0xc3,
    0xf8,
  ]);
}

function isSliceStartMb0(bytes: Uint8Array, firstPayloadBytePos: number): boolean {
  if (firstPayloadBytePos >= bytes.byteLength) return false;
  // Exp-Golomb ue(v) codeNum === 0 (first_mb_in_slice === 0) starts with single '1' bit (MSB)
  return (bytes[firstPayloadBytePos] & 0x80) !== 0;
}

function hasAccessUnitStartBefore(bytes: Uint8Array, limit: number): boolean {
  const end = Math.min(limit, bytes.byteLength - 4);
  let i = 0;
  while (i <= end) {
    if (bytes[i] === 0x00 && bytes[i + 1] === 0x00) {
      let scLen = 0;
      if (i + 4 < limit && bytes[i + 2] === 0x00 && bytes[i + 3] === 0x01) {
        scLen = 4;
      } else if (i + 3 < limit && bytes[i + 2] === 0x01) {
        scLen = 3;
      }
      if (scLen > 0) {
        const nalType = bytes[i + scLen] & 0x1f;
        if (nalType === 9 || nalType === 7 || nalType === 5) {
          return true;
        }
        if (nalType >= 1 && nalType <= 4 && isSliceStartMb0(bytes, i + scLen + 1)) {
          return true;
        }
        i += scLen + 1;
        continue;
      }
    }
    i++;
  }
  return false;
}

function findGopBoundaryOffsetInSlice(slice: Uint8Array, requireIdr: boolean): number {
  let i = 0;
  let pendingAudOrSpsOffset = -1;
  while (i <= slice.byteLength - 4) {
    if (slice[i] === 0x00 && slice[i + 1] === 0x00) {
      let scLen = 0;
      if (i + 4 < slice.byteLength && slice[i + 2] === 0x00 && slice[i + 3] === 0x01) {
        scLen = 4;
      } else if (i + 3 < slice.byteLength && slice[i + 2] === 0x01) {
        scLen = 3;
      }
      if (scLen > 0) {
        const nalType = slice[i + scLen] & 0x1f;
        if (nalType === 9 || nalType === 7) {
          if (pendingAudOrSpsOffset < 0) pendingAudOrSpsOffset = i;
          if (!requireIdr && nalType === 7) {
            return pendingAudOrSpsOffset;
          }
        } else if (nalType === 5) {
          // Only split at slice 0 (first_mb_in_slice === 0) so multi-slice IDRs are never bisected
          if (isSliceStartMb0(slice, i + scLen + 1)) {
            return pendingAudOrSpsOffset >= 0 && i - pendingAudOrSpsOffset <= 2048
              ? pendingAudOrSpsOffset
              : i;
          }
        } else if (nalType >= 1 && nalType <= 4) {
          pendingAudOrSpsOffset = -1;
        }
        i += scLen + 1;
        continue;
      }
    }
    i++;
  }
  return -1;
}

function mpegCrc32(data: Uint8Array): number {
  let crc = 0xffffffff;
  for (let i = 0; i < data.byteLength; i++) {
    crc ^= data[i] << 24;
    for (let b = 0; b < 8; b++) {
      if ((crc & 0x80000000) !== 0) {
        crc = ((crc << 1) ^ 0x04c11db7) >>> 0;
      } else {
        crc = (crc << 1) >>> 0;
      }
    }
  }
  return crc >>> 0;
}

function buildProgramStreamMapAvc(): Uint8Array {
  // ISO/IEC 13818-1 §2.5.4 Program Stream Map declaring 0xE0 as stream_type 0x1B (H.264/AVC)
  const psm = new Uint8Array(20);
  psm[0] = 0x00;
  psm[1] = 0x00;
  psm[2] = 0x01;
  psm[3] = 0xbc;
  psm[4] = 0x00;
  psm[5] = 0x0e; // 14 bytes after length
  psm[6] = 0xe1;
  psm[7] = 0xff;
  psm[8] = 0x00;
  psm[9] = 0x00;
  psm[10] = 0x00;
  psm[11] = 0x04;
  psm[12] = 0x1b; // H.264 / AVC
  psm[13] = 0xe0; // Primary video stream 0xE0
  psm[14] = 0x00;
  psm[15] = 0x00;
  const crc = mpegCrc32(psm.subarray(0, 16));
  psm[16] = (crc >>> 24) & 0xff;
  psm[17] = (crc >>> 16) & 0xff;
  psm[18] = (crc >>> 8) & 0xff;
  psm[19] = crc & 0xff;
  return psm;
}

function isMpeg2PackHeaderAt(bytes: Uint8Array, i: number): boolean {
  if (i + 14 > bytes.byteLength) return false;
  if (
    bytes[i] !== 0x00 ||
    bytes[i + 1] !== 0x00 ||
    bytes[i + 2] !== 0x01 ||
    bytes[i + 3] !== 0xba
  ) {
    return false;
  }
  if ((bytes[i + 4] & 0xc0) === 0x40) {
    return (
      (bytes[i + 4] & 0xc4) === 0x44 &&
      (bytes[i + 6] & 0x04) === 0x04 &&
      (bytes[i + 8] & 0x04) === 0x04 &&
      (bytes[i + 9] & 0x01) === 0x01 &&
      (bytes[i + 12] & 0x03) === 0x03
    );
  }
  return (bytes[i + 4] & 0xf0) === 0x20;
}

function findPackStart(bytes: Uint8Array, from = 0, limit = bytes.byteLength): number {
  const end = Math.min(limit, bytes.byteLength - 14);
  for (let i = from; i <= end; i++) {
    if (isMpeg2PackHeaderAt(bytes, i)) {
      return i;
    }
  }
  return -1;
}

function findNextPsStartCode(bytes: Uint8Array, from: number, limit = bytes.byteLength): number {
  const end = Math.min(limit, bytes.byteLength - 4);
  for (let i = from; i <= end; i++) {
    if (bytes[i] === 0x00 && bytes[i + 1] === 0x00 && bytes[i + 2] === 0x01) {
      const id = bytes[i + 3];
      // H.264 NAL headers always have bit 7 === 0 (0x01..0x7F), whereas PS start codes are >= 0xB9
      if (id >= 0xb9) {
        return i;
      }
    }
  }
  return bytes.byteLength;
}

function findFirstPesStart(bytes: Uint8Array, from = 0, limit = bytes.byteLength): number {
  const packPos = findPackStart(bytes, from, limit);
  if (packPos >= 0) return packPos;

  const end = Math.min(limit, bytes.byteLength - 7);
  for (let i = from; i <= end; i++) {
    if (
      bytes[i] === 0x00 &&
      bytes[i + 1] === 0x00 &&
      bytes[i + 2] === 0x01 &&
      ((bytes[i + 3] >= 0xe0 && bytes[i + 3] <= 0xef) || bytes[i + 3] === 0xbd) &&
      (bytes[i + 6] & 0xc0) === 0x80
    ) {
      return i;
    }
  }
  return -1;
}

/**
 * Checks whether `h264` already begins directly at an Annex-B start code
 * (`00 00 00 01` or `00 00 01`) with an SPS NAL unit (`nal_unit_type === 7`).
 */
export function h264StartsAtAnnexBSps(h264: Uint8Array): boolean {
  if (h264.byteLength >= 5 && h264[0] === 0x00 && h264[1] === 0x00 && h264[2] === 0x00 && h264[3] === 0x01) {
    return (h264[4] & 0x1f) === 7;
  }
  if (h264.byteLength >= 4 && h264[0] === 0x00 && h264[1] === 0x00 && h264[2] === 0x01) {
    return (h264[3] & 0x1f) === 7;
  }
  return false;
}

/**
 * Extracts initial H.264 SPS + PPS Annex-B NAL units so mid-file seeks start with valid decoder params.
 * Skips past each 3- or 4-byte start code completely so `00 00 00 01` never double-triggers as `00 00 01`.
 */
function extractSpsPpsFromH264(h264: Uint8Array): Uint8Array | null {
  let spsStart = -1;
  let spsEnd = -1;
  let ppsStart = -1;
  let ppsEnd = -1;

  let i = 0;
  while (i <= h264.byteLength - 4) {
    if (h264[i] === 0x00 && h264[i + 1] === 0x00) {
      let scLen = 0;
      if (i + 4 < h264.byteLength && h264[i + 2] === 0x00 && h264[i + 3] === 0x01) {
        scLen = 4;
      } else if (i + 3 < h264.byteLength && h264[i + 2] === 0x01) {
        scLen = 3;
      }

      if (scLen > 0) {
        const nalType = h264[i + scLen] & 0x1f;

        if (spsStart >= 0 && spsEnd < 0) spsEnd = i;
        if (ppsStart >= 0 && ppsEnd < 0) ppsEnd = i;

        if (nalType === 7 && spsStart < 0) {
          spsStart = i;
        } else if (nalType === 8 && ppsStart < 0) {
          ppsStart = i;
        } else if (spsEnd > 0 && ppsEnd > 0) {
          break;
        }

        i += scLen + 1;
        continue;
      }
    }
    i++;
  }

  if (spsStart >= 0 && spsEnd > spsStart && ppsStart >= 0 && ppsEnd > ppsStart) {
    const sps = h264.subarray(spsStart, spsEnd);
    const pps = h264.subarray(ppsStart, ppsEnd);
    const combined = new Uint8Array(sps.byteLength + pps.byteLength);
    combined.set(sps, 0);
    combined.set(pps, sps.byteLength);
    return combined;
  }
  return null;
}

export function extractAvcCodecFromH264(
  h264: Uint8Array,
  fallbackSpsPps?: Uint8Array | null,
): string | null {
  const scan = (buf: Uint8Array): string | null => {
    let i = 0;
    while (i <= buf.byteLength - 8) {
      if (buf[i] === 0x00 && buf[i + 1] === 0x00) {
        let scLen = 0;
        if (buf[i + 2] === 0x00 && buf[i + 3] === 0x01) scLen = 4;
        else if (buf[i + 2] === 0x01) scLen = 3;
        if (scLen > 0) {
          const nalType = buf[i + scLen] & 0x1f;
          if (nalType === 7 && i + scLen + 4 <= buf.byteLength) {
            const profile = buf[i + scLen + 1].toString(16).padStart(2, '0').toUpperCase();
            const compat = buf[i + scLen + 2].toString(16).padStart(2, '0').toUpperCase();
            const level = buf[i + scLen + 3].toString(16).padStart(2, '0').toUpperCase();
            return `avc1.${profile}${compat}${level}`;
          }
          i += scLen + 1;
          continue;
        }
      }
      i++;
    }
    return null;
  };
  return scan(h264) ?? (fallbackSpsPps ? scan(fallbackSpsPps) : null);
}

/**
 * Ensures `video.h264` always starts cleanly at an Annex-B start code (`00 00 00 01` or `00 00 01`)
 * with an SPS NAL unit (`nal_unit_type === 7`).
 * Enforces `first_mb_in_slice === 0` on IDR starts so multi-slice frames are never bisected,
 * and never skips far past an existing IDR just to chase a later SPS.
 */
export function ensureH264StartsAtSps(
  h264: Uint8Array,
  spsPpsFallback: Uint8Array | null,
): {bytes: Uint8Array; trimOffset: number; prependedSpsPps: boolean} {
  if (h264.byteLength < 5) {
    return {bytes: h264, trimOffset: 0, prependedSpsPps: false};
  }

  let firstSpsOffset = -1;
  let idrBackedSpsOffset = -1;
  let candidateSpsOffset = -1;
  let firstIdrOffset = -1;
  let firstNalOffset = -1;

  let i = 0;
  while (i <= h264.byteLength - 4) {
    if (h264[i] === 0x00 && h264[i + 1] === 0x00) {
      let scLen = 0;
      if (i + 4 < h264.byteLength && h264[i + 2] === 0x00 && h264[i + 3] === 0x01) {
        scLen = 4;
      } else if (i + 3 < h264.byteLength && h264[i + 2] === 0x01) {
        scLen = 3;
      }

      if (scLen > 0) {
        const nalType = h264[i + scLen] & 0x1f;
        if (firstNalOffset < 0 && nalType >= 1 && nalType <= 12) {
          firstNalOffset = i;
        }
        if (nalType === 7) {
          if (firstSpsOffset < 0) firstSpsOffset = i;
          candidateSpsOffset = i;
        } else if (nalType === 5 && isSliceStartMb0(h264, i + scLen + 1)) {
          if (firstIdrOffset < 0) firstIdrOffset = i;
          if (candidateSpsOffset >= 0 && i - candidateSpsOffset <= 4096) {
            idrBackedSpsOffset = candidateSpsOffset;
            break;
          }
          // Stop before jumping seconds past an already-found IDR slice 0
          if (spsPpsFallback && h264StartsAtAnnexBSps(spsPpsFallback)) {
            break;
          }
        } else if (nalType >= 1 && nalType <= 4) {
          if (firstIdrOffset >= 0 && i - firstIdrOffset > 512) {
            break;
          }
          // Non-IDR slice encountered before an IDR after SPS; discard stale candidate SPS
          candidateSpsOffset = -1;
        }
        i += scLen + 1;
        continue;
      }
    }
    i++;
  }

  if (idrBackedSpsOffset >= 0) {
    return {
      bytes: idrBackedSpsOffset === 0 ? h264 : h264.subarray(idrBackedSpsOffset),
      trimOffset: idrBackedSpsOffset,
      prependedSpsPps: false,
    };
  }

  if (firstIdrOffset >= 0 && spsPpsFallback && h264StartsAtAnnexBSps(spsPpsFallback)) {
    const body = h264.subarray(firstIdrOffset);
    const merged = new Uint8Array(spsPpsFallback.byteLength + body.byteLength);
    merged.set(spsPpsFallback, 0);
    merged.set(body, spsPpsFallback.byteLength);
    return {
      bytes: merged,
      trimOffset: firstIdrOffset,
      prependedSpsPps: true,
    };
  }

  if (firstSpsOffset >= 0) {
    return {
      bytes: firstSpsOffset === 0 ? h264 : h264.subarray(firstSpsOffset),
      trimOffset: firstSpsOffset,
      prependedSpsPps: false,
    };
  }

  if (spsPpsFallback && h264StartsAtAnnexBSps(spsPpsFallback)) {
    const bodyStart = firstNalOffset >= 0 ? firstNalOffset : 0;
    const body = h264.subarray(bodyStart);
    const merged = new Uint8Array(spsPpsFallback.byteLength + body.byteLength);
    merged.set(spsPpsFallback, 0);
    merged.set(body, spsPpsFallback.byteLength);
    return {
      bytes: merged,
      trimOffset: bodyStart,
      prependedSpsPps: true,
    };
  }

  return {
    bytes: firstIdrOffset > 0 ? h264.subarray(firstIdrOffset) : h264,
    trimOffset: firstIdrOffset > 0 ? firstIdrOffset : 0,
    prependedSpsPps: false,
  };
}

/**
 * Inspects Sony PSMF header (when present) and scans MPEG-PS PES packets directly (0xE0 & 0xBD)
 * without requiring a PSMF header at byte 0. Merges language metadata from PSMF and CLIPINF/*.CLP.
 */
export async function inspectPsmfFile(
  file: File,
  entry: IsoFileEntry,
  clpAudioStreams?: ClpAudioStreamInfo[],
  clpSubtitleStreams?: ClpSubtitleStreamInfo[],
): Promise<PsmfHeaderInfo> {
  const probeSize = Math.min(entry.size, 768 * 1024);
  const buf = await readEntrySlice(file, entry, 0, probeSize);
  const bytes = new Uint8Array(buf);
  const view = new DataView(buf);

  const isPsmf =
    bytes.byteLength >= 16 &&
    bytes[0] === 0x50 &&
    bytes[1] === 0x53 &&
    bytes[2] === 0x4d &&
    bytes[3] === 0x46; // "PSMF"

  let version = '';
  let mpegOffset = 0;
  let mpegSize = entry.size;
  let startPts90k = 0;
  let endPts90k = 0;
  let durationSec = 0;
  const psmfLangs: string[] = [];

  if (isPsmf) {
    version = String.fromCharCode(bytes[4], bytes[5], bytes[6], bytes[7]);
    mpegOffset = view.getUint32(0x08, false);
    mpegSize = view.getUint32(0x0c, false);

    if (mpegOffset <= 0 || mpegOffset >= entry.size) {
      const scanned = findFirstPesStart(bytes, 0, Math.min(bytes.byteLength, 16384));
      mpegOffset = scanned >= 0 ? scanned : 0x800;
    }
    if (mpegSize <= 0 || mpegOffset + mpegSize > entry.size) {
      mpegSize = Math.max(0, entry.size - mpegOffset);
    }

    if (bytes.byteLength >= 0x60) {
      const sPts = view.getUint32(0x56, false);
      const ePts = view.getUint32(0x5c, false);
      if (ePts > sPts && ePts - sPts < 90000 * 18000) {
        startPts90k = sPts;
        endPts90k = ePts;
        durationSec = Math.round(((ePts - sPts) / 90000) * 100) / 100;
      }
    }

    // Scan PSMF header table (0x50..mpegOffset) for language tags (jpn, eng, fre, spa, etc.)
    const hdrScanLimit = Math.min(bytes.byteLength, Math.max(mpegOffset, 0x800));
    for (let i = 0x50; i <= hdrScanLimit - 3; i++) {
      const code = String.fromCharCode(bytes[i], bytes[i + 1], bytes[i + 2]).toUpperCase();
      if (PSMF_LANG_CODES.has(code) && !psmfLangs.includes(code)) {
        psmfLangs.push(code);
      }
    }
  } else {
    const firstPes = findFirstPesStart(bytes, 0, Math.min(bytes.byteLength, 16384));
    mpegOffset = firstPes >= 0 ? firstPes : 0;
    mpegSize = Math.max(0, entry.size - mpegOffset);
  }

  // Scan MPEG-PS PES headers directly for 0xE0 (SPS/PPS) and 0xBD (ATRAC3+ substreams)
  const discoveredTracks = new Map<number, {cfgHi: number; cfgLo: number}>();
  const initialVideoChunks: Uint8Array[] = [];
  let initialVideoBytes = 0;

  const scanStart = findFirstPesStart(bytes, mpegOffset, bytes.byteLength);
  if (scanStart >= 0) {
    let pos = scanStart;
    while (pos <= bytes.byteLength - 6) {
      if (bytes[pos] !== 0x00 || bytes[pos + 1] !== 0x00 || bytes[pos + 2] !== 0x01) {
        pos++;
        continue;
      }
      const streamId = bytes[pos + 3];
      if (streamId === 0xba) {
        if (pos + 14 > bytes.byteLength) break;
        if ((bytes[pos + 4] & 0xc0) === 0x40) {
          const stuffing = bytes[pos + 13] & 0x07;
          pos += 14 + stuffing;
          continue;
        }
        if ((bytes[pos + 4] & 0xf0) === 0x20) {
          pos += 12;
          continue;
        }
        pos += 4;
        continue;
      }
      if (streamId < 0xbb) {
        pos += 4;
        continue;
      }

      const pesPacketLength = (bytes[pos + 4] << 8) | bytes[pos + 5];
      if (pesPacketLength === 0) {
        pos += 4;
        continue;
      }
      const packetEnd = Math.min(bytes.byteLength, pos + 6 + pesPacketLength);

      if (streamId >= 0xe0 && streamId <= 0xef) {
        if (pos + 9 <= packetEnd && initialVideoBytes < 128 * 1024) {
          const headerDataLen = bytes[pos + 8];
          const payloadStart = pos + 9 + headerDataLen;
          if ((bytes[pos + 6] & 0xc0) === 0x80 && payloadStart < packetEnd) {
            const slice = bytes.subarray(payloadStart, packetEnd);
            initialVideoChunks.push(slice);
            initialVideoBytes += slice.byteLength;
          }
        }
        pos = packetEnd;
        continue;
      }

      if (streamId === 0xbd) {
        if (pos + 9 <= packetEnd) {
          const headerDataLen = bytes[pos + 8];
          const payloadStart = pos + 9 + headerDataLen;
          if ((bytes[pos + 6] & 0xc0) === 0x80 && payloadStart + 4 < packetEnd) {
            const subId = bytes[payloadStart];
            if (subId < 0x20 && !discoveredTracks.has(subId)) {
              for (let k = payloadStart + 1; k <= Math.min(packetEnd - 4, payloadStart + 64); k++) {
                // M5Devs/UMDPlay class-byte-agnostic Sony ATRAC3+ sync (0x0F + class 0xC0..0xFF)
                if (bytes[k] === 0x0f && (bytes[k + 1] & 0xc0) === 0xc0) {
                  const cfg = (bytes[k + 2] << 8) | bytes[k + 3];
                  const srateIdx = (cfg >> 13) & 0x07;
                  const chId = (cfg >> 10) & 0x07;
                  const fSize = ((cfg & 0x03ff) + 1) * 8;
                  if (
                    OMA_SAMPLE_RATES[srateIdx] > 0 &&
                    chId >= 1 &&
                    chId <= 6 &&
                    fSize >= 96 &&
                    fSize <= 2048
                  ) {
                    discoveredTracks.set(subId, {cfgHi: bytes[k + 2], cfgLo: bytes[k + 3]});
                    break;
                  }
                }
              }
            }
          }
        }
        pos = packetEnd;
        continue;
      }

      pos = packetEnd;
    }
  }

  let spsPpsHeader: Uint8Array | null = null;
  if (initialVideoBytes > 0) {
    const mergedVid = new Uint8Array(initialVideoBytes);
    let c = 0;
    for (const chunk of initialVideoChunks) {
      mergedVid.set(chunk, c);
      c += chunk.byteLength;
    }
    spsPpsHeader = extractSpsPpsFromH264(mergedVid);
  }

  const audioTracks: ProbedAudioTrack[] = Array.from(discoveredTracks.entries())
    .sort(([a], [b]) => a - b)
    .map(([subId, cfg], idx) => {
      const word = (cfg.cfgHi << 8) | cfg.cfgLo;
      const srateIdx = (word >> 13) & 0x07;
      const chId = (word >> 10) & 0x07;
      const srate = OMA_SAMPLE_RATES[srateIdx] || 44100;
      const channels = chId === 1 ? 'Mono' : chId === 2 ? 'Stereo' : `${chId}ch`;
      const clpMatch = clpAudioStreams?.find((s) => s.substreamId === subId) ?? clpAudioStreams?.[idx];
      const lang =
        (clpMatch && clpMatch.language !== 'UND' ? clpMatch.language : undefined) ??
        psmfLangs[idx] ??
        `TRACK ${idx + 1}`;
      return {
        streamIndex: `0:bd:${subId}`,
        orderIndex: idx,
        codec: 'ATRAC3+',
        language: lang,
        channels: `${channels} · ${(srate / 1000).toFixed(1).replace(/\.0$/, '')}kHz`,
        label: `Track ${idx + 1} · ${lang} (ATRAC3+, ${channels}, ${srate} Hz)`,
      };
    });

  // Merge any extra audio tracks declared in CLIPINF if not yet seen in the first 768 KB
  if (clpAudioStreams && clpAudioStreams.length > audioTracks.length) {
    for (let i = audioTracks.length; i < clpAudioStreams.length; i++) {
      const clp = clpAudioStreams[i];
      audioTracks.push({
        streamIndex: `0:bd:${clp.substreamId}`,
        orderIndex: i,
        codec: clp.codec || 'ATRAC3+',
        language: clp.language,
        channels: clp.channels || 'Stereo',
        label: `Track ${i + 1} · ${clp.language} (${clp.codec || 'ATRAC3+'})`,
      });
    }
  }

  const subtitleTracks: ProbedSubtitleTrack[] = (clpSubtitleStreams ?? []).map((sub, idx) => ({
    streamIndex: `0:pgs:${sub.pid.toString(16)}`,
    orderIndex: idx,
    codec: sub.codec,
    language: sub.language,
    label: `Subtitle ${idx + 1} · ${sub.language} (${sub.codec})`,
  }));

  return {
    isPsmf,
    version,
    mpegOffset,
    mpegSize,
    durationSec,
    startPts90k,
    endPts90k,
    audioTracks,
    subtitleTracks,
    spsPpsHeader,
  };
}

/**
 * Probes the MPEG-PS PTS at a byte offset using a tiny 128 KB File.slice() read.
 */
async function probePtsAtByteOffset(
  file: File,
  entry: IsoFileEntry,
  relOffset: number,
  maxRelEnd: number,
): Promise<{ptsSec: number; packOffset: number} | null> {
  const len = Math.min(128 * 1024, maxRelEnd - relOffset);
  if (len < 64) return null;
  const buf = await readEntrySlice(file, entry, relOffset, len);
  const bytes = new Uint8Array(buf);
  const start = findFirstPesStart(bytes, 0, bytes.byteLength);
  if (start < 0) return null;

  let currentPackRelOffset = relOffset + start;
  let pos = start;
  while (pos <= bytes.byteLength - 6) {
    if (bytes[pos] !== 0x00 || bytes[pos + 1] !== 0x00 || bytes[pos + 2] !== 0x01) {
      pos++;
      continue;
    }
    const streamId = bytes[pos + 3];
    if (streamId === 0xba) {
      if (pos + 14 > bytes.byteLength) break;
      if ((bytes[pos + 4] & 0xc0) === 0x40) {
        currentPackRelOffset = relOffset + pos;
        const stuffing = bytes[pos + 13] & 0x07;
        pos += 14 + stuffing;
        continue;
      }
      if ((bytes[pos + 4] & 0xf0) === 0x20) {
        currentPackRelOffset = relOffset + pos;
        pos += 12;
        continue;
      }
      pos += 4;
      continue;
    }
    if (streamId < 0xbb) {
      pos += 4;
      continue;
    }
    const pesPacketLength = (bytes[pos + 4] << 8) | bytes[pos + 5];
    if (pesPacketLength === 0) {
      pos = findNextPsStartCode(bytes, pos + 6, bytes.byteLength);
      continue;
    }
    const packetEnd = Math.min(bytes.byteLength, pos + 6 + pesPacketLength);
    if (
      streamId >= 0xe0 &&
      streamId <= 0xef &&
      pos + 14 <= packetEnd &&
      (bytes[pos + 6] & 0xc0) === 0x80 &&
      (bytes[pos + 7] & 0x80) !== 0 &&
      bytes[pos + 8] >= 5
    ) {
      const pts90k = readPts90k(bytes, pos + 9);
      return {
        ptsSec: pts90k / 90000,
        packOffset: entry.offset + currentPackRelOffset,
      };
    }
    pos = packetEnd;
  }
  return null;
}

/**
 * Builds a valid 96-byte EA3/OMA header for ATRAC3+ audio using the 2-byte config word
 * immediately following the Sony ATRAC3+ sync marker.
 */
export function buildOmaEa3Header(cfgHi: number, cfgLo: number): Uint8Array {
  const hdr = new Uint8Array(96);
  // "EA3" magic + version 1 + header size 96 (0x0060) + unencrypted (0xFFFF)
  hdr[0] = 0x45; // 'E'
  hdr[1] = 0x41; // 'A'
  hdr[2] = 0x33; // '3'
  hdr[3] = 0x01;
  hdr[4] = 0x00;
  hdr[5] = 0x60;
  hdr[6] = 0xff;
  hdr[7] = 0xff;
  // Offset 0x20: OMA_CODECID_ATRAC3P (1) + 24-bit codec_params [0x00, cfgHi, cfgLo]
  hdr[32] = 0x01;
  hdr[33] = 0x00;
  hdr[34] = cfgHi;
  hdr[35] = cfgLo;
  return hdr;
}

function isValidAtrac3pHeaderAt(raw: Uint8Array, pos: number): {
  cfgWord: number;
  srateIdx: number;
  chId: number;
  frameSize: number;
} | null {
  if (pos + 4 > raw.byteLength) return null;
  // M5Devs/UMDPlay class-byte-agnostic sync: byte0 === 0x0F, byte1 class bits >= 0xC0 (e.g. 0xD0..0xDF)
  if (raw[pos] !== 0x0f || (raw[pos + 1] & 0xc0) !== 0xc0) return null;
  const cfgWord = (raw[pos + 2] << 8) | raw[pos + 3];
  const srateIdx = (cfgWord >> 13) & 0x07;
  const chId = (cfgWord >> 10) & 0x07;
  const frameSize = ((cfgWord & 0x03ff) + 1) * 8;
  if (
    OMA_SAMPLE_RATES[srateIdx] === 0 ||
    chId < 1 ||
    chId > 6 ||
    frameSize < 96 ||
    frameSize > 2048
  ) {
    return null;
  }
  return {cfgWord, srateIdx, chId, frameSize};
}

/**
 * M5Devs/UMDPlay-modeled ATRAC3+ extractor:
 * Uses class-byte-agnostic sync (`0x0F` + class mask `0xC0`) and histogram-based
 * stride verification supporting both 696-byte UMD Video (`8 + 688`) and
 * 1720-byte UMD Music (`8 + 1712`) streams without dropping valid frames on class variations.
 */
function extractAtrac3pEa3FromStream(raw: Uint8Array): {
  ea3Bytes: Uint8Array | null;
  frameCount: number;
  syncPos: number;
  stride: number;
  sampleRate: number;
} {
  if (raw.byteLength < 12) {
    return {ea3Bytes: null, frameCount: 0, syncPos: -1, stride: 696, sampleRate: 44100};
  }

  let bestSyncPos = -1;
  let bestHdrBytes = 8;
  let bestScore = -1;
  let bestFrameSize = 688;
  let bestCfgMask = 0;

  const searchLimit = Math.min(raw.byteLength - 12, 32768);
  for (let i = 0; i <= searchLimit; i++) {
    const info = isValidAtrac3pHeaderAt(raw, i);
    if (!info) continue;

    const formatMask = info.cfgWord & 0xfc00;
    for (const candidateHdr of [8, 4, 0]) {
      const stride = candidateHdr + info.frameSize;
      if (i + stride + 4 > raw.byteLength) continue;

      let score = 0;
      for (let step = 1; step <= 16; step++) {
        const probePos = i + step * stride;
        if (probePos + 4 > raw.byteLength) break;
        const probeInfo = isValidAtrac3pHeaderAt(raw, probePos);
        if (
          probeInfo &&
          probeInfo.frameSize === info.frameSize &&
          (probeInfo.cfgWord & 0xfc00) === formatMask
        ) {
          score++;
        } else {
          break;
        }
      }

      // Bonus preference for standard Sony 8-byte PSMF frame header & 0xD0 class byte when tied
      const weightedScore =
        score * 10 + (candidateHdr === 8 ? 3 : 0) + (raw[i + 1] === 0xd0 ? 2 : 0);
      if (score >= 1 && weightedScore > bestScore) {
        bestScore = weightedScore;
        bestSyncPos = i;
        bestHdrBytes = candidateHdr;
        bestFrameSize = info.frameSize;
        bestCfgMask = formatMask;
      }
    }
    if (bestScore >= 163) break;
  }

  // Single-frame fallback if buffer is very short (< 2 frames)
  if (bestSyncPos < 0) {
    for (let i = 0; i <= raw.byteLength - 12; i++) {
      const info = isValidAtrac3pHeaderAt(raw, i);
      if (info && i + 8 + info.frameSize <= raw.byteLength) {
        bestSyncPos = i;
        bestHdrBytes = 8;
        bestFrameSize = info.frameSize;
        bestCfgMask = info.cfgWord & 0xfc00;
        break;
      }
    }
  }

  if (bestSyncPos < 0) {
    return {ea3Bytes: null, frameCount: 0, syncPos: -1, stride: 696, sampleRate: 44100};
  }

  const firstCfgHi = raw[bestSyncPos + 2];
  const firstCfgLo = raw[bestSyncPos + 3];
  const cfgWord = (firstCfgHi << 8) | firstCfgLo;
  const srateIdx = (cfgWord >> 13) & 0x07;
  const sampleRate = OMA_SAMPLE_RATES[srateIdx] || 44100;
  const lockedStride = bestHdrBytes + bestFrameSize;

  const chunks: Uint8Array[] = [];
  let totalPayloadBytes = 0;
  let frameCount = 0;

  let cursor = bestSyncPos;
  while (cursor + 4 <= raw.byteLength) {
    const curInfo = isValidAtrac3pHeaderAt(raw, cursor);
    if (
      !curInfo ||
      curInfo.frameSize !== bestFrameSize ||
      (curInfo.cfgWord & 0xfc00) !== bestCfgMask
    ) {
      let resync = -1;
      for (let j = cursor + 1; j <= raw.byteLength - 4; j++) {
        const cand = isValidAtrac3pHeaderAt(raw, j);
        if (
          cand &&
          cand.frameSize === bestFrameSize &&
          (cand.cfgWord & 0xfc00) === bestCfgMask
        ) {
          const nextPos = j + bestHdrBytes + cand.frameSize;
          if (nextPos + 4 > raw.byteLength) {
            resync = j;
            break;
          }
          const nextCand = isValidAtrac3pHeaderAt(raw, nextPos);
          if (
            nextCand &&
            nextCand.frameSize === bestFrameSize &&
            (nextCand.cfgWord & 0xfc00) === bestCfgMask
          ) {
            resync = j;
            break;
          }
        }
      }
      if (resync < 0) break;
      cursor = resync;
    }

    const payloadStart = cursor + bestHdrBytes;
    const payloadEnd = payloadStart + bestFrameSize;
    if (payloadEnd > raw.byteLength) {
      break;
    }

    chunks.push(raw.subarray(payloadStart, payloadEnd));
    totalPayloadBytes += bestFrameSize;
    frameCount++;
    cursor = payloadEnd;
  }

  if (frameCount === 0 || totalPayloadBytes === 0) {
    return {
      ea3Bytes: null,
      frameCount: 0,
      syncPos: -1,
      stride: lockedStride,
      sampleRate,
    };
  }

  const header = buildOmaEa3Header(firstCfgHi, firstCfgLo);
  const ea3Bytes = new Uint8Array(header.byteLength + totalPayloadBytes);
  ea3Bytes.set(header, 0);
  let writePos = header.byteLength;
  for (const chunk of chunks) {
    ea3Bytes.set(chunk, writePos);
    writePos += chunk.byteLength;
  }

  return {
    ea3Bytes,
    frameCount,
    syncPos: bestSyncPos,
    stride: lockedStride,
    sampleRate,
  };
}

interface ExtractedVideoPesPacket {
  payload: Uint8Array;
  h264Start: number;
  pts90k: number | null;
  dts90k: number | null;
}

/**
 * Builds a clean video-only MPEG-2 Program Stream (`0xBA` + `0xBC` + `0xE0` ONLY, zero `0xBD`/`0xBB`/`0xBE`)
 * preserving original studio 90 kHz PTS & DTS timestamps (B-frame reordering & frame rate)
 * normalized relative to `baseTs90k = 0`, while enforcing strictly monotonic DTS so FFmpeg
 * never falls back to raw elementary H.264.
 */
function buildCleanVideoPesMpeg(
  packets: ExtractedVideoPesPacket[],
  trimOffset: number,
  prependedSpsPps: Uint8Array | null,
): {videoPesMpeg: Uint8Array | null; baseTs90k: number | null; firstDisplayedPts90k: number | null} {
  if (packets.length === 0) {
    return {videoPesMpeg: null, baseTs90k: null, firstDisplayedPts90k: null};
  }

  let startIdx = 0;
  let firstLocalTrim = 0;
  if (trimOffset > 0) {
    let found = -1;
    for (let i = 0; i < packets.length; i++) {
      const start = packets[i].h264Start;
      const end = start + packets[i].payload.byteLength;
      if (trimOffset >= start && trimOffset < end) {
        found = i;
        firstLocalTrim = trimOffset - start;
        break;
      }
    }
    if (found < 0) {
      return {videoPesMpeg: null, baseTs90k: null, firstDisplayedPts90k: null};
    }
    startIdx = found;
  }

  // If `firstLocalTrim` skipped past an AU start in the same PES packet, that packet's PTS belonged
  // to the discarded AU rather than the post-trim IDR.
  const clearFirstTrimPts =
    firstLocalTrim > 0 && hasAccessUnitStartBefore(packets[startIdx].payload, firstLocalTrim);

  let minTs90k = Infinity;
  let minDisplayedPts90k = Infinity;
  let hasAnyPts = false;
  for (let i = startIdx; i < packets.length; i++) {
    const p = packets[i];
    const effPts = i === startIdx && clearFirstTrimPts ? null : p.pts90k;
    const effDts = i === startIdx && clearFirstTrimPts ? null : p.dts90k;
    if (effPts !== null) {
      hasAnyPts = true;
      if (effPts < minTs90k) minTs90k = effPts;
      if (i - startIdx < 16 && effPts < minDisplayedPts90k) {
        minDisplayedPts90k = effPts;
      }
    }
    if (effDts !== null) {
      if (effDts < minTs90k) minTs90k = effDts;
    }
  }
  if (!hasAnyPts || !Number.isFinite(minTs90k)) {
    return {videoPesMpeg: null, baseTs90k: null, firstDisplayedPts90k: null};
  }

  const psmHeader = buildProgramStreamMapAvc();
  const initialPack = writePackHeader90k(0);
  const pesChunks: Uint8Array[] = [initialPack, psmHeader];
  let totalBytes = initialPack.byteLength + psmHeader.byteLength;
  let lastEmittedDtsRel = -1;
  let bytesSincePack = 0;

  const emitPes = (payload: Uint8Array, pts90k: number | null, dts90k: number | null) => {
    let off = 0;
    let firstPiece = true;

    let relPts = pts90k !== null ? Math.max(0, pts90k - minTs90k) : null;
    let relDts = dts90k !== null ? Math.max(0, dts90k - minTs90k) : null;

    if (relPts !== null) {
      if (relDts === null) {
        // Explicit monotonic DTS only when PTS < previous DTS? No, leave DTS omitted unless out of order
        if (relPts <= lastEmittedDtsRel) {
          relPts = null;
        }
      } else {
        if (relDts <= lastEmittedDtsRel) {
          relDts = lastEmittedDtsRel + 1;
        }
        if (relPts < relDts) {
          relPts = relDts;
        }
        lastEmittedDtsRel = relDts;
      }
    }

    if (relPts !== null && bytesSincePack >= 16384) {
      const scr = Math.max(0, (relDts ?? relPts) - 900);
      const pack = writePackHeader90k(scr);
      pesChunks.push(pack);
      totalBytes += pack.byteLength;
      bytesSincePack = 0;
    }

    while (off < payload.byteLength) {
      const pieceLen = Math.min(65500, payload.byteLength - off);
      const usePts = firstPiece && relPts !== null;
      const useDts = usePts && relDts !== null;
      const hdrDataLen = useDts ? 10 : usePts ? 5 : 0;
      const pesLen = 3 + hdrDataLen + pieceLen;
      const pkt = new Uint8Array(6 + pesLen);
      pkt[0] = 0x00;
      pkt[1] = 0x00;
      pkt[2] = 0x01;
      pkt[3] = 0xe0;
      pkt[4] = (pesLen >> 8) & 0xff;
      pkt[5] = pesLen & 0xff;
      pkt[6] = 0x80;
      pkt[7] = useDts ? 0xc0 : usePts ? 0x80 : 0x00;
      pkt[8] = hdrDataLen;
      if (usePts && relPts !== null) {
        writePts90k(pkt, 9, relPts, useDts ? 0x03 : 0x02);
        if (useDts && relDts !== null) {
          writePts90k(pkt, 14, relDts, 0x01);
        }
      }
      pkt.set(payload.subarray(off, off + pieceLen), 9 + hdrDataLen);
      pesChunks.push(pkt);
      totalBytes += pkt.byteLength;
      bytesSincePack += pkt.byteLength;
      off += pieceLen;
      firstPiece = false;
    }
  };

  let firstPktPts = clearFirstTrimPts ? null : packets[startIdx].pts90k;
  let firstPktDts = clearFirstTrimPts ? null : packets[startIdx].dts90k;
  if (firstPktPts === null && clearFirstTrimPts) {
    // Recover timestamp from the next PES packet if available
    for (let k = startIdx + 1; k < Math.min(packets.length, startIdx + 8); k++) {
      if (packets[k].pts90k !== null) {
        firstPktPts = packets[k].pts90k;
        firstPktDts = packets[k].dts90k;
        break;
      }
    }
  }

  if (prependedSpsPps && prependedSpsPps.byteLength > 0) {
    emitPes(prependedSpsPps, firstPktPts, firstPktDts);
    firstPktPts = null;
    firstPktDts = null;
  }

  for (let i = startIdx; i < packets.length; i++) {
    const p = packets[i];
    const slice = i === startIdx && firstLocalTrim > 0 ? p.payload.subarray(firstLocalTrim) : p.payload;
    if (slice.byteLength === 0) continue;
    const pts = i === startIdx ? firstPktPts : p.pts90k;
    const dts = i === startIdx ? firstPktDts : p.dts90k;
    emitPes(slice, pts, dts);
  }

  const out = new Uint8Array(totalBytes);
  let cursor = 0;
  for (const chunk of pesChunks) {
    out.set(chunk, cursor);
    cursor += chunk.byteLength;
  }
  return {
    videoPesMpeg: out,
    baseTs90k: minTs90k,
    firstDisplayedPts90k: Number.isFinite(minDisplayedPts90k) ? minDisplayedPts90k : minTs90k,
  };
}

function estimateSnapFps(packets: ExtractedVideoPesPacket[]): number {
  let minPts = Infinity;
  let maxPts = -Infinity;
  const uniquePts = new Set<number>();
  for (const p of packets) {
    if (p.pts90k !== null) {
      uniquePts.add(p.pts90k);
      if (p.pts90k < minPts) minPts = p.pts90k;
      if (p.pts90k > maxPts) maxPts = p.pts90k;
    }
  }
  if (uniquePts.size < 4 || maxPts <= minPts) return 29.97;
  const rawFps = (uniquePts.size - 1) / ((maxPts - minPts) / 90000);
  const candidates = [23.976, 24, 25, 29.97, 30, 59.94, 60];
  let best = 29.97;
  let bestDiff = Infinity;
  for (const c of candidates) {
    const diff = Math.abs(rawFps - c);
    if (diff < bestDiff) {
      bestDiff = diff;
      best = c;
    }
  }
  return bestDiff < 2.0 ? best : 29.97;
}

/**
 * Zero-RAM File.slice() MPEG-PS PES demuxer.
 * Scans directly for 0x00 0x00 0x01 PES start codes with strict pesPacketLength boundaries:
 * - 0xE0..0xEF: slices ONLY buf.subarray(9 + headerDataLen, packetEnd) into video.h264
 * - 0xBD: slices ONLY buf.subarray(9 + headerDataLen, packetEnd) -> ATRAC3+ -> 96-byte EA3 audio.ea3
 * - Jumps pos = packetEnd after every packet so 0xBA pack / 0xBB system / 0xBE padding never enter video.h264
 */
export async function extractPsmfWindow(
  file: File,
  entry: IsoFileEntry,
  psmfInfo: PsmfHeaderInfo,
  options: {
    startSec: number;
    durationSec?: number;
    audioOrderIndex: number;
    totalDurationSec: number;
    startByteOffset?: number;
    audioLookbackBytes?: number;
  },
): Promise<PsmfDemuxResult> {
  const mpegRelStart = Math.max(0, Math.min(entry.size, psmfInfo.mpegOffset));
  const mpegRelEnd = Math.min(entry.size, mpegRelStart + psmfInfo.mpegSize);
  const mpegBytesTotal = Math.max(0, mpegRelEnd - mpegRelStart);

  let videoSliceRelStart = mpegRelStart;
  const estTotalDur = Math.max(psmfInfo.durationSec || options.totalDurationSec, 1);

  if (
    options.startByteOffset !== undefined &&
    options.startByteOffset >= entry.offset + mpegRelStart &&
    options.startByteOffset < entry.offset + mpegRelEnd
  ) {
    videoSliceRelStart = options.startByteOffset - entry.offset;
  } else if (options.startSec > 1 && mpegBytesTotal > 256 * 1024) {
    const startProbe = await probePtsAtByteOffset(file, entry, mpegRelStart, mpegRelEnd);
    const basePtsSec = startProbe?.ptsSec ?? psmfInfo.startPts90k / 90000;
    const targetPtsSec = basePtsSec + options.startSec;

    let lo = mpegRelStart;
    let hi = Math.max(mpegRelStart, mpegRelEnd - 128 * 1024);
    let guess =
      mpegRelStart +
      Math.floor(Math.min(0.98, options.startSec / estTotalDur) * mpegBytesTotal);
    guess = Math.max(lo, Math.min(hi, guess - (guess % 2048)));

    for (let step = 0; step < 4; step++) {
      const probed = await probePtsAtByteOffset(file, entry, guess, mpegRelEnd);
      if (!probed) break;
      const errSec = targetPtsSec - probed.ptsSec;
      const probedRel = probed.packOffset - entry.offset;
      if (Math.abs(errSec) <= 2.0) {
        videoSliceRelStart = Math.max(mpegRelStart, probedRel);
        break;
      }
      if (errSec > 0) lo = guess;
      else hi = guess;
      const deltaBytes = Math.round((errSec / estTotalDur) * mpegBytesTotal);
      const nextGuess = Math.max(lo, Math.min(hi, guess + deltaBytes));
      guess = nextGuess - (nextGuess % 2048);
      videoSliceRelStart = Math.max(mpegRelStart, probedRel || guess);
    }
  }

  // On continuation chunks, scan a tiny 0xBD audio lookback window before videoSliceRelStart
  // so decoded ATRAC3+ frames span `baseVideoTs90k` seamlessly with zero silence gaps at seams.
  const lookbackBytes =
    options.audioLookbackBytes && videoSliceRelStart > mpegRelStart
      ? Math.min(options.audioLookbackBytes, videoSliceRelStart - mpegRelStart)
      : 0;
  const readRelStart = videoSliceRelStart - lookbackBytes;

  const avgBytesPerSec = Math.max(240_000, mpegBytesTotal / estTotalDur);
  const windowSec = options.durationSec ?? estTotalDur;
  const byteBudget = options.durationSec
    ? Math.min(
        36 * 1024 * 1024,
        Math.max(3 * 1024 * 1024, Math.ceil((windowSec + 10) * avgBytesPerSec)),
      )
    : Math.min(48 * 1024 * 1024, mpegRelEnd - videoSliceRelStart);

  const readRelEnd = Math.min(mpegRelEnd, videoSliceRelStart + byteBudget);
  if (videoSliceRelStart >= readRelEnd) {
    return {
      videoH264: new Uint8Array(0),
      videoPesMpeg: null,
      audioEa3: null,
      audioOffsetSec: 0,
      firstVideoPtsSec: 0,
      lastVideoPtsSec: 0,
      baseVideoTs90k: null,
      detectedFps: 29.97,
      atracFrameCount: 0,
      nextPackOffset: entry.offset + mpegRelEnd,
      eofReached: true,
      avcCodecString: null,
    };
  }

  const rawBuf = await readEntrySlice(file, entry, readRelStart, readRelEnd - readRelStart);
  const raw = new Uint8Array(rawBuf);

  const videoStartLocal = findFirstPesStart(raw, lookbackBytes, raw.byteLength);
  const firstPes = lookbackBytes > 0 ? findFirstPesStart(raw, 0, raw.byteLength) : videoStartLocal;
  if (videoStartLocal < 0 || firstPes < 0) {
    return {
      videoH264: new Uint8Array(0),
      videoPesMpeg: null,
      audioEa3: null,
      audioOffsetSec: 0,
      firstVideoPtsSec: 0,
      lastVideoPtsSec: 0,
      baseVideoTs90k: null,
      detectedFps: 29.97,
      atracFrameCount: 0,
      nextPackOffset: entry.offset + readRelEnd,
      eofReached: readRelEnd >= mpegRelEnd,
      avcCodecString: null,
    };
  }

  const videoPackets: ExtractedVideoPesPacket[] = [];
  let h264BytesTotal = 0;

  const audioChunks: Array<{data: Uint8Array; pts90k: number | null}> = [];
  let audioBytesTotal = 0;

  let firstVideoPts90k: number | null = null;
  let lastVideoPts90k = 0;
  let firstAudioPts90k: number | null = null;

  let lockedVideoStreamId: number | null = null;
  const preferredTrack = psmfInfo.audioTracks[options.audioOrderIndex];
  const preferredSubId = preferredTrack
    ? Number(preferredTrack.streamIndex.split(':').pop())
    : null;
  let lockedSubstream: number | null =
    preferredSubId !== null && Number.isFinite(preferredSubId) ? preferredSubId : null;
  let detectedSubHeaderLen: number | null = null;

  let currentPackAbsOffset = entry.offset + readRelStart + videoStartLocal;
  let packVideoCount = 0;
  let packVideoBytes = 0;
  let packAudioCount = 0;
  let packAudioBytes = 0;
  let packLastVideoPts90k = 0;

  let nextPackOffset = entry.offset + readRelEnd;
  let stoppedAtGopBoundary = false;

  let pos = firstPes;
  while (pos <= raw.byteLength - 6) {
    if (raw[pos] !== 0x00 || raw[pos + 1] !== 0x00 || raw[pos + 2] !== 0x01) {
      pos++;
      continue;
    }

    const streamId = raw[pos + 3];

    if (streamId === 0xba) {
      if (pos + 14 > raw.byteLength) break;
      if ((raw[pos + 4] & 0xc0) === 0x40) {
        const stuffing = raw[pos + 13] & 0x07;
        const packLen = 14 + stuffing;
        if (pos + packLen > raw.byteLength) break;

        if (pos >= videoStartLocal) {
          currentPackAbsOffset = entry.offset + readRelStart + pos;
          packVideoCount = videoPackets.length;
          packVideoBytes = h264BytesTotal;
          packAudioCount = audioChunks.length;
          packAudioBytes = audioBytesTotal;
          packLastVideoPts90k = lastVideoPts90k;

          if (
            options.durationSec &&
            firstVideoPts90k !== null &&
            (lastVideoPts90k - firstVideoPts90k) / 90000 >= options.durationSec + 8.0
          ) {
            nextPackOffset = currentPackAbsOffset;
            stoppedAtGopBoundary = true;
            break;
          }
        }

        pos += packLen;
        continue;
      }
      if ((raw[pos + 4] & 0xf0) === 0x20) {
        if (pos >= videoStartLocal) {
          currentPackAbsOffset = entry.offset + readRelStart + pos;
          packVideoCount = videoPackets.length;
          packVideoBytes = h264BytesTotal;
          packAudioCount = audioChunks.length;
          packAudioBytes = audioBytesTotal;
          packLastVideoPts90k = lastVideoPts90k;
        }
        pos += 12;
        continue;
      }
      pos += 4;
      continue;
    }

    if (streamId < 0xbb) {
      pos += 4;
      continue;
    }

    const pesPacketLength = (raw[pos + 4] << 8) | raw[pos + 5];
    if (pesPacketLength === 0) {
      // Unbounded PES packet length (rare in PS, scan to next MPEG-PS header >= 0xB9)
      const nextStart = findNextPsStartCode(raw, pos + 6, raw.byteLength);
      if (streamId >= 0xe0 && streamId <= 0xef && pos >= videoStartLocal && pos + 9 < nextStart) {
        const flags1 = raw[pos + 6];
        const flags2 = raw[pos + 7];
        const headerDataLen = raw[pos + 8];
        const payloadStart = pos + 9 + headerDataLen;
        if ((flags1 & 0xc0) === 0x80 && payloadStart < nextStart) {
          const nalSlice = raw.subarray(payloadStart, nextStart);
          let pktPts90k: number | null = null;
          let pktDts90k: number | null = null;
          if ((flags2 & 0x80) !== 0 && headerDataLen >= 5 && pos + 14 <= nextStart) {
            pktPts90k = readPts90k(raw, pos + 9);
            if (firstVideoPts90k === null) firstVideoPts90k = pktPts90k;
            if (pktPts90k > lastVideoPts90k) lastVideoPts90k = pktPts90k;
            if ((flags2 & 0x40) !== 0 && headerDataLen >= 10 && pos + 19 <= nextStart) {
              pktDts90k = readPts90k(raw, pos + 14);
            }
          }
          videoPackets.push({
            payload: nalSlice,
            h264Start: h264BytesTotal,
            pts90k: pktPts90k,
            dts90k: pktDts90k,
          });
          h264BytesTotal += nalSlice.byteLength;
        }
      }
      pos = nextStart;
      continue;
    }

    // Avoid slicing a half-truncated final PES packet unless we reached actual EOF of the stream
    if (pos + 6 + pesPacketLength > raw.byteLength && readRelEnd < mpegRelEnd && videoPackets.length > 0) {
      nextPackOffset = currentPackAbsOffset;
      stoppedAtGopBoundary = true;
      break;
    }

    const packetEnd = Math.min(raw.byteLength, pos + 6 + pesPacketLength);

    if (streamId >= 0xe0 && streamId <= 0xef) {
      if (pos >= videoStartLocal) {
        // Lock onto primary video stream (prefer 0xE0) so multi-angle streams never interleave
        if (lockedVideoStreamId === null || (lockedVideoStreamId !== 0xe0 && streamId === 0xe0 && videoPackets.length === 0)) {
          lockedVideoStreamId = streamId;
        }
        if (streamId === lockedVideoStreamId && pos + 9 <= packetEnd) {
          const flags1 = raw[pos + 6];
          const flags2 = raw[pos + 7];
          const headerDataLen = raw[pos + 8];
          const payloadStart = pos + 9 + headerDataLen;

          if ((flags1 & 0xc0) === 0x80 && payloadStart < packetEnd) {
            const nalSlice = raw.subarray(payloadStart, packetEnd);

            // Stop cleanly right at the first clean IDR (slice 0) past durationSec
            const elapsedWindowSec =
              firstVideoPts90k !== null ? (lastVideoPts90k - firstVideoPts90k) / 90000 : 0;
            if (options.durationSec && firstVideoPts90k !== null && packVideoCount > 0 && elapsedWindowSec >= options.durationSec) {
              const requireIdr = elapsedWindowSec < options.durationSec + 6.5;
              const gopOffset = findGopBoundaryOffsetInSlice(nalSlice, requireIdr);
              if (gopOffset >= 0) {
                if (gopOffset > 0) {
                  // Complete the closing frame cleanly before handing off to the next chunk
                  const tailSlice = nalSlice.subarray(0, gopOffset);
                  videoPackets.push({
                    payload: tailSlice,
                    h264Start: h264BytesTotal,
                    pts90k: null,
                    dts90k: null,
                  });
                  h264BytesTotal += tailSlice.byteLength;
                } else {
                  videoPackets.length = packVideoCount;
                  h264BytesTotal = packVideoBytes;
                  audioChunks.length = packAudioCount;
                  audioBytesTotal = packAudioBytes;
                  lastVideoPts90k = packLastVideoPts90k;
                }
                nextPackOffset = currentPackAbsOffset;
                stoppedAtGopBoundary = true;
                break;
              }
            }

            let pktPts90k: number | null = null;
            let pktDts90k: number | null = null;
            if ((flags2 & 0x80) !== 0 && headerDataLen >= 5 && pos + 14 <= packetEnd) {
              pktPts90k = readPts90k(raw, pos + 9);
              if (firstVideoPts90k === null) firstVideoPts90k = pktPts90k;
              if (pktPts90k > lastVideoPts90k) lastVideoPts90k = pktPts90k;
              if ((flags2 & 0x40) !== 0 && headerDataLen >= 10 && pos + 19 <= packetEnd) {
                pktDts90k = readPts90k(raw, pos + 14);
              }
            }

            videoPackets.push({
              payload: nalSlice,
              h264Start: h264BytesTotal,
              pts90k: pktPts90k,
              dts90k: pktDts90k,
            });
            h264BytesTotal += nalSlice.byteLength;
          }
        }
      }
      pos = packetEnd;
      continue;
    }

    if (streamId === 0xbd) {
      // Private stream 1 (0xBD): skip 9 + headerDataLen, process ONLY [payloadStart, packetEnd)
      if (pos + 9 <= packetEnd) {
        const flags1 = raw[pos + 6];
        const flags2 = raw[pos + 7];
        const headerDataLen = raw[pos + 8];
        const payloadStart = pos + 9 + headerDataLen;

        if ((flags1 & 0xc0) === 0x80 && payloadStart + 1 < packetEnd) {
          const subId = raw[payloadStart];
          if (lockedSubstream === null && subId < 0x20) {
            lockedSubstream = subId;
          }
          const matchesSubstream =
            lockedSubstream !== null
              ? subId === lockedSubstream
              : subId < 0x20 && (subId & 0x0f) === options.audioOrderIndex;

          if (matchesSubstream) {
            let pktAudioPts90k: number | null = null;
            if ((flags2 & 0x80) !== 0 && headerDataLen >= 5 && pos + 14 <= packetEnd) {
              pktAudioPts90k = readPts90k(raw, pos + 9);
              if (firstAudioPts90k === null) firstAudioPts90k = pktAudioPts90k;
            }

            if (detectedSubHeaderLen === null) {
              for (const cand of [4, 1, 2, 3]) {
                if (
                  payloadStart + cand + 4 <= packetEnd &&
                  isValidAtrac3pHeaderAt(raw, payloadStart + cand)
                ) {
                  detectedSubHeaderLen = cand;
                  break;
                }
              }
            }

            const subHdrLen = detectedSubHeaderLen ?? 4;
            const audioStart = payloadStart + subHdrLen;
            if (audioStart < packetEnd) {
              const audioData = raw.subarray(audioStart, packetEnd);
              audioChunks.push({data: audioData, pts90k: pktAudioPts90k});
              audioBytesTotal += audioData.byteLength;
            }
          }
        }
      }
      pos = packetEnd;
      continue;
    }

    // Jump directly past all system (0xBB), PSM (0xBC), padding (0xBE), private_2 (0xBF), etc.
    pos = packetEnd;
  }

  let videoH264: Uint8Array = new Uint8Array(h264BytesTotal);
  let vCursor = 0;
  for (const pkt of videoPackets) {
    videoH264.set(pkt.payload, vCursor);
    vCursor += pkt.payload.byteLength;
  }

  // Refresh SPS/PPS from current segment if available so mid-stream parameter changes are preserved
  const segmentSpsPps = extractSpsPpsFromH264(videoH264) ?? psmfInfo.spsPpsHeader;

  // Ensure video.h264 begins cleanly at an Annex-B start code with SPS + IDR (slice 0)
  let trimmedVideoPts90k = firstVideoPts90k;
  let cleanTrimOffset = 0;
  let prependedSpsPps = false;
  if (videoH264.byteLength > 0) {
    const clean = ensureH264StartsAtSps(videoH264, segmentSpsPps);
    videoH264 = clean.bytes;
    cleanTrimOffset = clean.trimOffset;
    prependedSpsPps = clean.prependedSpsPps;
    if (clean.trimOffset > 0 && videoPackets.length > 0) {
      for (let idx = videoPackets.length - 1; idx >= 0; idx--) {
        if (videoPackets[idx].h264Start <= clean.trimOffset) {
          for (let p = idx; p < videoPackets.length; p++) {
            if (videoPackets[p].pts90k !== null) {
              trimmedVideoPts90k = videoPackets[p].pts90k;
              break;
            }
          }
          break;
        }
      }
    }
  }

  const avcCodecString = extractAvcCodecFromH264(videoH264, segmentSpsPps);

  const {videoPesMpeg, baseTs90k} = buildCleanVideoPesMpeg(
    videoPackets,
    cleanTrimOffset,
    prependedSpsPps ? segmentSpsPps : null,
  );

  // Align audio start slightly BEFORE baseTs90k so sample-accurate FFmpeg `atrim` eliminates seam gaps
  let startAudioIdx = 0;
  const alignRefTs90k = baseTs90k ?? trimmedVideoPts90k;
  if (alignRefTs90k !== null && audioChunks.length > 0) {
    const thresholdPts = alignRefTs90k - 18000; // ~200ms lookback budget
    for (let idx = 0; idx < audioChunks.length; idx++) {
      const aPts = audioChunks[idx].pts90k;
      if (aPts !== null && aPts >= thresholdPts) {
        startAudioIdx = idx;
        firstAudioPts90k = aPts;
        break;
      }
    }
  }

  let keptAudioBytes = 0;
  if (startAudioIdx === 0) {
    keptAudioBytes = audioBytesTotal;
  } else {
    for (let idx = startAudioIdx; idx < audioChunks.length; idx++) {
      keptAudioBytes += audioChunks[idx].data.byteLength;
    }
  }

  const rawAudio = new Uint8Array(keptAudioBytes);
  const chunkOffsets: Array<{start: number; end: number; pts90k: number | null}> = [];
  let aCursor = 0;
  for (let idx = startAudioIdx; idx < audioChunks.length; idx++) {
    const len = audioChunks[idx].data.byteLength;
    rawAudio.set(audioChunks[idx].data, aCursor);
    chunkOffsets.push({
      start: aCursor,
      end: aCursor + len,
      pts90k: audioChunks[idx].pts90k,
    });
    aCursor += len;
  }

  const {ea3Bytes, frameCount, syncPos, stride, sampleRate} = extractAtrac3pEa3FromStream(rawAudio);
  if (syncPos >= 0 && chunkOffsets.length > 0) {
    for (let k = 0; k < chunkOffsets.length; k++) {
      if (syncPos >= chunkOffsets[k].start && syncPos < chunkOffsets[k].end) {
        if (chunkOffsets[k].pts90k !== null) {
          firstAudioPts90k = chunkOffsets[k].pts90k;
        } else {
          // Interpolate accurately using ATRAC3+ frame stride (bytes), not PES packet count
          for (let j = k + 1; j < chunkOffsets.length; j++) {
            const jPts = chunkOffsets[j].pts90k;
            if (jPts !== null) {
              // First ATRAC3+ sync offset inside chunkOffsets[j]
              let jFirstSync = chunkOffsets[j].start;
              for (let p = chunkOffsets[j].start; p < chunkOffsets[j].end - 4; p++) {
                if (isValidAtrac3pHeaderAt(rawAudio, p)) {
                  jFirstSync = p;
                  break;
                }
              }
              const estFrameTicks90k = (2048 * 90000) / sampleRate;
              const framesBetween = Math.max(0, Math.round((jFirstSync - syncPos) / stride));
              firstAudioPts90k = Math.max(0, jPts - framesBetween * estFrameTicks90k);
              break;
            }
          }
        }
        break;
      }
    }
  }

  const hasRefTs = baseTs90k !== null || trimmedVideoPts90k !== null;
  const refVideoTs90k = baseTs90k ?? trimmedVideoPts90k ?? 0;
  const firstVideoPtsSec = (trimmedVideoPts90k ?? 0) / 90000;
  const lastVideoPtsSec = lastVideoPts90k / 90000;
  const audioOffsetSec =
    firstAudioPts90k !== null && hasRefTs
      ? Math.max(-2.0, Math.min(2.0, (firstAudioPts90k - refVideoTs90k) / 90000))
      : 0;
  const detectedFps = estimateSnapFps(videoPackets);

  const eofReached = !stoppedAtGopBoundary && readRelEnd >= mpegRelEnd;

  return {
    videoH264,
    videoPesMpeg,
    audioEa3: ea3Bytes,
    audioOffsetSec,
    firstVideoPtsSec,
    lastVideoPtsSec,
    baseVideoTs90k: baseTs90k ?? trimmedVideoPts90k ?? null,
    detectedFps,
    atracFrameCount: frameCount,
    nextPackOffset: eofReached ? entry.offset + mpegRelEnd : nextPackOffset,
    eofReached,
    avcCodecString,
  };
}

export interface ContinuousPsmfChunk {
  aus: H264AccessUnit[];
  spsList: Uint8Array[];
  ppsList: Uint8Array[];
  spsInfo: H264SpsInfo | null;
  audioEa3: Uint8Array | null;
  audioFrameCount: number;
  firstAudioPts90k: number | null;
  audioSampleRate: number;
  eof: boolean;
  bytesConsumed: number;
  totalMpegBytes: number;
}

function splitAnnexBNals(annexB: Uint8Array): Uint8Array[] {
  const out: Uint8Array[] = [];
  let i = 0;
  let nalStart = -1;
  while (i <= annexB.byteLength - 3) {
    let scLen = 0;
    if (i + 3 < annexB.byteLength && annexB[i] === 0 && annexB[i + 1] === 0 && annexB[i + 2] === 0 && annexB[i + 3] === 1) {
      scLen = 4;
    } else if (annexB[i] === 0 && annexB[i + 1] === 0 && annexB[i + 2] === 1) {
      scLen = 3;
    }
    if (scLen > 0) {
      if (nalStart >= 0 && i > nalStart) {
        out.push(annexB.slice(nalStart, i));
      }
      nalStart = i + scLen;
      i = nalStart;
      continue;
    }
    i++;
  }
  if (nalStart >= 0 && nalStart < annexB.byteLength) {
    out.push(annexB.slice(nalStart));
  }
  return out;
}

/**
 * Stateful sequential File.slice() MPEG-PS demuxer for continuous playback:
 * - Zero gaps and zero duplicated packs across chunk boundaries
 * - Carries incomplete PES packets, Annex-B NAL units, and ATRAC3+ frames across reads
 * - Preserves multi-slice H.264 frames and locked ATRAC3+ frame stride/header config
 */
export class ContinuousPsmfReader {
  private readonly file: File;
  private readonly entry: IsoFileEntry;
  public readonly psmfInfo: PsmfHeaderInfo;
  private readonly mpegRelStart: number;
  private readonly mpegRelEnd: number;
  private readonly audioOrderIndex: number;

  private cursorRel: number;
  private carryPsBytes = new Uint8Array(0);
  private syncedToFirstPack = false;

  private lockedVideoStreamId: number | null = null;
  private lockedSubstream: number | null = null;
  private detectedSubHeaderLen: number | null = null;

  private readonly auStream = new AnnexBToAccessUnitStream();

  // Continuous ATRAC3+ audio extraction state across reads
  private carryAudioRaw = new Uint8Array(0);
  private carryAudioSpans: Array<{
    start: number;
    end: number;
    pts90k: number | null;
    isFreshStart: boolean;
    consumedFromOrigin: number;
  }> = [];
  private lockedAudioCfg: {
    cfgHi: number;
    cfgLo: number;
    hdrBytes: number;
    frameSize: number;
    cfgMask: number;
    sampleRate: number;
  } | null = null;
  private emittedAudioFramesTotal = 0;

  constructor(
    file: File,
    entry: IsoFileEntry,
    psmfInfo: PsmfHeaderInfo,
    startRelOffset: number,
    audioOrderIndex: number,
  ) {
    this.file = file;
    this.entry = entry;
    this.psmfInfo = psmfInfo;
    this.mpegRelStart = Math.max(0, Math.min(entry.size, psmfInfo.mpegOffset));
    this.mpegRelEnd = Math.min(entry.size, this.mpegRelStart + psmfInfo.mpegSize);
    this.cursorRel = Math.max(this.mpegRelStart, Math.min(this.mpegRelEnd, startRelOffset));
    this.audioOrderIndex = audioOrderIndex;

    const preferredTrack = psmfInfo.audioTracks[audioOrderIndex];
    const preferredSubId = preferredTrack
      ? Number(preferredTrack.streamIndex.split(':').pop())
      : null;
    if (preferredSubId !== null && Number.isFinite(preferredSubId)) {
      this.lockedSubstream = preferredSubId;
    }

    // Seed header SPS/PPS when seeking mid-stream in case mid-file GOPs omit inline SPS/PPS
    if (psmfInfo.spsPpsHeader && startRelOffset > this.mpegRelStart) {
      for (const nal of splitAnnexBNals(psmfInfo.spsPpsHeader)) {
        const t = nal[0] & 0x1f;
        if (t === 7) {
          this.auStream.spsList.push(nal);
          if (!this.auStream.spsInfo) {
            this.auStream.spsInfo = parseH264Sps(nal);
          }
        } else if (t === 8) {
          this.auStream.ppsList.push(nal);
        }
      }
    }
  }

  public async readNextChunk(maxReadBytes = 3 * 1024 * 1024): Promise<ContinuousPsmfChunk> {
    if (this.cursorRel >= this.mpegRelEnd && this.carryPsBytes.byteLength === 0) {
      const flushedAus = this.auStream.flush();
      const tailAudio = this.extractContinuousAtracFrames([], true);
      return {
        aus: flushedAus,
        spsList: this.auStream.spsList,
        ppsList: this.auStream.ppsList,
        spsInfo: this.auStream.spsInfo,
        audioEa3: tailAudio.ea3Bytes,
        audioFrameCount: tailAudio.frameCount,
        firstAudioPts90k: tailAudio.firstAudioPts90k,
        audioSampleRate: tailAudio.sampleRate,
        eof: true,
        bytesConsumed: this.mpegRelEnd - this.mpegRelStart,
        totalMpegBytes: Math.max(1, this.mpegRelEnd - this.mpegRelStart),
      };
    }

    const readLen = Math.min(maxReadBytes, this.mpegRelEnd - this.cursorRel);
    const readBuf = readLen > 0 ? await readEntrySlice(this.file, this.entry, this.cursorRel, readLen) : new ArrayBuffer(0);
    const chunkBytes = new Uint8Array(readBuf);
    this.cursorRel += chunkBytes.byteLength;
    const isFileEof = this.cursorRel >= this.mpegRelEnd;

    let raw: Uint8Array;
    if (this.carryPsBytes.byteLength > 0) {
      raw = new Uint8Array(this.carryPsBytes.byteLength + chunkBytes.byteLength);
      raw.set(this.carryPsBytes, 0);
      raw.set(chunkBytes, this.carryPsBytes.byteLength);
      this.carryPsBytes = new Uint8Array(0);
    } else {
      raw = chunkBytes;
    }

    let pos = 0;
    if (!this.syncedToFirstPack) {
      const firstStart = findFirstPesStart(raw, 0, raw.byteLength);
      if (firstStart < 0) {
        if (!isFileEof && raw.byteLength > 16) {
          this.carryPsBytes = raw.slice(raw.byteLength - 16);
        }
        return {
          aus: isFileEof ? this.auStream.flush() : [],
          spsList: this.auStream.spsList,
          ppsList: this.auStream.ppsList,
          spsInfo: this.auStream.spsInfo,
          audioEa3: null,
          audioFrameCount: 0,
          firstAudioPts90k: null,
          audioSampleRate: this.lockedAudioCfg?.sampleRate ?? 44100,
          eof: isFileEof,
          bytesConsumed: this.cursorRel - this.mpegRelStart,
          totalMpegBytes: Math.max(1, this.mpegRelEnd - this.mpegRelStart),
        };
      }
      pos = firstStart;
      this.syncedToFirstPack = true;
    }

    const collectedAus: H264AccessUnit[] = [];
    const newAudioPieces: Array<{data: Uint8Array; pts90k: number | null}> = [];

    const scanLimit = raw.byteLength - 6;
    while (pos <= scanLimit) {
      const zeroPos = raw.indexOf(0x00, pos);
      if (zeroPos < 0 || zeroPos > scanLimit) {
        pos = zeroPos < 0 ? Math.max(pos, raw.byteLength - 5) : zeroPos;
        break;
      }
      pos = zeroPos;
      if (raw[pos + 1] !== 0x00 || raw[pos + 2] !== 0x01) {
        pos++;
        continue;
      }

      const streamId = raw[pos + 3];

      if (streamId === 0xba) {
        if (pos + 14 > raw.byteLength) {
          if (!isFileEof) {
            this.carryPsBytes = raw.slice(pos);
          }
          break;
        }
        if ((raw[pos + 4] & 0xc0) === 0x40) {
          const stuffing = raw[pos + 13] & 0x07;
          const packLen = 14 + stuffing;
          if (pos + packLen > raw.byteLength) {
            if (!isFileEof) {
              this.carryPsBytes = raw.slice(pos);
            }
            break;
          }
          pos += packLen;
          continue;
        }
        if ((raw[pos + 4] & 0xf0) === 0x20) {
          pos += 12;
          continue;
        }
        pos += 4;
        continue;
      }

      if (streamId < 0xbb) {
        pos += 4;
        continue;
      }

      const pesPacketLength = (raw[pos + 4] << 8) | raw[pos + 5];
      let packetEnd: number;
      if (pesPacketLength === 0) {
        const nextStart = findNextPsStartCode(raw, pos + 6, raw.byteLength);
        if (nextStart === raw.byteLength && !isFileEof) {
          this.carryPsBytes = raw.slice(pos);
          break;
        }
        packetEnd = nextStart;
      } else {
        if (pos + 6 + pesPacketLength > raw.byteLength && !isFileEof) {
          this.carryPsBytes = raw.slice(pos);
          break;
        }
        packetEnd = Math.min(raw.byteLength, pos + 6 + pesPacketLength);
      }

      if (streamId >= 0xe0 && streamId <= 0xef) {
        if (
          this.lockedVideoStreamId === null ||
          (this.lockedVideoStreamId !== 0xe0 && streamId === 0xe0)
        ) {
          this.lockedVideoStreamId = streamId;
        }
        if (streamId === this.lockedVideoStreamId && pos + 9 <= packetEnd) {
          const flags1 = raw[pos + 6];
          const flags2 = raw[pos + 7];
          const headerDataLen = raw[pos + 8];
          const payloadStart = pos + 9 + headerDataLen;
          if ((flags1 & 0xc0) === 0x80 && payloadStart < packetEnd) {
            let pktPts90k: number | null = null;
            let pktDts90k: number | null = null;
            if ((flags2 & 0x80) !== 0 && headerDataLen >= 5 && pos + 14 <= packetEnd) {
              pktPts90k = readPts90k(raw, pos + 9);
              if ((flags2 & 0x40) !== 0 && headerDataLen >= 10 && pos + 19 <= packetEnd) {
                pktDts90k = readPts90k(raw, pos + 14);
              }
            }
            const nalSlice = raw.subarray(payloadStart, packetEnd);
            const emitted = this.auStream.pushPesPayload(nalSlice, pktPts90k, pktDts90k);
            if (emitted.length > 0) {
              collectedAus.push(...emitted);
            }
          }
        }
      } else if (streamId === 0xbd && pos + 9 <= packetEnd) {
        const flags1 = raw[pos + 6];
        const flags2 = raw[pos + 7];
        const headerDataLen = raw[pos + 8];
        const payloadStart = pos + 9 + headerDataLen;
        if ((flags1 & 0xc0) === 0x80 && payloadStart + 1 < packetEnd) {
          const subId = raw[payloadStart];
          if (this.lockedSubstream === null && subId < 0x20) {
            this.lockedSubstream = subId;
          }
          const matches =
            this.lockedSubstream !== null
              ? subId === this.lockedSubstream
              : subId < 0x20 && (subId & 0x0f) === this.audioOrderIndex;
          if (matches) {
            let pktAudioPts90k: number | null = null;
            if ((flags2 & 0x80) !== 0 && headerDataLen >= 5 && pos + 14 <= packetEnd) {
              pktAudioPts90k = readPts90k(raw, pos + 9);
            }
            if (this.detectedSubHeaderLen === null) {
              for (const cand of [4, 1, 2, 3]) {
                if (
                  payloadStart + cand + 4 <= packetEnd &&
                  isValidAtrac3pHeaderAt(raw, payloadStart + cand)
                ) {
                  this.detectedSubHeaderLen = cand;
                  break;
                }
              }
            }
            const subHdrLen = this.detectedSubHeaderLen ?? 4;
            const audioStart = payloadStart + subHdrLen;
            if (audioStart < packetEnd) {
              newAudioPieces.push({
                data: raw.subarray(audioStart, packetEnd),
                pts90k: pktAudioPts90k,
              });
            }
          }
        }
      }

      pos = packetEnd;
    }

    // Preserve any unparsed trailing <6 bytes across reads so start codes are never cut
    if (this.carryPsBytes.byteLength === 0 && !isFileEof && pos < raw.byteLength) {
      this.carryPsBytes = raw.slice(pos);
    }

    if (isFileEof) {
      const flushed = this.auStream.flush();
      if (flushed.length > 0) {
        collectedAus.push(...flushed);
      }
    }

    const audioRes = this.extractContinuousAtracFrames(newAudioPieces, isFileEof);

    return {
      aus: collectedAus,
      spsList: this.auStream.spsList,
      ppsList: this.auStream.ppsList,
      spsInfo: this.auStream.spsInfo,
      audioEa3: audioRes.ea3Bytes,
      audioFrameCount: audioRes.frameCount,
      firstAudioPts90k: audioRes.firstAudioPts90k,
      audioSampleRate: audioRes.sampleRate,
      eof: isFileEof,
      bytesConsumed: this.cursorRel - this.mpegRelStart,
      totalMpegBytes: Math.max(1, this.mpegRelEnd - this.mpegRelStart),
    };
  }

  private extractContinuousAtracFrames(
    newPieces: Array<{data: Uint8Array; pts90k: number | null}>,
    isEof: boolean,
  ): {
    ea3Bytes: Uint8Array | null;
    frameCount: number;
    firstAudioPts90k: number | null;
    sampleRate: number;
  } {
    let addedBytes = 0;
    for (const p of newPieces) addedBytes += p.data.byteLength;
    const totalLen = this.carryAudioRaw.byteLength + addedBytes;
    if (totalLen < 12) {
      if (addedBytes > 0) {
        const merged = new Uint8Array(totalLen);
        merged.set(this.carryAudioRaw, 0);
        let w = this.carryAudioRaw.byteLength;
        for (const p of newPieces) {
          this.carryAudioSpans.push({
            start: w,
            end: w + p.data.byteLength,
            pts90k: p.pts90k,
            isFreshStart: true,
            consumedFromOrigin: 0,
          });
          merged.set(p.data, w);
          w += p.data.byteLength;
        }
        this.carryAudioRaw = merged;
      }
      if (isEof) {
        this.carryAudioRaw = new Uint8Array(0);
        this.carryAudioSpans = [];
      }
      return {
        ea3Bytes: null,
        frameCount: 0,
        firstAudioPts90k: null,
        sampleRate: this.lockedAudioCfg?.sampleRate ?? 44100,
      };
    }

    const combined = new Uint8Array(totalLen);
    combined.set(this.carryAudioRaw, 0);
    const spans: Array<{
      start: number;
      end: number;
      pts90k: number | null;
      isFreshStart: boolean;
      consumedFromOrigin: number;
    }> = [...this.carryAudioSpans];
    let w = this.carryAudioRaw.byteLength;
    for (const p of newPieces) {
      spans.push({
        start: w,
        end: w + p.data.byteLength,
        pts90k: p.pts90k,
        isFreshStart: true,
        consumedFromOrigin: 0,
      });
      combined.set(p.data, w);
      w += p.data.byteLength;
    }

    // Lock ATRAC3+ sync & frame geometry once on the first valid audio chunk
    if (!this.lockedAudioCfg) {
      let bestSyncPos = -1;
      let bestHdrBytes = 8;
      let bestScore = -1;
      let bestFrameSize = 688;
      let bestCfgMask = 0;

      const searchLimit = Math.min(combined.byteLength - 12, 32768);
      for (let i = 0; i <= searchLimit; i++) {
        const info = isValidAtrac3pHeaderAt(combined, i);
        if (!info) continue;
        const formatMask = info.cfgWord & 0xfc00;
        for (const candidateHdr of [8, 4, 0]) {
          const stride = candidateHdr + info.frameSize;
          if (i + stride + 4 > combined.byteLength) continue;
          let score = 0;
          for (let step = 1; step <= 16; step++) {
            const probePos = i + step * stride;
            if (probePos + 4 > combined.byteLength) break;
            const probeInfo = isValidAtrac3pHeaderAt(combined, probePos);
            if (
              probeInfo &&
              probeInfo.frameSize === info.frameSize &&
              (probeInfo.cfgWord & 0xfc00) === formatMask
            ) {
              score++;
            } else {
              break;
            }
          }
          const weightedScore =
            score * 10 + (candidateHdr === 8 ? 3 : 0) + (combined[i + 1] === 0xd0 ? 2 : 0);
          if (score >= 1 && weightedScore > bestScore) {
            bestScore = weightedScore;
            bestSyncPos = i;
            bestHdrBytes = candidateHdr;
            bestFrameSize = info.frameSize;
            bestCfgMask = formatMask;
          }
        }
        if (bestScore >= 163) break;
      }

      if (bestSyncPos < 0) {
        // Carry buffer until enough bytes arrive to detect sync
        if (!isEof) {
          this.carryAudioRaw = combined;
          this.carryAudioSpans = spans;
        } else {
          this.carryAudioRaw = new Uint8Array(0);
          this.carryAudioSpans = [];
        }
        return {ea3Bytes: null, frameCount: 0, firstAudioPts90k: null, sampleRate: 44100};
      }

      const cfgHi = combined[bestSyncPos + 2];
      const cfgLo = combined[bestSyncPos + 3];
      const srateIdx = ((cfgHi << 8) | cfgLo) >> 13;
      this.lockedAudioCfg = {
        cfgHi,
        cfgLo,
        hdrBytes: bestHdrBytes,
        frameSize: bestFrameSize,
        cfgMask: bestCfgMask,
        sampleRate: OMA_SAMPLE_RATES[srateIdx & 0x07] || 44100,
      };
      // Advance cursor directly to bestSyncPos on the very first detection
      const trimmedSpans = spans
        .filter((s) => s.end > bestSyncPos)
        .map((s) => {
          const skipped = Math.max(0, bestSyncPos - s.start);
          return {
            start: Math.max(0, s.start - bestSyncPos),
            end: s.end - bestSyncPos,
            pts90k: s.pts90k,
            isFreshStart: s.isFreshStart && skipped === 0,
            consumedFromOrigin: s.consumedFromOrigin + skipped,
          };
        });
      return this.extractLockedFrames(combined.subarray(bestSyncPos), trimmedSpans, isEof);
    }

    return this.extractLockedFrames(combined, spans, isEof);
  }

  private extractLockedFrames(
    combined: Uint8Array,
    spans: Array<{
      start: number;
      end: number;
      pts90k: number | null;
      isFreshStart: boolean;
      consumedFromOrigin: number;
    }>,
    isEof: boolean,
  ): {
    ea3Bytes: Uint8Array | null;
    frameCount: number;
    firstAudioPts90k: number | null;
    sampleRate: number;
  } {
    const cfg = this.lockedAudioCfg!;
    const stride = cfg.hdrBytes + cfg.frameSize;
    const frames: Uint8Array[] = [];
    const frameOffsets: number[] = [];
    let firstFramePos = -1;
    let cursor = 0;

    while (cursor + stride <= combined.byteLength) {
      const curInfo = isValidAtrac3pHeaderAt(combined, cursor);
      if (
        !curInfo ||
        curInfo.frameSize !== cfg.frameSize ||
        (curInfo.cfgWord & 0xfc00) !== cfg.cfgMask
      ) {
        let resync = -1;
        for (let j = cursor + 1; j <= combined.byteLength - 4; j++) {
          const cand = isValidAtrac3pHeaderAt(combined, j);
          if (cand && cand.frameSize === cfg.frameSize && (cand.cfgWord & 0xfc00) === cfg.cfgMask) {
            if (j + stride + 4 > combined.byteLength) {
              resync = j;
              break;
            }
            const nextCand = isValidAtrac3pHeaderAt(combined, j + stride);
            if (
              nextCand &&
              nextCand.frameSize === cfg.frameSize &&
              (nextCand.cfgWord & 0xfc00) === cfg.cfgMask
            ) {
              resync = j;
              break;
            }
          }
        }
        if (resync < 0) {
          cursor = Math.max(cursor, combined.byteLength - 4);
          break;
        }
        cursor = resync;
        if (cursor + stride > combined.byteLength) break;
      }

      if (firstFramePos < 0) firstFramePos = cursor;
      frameOffsets.push(cursor);
      const payloadStart = cursor + cfg.hdrBytes;
      frames.push(combined.subarray(payloadStart, payloadStart + cfg.frameSize));
      cursor += stride;
    }

    // Carry unconsumed partial frame bytes + shifted spans to next read
    if (!isEof && cursor < combined.byteLength) {
      this.carryAudioRaw = combined.slice(cursor);
      this.carryAudioSpans = spans
        .filter((s) => s.end > cursor)
        .map((s) => {
          const skipped = Math.max(0, cursor - s.start);
          return {
            start: Math.max(0, s.start - cursor),
            end: s.end - cursor,
            pts90k: s.pts90k,
            isFreshStart: s.isFreshStart && skipped === 0,
            consumedFromOrigin: s.consumedFromOrigin + skipped,
          };
        });
    } else {
      this.carryAudioRaw = new Uint8Array(0);
      this.carryAudioSpans = [];
    }

    if (frames.length === 0) {
      return {
        ea3Bytes: null,
        frameCount: 0,
        firstAudioPts90k: null,
        sampleRate: cfg.sampleRate,
      };
    }

    let firstAudioPts90k: number | null = null;
    if (firstFramePos >= 0 && spans.length > 0) {
      const estFrameTicks = (2048 * 90000) / cfg.sampleRate;

      // Prefer an untouched PES span whose start aligns cleanly with a PES packet header (zero carry bias)
      for (let k = 0; k < spans.length; k++) {
        const sp = spans[k];
        if (!sp.isFreshStart || sp.pts90k === null) continue;
        const firstIdxInSpan = frameOffsets.findIndex((off) => off >= sp.start && off < sp.end);
        if (firstIdxInSpan >= 0) {
          firstAudioPts90k = Math.max(0, sp.pts90k - firstIdxInSpan * estFrameTicks);
          break;
        }
      }

      // Fallback if this tiny read fell entirely inside carried bytes
      if (firstAudioPts90k === null) {
        for (let k = 0; k < spans.length; k++) {
          const sp = spans[k];
          if (firstFramePos >= sp.start && firstFramePos < sp.end && sp.pts90k !== null) {
            const consumedFrames = Math.round(sp.consumedFromOrigin / stride);
            firstAudioPts90k = sp.pts90k + consumedFrames * estFrameTicks;
            break;
          }
        }
      }
    }

    const header = buildOmaEa3Header(cfg.cfgHi, cfg.cfgLo);
    const ea3Bytes = new Uint8Array(header.byteLength + frames.length * cfg.frameSize);
    ea3Bytes.set(header, 0);
    let outPos = header.byteLength;
    for (const f of frames) {
      ea3Bytes.set(f, outPos);
      outPos += f.byteLength;
    }
    this.emittedAudioFramesTotal += frames.length;

    return {
      ea3Bytes,
      frameCount: frames.length,
      firstAudioPts90k,
      sampleRate: cfg.sampleRate,
    };
  }
}

export async function createContinuousPsmfReader(
  file: File,
  entry: IsoFileEntry,
  psmfInfo: PsmfHeaderInfo,
  options: {
    startSec: number;
    audioOrderIndex: number;
    totalDurationSec: number;
  },
): Promise<ContinuousPsmfReader> {
  const mpegRelStart = Math.max(0, Math.min(entry.size, psmfInfo.mpegOffset));
  const mpegRelEnd = Math.min(entry.size, mpegRelStart + psmfInfo.mpegSize);
  const mpegBytesTotal = Math.max(0, mpegRelEnd - mpegRelStart);
  const estTotalDur = Math.max(psmfInfo.durationSec || options.totalDurationSec, 1);

  let startRelOffset = mpegRelStart;
  if (options.startSec > 1 && mpegBytesTotal > 256 * 1024) {
    const startProbe = await probePtsAtByteOffset(file, entry, mpegRelStart, mpegRelEnd);
    const basePtsSec = startProbe?.ptsSec ?? psmfInfo.startPts90k / 90000;
    const targetPtsSec = basePtsSec + options.startSec;

    let lo = mpegRelStart;
    let hi = Math.max(mpegRelStart, mpegRelEnd - 128 * 1024);
    let guess =
      mpegRelStart +
      Math.floor(Math.min(0.98, options.startSec / estTotalDur) * mpegBytesTotal);
    guess = Math.max(lo, Math.min(hi, guess - (guess % 2048)));

    for (let step = 0; step < 5; step++) {
      const probed = await probePtsAtByteOffset(file, entry, guess, mpegRelEnd);
      if (!probed) break;
      const errSec = targetPtsSec - probed.ptsSec;
      const probedRel = probed.packOffset - entry.offset;
      if (Math.abs(errSec) <= 1.2) {
        startRelOffset = Math.max(mpegRelStart, probedRel);
        break;
      }
      if (errSec > 0) lo = guess;
      else hi = guess;
      const deltaBytes = Math.round((errSec / estTotalDur) * mpegBytesTotal);
      const nextGuess = Math.max(lo, Math.min(hi, guess + deltaBytes));
      guess = nextGuess - (nextGuess % 2048);
      startRelOffset = Math.max(mpegRelStart, probedRel || guess);
    }
  }

  return new ContinuousPsmfReader(file, entry, psmfInfo, startRelOffset, options.audioOrderIndex);
}

