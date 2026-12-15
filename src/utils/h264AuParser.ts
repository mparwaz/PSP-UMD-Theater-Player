export interface H264SpsInfo {
  width: number;
  height: number;
  codecString: string;
  fps: number | null;
  profileIdc: number;
  constraintFlags: number;
  levelIdc: number;
  chromaFormatIdc: number;
  bitDepthLumaMinus8: number;
  bitDepthChromaMinus8: number;
  separateColourPlaneFlag: boolean;
  log2MaxFrameNumMinus4: number;
  frameMbsOnlyFlag: boolean;
  picOrderCntType: number;
  log2MaxPicOrderCntLsbMinus4: number;
  deltaPicOrderAlwaysZeroFlag: boolean;
}

export interface H264AccessUnit {
  /** Sample payload in AVCC format (4-byte big-endian NAL lengths, no start codes) */
  avccData: Uint8Array<ArrayBuffer>;
  /** Raw Annex-B bytes of SPS/PPS seen on or before this AU (without start codes) */
  spsList: Uint8Array[];
  ppsList: Uint8Array[];
  /** Stream-level PTS/DTS parsed from PES header (90 kHz, null if absent) */
  pesPts90k: number | null;
  pesDts90k: number | null;
  /** Assigned normalized 90 kHz timestamps (set by timestamp assigner) */
  dts90k: number;
  pts90k: number;
  duration90k: number;
  /** True for IDR (nalType 5) */
  isIdr: boolean;
  /** True for Intra picture (IDR or I/SI slice at first_mb_in_slice === 0) */
  isIntra: boolean;
  /** H.264 slice type % 5 of first VCL slice (0=P, 1=B, 2=I, 3=SP, 4=SI) */
  sliceType: number | null;
}

class BitReader {
  private readonly data: Uint8Array;
  private bitPos = 0;

  constructor(data: Uint8Array) {
    this.data = data;
  }

  public get bitsRemaining(): number {
    return this.data.byteLength * 8 - this.bitPos;
  }

  public readBits(n: number): number {
    let val = 0;
    for (let i = 0; i < n; i++) {
      if (this.bitPos >= this.data.byteLength * 8) return val;
      const byteIdx = this.bitPos >> 3;
      const bitIdx = 7 - (this.bitPos & 7);
      val = val * 2 + ((this.data[byteIdx] >> bitIdx) & 1);
      this.bitPos++;
    }
    return val;
  }

  public readBit(): number {
    return this.readBits(1);
  }

  public readUe(): number {
    let leadingZeros = 0;
    while (this.bitsRemaining > 0 && this.readBit() === 0) {
      leadingZeros++;
      if (leadingZeros > 31) return 0;
    }
    if (leadingZeros === 0) return 0;
    return (1 << leadingZeros) - 1 + this.readBits(leadingZeros);
  }

  public readSe(): number {
    const codeNum = this.readUe();
    if (codeNum === 0) return 0;
    const sign = (codeNum & 1) !== 0 ? 1 : -1;
    return sign * Math.ceil(codeNum / 2);
  }
}

/**
 * Strips Annex-B emulation prevention bytes (`00 00 03` -> `00 00`) into RBSP bytes.
 */
export function ebspToRbsp(nal: Uint8Array, maxOutputBytes = nal.byteLength): Uint8Array {
  const limit = Math.min(nal.byteLength, maxOutputBytes * 2);
  const out = new Uint8Array(Math.min(nal.byteLength, maxOutputBytes));
  let w = 0;
  for (let i = 0; i < limit && w < out.byteLength; i++) {
    if (i >= 2 && nal[i] === 0x03 && nal[i - 1] === 0x00 && nal[i - 2] === 0x00) {
      continue;
    }
    out[w++] = nal[i];
  }
  return out.subarray(0, w);
}

const HIGH_PROFILE_IDCS = new Set([100, 110, 122, 244, 44, 83, 86, 118, 128, 138, 139, 134, 135]);

function skipScalingList(reader: BitReader, sizeOfScalingList: number): void {
  let lastScale = 8;
  let nextScale = 8;
  for (let j = 0; j < sizeOfScalingList; j++) {
    if (nextScale !== 0) {
      const deltaScale = reader.readSe();
      nextScale = (lastScale + deltaScale + 256) % 256;
    }
    lastScale = nextScale === 0 ? lastScale : nextScale;
  }
}

/**
 * Parses an H.264 SPS NAL unit (without Annex-B start code) for exact pixel dimensions,
 * profile/level codec string, VUI frame rate, and slice-header bit widths.
 */
export function parseH264Sps(spsNal: Uint8Array): H264SpsInfo | null {
  if (spsNal.byteLength < 5) return null;
  const rbsp = ebspToRbsp(spsNal.subarray(1));
  if (rbsp.byteLength < 4) return null;

  const profileIdc = rbsp[0];
  const constraintFlags = rbsp[1];
  const levelIdc = rbsp[2];
  const codecString =
    `avc1.${profileIdc.toString(16).padStart(2, '0').toUpperCase()}` +
    `${constraintFlags.toString(16).padStart(2, '0').toUpperCase()}` +
    `${levelIdc.toString(16).padStart(2, '0').toUpperCase()}`;

  const reader = new BitReader(rbsp.subarray(3));
  reader.readUe(); // seq_parameter_set_id

  let chromaFormatIdc = 1;
  let separateColourPlaneFlag = false;
  let bitDepthLumaMinus8 = 0;
  let bitDepthChromaMinus8 = 0;

  if (HIGH_PROFILE_IDCS.has(profileIdc)) {
    chromaFormatIdc = reader.readUe();
    if (chromaFormatIdc === 3) {
      separateColourPlaneFlag = reader.readBit() === 1;
    }
    bitDepthLumaMinus8 = reader.readUe();
    bitDepthChromaMinus8 = reader.readUe();
    reader.readBit(); // qpprime_y_zero_transform_bypass_flag
    const seqScalingMatrixPresentFlag = reader.readBit();
    if (seqScalingMatrixPresentFlag) {
      const count = chromaFormatIdc !== 3 ? 8 : 12;
      for (let i = 0; i < count; i++) {
        if (reader.readBit() === 1) {
          skipScalingList(reader, i < 6 ? 16 : 64);
        }
      }
    }
  }

  const log2MaxFrameNumMinus4 = Math.min(12, reader.readUe());
  const picOrderCntType = reader.readUe();
  let log2MaxPicOrderCntLsbMinus4 = 0;
  let deltaPicOrderAlwaysZeroFlag = false;

  if (picOrderCntType === 0) {
    log2MaxPicOrderCntLsbMinus4 = Math.min(12, reader.readUe());
  } else if (picOrderCntType === 1) {
    deltaPicOrderAlwaysZeroFlag = reader.readBit() === 1;
    reader.readSe(); // offset_for_non_ref_pic
    reader.readSe(); // offset_for_top_to_bottom_field
    const cycleLen = reader.readUe();
    for (let i = 0; i < Math.min(cycleLen, 256); i++) {
      reader.readSe();
    }
  }

  reader.readUe(); // max_num_ref_frames
  reader.readBit(); // gaps_in_frame_num_value_allowed_flag

  const picWidthInMbsMinus1 = reader.readUe();
  const picHeightInMapUnitsMinus1 = reader.readUe();
  const frameMbsOnlyFlag = reader.readBit() === 1;
  if (!frameMbsOnlyFlag) {
    reader.readBit(); // mb_adaptive_frame_field_flag
  }
  reader.readBit(); // direct_8x8_inference_flag

  const frameCroppingFlag = reader.readBit() === 1;
  let cropLeft = 0;
  let cropRight = 0;
  let cropTop = 0;
  let cropBottom = 0;
  if (frameCroppingFlag) {
    cropLeft = reader.readUe();
    cropRight = reader.readUe();
    cropTop = reader.readUe();
    cropBottom = reader.readUe();
  }

  const chromaArrayType = separateColourPlaneFlag ? 0 : chromaFormatIdc;
  const subWidthC = chromaArrayType === 1 || chromaArrayType === 2 ? 2 : 1;
  const subHeightC = chromaArrayType === 1 ? 2 : 1;
  const cropUnitX = chromaArrayType === 0 ? 1 : subWidthC;
  const cropUnitY = (chromaArrayType === 0 ? 1 : subHeightC) * (frameMbsOnlyFlag ? 1 : 2);

  const rawWidth = (picWidthInMbsMinus1 + 1) * 16 - (cropLeft + cropRight) * cropUnitX;
  const rawHeight =
    (frameMbsOnlyFlag ? 1 : 2) * (picHeightInMapUnitsMinus1 + 1) * 16 -
    (cropTop + cropBottom) * cropUnitY;

  const width = rawWidth >= 64 && rawWidth <= 4096 ? rawWidth : 720;
  const height = rawHeight >= 64 && rawHeight <= 4096 ? rawHeight : 480;

  let fps: number | null = null;
  const vuiPresentFlag = reader.bitsRemaining > 0 && reader.readBit() === 1;
  if (vuiPresentFlag && reader.bitsRemaining > 10) {
    const aspectRatioInfoPresent = reader.readBit() === 1;
    if (aspectRatioInfoPresent) {
      const aspectRatioIdc = reader.readBits(8);
      if (aspectRatioIdc === 255) {
        reader.readBits(32); // sar_width + sar_height
      }
    }
    if (reader.readBit() === 1) reader.readBit(); // overscan
    if (reader.readBit() === 1) {
      reader.readBits(4); // video_format + full_range
      if (reader.readBit() === 1) reader.readBits(24);
    }
    if (reader.readBit() === 1) {
      reader.readUe();
      reader.readUe();
    }
    if (reader.readBit() === 1 && reader.bitsRemaining >= 65) {
      const numUnitsInTick = reader.readBits(32);
      const timeScale = reader.readBits(32);
      if (numUnitsInTick > 0 && timeScale > 0) {
        const calc = timeScale / (2 * numUnitsInTick);
        if (calc >= 10 && calc <= 120) {
          fps = Math.round(calc * 1000) / 1000;
        }
      }
    }
  }

  return {
    width,
    height,
    codecString,
    fps,
    profileIdc,
    constraintFlags,
    levelIdc,
    chromaFormatIdc,
    bitDepthLumaMinus8,
    bitDepthChromaMinus8,
    separateColourPlaneFlag,
    log2MaxFrameNumMinus4,
    frameMbsOnlyFlag,
    picOrderCntType,
    log2MaxPicOrderCntLsbMinus4,
    deltaPicOrderAlwaysZeroFlag,
  };
}

interface ParsedSliceHeader {
  firstMbInSlice: number;
  sliceType: number;
  ppsId: number;
  frameNum: number;
  fieldPicFlag: number;
  bottomFieldFlag: number;
}

function parseSliceHeaderQuick(nal: Uint8Array, sps: H264SpsInfo | null): ParsedSliceHeader {
  const rbsp = ebspToRbsp(nal.subarray(1, Math.min(nal.byteLength, 24)), 20);
  const reader = new BitReader(rbsp);
  const firstMbInSlice = reader.readUe();
  const sliceType = reader.readUe() % 5;
  const ppsId = reader.readUe();

  let frameNum = 0;
  let fieldPicFlag = 0;
  let bottomFieldFlag = 0;
  if (sps) {
    if (sps.separateColourPlaneFlag) {
      reader.readBits(2);
    }
    frameNum = reader.readBits(sps.log2MaxFrameNumMinus4 + 4);
    if (!sps.frameMbsOnlyFlag) {
      fieldPicFlag = reader.readBit();
      if (fieldPicFlag) {
        bottomFieldFlag = reader.readBit();
      }
    }
  }

  return {
    firstMbInSlice,
    sliceType,
    ppsId,
    frameNum,
    fieldPicFlag,
    bottomFieldFlag,
  };
}

/**
 * Builds a valid ISO/IEC 14496-15 AVCDecoderConfigurationRecord (`avcC` payload bytes).
 */
export function buildAvcDecoderConfigRecord(
  spsList: Uint8Array[],
  ppsList: Uint8Array[],
  spsInfo: H264SpsInfo | null,
): ArrayBuffer {
  const validSps = spsList.filter((s) => s.byteLength >= 4);
  const validPps = ppsList.filter((p) => p.byteLength >= 2);
  const firstSps = validSps[0];
  const profileIdc = spsInfo?.profileIdc ?? firstSps[1] ?? 77;
  const constraintFlags = spsInfo?.constraintFlags ?? firstSps[2] ?? 64;
  const levelIdc = spsInfo?.levelIdc ?? firstSps[3] ?? 30;
  const includeHighExt = HIGH_PROFILE_IDCS.has(profileIdc);

  let size = 7 + (includeHighExt ? 4 : 0);
  for (const s of validSps.slice(0, 31)) size += 2 + s.byteLength;
  for (const p of validPps.slice(0, 255)) size += 2 + p.byteLength;

  const buf = new ArrayBuffer(size);
  const out = new Uint8Array(buf);
  let o = 0;
  out[o++] = 1; // configurationVersion
  out[o++] = profileIdc;
  out[o++] = constraintFlags;
  out[o++] = levelIdc;
  out[o++] = 0xff; // 4-byte NAL lengths (lengthSizeMinusOne = 3)

  const usedSps = validSps.slice(0, 31);
  out[o++] = 0xe0 | usedSps.length;
  for (const s of usedSps) {
    out[o++] = (s.byteLength >> 8) & 0xff;
    out[o++] = s.byteLength & 0xff;
    out.set(s, o);
    o += s.byteLength;
  }

  const usedPps = validPps.slice(0, 255);
  out[o++] = usedPps.length;
  for (const p of usedPps) {
    out[o++] = (p.byteLength >> 8) & 0xff;
    out[o++] = p.byteLength & 0xff;
    out.set(p, o);
    o += p.byteLength;
  }

  if (includeHighExt) {
    out[o++] = 0xfc | ((spsInfo?.chromaFormatIdc ?? 1) & 0x03);
    out[o++] = 0xf8 | ((spsInfo?.bitDepthLumaMinus8 ?? 0) & 0x07);
    out[o++] = 0xf8 | ((spsInfo?.bitDepthChromaMinus8 ?? 0) & 0x07);
    out[o++] = 0; // numOfSequenceParameterSetExt
  }

  return buf;
}

/**
 * Ensures an AVCC-formatted H.264 Access Unit begins with length-prefixed SPS (NAL type 7)
 * and PPS (NAL type 8) NAL units on IDR/sync keyframes so hardware decoders never stall
 * across SourceBuffer evictions, seeks, or playback rate changes.
 */
export function ensureInBandSpsPps(
  avccData: Uint8Array<ArrayBuffer>,
  spsList: Uint8Array[],
  ppsList: Uint8Array[],
): Uint8Array<ArrayBuffer> {
  if (avccData.byteLength < 5) return avccData;
  const firstNalType = avccData[4] & 0x1f;
  if (firstNalType === 7) return avccData;

  const validSps = spsList.filter((s) => s.byteLength >= 4);
  const validPps = ppsList.filter((p) => p.byteLength >= 2);
  if (validSps.length === 0 || validPps.length === 0) return avccData;

  let prefixBytes = 0;
  for (const s of validSps) prefixBytes += 4 + s.byteLength;
  for (const p of validPps) prefixBytes += 4 + p.byteLength;

  const outBuf = new ArrayBuffer(prefixBytes + avccData.byteLength);
  const out = new Uint8Array(outBuf);
  let w = 0;

  for (const s of validSps) {
    const len = s.byteLength;
    out[w++] = (len >>> 24) & 0xff;
    out[w++] = (len >>> 16) & 0xff;
    out[w++] = (len >>> 8) & 0xff;
    out[w++] = len & 0xff;
    out.set(s, w);
    w += len;
  }

  for (const p of validPps) {
    const len = p.byteLength;
    out[w++] = (len >>> 24) & 0xff;
    out[w++] = (len >>> 16) & 0xff;
    out[w++] = (len >>> 8) & 0xff;
    out[w++] = len & 0xff;
    out.set(p, w);
    w += len;
  }

  out.set(avccData, w);
  return out;
}

function uint8Equals(a: Uint8Array, b: Uint8Array): boolean {
  if (a.byteLength !== b.byteLength) return false;
  for (let i = 0; i < a.byteLength; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

interface PesTimestampSpan {
  start: number;
  end: number;
  pts90k: number | null;
  dts90k: number | null;
  consumed?: boolean;
}

/**
 * Stateful cross-PES and cross-chunk H.264 Annex-B -> Access Unit parser.
 * Never breaks split start codes (`00 00 00 01`), preserves multi-slice frames as single
 * Access Units, and maps ISO 13818-1 PES PTS/DTS strictly to the AU starting in each PES packet.
 */
export class AnnexBToAccessUnitStream {
  private pending = new Uint8Array(0);
  private pendingBaseOffset = 0;
  private totalFedBytes = 0;
  private readonly pesSpans: PesTimestampSpan[] = [];

  private currentNals: Uint8Array[] = [];
  private currentAuHasVcl = false;
  private currentAuIsIdr = false;
  private currentAuIsIntra = false;
  private currentAuFirstSliceType: number | null = null;
  private currentAuFirstSliceHeader: ParsedSliceHeader | null = null;
  private currentAuLastNalType = -1;
  private currentAuStartOffset = -1;
  private currentAuFirstVclOffset = -1;

  public spsList: Uint8Array[] = [];
  public ppsList: Uint8Array[] = [];
  public spsInfo: H264SpsInfo | null = null;

  private lastAssignedDts90k = -1;
  private lastAnchorDts90k = -1;
  private framesSinceAnchor = 0;
  private hasSeenPesDts = false;
  private readonly pendingDecodePtsPool: number[] = [];
  private estimatedStep90k = 3003; // Default 29.97fps, refined automatically from SPS VUI & PES PTS

  private pendingTimestampAus: H264AccessUnit[] = [];

  public pushPesPayload(payload: Uint8Array, pts90k: number | null, dts90k: number | null): H264AccessUnit[] {
    if (payload.byteLength === 0) return [];
    const spanStart = this.totalFedBytes;
    const spanEnd = spanStart + payload.byteLength;
    this.totalFedBytes = spanEnd;
    if (pts90k !== null || dts90k !== null) {
      this.pesSpans.push({start: spanStart, end: spanEnd, pts90k, dts90k});
    }

    const merged = new Uint8Array(this.pending.byteLength + payload.byteLength);
    merged.set(this.pending, 0);
    merged.set(payload, this.pending.byteLength);
    this.pending = merged;

    const extracted = this.extractCompleteNals(false);
    if (extracted.length > 0) {
      this.pendingTimestampAus.push(...extracted);
    }
    this.pruneConsumedSpans();

    const readyCount = Math.max(0, this.pendingTimestampAus.length - 6);
    if (readyCount === 0) return [];
    this.assignTimestamps(this.pendingTimestampAus, readyCount);
    return this.pendingTimestampAus.splice(0, readyCount);
  }

  public flush(): H264AccessUnit[] {
    const out = this.extractCompleteNals(true);
    const tailAu = this.finalizeCurrentAu();
    if (tailAu) out.push(tailAu);
    if (out.length > 0) {
      this.pendingTimestampAus.push(...out);
    }
    const total = this.pendingTimestampAus.length;
    if (total === 0) return [];
    this.assignTimestamps(this.pendingTimestampAus, total);
    return this.pendingTimestampAus.splice(0, total);
  }

  private pruneConsumedSpans(): void {
    const keepFrom =
      this.currentAuStartOffset >= 0
        ? Math.min(this.pendingBaseOffset, this.currentAuStartOffset)
        : this.pendingBaseOffset;
    while (this.pesSpans.length > 0 && this.pesSpans[0].end <= keepFrom) {
      this.pesSpans.shift();
    }
  }

  private insertDecodePoolPts(pts90k: number): void {
    // Sorted insertion into small lookahead pool
    let idx = this.pendingDecodePtsPool.length;
    while (idx > 0 && this.pendingDecodePtsPool[idx - 1] > pts90k) {
      idx--;
    }
    this.pendingDecodePtsPool.splice(idx, 0, pts90k);
  }

  private findTimestampsForAu(startOff: number, vclOff: number): {
    pts90k: number | null;
    dts90k: number | null;
  } {
    for (const span of this.pesSpans) {
      if (
        !span.consumed &&
        startOff >= span.start &&
        startOff < span.end &&
        (span.pts90k !== null || span.dts90k !== null)
      ) {
        span.consumed = true;
        return {pts90k: span.pts90k, dts90k: span.dts90k};
      }
    }
    if (vclOff >= 0 && vclOff !== startOff) {
      for (const span of this.pesSpans) {
        if (
          !span.consumed &&
          vclOff >= span.start &&
          vclOff < span.end &&
          (span.pts90k !== null || span.dts90k !== null)
        ) {
          span.consumed = true;
          return {pts90k: span.pts90k, dts90k: span.dts90k};
        }
      }
    }
    return {pts90k: null, dts90k: null};
  }

  private extractCompleteNals(isEof: boolean): H264AccessUnit[] {
    const buf = this.pending;
    const len = buf.byteLength;
    const completedAus: H264AccessUnit[] = [];

    // Locate first start code (3- or 4-byte) using native SIMD indexOf
    let firstScPos = -1;
    let firstScLen = 0;
    let searchIdx = 0;
    while (searchIdx <= len - 4) {
      const zeroIdx = buf.indexOf(0x00, searchIdx);
      if (zeroIdx < 0 || zeroIdx > len - 4) break;
      if (buf[zeroIdx + 1] === 0x00) {
        if (zeroIdx + 3 < len && buf[zeroIdx + 2] === 0x00 && buf[zeroIdx + 3] === 0x01) {
          firstScPos = zeroIdx;
          firstScLen = 4;
          break;
        }
        if (buf[zeroIdx + 2] === 0x01) {
          firstScPos = zeroIdx;
          firstScLen = 3;
          break;
        }
      }
      searchIdx = zeroIdx + 1;
    }

    if (firstScPos < 0) {
      if (isEof) {
        this.pendingBaseOffset += len;
        this.pending = new Uint8Array(0);
      } else if (len > 4) {
        // Keep last 4 bytes in case start code straddles chunk boundary
        const drop = len - 4;
        this.pendingBaseOffset += drop;
        this.pending = buf.slice(drop);
      }
      return completedAus;
    }

    let nalStart = firstScPos + firstScLen;
    let nalScAbsOffset = this.pendingBaseOffset + firstScPos;
    let scanPos = nalStart;
    const scanLimit = len - (isEof ? 3 : 4);

    while (scanPos <= scanLimit) {
      const zeroPos = buf.indexOf(0x00, scanPos);
      if (zeroPos < 0 || zeroPos > scanLimit) break;
      scanPos = zeroPos;
      if (buf[scanPos + 1] === 0x00) {
        let nextScPos = -1;
        let nextScLen = 0;
        if (scanPos > nalStart && buf[scanPos - 1] === 0x00 && buf[scanPos + 2] === 0x01) {
          // 4-byte start code starting at scanPos - 1
          nextScPos = scanPos - 1;
          nextScLen = 4;
        } else if (
          scanPos + 3 < len &&
          buf[scanPos + 2] === 0x00 &&
          buf[scanPos + 3] === 0x01
        ) {
          nextScPos = scanPos;
          nextScLen = 4;
        } else if (buf[scanPos + 2] === 0x01) {
          nextScPos = scanPos;
          nextScLen = 3;
        }

        if (nextScPos >= nalStart) {
          const nalBytes = buf.slice(nalStart, nextScPos);
          this.pushNalUnit(nalBytes, nalScAbsOffset, completedAus);

          nalScAbsOffset = this.pendingBaseOffset + nextScPos;
          nalStart = nextScPos + nextScLen;
          scanPos = nalStart;
          continue;
        }
      }
      scanPos++;
    }

    if (isEof) {
      if (nalStart < len) {
        const nalBytes = buf.slice(nalStart, len);
        this.pushNalUnit(nalBytes, nalScAbsOffset, completedAus);
      }
      this.pendingBaseOffset += len;
      this.pending = new Uint8Array(0);
    } else {
      // Keep from nalScAbsOffset (preserving start code + incomplete NAL payload for next chunk)
      const keepFromLocal = Math.max(0, nalScAbsOffset - this.pendingBaseOffset);
      if (keepFromLocal > 0) {
        this.pendingBaseOffset += keepFromLocal;
        this.pending = buf.slice(keepFromLocal);
      }
    }

    return completedAus;
  }

  private pushNalUnit(nal: Uint8Array, absStartOffset: number, out: H264AccessUnit[]): void {
    if (nal.byteLength === 0) return;
    const nalType = nal[0] & 0x1f;

    if (nalType === 7) {
      if (!this.spsList.some((existing) => uint8Equals(existing, nal))) {
        this.spsList.push(nal);
      }
      if (!this.spsInfo) {
        const parsed = parseH264Sps(nal);
        if (parsed) {
          this.spsInfo = parsed;
          if (parsed.fps && parsed.fps > 10) {
            this.estimatedStep90k = 90000 / parsed.fps;
          }
        }
      }
    } else if (nalType === 8) {
      if (!this.ppsList.some((existing) => uint8Equals(existing, nal))) {
        this.ppsList.push(nal);
      }
    }

    const isVcl = nalType >= 1 && nalType <= 5;
    let sliceHdr: ParsedSliceHeader | null = null;
    if (isVcl) {
      sliceHdr = parseSliceHeaderQuick(nal, this.spsInfo);
    }

    let startsNewAu = false;
    if (this.currentAuHasVcl) {
      if (nalType === 9 || nalType === 6 || nalType === 7 || nalType === 8) {
        startsNewAu = true;
      } else if (isVcl && sliceHdr) {
        if (sliceHdr.firstMbInSlice === 0) {
          startsNewAu = true;
        } else if (this.currentAuFirstSliceHeader && this.spsInfo) {
          if (
            sliceHdr.frameNum !== this.currentAuFirstSliceHeader.frameNum ||
            sliceHdr.ppsId !== this.currentAuFirstSliceHeader.ppsId ||
            sliceHdr.fieldPicFlag !== this.currentAuFirstSliceHeader.fieldPicFlag ||
            (sliceHdr.fieldPicFlag &&
              sliceHdr.bottomFieldFlag !== this.currentAuFirstSliceHeader.bottomFieldFlag) ||
            (nalType === 5) !== (this.currentAuLastNalType === 5)
          ) {
            startsNewAu = true;
          }
        }
      }
    } else if (nalType === 9 && this.currentNals.length > 0) {
      startsNewAu = true;
    }

    if (startsNewAu) {
      const done = this.finalizeCurrentAu();
      if (done) out.push(done);
    }

    if (this.currentAuStartOffset < 0) {
      this.currentAuStartOffset = absStartOffset;
    }

    if (isVcl && sliceHdr) {
      if (!this.currentAuHasVcl) {
        this.currentAuHasVcl = true;
        this.currentAuFirstVclOffset = absStartOffset;
        this.currentAuFirstSliceType = sliceHdr.sliceType;
        this.currentAuFirstSliceHeader = sliceHdr;
        this.currentAuIsIntra = sliceHdr.sliceType === 2 || sliceHdr.sliceType === 4;
      }
      if (nalType === 5) {
        this.currentAuIsIdr = true;
        this.currentAuIsIntra = true;
      }
      this.currentAuLastNalType = nalType;
      this.currentNals.push(nal);
    } else if (nalType === 6) {
      // Keep SEI messages (buffering/recovery point) inside the AU; omit AUD (9), SPS (7), PPS (8)
      // because SPS/PPS live cleanly inside avcC in the MP4 init segment.
      this.currentNals.push(nal);
    } else if (nalType === 12) {
      // Drop filler NAL units (nalType 12) to save SourceBuffer RAM
    }
  }

  private finalizeCurrentAu(): H264AccessUnit | null {
    const startOff = this.currentAuStartOffset;
    const vclOff = this.currentAuFirstVclOffset;
    const nals = this.currentNals;
    const hasVcl = this.currentAuHasVcl;
    const isIdr = this.currentAuIsIdr;
    const isIntra = this.currentAuIsIntra;
    const sliceType = this.currentAuFirstSliceType;

    this.currentNals = [];
    this.currentAuHasVcl = false;
    this.currentAuIsIdr = false;
    this.currentAuIsIntra = false;
    this.currentAuFirstSliceType = null;
    this.currentAuFirstSliceHeader = null;
    this.currentAuLastNalType = -1;
    this.currentAuStartOffset = -1;
    this.currentAuFirstVclOffset = -1;

    if (!hasVcl || nals.length === 0) {
      return null;
    }

    let totalAvccBytes = 0;
    for (const n of nals) totalAvccBytes += 4 + n.byteLength;
    const buf = new ArrayBuffer(totalAvccBytes);
    const avcc = new Uint8Array(buf);
    let w = 0;
    for (const n of nals) {
      const len = n.byteLength;
      avcc[w++] = (len >>> 24) & 0xff;
      avcc[w++] = (len >>> 16) & 0xff;
      avcc[w++] = (len >>> 8) & 0xff;
      avcc[w++] = len & 0xff;
      avcc.set(n, w);
      w += len;
    }

    const {pts90k, dts90k} = this.findTimestampsForAu(startOff, vclOff);
    if (dts90k !== null) {
      this.hasSeenPesDts = true;
    }
    if (pts90k !== null) {
      this.insertDecodePoolPts(pts90k);
    }

    const finalAvcc = isIdr
      ? ensureInBandSpsPps(avcc, this.spsList, this.ppsList)
      : avcc;

    return {
      avccData: finalAvcc,
      spsList: this.spsList,
      ppsList: this.ppsList,
      pesPts90k: pts90k,
      pesDts90k: dts90k,
      dts90k: 0,
      pts90k: 0,
      duration90k: Math.round(this.estimatedStep90k),
      isIdr,
      isIntra,
      sliceType,
    };
  }

  private assignTimestamps(aus: H264AccessUnit[], count: number): void {
    if (count === 0) return;

    const stdSteps = [3753.75, 3750, 3600, 3003, 3000, 1800, 1501.5, 1500];
    const snapToUmdTickStep = (cand: number): number => {
      for (const s of stdSteps) {
        if (Math.abs(cand - s) / s <= 0.012) {
          return s;
        }
      }
      return cand;
    };

    // Refine frame step from explicit DTS anchors or adjacent sorted PTS deltas when VUI was absent
    if (!this.spsInfo?.fps) {
      const dtsAnchors: Array<{idx: number; dts: number}> = [];
      const sortedPts: number[] = [];
      for (let i = 0; i < aus.length; i++) {
        const au = aus[i];
        if (au.pesDts90k !== null) {
          dtsAnchors.push({idx: i, dts: au.pesDts90k});
        }
        if (au.pesPts90k !== null) {
          sortedPts.push(au.pesPts90k);
        }
      }
      if (dtsAnchors.length >= 4) {
        const span = dtsAnchors[dtsAnchors.length - 1].dts - dtsAnchors[0].dts;
        const frames = dtsAnchors[dtsAnchors.length - 1].idx - dtsAnchors[0].idx;
        if (frames >= 3 && span > 0) {
          const cand = span / frames;
          if (cand >= 1400 && cand <= 6000) {
            this.estimatedStep90k = snapToUmdTickStep(cand);
          }
        }
      } else if (sortedPts.length >= 6) {
        sortedPts.sort((a, b) => a - b);
        const deltas: number[] = [];
        for (let i = 1; i < sortedPts.length; i++) {
          const d = sortedPts[i] - sortedPts[i - 1];
          if (d >= 1400 && d <= 4600) {
            deltas.push(d);
          }
        }
        if (deltas.length >= 3) {
          deltas.sort((a, b) => a - b);
          const median = deltas[Math.floor(deltas.length / 2)];
          this.estimatedStep90k = snapToUmdTickStep(median);
        }
      }
    } else {
      this.estimatedStep90k = snapToUmdTickStep(this.estimatedStep90k);
    }

    const step = this.estimatedStep90k;

    for (let i = 0; i < count; i++) {
      const au = aus[i];
      let dts: number;

      if (au.pesDts90k !== null) {
        dts = au.pesDts90k;
        this.lastAnchorDts90k = dts;
        this.framesSinceAnchor = 0;
        while (
          this.pendingDecodePtsPool.length > 0 &&
          this.pendingDecodePtsPool[0] <= dts - step * 4
        ) {
          this.pendingDecodePtsPool.shift();
        }
      } else if (!this.hasSeenPesDts && au.pesPts90k !== null && this.pendingDecodePtsPool.length > 0) {
        // When PES packets carry PTS without DTS, decode timestamps follow ascending PTS lookahead
        // cleanly without cumulative step drift across B-frame pyramids.
        while (
          this.pendingDecodePtsPool.length > 0 &&
          this.lastAssignedDts90k >= 0 &&
          this.pendingDecodePtsPool[0] <= this.lastAssignedDts90k
        ) {
          this.pendingDecodePtsPool.shift();
        }
        if (
          this.pendingDecodePtsPool.length > 0 &&
          (this.lastAssignedDts90k < 0 ||
            this.pendingDecodePtsPool[0] - this.lastAssignedDts90k <= step * 1.45)
        ) {
          dts = this.pendingDecodePtsPool.shift()!;
          this.lastAnchorDts90k = dts;
          this.framesSinceAnchor = 0;
        } else {
          this.framesSinceAnchor++;
          dts =
            this.lastAnchorDts90k >= 0
              ? Math.round(this.lastAnchorDts90k + this.framesSinceAnchor * step)
              : au.pesPts90k;
        }
      } else if (au.pesPts90k !== null) {
        let futureSmallerPts = false;
        for (let k = i + 1; k < Math.min(aus.length, i + 6); k++) {
          const fPts = aus[k].pesPts90k;
          if (fPts !== null && fPts < au.pesPts90k) {
            futureSmallerPts = true;
            break;
          }
        }
        if (!futureSmallerPts && (this.lastAssignedDts90k < 0 || au.pesPts90k > this.lastAssignedDts90k)) {
          dts = au.pesPts90k;
          this.lastAnchorDts90k = dts;
          this.framesSinceAnchor = 0;
        } else {
          this.framesSinceAnchor++;
          dts =
            this.lastAnchorDts90k >= 0
              ? Math.round(this.lastAnchorDts90k + this.framesSinceAnchor * step)
              : au.pesPts90k;
        }
      } else {
        this.framesSinceAnchor++;
        dts =
          this.lastAnchorDts90k >= 0
            ? Math.round(this.lastAnchorDts90k + this.framesSinceAnchor * step)
            : Math.max(0, this.lastAssignedDts90k) + Math.round(step);
      }

      if (this.lastAssignedDts90k >= 0 && dts <= this.lastAssignedDts90k) {
        dts = this.lastAssignedDts90k + Math.max(1, Math.round(step));
      }
      au.dts90k = dts;
      const isRefFrame = au.isIdr || au.isIntra || au.sliceType === 0 || au.sliceType === 3;
      au.pts90k =
        au.pesPts90k !== null ? au.pesPts90k : isRefFrame ? dts + Math.round(step) : dts;
      au.duration90k = Math.round(step);
      this.lastAssignedDts90k = dts;
    }

    // Refine sample durations from consecutive DTS deltas (including first lookahead neighbor!)
    for (let i = 0; i < count; i++) {
      if (i + 1 < aus.length) {
        const delta = aus[i + 1].dts90k > 0 ? aus[i + 1].dts90k - aus[i].dts90k : 0;
        if (delta > 0 && delta < 30000) {
          aus[i].duration90k = delta;
        }
      }
    }
  }
}
