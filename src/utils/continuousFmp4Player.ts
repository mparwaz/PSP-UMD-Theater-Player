import {FFmpeg} from '@ffmpeg/ffmpeg';
import {
  BoxParser,
  DataStream,
  createFile,
  type ISOFile,
  type MP4BoxBuffer,
  type Sample,
} from 'mp4box';
import type {IsoFileEntry} from './isoReader';
import {
  buildAvcDecoderConfigRecord,
  ensureInBandSpsPps,
  type H264AccessUnit,
  type H264SpsInfo,
} from './h264AuParser';
import {
  ContinuousPsmfReader,
  createContinuousPsmfReader,
  inspectPsmfFile,
  type PsmfHeaderInfo,
} from './psmfDemuxer';
import {allocSharedBytes} from './sharedBuffer';
import type {ClpAudioStreamInfo, ClpSubtitleStreamInfo} from './umdParser';

function createBoxAvcC(
  spsList: Uint8Array[],
  ppsList: Uint8Array[],
  spsInfo: H264SpsInfo | null,
): InstanceType<typeof BoxParser.box.avcC> {
  const validSps = spsList.filter((s) => s.byteLength >= 4).slice(0, 31);
  const validPps = ppsList.filter((p) => p.byteLength >= 2).slice(0, 255);
  const rawRecord = new Uint8Array(buildAvcDecoderConfigRecord(validSps, validPps, spsInfo));

  const avcC = new BoxParser.box.avcC(rawRecord.byteLength);
  avcC.configurationVersion = rawRecord[0];
  avcC.AVCProfileIndication = rawRecord[1];
  avcC.profile_compatibility = rawRecord[2];
  avcC.AVCLevelIndication = rawRecord[3];
  avcC.lengthSizeMinusOne = 3;
  avcC.nb_SPS_nalus = validSps.length;
  avcC.SPS = Object.assign(
    validSps.map((d) => ({length: d.byteLength, data: d})),
    {toString: () => 'SPS'},
  );
  avcC.nb_PPS_nalus = validPps.length;
  avcC.PPS = Object.assign(
    validPps.map((d) => ({length: d.byteLength, data: d})),
    {toString: () => 'PPS'},
  );
  if (rawRecord.byteLength > 7 + validSps.reduce((a, b) => a + 2 + b.byteLength, 0) + validPps.reduce((a, b) => a + 2 + b.byteLength, 0)) {
    const extOffset =
      7 +
      validSps.reduce((a, b) => a + 2 + b.byteLength, 0) +
      validPps.reduce((a, b) => a + 2 + b.byteLength, 0);
    avcC.ext = rawRecord.slice(extOffset);
  }
  return avcC;
}

function encodeDescriptorSize(len: number): Uint8Array {
  if (len < 128) return new Uint8Array([len]);
  if (len < 16384) return new Uint8Array([((len >> 7) & 0x7f) | 0x80, len & 0x7f]);
  return new Uint8Array([
    ((len >> 14) & 0x7f) | 0x80,
    ((len >> 7) & 0x7f) | 0x80,
    len & 0x7f,
  ]);
}

function buildEsdsPayload(audioSpecificConfig: Uint8Array, bitrate = 192000): Uint8Array {
  const ascLenBytes = encodeDescriptorSize(audioSpecificConfig.byteLength);
  const decSpecificLen = 1 + ascLenBytes.byteLength + audioSpecificConfig.byteLength;

  const dcdInnerLen = 13 + decSpecificLen;
  const dcdLenBytes = encodeDescriptorSize(dcdInnerLen);
  const dcdTotalLen = 1 + dcdLenBytes.byteLength + dcdInnerLen;

  const slTotalLen = 3; // 0x06, 0x01, 0x02
  const esInnerLen = 3 + dcdTotalLen + slTotalLen;
  const esLenBytes = encodeDescriptorSize(esInnerLen);

  const out = new Uint8Array(1 + esLenBytes.byteLength + esInnerLen);
  let o = 0;

  // ES_Descriptor (tag 0x03)
  out[o++] = 0x03;
  out.set(esLenBytes, o);
  o += esLenBytes.byteLength;
  out[o++] = 0x00; // ES_ID high
  out[o++] = 0x01; // ES_ID low
  out[o++] = 0x00; // flags

  // DecoderConfigDescriptor (tag 0x04)
  out[o++] = 0x04;
  out.set(dcdLenBytes, o);
  o += dcdLenBytes.byteLength;
  out[o++] = 0x40; // Audio ISO/IEC 14496-3 (MPEG-4 Audio)
  out[o++] = 0x15; // streamType AudioStream (0x05 << 2) | 0x01
  out[o++] = 0x00; // bufferSizeDB (24-bit)
  out[o++] = 0x18;
  out[o++] = 0x00;
  // maxBitrate
  out[o++] = (bitrate >>> 24) & 0xff;
  out[o++] = (bitrate >>> 16) & 0xff;
  out[o++] = (bitrate >>> 8) & 0xff;
  out[o++] = bitrate & 0xff;
  // avgBitrate
  out[o++] = (bitrate >>> 24) & 0xff;
  out[o++] = (bitrate >>> 16) & 0xff;
  out[o++] = (bitrate >>> 8) & 0xff;
  out[o++] = bitrate & 0xff;

  // DecoderSpecificInfo (tag 0x05)
  out[o++] = 0x05;
  out.set(ascLenBytes, o);
  o += ascLenBytes.byteLength;
  out.set(audioSpecificConfig, o);
  o += audioSpecificConfig.byteLength;

  // SLConfigDescriptor (tag 0x06)
  out[o++] = 0x06;
  out[o++] = 0x01;
  out[o++] = 0x02;

  return out;
}

function createVideoInitSegment(
  spsList: Uint8Array[],
  ppsList: Uint8Array[],
  spsInfo: H264SpsInfo | null,
  defaultStep90k: number,
): {iso: ISOFile; initBytes: Uint8Array} {
  const iso = createFile();
  iso.init({
    brands: ['isom', 'iso6', 'mp41'],
    timescale: 90000,
    duration: 0,
  });

  const avcC = createBoxAvcC(spsList, ppsList, spsInfo);
  iso.addTrack({
    id: 1,
    width: spsInfo?.width ?? 720,
    height: spsInfo?.height ?? 480,
    timescale: 90000,
    type: 'avc1',
    hdlr: 'vide',
    name: 'PSP UMD Video H.264',
    default_sample_duration: Math.max(1, Math.round(defaultStep90k)),
    description_boxes: [avcC],
  });

  const ds = new DataStream();
  iso.ftyp.write(ds);
  iso.moov.write(ds);
  return {iso, initBytes: new Uint8Array(ds.buffer, 0, ds.getPosition())};
}

function createAudioInitSegment(
  audioSpecificConfig: Uint8Array,
  sampleRate: number,
  channels = 2,
): {iso: ISOFile; initBytes: Uint8Array} {
  const iso = createFile();
  iso.init({
    brands: ['isom', 'iso6', 'mp41'],
    timescale: sampleRate,
    duration: 0,
  });

  const esds = new BoxParser.box.esds();
  esds.version = 0;
  esds.flags = 0;
  esds.data = buildEsdsPayload(audioSpecificConfig, 192000);

  iso.addTrack({
    id: 1,
    timescale: sampleRate,
    type: 'mp4a',
    hdlr: 'soun',
    name: 'PSP UMD Audio AAC',
    channel_count: channels,
    samplesize: 16,
    samplerate: sampleRate,
    default_sample_duration: 1024,
    description_boxes: [esds],
  });

  const ds = new DataStream();
  iso.ftyp.write(ds);
  iso.moov.write(ds);
  return {iso, initBytes: new Uint8Array(ds.buffer, 0, ds.getPosition())};
}

interface FragmentSampleInput {
  data: Uint8Array<ArrayBuffer>;
  duration: number;
  dts: number;
  cts: number;
  isSync: boolean;
}

const MAX_CTS_OFFSET_90K = 90000;

function clampCtsOffset90k(ctsOffset: number): number {
  const rounded = Math.round(ctsOffset);
  if (rounded < -MAX_CTS_OFFSET_90K) return -MAX_CTS_OFFSET_90K;
  if (rounded > MAX_CTS_OFFSET_90K) return MAX_CTS_OFFSET_90K;
  return rounded;
}

function serializeMediaFragment(
  iso: ISOFile,
  trackId: number,
  samples: FragmentSampleInput[],
  includeCtts: boolean,
  lockedBaseDecodeTime?: number,
): Uint8Array {
  if (samples.length === 0) return new Uint8Array(0);

  const trak = iso.getTrackById(trackId);
  const description = trak.mdia.minf.stbl.stsd.entries[0];
  const timescale = trak.mdia.mdhd.timescale;

  let minCtsDelta = 0;
  let hasNegativeCts = false;
  let totalPayloadBytes = 0;
  let dtsCursor = lockedBaseDecodeTime ?? Math.max(0, Math.round(samples[0].dts));

  const mp4Samples: Sample[] = samples.map((s, idx) => {
    totalPayloadBytes += s.data.byteLength;
    const sampleDuration = Math.max(1, Math.round(s.duration));
    const sampleDts = lockedBaseDecodeTime !== undefined ? dtsCursor : s.dts;
    const rawCtsDelta = s.cts - sampleDts;
    const ctsDelta = includeCtts ? clampCtsOffset90k(rawCtsDelta) : 0;
    const sampleCts = includeCtts ? sampleDts + ctsDelta : sampleDts;
    if (s.cts < sampleDts || ctsDelta < 0) {
      hasNegativeCts = true;
    }
    if (ctsDelta < minCtsDelta) minCtsDelta = ctsDelta;
    dtsCursor += sampleDuration;
    return {
      number: idx,
      track_id: trackId,
      timescale,
      description_index: 0,
      description,
      data: s.data,
      size: s.data.byteLength,
      alreadyRead: s.data.byteLength,
      duration: sampleDuration,
      cts: sampleCts,
      dts: sampleDts,
      is_sync: s.isSync,
      is_leading: 0,
      depends_on: s.isSync ? 2 : 1,
      is_depended_on: 0,
      has_redundancy: 0,
      degradation_priority: 0,
      offset: 0,
    };
  });

  const moof = iso.createMoof(mp4Samples);
  if (lockedBaseDecodeTime !== undefined) {
    moof.trafs[0].tfdt.baseMediaDecodeTime = lockedBaseDecodeTime;
  }
  const trun = moof.trafs[0].truns[0];
  if (includeCtts) {
    // Version 1 trun supports signed 32-bit composition offsets if any cts < dts
    trun.version = hasNegativeCts || minCtsDelta < 0 ? 1 : 0;
    for (let i = 0; i < trun.sample_composition_time_offset.length; i++) {
      trun.sample_composition_time_offset[i] = clampCtsOffset90k(
        trun.sample_composition_time_offset[i],
      );
    }
  } else {
    // Audio frames have CTS === DTS; strip ctts offset table from trun cleanly
    trun.flags &= ~2048;
    trun.sample_composition_time_offset = [];
  }

  const ds = new DataStream();
  moof.write(ds);
  const moofSize = moof.size;
  trun.data_offset = moofSize + 8;
  ds.adjustUint32(trun.data_offset_position, trun.data_offset);
  const moofBytes = new Uint8Array(ds.buffer, 0, ds.getPosition());

  const out = new Uint8Array(moofBytes.byteLength + 8 + totalPayloadBytes);
  out.set(moofBytes, 0);
  const mdatPos = moofBytes.byteLength;
  const mdatSize = 8 + totalPayloadBytes;
  out[mdatPos] = (mdatSize >>> 24) & 0xff;
  out[mdatPos + 1] = (mdatSize >>> 16) & 0xff;
  out[mdatPos + 2] = (mdatSize >>> 8) & 0xff;
  out[mdatPos + 3] = mdatSize & 0xff;
  out[mdatPos + 4] = 0x6d; // 'm'
  out[mdatPos + 5] = 0x64; // 'd'
  out[mdatPos + 6] = 0x61; // 'a'
  out[mdatPos + 7] = 0x74; // 't'

  let cursor = mdatPos + 8;
  for (const s of samples) {
    out.set(s.data, cursor);
    cursor += s.data.byteLength;
  }
  return out;
}

/**
 * Builds ONE single muxed fMP4 init segment (ftyp + moov) containing Track 1 (H.264/avc1)
 * and optional Track 2 (AAC/mp4a) so MSE only needs ONE SourceBuffer on Android/Kiwi & Desktop.
 */
function createMuxedInitSegment(
  spsList: Uint8Array[],
  ppsList: Uint8Array[],
  spsInfo: H264SpsInfo | null,
  defaultVideoStep90k: number,
  audioConfig: {
    audioSpecificConfig: Uint8Array;
    sampleRate: number;
    channels?: number;
  } | null,
): {iso: ISOFile; initBytes: Uint8Array} {
  const iso = createFile();
  iso.init({
    brands: ['isom', 'iso6', 'mp41'],
    timescale: 90000,
    duration: 0,
  });

  const avcC = createBoxAvcC(spsList, ppsList, spsInfo);
  iso.addTrack({
    id: 1,
    width: spsInfo?.width ?? 720,
    height: spsInfo?.height ?? 480,
    timescale: 90000,
    type: 'avc1',
    hdlr: 'vide',
    name: 'PSP UMD Video H.264',
    default_sample_duration: Math.max(1, Math.round(defaultVideoStep90k)),
    description_boxes: [avcC],
  });

  if (audioConfig) {
    const esds = new BoxParser.box.esds();
    esds.version = 0;
    esds.flags = 0;
    esds.data = buildEsdsPayload(audioConfig.audioSpecificConfig, 192000);
    iso.addTrack({
      id: 2,
      timescale: audioConfig.sampleRate,
      type: 'mp4a',
      hdlr: 'soun',
      name: 'PSP UMD Audio AAC',
      channel_count: audioConfig.channels ?? 2,
      samplesize: 16,
      samplerate: audioConfig.sampleRate,
      default_sample_duration: 1024,
      description_boxes: [esds],
    });
  }

  const ds = new DataStream();
  iso.ftyp.write(ds);
  iso.moov.write(ds);
  return {iso, initBytes: new Uint8Array(ds.buffer, 0, ds.getPosition())};
}

function buildMp4Samples(
  iso: ISOFile,
  trackId: number,
  samples: FragmentSampleInput[],
  lockedBaseDecodeTime?: number,
): {
  mp4Samples: Sample[];
  payloadBytes: number;
  minCtsDelta: number;
  hasNegativeCts: boolean;
} {
  const trak = iso.getTrackById(trackId);
  const description = trak.mdia.minf.stbl.stsd.entries[0];
  const timescale = trak.mdia.mdhd.timescale;
  let minCtsDelta = 0;
  let hasNegativeCts = false;
  let payloadBytes = 0;
  let dtsCursor = lockedBaseDecodeTime ?? (samples[0] ? Math.max(0, Math.round(samples[0].dts)) : 0);

  const mp4Samples: Sample[] = samples.map((s, idx) => {
    payloadBytes += s.data.byteLength;
    const sampleDuration = Math.max(1, Math.round(s.duration));
    const sampleDts = lockedBaseDecodeTime !== undefined ? dtsCursor : s.dts;
    const rawCtsDelta = s.cts - sampleDts;
    const ctsDelta = trackId === 1 ? clampCtsOffset90k(rawCtsDelta) : Math.round(rawCtsDelta);
    const sampleCts = sampleDts + ctsDelta;
    if (s.cts < sampleDts || ctsDelta < 0) {
      hasNegativeCts = true;
    }
    if (ctsDelta < minCtsDelta) minCtsDelta = ctsDelta;
    dtsCursor += sampleDuration;
    return {
      number: idx,
      track_id: trackId,
      timescale,
      description_index: 0,
      description,
      data: s.data,
      size: s.data.byteLength,
      alreadyRead: s.data.byteLength,
      duration: sampleDuration,
      cts: sampleCts,
      dts: sampleDts,
      is_sync: s.isSync,
      is_leading: 0,
      depends_on: s.isSync ? 2 : 1,
      is_depended_on: 0,
      has_redundancy: 0,
      degradation_priority: 0,
      offset: 0,
    };
  });
  return {mp4Samples, payloadBytes, minCtsDelta, hasNegativeCts};
}

/**
 * Serializes a single-traf or dual-traf (Track 1 Video + Track 2 Audio) moof+mdat fragment
 * targeting a unified muxed SourceBuffer.
 */
function serializeMuxedFragment(
  iso: ISOFile,
  videoSamples: FragmentSampleInput[],
  audioSamples: FragmentSampleInput[],
  lockedVideoBaseDecodeTime?: number,
): Uint8Array {
  const hasV = videoSamples.length > 0;
  const hasA = audioSamples.length > 0;
  if (!hasV && !hasA) return new Uint8Array(0);

  if (!hasA) {
    return serializeMediaFragment(iso, 1, videoSamples, true, lockedVideoBaseDecodeTime);
  }
  if (!hasV) {
    return serializeMediaFragment(iso, 2, audioSamples, false);
  }

  const vBuilt = buildMp4Samples(iso, 1, videoSamples, lockedVideoBaseDecodeTime);
  const aBuilt = buildMp4Samples(iso, 2, audioSamples);

  const moofV = iso.createMoof(vBuilt.mp4Samples);
  if (lockedVideoBaseDecodeTime !== undefined) {
    moofV.trafs[0].tfdt.baseMediaDecodeTime = lockedVideoBaseDecodeTime;
  }
  const seqNum = moofV.mfhd.sequence_number;
  const moofA = iso.createMoof(aBuilt.mp4Samples);
  // Keep mfhd sequence numbering strictly monotonic without double-incrementing
  iso.nextMoofNumber = seqNum;

  const trunV = moofV.trafs[0].truns[0];
  trunV.version = vBuilt.hasNegativeCts || vBuilt.minCtsDelta < 0 ? 1 : 0;
  for (let i = 0; i < trunV.sample_composition_time_offset.length; i++) {
    trunV.sample_composition_time_offset[i] = clampCtsOffset90k(
      trunV.sample_composition_time_offset[i],
    );
  }

  const trafA = moofA.trafs[0];
  const trunA = trafA.truns[0];
  trunA.flags &= ~2048;
  trunA.sample_composition_time_offset = [];
  moofV.addBox(trafA);

  const ds = new DataStream();
  moofV.write(ds);
  const moofSize = moofV.size;

  trunV.data_offset = moofSize + 8;
  ds.adjustUint32(trunV.data_offset_position, trunV.data_offset);
  trunA.data_offset = moofSize + 8 + vBuilt.payloadBytes;
  ds.adjustUint32(trunA.data_offset_position, trunA.data_offset);

  const moofBytes = new Uint8Array(ds.buffer, 0, ds.getPosition());
  const totalPayloadBytes = vBuilt.payloadBytes + aBuilt.payloadBytes;
  const out = new Uint8Array(moofBytes.byteLength + 8 + totalPayloadBytes);
  out.set(moofBytes, 0);

  const mdatPos = moofBytes.byteLength;
  const mdatSize = 8 + totalPayloadBytes;
  out[mdatPos] = (mdatSize >>> 24) & 0xff;
  out[mdatPos + 1] = (mdatSize >>> 16) & 0xff;
  out[mdatPos + 2] = (mdatSize >>> 8) & 0xff;
  out[mdatPos + 3] = mdatSize & 0xff;
  out[mdatPos + 4] = 0x6d; // 'm'
  out[mdatPos + 5] = 0x64; // 'd'
  out[mdatPos + 6] = 0x61; // 'a'
  out[mdatPos + 7] = 0x74; // 't'

  let cursor = mdatPos + 8;
  for (const s of videoSamples) {
    out.set(s.data, cursor);
    cursor += s.data.byteLength;
  }
  for (const s of audioSamples) {
    out.set(s.data, cursor);
    cursor += s.data.byteLength;
  }
  return out;
}

interface DecodedAacBlock {
  samples: Array<{data: Uint8Array<ArrayBuffer>; duration: number}>;
  audioSpecificConfig: Uint8Array;
}

/**
 * Decodes continuous ATRAC3+ EA3 frames to stereo 16-bit PCM via audio-only FFmpeg WASM.
 * Uses ~25ms per 8s audio block and never freezes on multi-megabyte video muxing.
 */
async function decodeEa3ToStereoPcm(
  ffmpeg: FFmpeg,
  ea3Bytes: Uint8Array,
  sampleRate: number,
  runSerializedFfmpeg: <T>(fn: () => Promise<T>) => Promise<T>,
): Promise<Uint8Array> {
  return runSerializedFfmpeg(async () => {
    const tag = `${Date.now()}_${Math.floor(Math.random() * 10000)}`;
    const ea3Name = `aud_${tag}.ea3`;
    const pcmName = `aud_${tag}.pcm`;
    try {
      await ffmpeg.writeFile(ea3Name, ea3Bytes);
      const code = await ffmpeg.exec([
        '-hide_banner',
        '-loglevel',
        'error',
        '-f',
        'oma',
        '-i',
        ea3Name,
        '-ac',
        '2',
        '-ar',
        String(sampleRate),
        '-f',
        's16le',
        pcmName,
      ]);
      if (code !== 0) return new Uint8Array(0);
      const raw = await ffmpeg.readFile(pcmName);
      return raw instanceof Uint8Array ? new Uint8Array(raw) : new Uint8Array(0);
    } finally {
      await ffmpeg.deleteFile(ea3Name).catch(() => {});
      await ffmpeg.deleteFile(pcmName).catch(() => {});
    }
  });
}

/**
 * Fallback AAC encoder via FFmpeg + MP4Box sample extraction when WebCodecs AudioEncoder is unavailable.
 */
async function encodePcmViaFfmpegMp4Box(
  ffmpeg: FFmpeg,
  pcmBytes: Uint8Array,
  sampleRate: number,
  runSerializedFfmpeg: <T>(fn: () => Promise<T>) => Promise<T>,
): Promise<DecodedAacBlock | null> {
  const mp4Bytes = await runSerializedFfmpeg(async () => {
    const tag = `${Date.now()}_${Math.floor(Math.random() * 10000)}`;
    const pcmName = `enc_${tag}.pcm`;
    const outName = `enc_${tag}.mp4`;
    try {
      await ffmpeg.writeFile(pcmName, pcmBytes);
      const code = await ffmpeg.exec([
        '-hide_banner',
        '-loglevel',
        'error',
        '-f',
        's16le',
        '-ar',
        String(sampleRate),
        '-ac',
        '2',
        '-i',
        pcmName,
        '-c:a',
        'aac',
        '-b:a',
        '192k',
        '-movflags',
        'frag_keyframe+empty_moov+default_base_moof',
        outName,
      ]);
      if (code !== 0) return null;
      const raw = await ffmpeg.readFile(outName);
      return raw instanceof Uint8Array ? new Uint8Array(raw) : null;
    } finally {
      await ffmpeg.deleteFile(pcmName).catch(() => {});
      await ffmpeg.deleteFile(outName).catch(() => {});
    }
  });

  if (!mp4Bytes || mp4Bytes.byteLength < 64) return null;

  return new Promise<DecodedAacBlock | null>((resolve) => {
    const parser = createFile();
    const extracted: Array<{data: Uint8Array<ArrayBuffer>; duration: number}> = [];
    let asc: Uint8Array | null = null;

    parser.onReady = (info) => {
      const track = info.audioTracks[0];
      if (!track) {
        resolve(null);
        return;
      }
      const trak = parser.getTrackById(track.id);
      const mp4a = trak?.mdia?.minf?.stbl?.stsd?.entries?.[0] as
        | {esds?: {esd?: {descs?: Array<{descs?: Array<{data?: Uint8Array}>; data?: Uint8Array}>}}}
        | undefined;
      // Extract AudioSpecificConfig (DecoderSpecificInfo tag 5)
      const dcd = mp4a?.esds?.esd?.descs?.find((d) => d.descs && d.descs.length > 0);
      const dsi = dcd?.descs?.[0]?.data;
      if (dsi && dsi.byteLength >= 2) {
        asc = new Uint8Array(dsi);
      }
      parser.setExtractionOptions(track.id, undefined, {nbSamples: 1024});
      parser.start();
    };

    parser.onSamples = (_id, _user, samples) => {
      for (const s of samples) {
        if (!s.data) continue;
        const copy = new Uint8Array(new ArrayBuffer(s.data.byteLength));
        copy.set(s.data);
        extracted.push({data: copy, duration: s.duration || 1024});
      }
    };

    parser.onError = () => resolve(null);

    const ab = new ArrayBuffer(mp4Bytes.byteLength);
    new Uint8Array(ab).set(mp4Bytes);
    const mp4Buf = Object.assign(ab, {fileStart: 0}) as MP4BoxBuffer;
    parser.appendBuffer(mp4Buf);
    parser.flush();

    if (extracted.length === 0) {
      resolve(null);
      return;
    }
    const fallbackAsc = asc ?? new Uint8Array(sampleRate === 48000 ? [0x11, 0x90] : [0x12, 0x10]);
    resolve({samples: extracted, audioSpecificConfig: fallbackAsc});
  });
}

class PersistentAacPipeline {
  private readonly sampleRate: number;
  private encoder: AudioEncoder | null = null;
  private useWebCodecs = false;
  private webCodecsInitChecked = false;
  private pendingEncoded: Array<{data: Uint8Array<ArrayBuffer>; duration: number}> = [];
  private pcmRemainder: Uint8Array = new Uint8Array(0);
  private ascBytes: Uint8Array | null = null;
  private pcmFrameCursor = 0;
  private encoderFailed = false;
  private isFfmpegFirstBlock = true;
  private drainWaiters: Array<() => void> = [];
  private readonly runSerializedFfmpeg: <T>(fn: () => Promise<T>) => Promise<T>;
  private readonly ffmpeg: FFmpeg;

  constructor(
    ffmpeg: FFmpeg,
    sampleRate: number,
    runSerializedFfmpeg: <T>(fn: () => Promise<T>) => Promise<T>,
  ) {
    this.ffmpeg = ffmpeg;
    this.sampleRate = sampleRate;
    this.runSerializedFfmpeg = runSerializedFfmpeg;
  }

  public get audioSpecificConfig(): Uint8Array | null {
    return this.ascBytes;
  }

  public async encodePcm(
    pcmBytes: Uint8Array,
    flushAtEof = false,
  ): Promise<Array<{data: Uint8Array<ArrayBuffer>; duration: number}>> {
    let combined = pcmBytes;
    if (this.pcmRemainder.byteLength > 0) {
      const merged = new Uint8Array(this.pcmRemainder.byteLength + pcmBytes.byteLength);
      merged.set(this.pcmRemainder, 0);
      merged.set(pcmBytes, this.pcmRemainder.byteLength);
      combined = merged;
      this.pcmRemainder = new Uint8Array(0);
    }

    if (combined.byteLength < 4 && !flushAtEof) {
      if (combined.byteLength > 0) this.pcmRemainder = combined;
      return [];
    }

    if (!this.webCodecsInitChecked) {
      this.webCodecsInitChecked = true;
      if (typeof AudioEncoder !== 'undefined' && typeof AudioData !== 'undefined') {
        try {
          const check = await AudioEncoder.isConfigSupported({
            codec: 'mp4a.40.2',
            sampleRate: this.sampleRate,
            numberOfChannels: 2,
            bitrate: 192000,
          });
          if (check.supported) {
            this.initWebCodecsEncoder();
            this.useWebCodecs = true;
          }
        } catch {
          this.useWebCodecs = false;
        }
      }
    }

    if (this.useWebCodecs && this.encoder && !this.encoderFailed) {
      try {
        const frameStride = 4; // 2 channels * 2 bytes (s16)
        const totalFrames = Math.floor(combined.byteLength / frameStride);
        const alignedFrames = flushAtEof ? totalFrames : totalFrames - (totalFrames % 1024);

        if (!flushAtEof && totalFrames > alignedFrames) {
          this.pcmRemainder = combined.slice(alignedFrames * frameStride);
        }

        const batchFrames = 4096;
        for (let off = 0; off < alignedFrames; off += batchFrames) {
          const count = Math.min(batchFrames, alignedFrames - off);
          const byteStart = off * frameStride;
          const copy = new Int16Array(count * 2);
          copy.set(new Int16Array(combined.buffer, combined.byteOffset + byteStart, count * 2));
          const timestampUs = Math.round((this.pcmFrameCursor * 1_000_000) / this.sampleRate);
          const ad = new AudioData({
            format: 's16',
            sampleRate: this.sampleRate,
            numberOfFrames: count,
            numberOfChannels: 2,
            timestamp: timestampUs,
            data: copy,
          });
          this.encoder.encode(ad);
          ad.close();
          this.pcmFrameCursor += count;
        }

        if (flushAtEof) {
          await this.encoder.flush();
        } else {
          await this.waitForWebCodecsDrain(alignedFrames >= 1024);
        }

        const drained = this.pendingEncoded.splice(0, this.pendingEncoded.length);
        // If Android/mobile WebCodecs fails to emit output on first batch, seamlessly fall back to FFmpeg+MP4Box
        if (!this.encoderFailed && (!flushAtEof && alignedFrames >= 1024 && drained.length === 0)) {
          this.encoderFailed = true;
          this.useWebCodecs = false;
        } else if (!this.encoderFailed) {
          return drained;
        }
      } catch {
        this.encoderFailed = true;
        this.useWebCodecs = false;
      }
    }

    // Fallback: encode stereo s16le PCM to AAC via FFmpeg and extract samples via MP4Box
    const block = await encodePcmViaFfmpegMp4Box(
      this.ffmpeg,
      combined,
      this.sampleRate,
      this.runSerializedFfmpeg,
    );
    if (!block) return [];
    if (!this.ascBytes) {
      this.ascBytes = block.audioSpecificConfig;
    }
    const expectedFrames = Math.max(1, Math.round(combined.byteLength / 4096));
    if (this.isFfmpegFirstBlock) {
      // Keep 1 priming frame + expected data frames (trimming trailing encoder flush tail)
      if (!flushAtEof && block.samples.length > expectedFrames + 1) {
        block.samples.length = expectedFrames + 1;
      }
    } else {
      // Discard per-call priming frame and trailing flush frame so chunk boundaries stay sample-exact
      if (block.samples.length > 1) {
        block.samples.shift();
      }
      if (!flushAtEof && block.samples.length > expectedFrames) {
        block.samples.length = expectedFrames;
      }
    }
    this.isFfmpegFirstBlock = false;
    return block.samples;
  }

  public async flush(): Promise<Array<{data: Uint8Array<ArrayBuffer>; duration: number}>> {
    if (this.pcmRemainder.byteLength >= 4 || (this.useWebCodecs && this.encoder && !this.encoderFailed)) {
      return this.encodePcm(new Uint8Array(0), true);
    }
    return [];
  }

  public dispose(): void {
    const waiters = this.drainWaiters.splice(0, this.drainWaiters.length);
    for (const w of waiters) w();

    if (this.encoder) {
      try {
        if (this.encoder.state !== 'closed') {
          this.encoder.close();
        }
      } catch {
        // Ignore close error
      }
      this.encoder = null;
    }
    this.pendingEncoded = [];
    this.pcmRemainder = new Uint8Array(0);
  }

  private waitForWebCodecsDrain(expectOutput = false): Promise<void> {
    if (
      !this.encoder ||
      (this.encoder.encodeQueueSize === 0 && (!expectOutput || this.pendingEncoded.length > 0))
    ) {
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      const done = () => resolve();
      this.drainWaiters.push(done);
      setTimeout(done, expectOutput ? 1200 : 180);
    });
  }

  private initWebCodecsEncoder(): void {
    const encoder = new AudioEncoder({
      output: (chunk, metadata) => {
        if (!this.ascBytes && metadata?.decoderConfig?.description) {
          const desc = metadata.decoderConfig.description;
          this.ascBytes =
            desc instanceof Uint8Array
              ? new Uint8Array(desc)
              : new Uint8Array(desc as ArrayBuffer);
        }
        const rawBuf = new ArrayBuffer(chunk.byteLength);
        chunk.copyTo(rawBuf);
        let bytes = new Uint8Array(rawBuf);
        // Strip 7-byte ADTS header if platform MediaCodec returned ADTS-wrapped AAC
        if (
          bytes.byteLength > 7 &&
          bytes[0] === 0xff &&
          (bytes[1] & 0xf6) === 0xf0
        ) {
          const adtsFrameLen =
            ((bytes[3] & 0x03) << 11) | (bytes[4] << 3) | ((bytes[5] & 0xe0) >> 5);
          if (adtsFrameLen === bytes.byteLength) {
            const headerLen = (bytes[1] & 0x01) === 0 ? 9 : 7;
            if (headerLen < bytes.byteLength) {
              const stripped = new Uint8Array(new ArrayBuffer(bytes.byteLength - headerLen));
              stripped.set(bytes.subarray(headerLen));
              bytes = stripped;
            }
          }
        }
        this.pendingEncoded.push({
          data: bytes,
          duration: 1024,
        });
        if (this.pendingEncoded.length > 0 && encoder.encodeQueueSize === 0) {
          const waiters = this.drainWaiters.splice(0, this.drainWaiters.length);
          for (const w of waiters) w();
        }
      },
      error: () => {
        this.encoderFailed = true;
        const waiters = this.drainWaiters.splice(0, this.drainWaiters.length);
        for (const w of waiters) w();
      },
    });
    encoder.addEventListener('dequeue', () => {
      if (encoder.encodeQueueSize === 0) {
        const waiters = this.drainWaiters.splice(0, this.drainWaiters.length);
        for (const w of waiters) w();
      }
    });
    encoder.configure({
      codec: 'mp4a.40.2',
      sampleRate: this.sampleRate,
      numberOfChannels: 2,
      bitrate: 192000,
    });
    this.encoder = encoder;
  }
}

export interface ContinuousPlaybackOptions {
  video: HTMLVideoElement;
  ffmpeg: FFmpeg;
  file: File;
  entry: IsoFileEntry;
  startSec: number;
  totalDurationSec: number;
  audioOrderIndex: number;
  clpAudioStreams?: ClpAudioStreamInfo[];
  clpSubtitleStreams?: ClpSubtitleStreamInfo[];
  cachedPsmfInfo?: PsmfHeaderInfo;
  runSerializedFfmpeg: <T>(fn: () => Promise<T>) => Promise<T>;
  onBufferingChange?: (buffering: boolean) => void;
  onFirstFrameReady?: () => void;
}

/**
 * Dual-SourceBuffer Continuous fMP4 Streaming Controller using MP4Box + stateful MPEG-PS demuxing:
 * - Emits ONE single video `moov` and ONE single audio `moov` for the entire 2h20m playback
 * - Never resets the H.264 decoder DPB or drops Open-GOP frames at chunk seams (eliminates macroblocks & 00:00:35 freezes)
 * - Uses persistent AAC encoding and presentation-clock sample trimming for tight lip synchronization
 */
export class ContinuousFmp4Player {
  private mediaSource: MediaSource | null = null;
  private videoSb: SourceBuffer | null = null;
  private audioSb: SourceBuffer | null = null;
  private objectUrl: string | null = null;
  private aborted = false;
  private boundVideo: HTMLVideoElement | null = null;
  private gapHandler: (() => void) | null = null;
  private aacPipeline: PersistentAacPipeline | null = null;

  public static isSupported(): boolean {
    return (
      typeof MediaSource !== 'undefined' &&
      MediaSource.isTypeSupported('video/mp4; codecs="avc1.4D401E, mp4a.40.2"')
    );
  }

  public async play(options: ContinuousPlaybackOptions): Promise<void> {
    const {video, ffmpeg, file, entry} = options;
    this.dispose(video);
    this.aborted = false;
    options.onBufferingChange?.(true);

    const psmfInfo =
      options.cachedPsmfInfo ??
      (await inspectPsmfFile(
        file,
        entry,
        options.clpAudioStreams,
        options.clpSubtitleStreams,
      ));
    if (this.aborted) return;

    const ms = new MediaSource();
    this.mediaSource = ms;
    const msUrl = URL.createObjectURL(ms);
    this.objectUrl = msUrl;
    video.src = msUrl;

    const sourceOpenPromise = new Promise<void>((resolve, reject) => {
      const onOpen = () => {
        ms.removeEventListener('sourceopen', onOpen);
        ms.removeEventListener('error', onError);
        resolve();
      };
      const onError = () => {
        ms.removeEventListener('sourceopen', onOpen);
        ms.removeEventListener('error', onError);
        reject(new Error('MediaSource failed to open'));
      };
      ms.addEventListener('sourceopen', onOpen);
      ms.addEventListener('error', onError);
    });

    const readerPromise: Promise<ContinuousPsmfReader> = createContinuousPsmfReader(
      file,
      entry,
      psmfInfo,
      {
        startSec: options.startSec,
        audioOrderIndex: options.audioOrderIndex,
        totalDurationSec: options.totalDurationSec,
      },
    );

    const [, reader] = await Promise.all([sourceOpenPromise, readerPromise]);
    if (this.aborted || ms.readyState !== 'open') return;

    // Buffer opening read chunks until we have SPS+PPS, Keyframe, and initial audio if present
    const rawStartupAus: H264AccessUnit[] = [];
    const pendingAudioBlocks: Array<{
      ea3Bytes: Uint8Array;
      frameCount: number;
      firstPts90k: number | null;
      sampleRate: number;
    }> = [];
    let latestSpsList: Uint8Array[] = [];
    let latestPpsList: Uint8Array[] = [];
    let latestSpsInfo: H264SpsInfo | null = null;
    let detectedAudioSampleRate = 44100;
    let eof = false;

    for (let bootStep = 0; bootStep < 12 && !eof; bootStep++) {
      const chunk = await reader.readNextChunk(1024 * 1024);
      if (this.aborted || ms.readyState !== 'open') return;

      eof = chunk.eof;
      if (chunk.spsList.length > 0) latestSpsList = chunk.spsList;
      if (chunk.ppsList.length > 0) latestPpsList = chunk.ppsList;
      if (chunk.spsInfo) latestSpsInfo = chunk.spsInfo;
      if (chunk.audioEa3 && chunk.audioFrameCount > 0) {
        detectedAudioSampleRate = chunk.audioSampleRate;
        pendingAudioBlocks.push({
          ea3Bytes: chunk.audioEa3,
          frameCount: chunk.audioFrameCount,
          firstPts90k: chunk.firstAudioPts90k,
          sampleRate: chunk.audioSampleRate,
        });
      }
      if (chunk.aus.length > 0) {
        rawStartupAus.push(...chunk.aus);
      }

      const hasKey = rawStartupAus.some((a) => a.isIdr || (bootStep >= 3 && a.isIntra));
      const hasEnoughStartupFrames = rawStartupAus.length >= 16;
      const audioReadyOrAbsent =
        pendingAudioBlocks.length > 0 || psmfInfo.audioTracks.length === 0 || bootStep >= 4;
      if (
        latestSpsList.length > 0 &&
        latestPpsList.length > 0 &&
        hasKey &&
        hasEnoughStartupFrames &&
        audioReadyOrAbsent
      ) {
        break;
      }
    }

    if (latestSpsList.length === 0 || latestPpsList.length === 0 || rawStartupAus.length === 0) {
      throw new Error('Unable to initialize H.264 decoder configuration from UMD .MPS stream.');
    }

    // Anchor startup/seek cleanly on first IDR (or Open-GOP I-frame if stream omits IDR initially)
    let keyIdx = rawStartupAus.findIndex((a) => a.isIdr);
    if (keyIdx < 0) {
      keyIdx = rawStartupAus.findIndex((a) => a.isIntra);
    }
    if (keyIdx < 0) keyIdx = 0;

    const firstKeyAu = rawStartupAus[keyIdx];
    const startupAus = rawStartupAus.slice(keyIdx).filter((au, idx) => {
      if (idx === 0) return true;
      // Drop leading Open-GOP RASL B-frames whose presentation timestamp precedes the I-frame
      if (!firstKeyAu.isIdr && !au.isIdr && !au.isIntra && au.pts90k < firstKeyAu.pts90k) {
        return false;
      }
      return true;
    });

    if (startupAus.length === 0) {
      throw new Error('No decodable keyframe sequence found at requested UMD timestamp.');
    }

    const videoOriginDts90k = startupAus[0].dts90k;
    // Only shift CTS forward if any startup sample would otherwise have a negative presentation
    // timestamp (prevents Math.max(0, ...) CTS=0 collisions and keeps trun offsets consistent).
    let probeDts90k = 0;
    let minStartupCts90k = 0;
    for (const au of startupAus) {
      const sampleCts = probeDts90k + clampCtsOffset90k(au.pts90k - au.dts90k);
      if (sampleCts < minStartupCts90k) minStartupCts90k = sampleCts;
      probeDts90k += Math.max(1, Math.round(au.duration90k));
    }
    const videoPtsShift90k = minStartupCts90k < 0 ? -minStartupCts90k : 0;
    let videoSampleDtsCursor90k = 0;
    // Track 1 (avc1, 90 kHz) cumulative duration cursor so every moof tfdt locks seamlessly
    // without a 1-tick gap or overlap across chunk boundaries
    let track1CumulativeDts90k = 0;

    const toVideoSample = (au: H264AccessUnit, forceSync = false): FragmentSampleInput => {
      const isSync = forceSync || au.isIdr;
      const sampleData = isSync
        ? ensureInBandSpsPps(
            au.avccData,
            au.spsList.length > 0 ? au.spsList : latestSpsList,
            au.ppsList.length > 0 ? au.ppsList : latestPpsList,
          )
        : au.avccData;
      const duration = Math.max(1, Math.round(au.duration90k));
      const dts = videoSampleDtsCursor90k;
      videoSampleDtsCursor90k += duration;
      const reorderDelta90k = clampCtsOffset90k(au.pts90k - au.dts90k);
      const cts = Math.max(0, dts + reorderDelta90k + videoPtsShift90k);
      return {
        data: sampleData,
        duration,
        dts,
        cts,
        isSync,
      };
    };

    const AAC_PRIMING_SAMPLES = 1024;
    const audioState: {
      originPts90k: number | null;
      sampleCursor: number;
      pcmTimelineSamplesFed: number;
      firstSyncDone: boolean;
      remainingInitialTrimBytes: number;
      pipe: PersistentAacPipeline | null;
    } = {
      originPts90k: null,
      sampleCursor: 0,
      pcmTimelineSamplesFed: 0,
      firstSyncDone: false,
      remainingInitialTrimBytes: 0,
      pipe: null,
    };

    const encodeAudioBlocksToSamples = async (
      blocks: Array<{
        ea3Bytes: Uint8Array;
        frameCount: number;
        firstPts90k: number | null;
        sampleRate: number;
      }>,
      isFinalEof: boolean,
    ): Promise<FragmentSampleInput[]> => {
      const outSamples: FragmentSampleInput[] = [];
      for (let bIdx = 0; bIdx < blocks.length; bIdx++) {
        const blk = blocks[bIdx];
        if (this.aborted || ms.readyState !== 'open') break;
        if (!audioState.pipe) {
          detectedAudioSampleRate = blk.sampleRate;
          audioState.pipe = new PersistentAacPipeline(
            ffmpeg,
            blk.sampleRate,
            options.runSerializedFfmpeg,
          );
          this.aacPipeline = audioState.pipe;
        }
        const rawPcm = await decodeEa3ToStereoPcm(
          ffmpeg,
          blk.ea3Bytes,
          blk.sampleRate,
          options.runSerializedFfmpeg,
        );
        if (this.aborted || ms.readyState !== 'open' || rawPcm.byteLength < 4) continue;

        let alignedPcm = rawPcm;
        if (!audioState.firstSyncDone) {
          const aPts = blk.firstPts90k;
          if (aPts !== null) {
            audioState.firstSyncDone = true;
            audioState.originPts90k = aPts;
            const targetPresentationSec =
              (aPts + videoPtsShift90k - videoOriginDts90k) / 90000;
            const rawSyncSamples =
              Math.round(targetPresentationSec * blk.sampleRate) - AAC_PRIMING_SAMPLES;
            const clampedSyncSamples = Math.max(
              -blk.sampleRate * 4,
              Math.min(blk.sampleRate * 4, rawSyncSamples),
            );
            if (clampedSyncSamples > 0) {
              const padBytes = clampedSyncSamples * 4;
              const padded = allocSharedBytes(padBytes + rawPcm.byteLength);
              padded.set(rawPcm, padBytes);
              alignedPcm = padded;
            } else if (clampedSyncSamples < 0) {
              audioState.remainingInitialTrimBytes = (-clampedSyncSamples) * 4;
            }
          }
        }

        if (audioState.remainingInitialTrimBytes > 0) {
          const evenRaw = alignedPcm.byteLength - (alignedPcm.byteLength % 4);
          if (evenRaw <= audioState.remainingInitialTrimBytes) {
            audioState.remainingInitialTrimBytes -= evenRaw;
            if (isFinalEof && bIdx === blocks.length - 1) {
              const tailAac = await audioState.pipe.flush();
              for (const s of tailAac) {
                const dts = audioState.sampleCursor;
                audioState.sampleCursor += s.duration;
                outSamples.push({data: s.data, duration: s.duration, dts, cts: dts, isSync: true});
              }
            }
            continue;
          }
          alignedPcm = alignedPcm.subarray(audioState.remainingInitialTrimBytes);
          audioState.remainingInitialTrimBytes = 0;
        } else if (
          audioState.firstSyncDone &&
          blk.firstPts90k !== null &&
          audioState.originPts90k !== null
        ) {
          // Track drift directly on the uncompressed PCM timeline (consistent -1024 priming offset
          // across every block, independent of WebCodecs/FFmpeg lookahead frame buffering).
          const expectedPcmSamples =
            Math.round(
              ((blk.firstPts90k + videoPtsShift90k - videoOriginDts90k) / 90000) * blk.sampleRate,
            ) - AAC_PRIMING_SAMPLES;
          const driftSamples = expectedPcmSamples - audioState.pcmTimelineSamplesFed;
          const thresholdSamples = Math.round(blk.sampleRate * 0.02); // Tight 20ms lip-sync lock
          if (driftSamples > thresholdSamples && driftSamples < blk.sampleRate * 2) {
            const padBytes = driftSamples * 4;
            const padded = allocSharedBytes(padBytes + alignedPcm.byteLength);
            padded.set(alignedPcm, padBytes);
            alignedPcm = padded;
          } else if (driftSamples < -thresholdSamples) {
            const trimBytes = Math.min(alignedPcm.byteLength - 4, -driftSamples * 4);
            const evenTrim = trimBytes - (trimBytes % 4);
            if (evenTrim > 0 && evenTrim < alignedPcm.byteLength) {
              alignedPcm = alignedPcm.subarray(evenTrim);
            }
          }
        }

        const fedSamples = Math.floor(alignedPcm.byteLength / 4);
        audioState.pcmTimelineSamplesFed += fedSamples;

        const isLastBlock = isFinalEof && bIdx === blocks.length - 1;
        const aacSamples = await audioState.pipe.encodePcm(alignedPcm, isLastBlock);
        for (const s of aacSamples) {
          const dts = audioState.sampleCursor;
          audioState.sampleCursor += s.duration;
          outSamples.push({data: s.data, duration: s.duration, dts, cts: dts, isSync: true});
        }
      }
      return outSamples;
    };

    // Pre-decode startup audio BEFORE creating the single muxed SourceBuffer so track layout is finalized cleanly
    const startupAudioSamples =
      pendingAudioBlocks.length > 0
        ? await encodeAudioBlocksToSamples(pendingAudioBlocks, eof)
        : [];
    if (this.aborted || ms.readyState !== 'open') return;

    const hasAudioTrack =
      startupAudioSamples.length > 0 || Boolean(audioState.pipe?.audioSpecificConfig);
    const audioAsc = hasAudioTrack
      ? (audioState.pipe?.audioSpecificConfig ??
        new Uint8Array(detectedAudioSampleRate === 48000 ? [0x11, 0x90] : [0x12, 0x10]))
      : null;

    // Create decoupled dual SourceBuffers on desktop (!isMobile), falling back cleanly
    // to ONE unified muxed SourceBuffer on Android/Kiwi/mobile or if addSourceBuffer throws.
    const isMobile =
      typeof navigator !== 'undefined' && /Android|iPhone|iPad|Mobile/i.test(navigator.userAgent);
    const avcCodec = latestSpsInfo?.codecString ?? 'avc1.4D401E';
    const videoMimeCandidates = [
      `video/mp4; codecs="${avcCodec}"`,
      'video/mp4; codecs="avc1.4D401E"',
      'video/mp4; codecs="avc1.640028"',
      'video/mp4; codecs="avc1.42E01E"',
    ];
    const audioMimeCandidates = ['audio/mp4; codecs="mp4a.40.2"'];

    let useDualBuffers = false;
    let videoSb: SourceBuffer | null = null;
    let audioSb: SourceBuffer | null = null;
    let muxedSb: SourceBuffer | null = null;

    if (!isMobile) {
      let candVideoSb: SourceBuffer | null = null;
      let candAudioSb: SourceBuffer | null = null;
      try {
        const chosenVideoMime = videoMimeCandidates.find((m) => MediaSource.isTypeSupported(m));
        const chosenAudioMime = hasAudioTrack
          ? audioMimeCandidates.find((m) => MediaSource.isTypeSupported(m))
          : undefined;
        if (chosenVideoMime && (!hasAudioTrack || chosenAudioMime)) {
          candVideoSb = ms.addSourceBuffer(chosenVideoMime);
          candVideoSb.mode = 'segments';
          if (hasAudioTrack && chosenAudioMime) {
            candAudioSb = ms.addSourceBuffer(chosenAudioMime);
            candAudioSb.mode = 'segments';
          }
          videoSb = candVideoSb;
          audioSb = candAudioSb;
          useDualBuffers = true;
        }
      } catch {
        useDualBuffers = false;
        try {
          if (candVideoSb && ms.sourceBuffers.length > 0) {
            ms.removeSourceBuffer(candVideoSb);
          }
        } catch {
          // Ignore removeSourceBuffer cleanup error
        }
        videoSb = null;
        audioSb = null;
      }
    }

    let videoInit: {iso: ISOFile; initBytes: Uint8Array} | null = null;
    let audioInit: {iso: ISOFile; initBytes: Uint8Array} | null = null;
    let muxedInit: {iso: ISOFile; initBytes: Uint8Array} | null = null;

    const firstVideoSamples = startupAus.map((au, i) => toVideoSample(au, i === 0));
    const firstVideoBaseDts90k = track1CumulativeDts90k;
    for (const vs of firstVideoSamples) {
      track1CumulativeDts90k += vs.duration;
    }

    if (useDualBuffers && videoSb) {
      this.videoSb = videoSb;
      this.audioSb = audioSb;

      videoInit = createVideoInitSegment(
        latestSpsList,
        latestPpsList,
        latestSpsInfo,
        startupAus[0].duration90k,
      );
      if (hasAudioTrack && audioSb && audioAsc) {
        audioInit = createAudioInitSegment(audioAsc, detectedAudioSampleRate, 2);
        await Promise.all([
          this.appendChunkWithQuotaRecovery(videoSb, videoInit.initBytes, video),
          this.appendChunkWithQuotaRecovery(audioSb, audioInit.initBytes, video),
        ]);
      } else {
        await this.appendChunkWithQuotaRecovery(videoSb, videoInit.initBytes, video);
      }
      if (this.aborted || ms.readyState !== 'open') return;

      const firstVideoFrag = serializeMediaFragment(
        videoInit.iso,
        1,
        firstVideoSamples,
        true,
        firstVideoBaseDts90k,
      );
      if (hasAudioTrack && audioSb && audioInit && startupAudioSamples.length > 0) {
        const firstAudioFrag = serializeMediaFragment(
          audioInit.iso,
          1,
          startupAudioSamples,
          false,
        );
        await Promise.all([
          this.appendChunkWithQuotaRecovery(videoSb, firstVideoFrag, video),
          this.appendChunkWithQuotaRecovery(audioSb, firstAudioFrag, video),
        ]);
      } else {
        await this.appendChunkWithQuotaRecovery(videoSb, firstVideoFrag, video);
      }
      if (this.aborted || ms.readyState !== 'open') return;
      this.snapToBufferedStart(video);
    } else {
      const mimeCandidates = hasAudioTrack
        ? [
            `video/mp4; codecs="${avcCodec}, mp4a.40.2"`,
            'video/mp4; codecs="avc1.4D401E, mp4a.40.2"',
            'video/mp4; codecs="avc1.640028, mp4a.40.2"',
            'video/mp4; codecs="avc1.42E01E, mp4a.40.2"',
          ]
        : videoMimeCandidates;
      const chosenMime =
        mimeCandidates.find((m) => MediaSource.isTypeSupported(m)) ?? mimeCandidates[0];
      const sb = ms.addSourceBuffer(chosenMime);
      sb.mode = 'segments';
      muxedSb = sb;
      this.videoSb = sb;
      this.audioSb = null;

      muxedInit = createMuxedInitSegment(
        latestSpsList,
        latestPpsList,
        latestSpsInfo,
        startupAus[0].duration90k,
        audioAsc
          ? {
              audioSpecificConfig: audioAsc,
              sampleRate: detectedAudioSampleRate,
              channels: 2,
            }
          : null,
      );
      await this.appendChunkWithQuotaRecovery(sb, muxedInit.initBytes, video);
      if (this.aborted || ms.readyState !== 'open') return;

      const firstMuxedFrag = serializeMuxedFragment(
        muxedInit.iso,
        firstVideoSamples,
        hasAudioTrack ? startupAudioSamples : [],
        firstVideoBaseDts90k,
      );
      await this.appendChunkWithQuotaRecovery(sb, firstMuxedFrag, video);
      if (this.aborted || ms.readyState !== 'open') return;
      this.snapToBufferedStart(video);
    }

    const handleGapCheck = () => {
      if (this.aborted) return;
      if (this.bridgeBufferGap(video)) {
        options.onBufferingChange?.(false);
      }
    };
    this.boundVideo = video;
    this.gapHandler = handleGapCheck;
    video.addEventListener('waiting', handleGapCheck);
    video.addEventListener('timeupdate', handleGapCheck);

    options.onBufferingChange?.(false);
    options.onFirstFrameReady?.();

    const activeVideoSb = useDualBuffers ? videoSb! : muxedSb!;
    let audioAppendChain: Promise<void> = Promise.resolve();

    // Continuous background streaming loop using 1 MB chunks (<15ms read+parse cycle)
    while (!this.aborted && !eof && ms.readyState === 'open') {
      while (
        !this.aborted &&
        ms.readyState === 'open' &&
        activeVideoSb.buffered.length > 0 &&
        activeVideoSb.buffered.end(activeVideoSb.buffered.length - 1) - video.currentTime > 20
      ) {
        await new Promise((r) => setTimeout(r, 150));
      }
      if (this.aborted || ms.readyState !== 'open') break;

      const chunk = await reader.readNextChunk(1024 * 1024);
      if (this.aborted || ms.readyState !== 'open') break;
      eof = chunk.eof;

      // Evict old history > 15s behind playhead to stay safely under MSE quota
      if (video.currentTime > 24) {
        const removeEnd = Math.floor(video.currentTime - 15);
        if (activeVideoSb.buffered.length > 0 && activeVideoSb.buffered.start(0) < removeEnd - 2) {
          await this.removeRange(activeVideoSb, 0, removeEnd);
        }
        if (this.aborted || ms.readyState !== 'open') break;
      }

      const vSamples =
        chunk.aus.length > 0 ? chunk.aus.map((au) => toVideoSample(au, false)) : [];

      if (useDualBuffers && videoInit && videoSb) {
        if (vSamples.length > 0) {
          const chunkVideoBaseDts90k = track1CumulativeDts90k;
          for (const vs of vSamples) {
            track1CumulativeDts90k += vs.duration;
          }
          const videoFrag = serializeMediaFragment(
            videoInit.iso,
            1,
            vSamples,
            true,
            chunkVideoBaseDts90k,
          );
          await this.appendChunkWithQuotaRecovery(videoSb, videoFrag, video);
        }

        if (hasAudioTrack && audioSb && audioInit) {
          if (chunk.audioEa3 && chunk.audioFrameCount > 0) {
            const audioBlock = {
              ea3Bytes: chunk.audioEa3,
              frameCount: chunk.audioFrameCount,
              firstPts90k: chunk.firstAudioPts90k,
              sampleRate: chunk.audioSampleRate,
            };
            const isChunkEof = eof;
            const targetAudioSb = audioSb;
            const targetAudioIso = audioInit.iso;
            audioAppendChain = audioAppendChain
              .then(async () => {
                if (this.aborted || ms.readyState !== 'open') return;
                if (video.currentTime > 24) {
                  const removeEnd = Math.floor(video.currentTime - 15);
                  if (
                    targetAudioSb.buffered.length > 0 &&
                    targetAudioSb.buffered.start(0) < removeEnd - 2
                  ) {
                    await this.removeRange(targetAudioSb, 0, removeEnd);
                  }
                  if (this.aborted || ms.readyState !== 'open') return;
                }
                const aSamples = await encodeAudioBlocksToSamples([audioBlock], isChunkEof);
                if (this.aborted || ms.readyState !== 'open' || aSamples.length === 0) return;
                const audioFrag = serializeMediaFragment(targetAudioIso, 1, aSamples, false);
                await this.appendChunkWithQuotaRecovery(targetAudioSb, audioFrag, video);
              })
              .catch((err) => {
                if (!this.aborted) {
                  console.warn('[UMD] Concurrent audio pipeline error:', err);
                }
              });
          } else if (eof && audioState.pipe) {
            const targetAudioSb = audioSb;
            const targetAudioIso = audioInit.iso;
            const pipeRef = audioState.pipe;
            audioAppendChain = audioAppendChain
              .then(async () => {
                if (this.aborted || ms.readyState !== 'open') return;
                const tailAac = await pipeRef.flush();
                if (this.aborted || ms.readyState !== 'open' || tailAac.length === 0) return;
                const aSamples: FragmentSampleInput[] = [];
                for (const s of tailAac) {
                  const dts = audioState.sampleCursor;
                  audioState.sampleCursor += s.duration;
                  aSamples.push({data: s.data, duration: s.duration, dts, cts: dts, isSync: true});
                }
                const audioFrag = serializeMediaFragment(targetAudioIso, 1, aSamples, false);
                await this.appendChunkWithQuotaRecovery(targetAudioSb, audioFrag, video);
              })
              .catch((err) => {
                if (!this.aborted) {
                  console.warn('[UMD] Concurrent audio flush error:', err);
                }
              });
          }
        }
      } else if (muxedInit && muxedSb) {
        let aSamples: FragmentSampleInput[] = [];
        if (hasAudioTrack && chunk.audioEa3 && chunk.audioFrameCount > 0) {
          aSamples = await encodeAudioBlocksToSamples(
            [
              {
                ea3Bytes: chunk.audioEa3,
                frameCount: chunk.audioFrameCount,
                firstPts90k: chunk.firstAudioPts90k,
                sampleRate: chunk.audioSampleRate,
              },
            ],
            eof,
          );
        } else if (hasAudioTrack && eof && audioState.pipe) {
          const tailAac = await audioState.pipe.flush();
          for (const s of tailAac) {
            const dts = audioState.sampleCursor;
            audioState.sampleCursor += s.duration;
            aSamples.push({data: s.data, duration: s.duration, dts, cts: dts, isSync: true});
          }
        }

        if (vSamples.length > 0 || aSamples.length > 0) {
          const chunkVideoBaseDts90k = track1CumulativeDts90k;
          for (const vs of vSamples) {
            track1CumulativeDts90k += vs.duration;
          }
          const frag = serializeMuxedFragment(
            muxedInit.iso,
            vSamples,
            aSamples,
            vSamples.length > 0 ? chunkVideoBaseDts90k : undefined,
          );
          await this.appendChunkWithQuotaRecovery(muxedSb, frag, video);
        }
      }

      this.bridgeBufferGap(video);
    }

    if (useDualBuffers) {
      await audioAppendChain;
    }

    if (
      !this.aborted &&
      ms.readyState === 'open' &&
      !activeVideoSb.updating &&
      (!audioSb || !audioSb.updating)
    ) {
      try {
        ms.endOfStream();
      } catch {
        // Ignore endOfStream race
      }
    }
  }

  private async appendChunkWithQuotaRecovery(
    sb: SourceBuffer,
    data: Uint8Array,
    video: HTMLVideoElement,
  ): Promise<void> {
    if (data.byteLength === 0 || this.aborted) return;
    try {
      await this.appendChunk(sb, data);
    } catch (err) {
      const isQuota =
        err instanceof DOMException &&
        (err.name === 'QuotaExceededError' || err.code === 22);
      if (!isQuota || this.aborted || sb.buffered.length === 0) {
        throw err;
      }
      const evictEnd = Math.max(sb.buffered.start(0) + 1, Math.floor(video.currentTime - 5));
      if (evictEnd > sb.buffered.start(0)) {
        await this.removeRange(sb, 0, evictEnd);
      }
      if (!this.aborted) {
        await this.appendChunk(sb, data);
      }
    }
  }

  private snapToBufferedStart(video: HTMLVideoElement): void {
    const vStart =
      this.videoSb && this.videoSb.buffered.length > 0 ? this.videoSb.buffered.start(0) : 0;
    const aStart =
      this.audioSb && this.audioSb.buffered.length > 0 ? this.audioSb.buffered.start(0) : 0;
    const startTarget = Math.max(vStart, aStart);
    if (startTarget > 0.001 && startTarget < 4.0 && video.currentTime < startTarget) {
      video.currentTime = startTarget + 0.004;
    }
  }

  private bridgeBufferGap(video: HTMLVideoElement): boolean {
    const buffered = video.buffered;
    if (!buffered || buffered.length === 0) return false;
    const t = video.currentTime;
    const firstStart = buffered.start(0);
    if (t + 0.02 < firstStart && firstStart - t <= 2.5) {
      video.currentTime = firstStart + 0.006;
      if (!video.paused) void video.play().catch(() => {});
      return true;
    }
    for (let i = 0; i < buffered.length - 1; i++) {
      const endCur = buffered.end(i);
      const startNext = buffered.start(i + 1);
      const gap = startNext - endCur;
      if (gap > 0 && gap <= 2.5 && t >= endCur - 0.15 && t <= startNext + 0.05) {
        video.currentTime = startNext + 0.006;
        if (!video.paused) void video.play().catch(() => {});
        return true;
      }
    }
    return false;
  }

  private removeRange(sb: SourceBuffer, start: number, end: number): Promise<void> {
    if (this.aborted || end <= start || sb.updating) return Promise.resolve();
    return new Promise((resolve) => {
      const done = () => {
        sb.removeEventListener('updateend', done);
        sb.removeEventListener('error', done);
        resolve();
      };
      sb.addEventListener('updateend', done);
      sb.addEventListener('error', done);
      try {
        sb.remove(start, end);
      } catch {
        done();
      }
    });
  }

  private async appendChunk(sb: SourceBuffer, data: Uint8Array): Promise<void> {
    if (data.byteLength === 0) return;
    await new Promise<void>((resolve, reject) => {
      if (this.aborted) {
        resolve();
        return;
      }
      const onUpdateEnd = () => {
        sb.removeEventListener('updateend', onUpdateEnd);
        sb.removeEventListener('error', onErr);
        resolve();
      };
      const onErr = () => {
        sb.removeEventListener('updateend', onUpdateEnd);
        sb.removeEventListener('error', onErr);
        reject(new Error('SourceBuffer append error'));
      };
      sb.addEventListener('updateend', onUpdateEnd);
      sb.addEventListener('error', onErr);
      try {
        const buf = new ArrayBuffer(data.byteLength);
        new Uint8Array(buf).set(data);
        sb.appendBuffer(buf);
      } catch (err) {
        sb.removeEventListener('updateend', onUpdateEnd);
        sb.removeEventListener('error', onErr);
        reject(err);
      }
    });
    // Cooperative main-thread yield after SourceBuffer updateend so the browser compositor
    // paints decoded video frames before the next 1.5 MB .MPS slice is parsed
    await new Promise<void>((r) => setTimeout(r, 0));
  }

  public dispose(video?: HTMLVideoElement | null): void {
    this.aborted = true;
    this.aacPipeline?.dispose();
    this.aacPipeline = null;

    const targetVideo = video ?? this.boundVideo;
    if (targetVideo && this.gapHandler) {
      targetVideo.removeEventListener('waiting', this.gapHandler);
      targetVideo.removeEventListener('timeupdate', this.gapHandler);
    }
    this.gapHandler = null;
    this.boundVideo = null;

    if (this.mediaSource && this.mediaSource.readyState === 'open') {
      try {
        const vIdle = !this.videoSb || !this.videoSb.updating;
        const aIdle = !this.audioSb || !this.audioSb.updating;
        if (vIdle && aIdle) {
          this.mediaSource.endOfStream();
        }
      } catch {
        // Ignore cleanup errors
      }
    }
    this.videoSb = null;
    this.audioSb = null;
    this.mediaSource = null;

    if (video) {
      video.pause();
      video.removeAttribute('src');
      video.load();
    }

    if (this.objectUrl) {
      URL.revokeObjectURL(this.objectUrl);
      this.objectUrl = null;
    }
  }
}
