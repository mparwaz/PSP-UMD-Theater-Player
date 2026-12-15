import {FFmpeg} from '@ffmpeg/ffmpeg';
import {ContinuousFmp4Player} from './continuousFmp4Player';
import {readEntryBuffer, type IsoFileEntry} from './isoReader';
import {
  ensureH264StartsAtSps,
  extractPsmfWindow,
  h264StartsAtAnnexBSps,
  inspectPsmfFile,
  type PsmfHeaderInfo,
} from './psmfDemuxer';
import type {ClpAudioStreamInfo, ClpSubtitleStreamInfo, UmdChapter} from './umdParser';

export interface ProbedAudioTrack {
  streamIndex: string;
  orderIndex: number;
  codec: string;
  language: string;
  channels: string;
  label: string;
}

export interface ProbedSubtitleTrack {
  streamIndex: string;
  orderIndex: number;
  codec: string;
  language: string;
  label: string;
}

export interface MpsProbeInfo {
  durationSec: number;
  videoCodec: string;
  resolution: string;
  fps: string;
  bitrateKbps: number | null;
  audioTracks: ProbedAudioTrack[];
  subtitleTracks: ProbedSubtitleTrack[];
}

export class FFmpegTransmuxError extends Error {
  public readonly stderrLines: string[];

  constructor(message: string, stderrLines: string[]) {
    super(message);
    this.name = 'FFmpegTransmuxError';
    this.stderrLines = stderrLines;
  }
}

let sharedFFmpeg: FFmpeg | null = null;
let loadPromise: Promise<FFmpeg> | null = null;

interface QueuedFfmpegTask {
  run: () => Promise<void>;
}
const playbackTasks: QueuedFfmpegTask[] = [];
const backgroundTasks: QueuedFfmpegTask[] = [];
let ffmpegBusy = false;

function drainFfmpegQueue(): void {
  if (ffmpegBusy) return;
  const next = playbackTasks.shift() ?? backgroundTasks.shift();
  if (!next) return;
  ffmpegBusy = true;
  void next.run().finally(() => {
    ffmpegBusy = false;
    drainFfmpegQueue();
  });
}

/**
 * Priority-aware FFmpeg WASM lock so active playback chunks ALWAYS preempt
 * background thumbnail extraction and never starve or freeze the player.
 */
function runWithFFmpegLock<T>(
  task: () => Promise<T>,
  priority: 'playback' | 'background' = 'playback',
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const wrapped: QueuedFfmpegTask = {
      run: async () => {
        try {
          resolve(await task());
        } catch (err) {
          reject(err);
        }
      },
    };
    if (priority === 'playback') {
      playbackTasks.push(wrapped);
    } else {
      backgroundTasks.push(wrapped);
    }
    drainFfmpegQueue();
  });
}

async function fetchValidatedBlobUrl(
  url: string,
  kind: 'js' | 'wasm',
  timeoutMs = 25000,
): Promise<string> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      mode: url.startsWith('http') ? 'cors' : 'same-origin',
      credentials: 'same-origin',
      signal: controller.signal,
    });
    if (!res.ok) {
      throw new Error(`HTTP ${res.status} fetching ${url}`);
    }
    const buf = await res.arrayBuffer();
    const bytes = new Uint8Array(buf);
    if (kind === 'wasm') {
      if (
        bytes.byteLength < 1024 ||
        bytes[0] !== 0x00 ||
        bytes[1] !== 0x61 ||
        bytes[2] !== 0x73 ||
        bytes[3] !== 0x6d
      ) {
        throw new Error(`Invalid WebAssembly binary payload from ${url}`);
      }
      return URL.createObjectURL(new Blob([buf], {type: 'application/wasm'}));
    }
    if (bytes.byteLength < 64 || bytes[0] === 0x3c) {
      throw new Error(`Invalid JS module payload from ${url}`);
    }
    return URL.createObjectURL(new Blob([buf], {type: 'text/javascript'}));
  } finally {
    clearTimeout(timer);
  }
}

async function loadFfmpegWithTimeout(
  ffmpeg: FFmpeg,
  config: {coreURL: string; wasmURL: string; workerURL?: string},
  timeoutMs = 25000,
): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    await Promise.race([
      ffmpeg.load(config),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          reject(new Error(`FFmpeg WebAssembly worker timed out after ${timeoutMs / 1000}s`));
        }, timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Loads the FFmpeg WebAssembly engine using validated Blob URLs derived from multi-threaded
 * @ffmpeg/core-mt when `self.crossOriginIsolated === true`, falling back to local same-origin
 * single-threaded core assets and CDN mirrors with timeout guards so deployments under
 * COOP/COEP (such as Vercel) never hang silently during initialization.
 */
export async function getFFmpegInstance(
  onLog?: (message: string) => void,
  onStatus?: (detail: string) => void,
): Promise<FFmpeg> {
  if (sharedFFmpeg && sharedFFmpeg.loaded) {
    return sharedFFmpeg;
  }
  if (loadPromise) {
    return loadPromise;
  }

  const canUseMt = typeof self !== 'undefined' && self.crossOriginIsolated === true;
  const candidateBases: Array<{label: string; base: string; multiThread: boolean}> = [
    ...(canUseMt
      ? [
          {
            label: 'jsDelivr WASM core-mt',
            base: 'https://cdn.jsdelivr.net/npm/@ffmpeg/core-mt@0.12.10/dist/esm',
            multiThread: true,
          },
          {
            label: 'unpkg WASM core-mt',
            base: 'https://unpkg.com/@ffmpeg/core-mt@0.12.10/dist/esm',
            multiThread: true,
          },
        ]
      : []),
    {label: 'same-origin WASM core', base: '/ffmpeg-core', multiThread: false},
    {
      label: 'jsDelivr WASM mirror',
      base: 'https://cdn.jsdelivr.net/npm/@ffmpeg/core@0.12.10/dist/esm',
      multiThread: false,
    },
    {
      label: 'unpkg WASM mirror',
      base: 'https://unpkg.com/@ffmpeg/core@0.12.10/dist/esm',
      multiThread: false,
    },
  ];

  loadPromise = (async () => {
    let lastError: unknown = null;

    for (const candidate of candidateBases) {
      const ffmpeg = new FFmpeg();
      if (onLog) {
        ffmpeg.on('log', ({message}) => onLog(message));
      }
      let coreBlobUrl: string | null = null;
      let wasmBlobUrl: string | null = null;
      let workerBlobUrl: string | null = null;
      try {
        onStatus?.(`Fetching FFmpeg WASM (${candidate.label})...`);
        if (candidate.multiThread) {
          [coreBlobUrl, wasmBlobUrl, workerBlobUrl] = await Promise.all([
            fetchValidatedBlobUrl(`${candidate.base}/ffmpeg-core.js`, 'js', 25000),
            fetchValidatedBlobUrl(`${candidate.base}/ffmpeg-core.wasm`, 'wasm', 35000),
            fetchValidatedBlobUrl(`${candidate.base}/ffmpeg-core.worker.js`, 'js', 25000),
          ]);
        } else {
          [coreBlobUrl, wasmBlobUrl] = await Promise.all([
            fetchValidatedBlobUrl(`${candidate.base}/ffmpeg-core.js`, 'js', 25000),
            fetchValidatedBlobUrl(`${candidate.base}/ffmpeg-core.wasm`, 'wasm', 35000),
          ]);
        }
        onStatus?.(
          candidate.multiThread
            ? 'Initializing multi-threaded WebAssembly worker...'
            : 'Initializing WebAssembly worker...',
        );
        await loadFfmpegWithTimeout(
          ffmpeg,
          workerBlobUrl
            ? {coreURL: coreBlobUrl, wasmURL: wasmBlobUrl, workerURL: workerBlobUrl}
            : {coreURL: coreBlobUrl, wasmURL: wasmBlobUrl},
          25000,
        );
        sharedFFmpeg = ffmpeg;
        return ffmpeg;
      } catch (err) {
        lastError = err;
        console.warn(`[UMD] FFmpeg load attempt failed (${candidate.label}):`, err);
        if (coreBlobUrl) URL.revokeObjectURL(coreBlobUrl);
        if (wasmBlobUrl) URL.revokeObjectURL(wasmBlobUrl);
        if (workerBlobUrl) URL.revokeObjectURL(workerBlobUrl);
        try {
          ffmpeg.terminate();
        } catch {
          // Ignore terminate error
        }
      }
    }

    // Final direct attempt using bare relative URLs in case Blob Worker import is restricted
    const directFfmpeg = new FFmpeg();
    if (onLog) {
      directFfmpeg.on('log', ({message}) => onLog(message));
    }
    try {
      await loadFfmpegWithTimeout(
        directFfmpeg,
        {
          coreURL: '/ffmpeg-core/ffmpeg-core.js',
          wasmURL: '/ffmpeg-core/ffmpeg-core.wasm',
        },
        20000,
      );
      sharedFFmpeg = directFfmpeg;
      return directFfmpeg;
    } catch (directErr) {
      try {
        directFfmpeg.terminate();
      } catch {
        // Ignore terminate error
      }
      throw lastError instanceof Error
        ? lastError
        : directErr instanceof Error
          ? directErr
          : new Error('Unable to initialize FFmpeg WebAssembly worker.');
    }
  })();

  try {
    return await loadPromise;
  } catch (err) {
    loadPromise = null;
    throw err;
  }
}

/**
 * Probes an .MPS stream using zero-RAM File.slice() PES inspection + elementary video probe.
 * Never feeds raw .MPS into FFmpeg (avoiding false AC-3 detection on 0xBD ATRAC3+ streams).
 */
export async function probeMpsStream(
  ffmpeg: FFmpeg,
  _inputPath: string,
  file?: File,
  entry?: IsoFileEntry,
  clpAudioStreams?: ClpAudioStreamInfo[],
  clpSubtitleStreams?: ClpSubtitleStreamInfo[],
): Promise<MpsProbeInfo> {
  if (!file || !entry) {
    return {
      durationSec: 0,
      videoCodec: 'H.264 / AVC',
      resolution: '720x480',
      fps: '29.97',
      bitrateKbps: null,
      audioTracks: [
        {
          streamIndex: '0:bd:0',
          orderIndex: 0,
          codec: 'ATRAC3+',
          language: 'TRACK 1',
          channels: 'Stereo · 44.1kHz',
          label: 'Track 1 · ATRAC3+ (Stereo)',
        },
      ],
      subtitleTracks: [],
    };
  }

  const psmfInfo = await inspectPsmfFile(file, entry, clpAudioStreams, clpSubtitleStreams);

  let videoCodec = 'H.264 / AVC';
  let resolution = '720x480';

  // Extract a tiny sample via File.slice() to inspect resolution/fps cleanly
  const sample = await extractPsmfWindow(file, entry, psmfInfo, {
    startSec: 0,
    durationSec: 2,
    audioOrderIndex: 0,
    totalDurationSec: Math.max(psmfInfo.durationSec, 10),
  });
  let fps = String(sample.detectedFps || 29.97);

  if (sample.videoH264.byteLength > 256) {
    await runWithFFmpegLock(async () => {
      const usePesSample = Boolean(sample.videoPesMpeg && sample.videoPesMpeg.byteLength > 256);
      const sampleName = `probe_${Date.now()}.${usePesSample ? 'mpg' : 'h264'}`;
      const logs: string[] = [];
      const logHandler = ({message}: {message: string}) => {
        logs.push(message);
      };

      ffmpeg.on('log', logHandler);
      try {
        await ffmpeg.writeFile(
          sampleName,
          usePesSample && sample.videoPesMpeg ? sample.videoPesMpeg : sample.videoH264,
        );
        await ffmpeg.exec(
          usePesSample
            ? ['-hide_banner', '-f', 'mpeg', '-i', sampleName]
            : [
                '-hide_banner',
                '-f',
                'h264',
                '-framerate',
                String(sample.detectedFps || 29.97),
                '-i',
                sampleName,
              ],
        );
      } catch {
        // Expected when -i has no output file
      } finally {
        ffmpeg.off('log', logHandler);
        await ffmpeg.deleteFile(sampleName).catch(() => {});
      }

      const videoLine = logs.find((l) => /Stream #\d+:\d+.*Video:/i.test(l));
      if (videoLine) {
        const codecMatch = videoLine.match(/Video:\s*([^,\s]+)/i);
        if (codecMatch) videoCodec = codecMatch[1].toUpperCase();
        const resMatch = videoLine.match(/(\d{3,4}x\d{3,4})/);
        if (resMatch) resolution = resMatch[1];
        const fpsMatch = videoLine.match(/(\d+(?:\.\d+)?)\s*fps/i);
        if (fpsMatch) fps = fpsMatch[1];
      }
    });
  }

  const audioTracks: ProbedAudioTrack[] =
    psmfInfo.audioTracks.length > 0
      ? psmfInfo.audioTracks
      : [
          {
            streamIndex: '0:bd:0',
            orderIndex: 0,
            codec: 'ATRAC3+',
            language: 'TRACK 1',
            channels: 'Stereo · 44.1kHz',
            label: 'Track 1 · ATRAC3+ (Stereo)',
          },
        ];

  return {
    durationSec: psmfInfo.durationSec,
    videoCodec,
    resolution,
    fps,
    bitrateKbps: null,
    audioTracks,
    subtitleTracks: psmfInfo.subtitleTracks,
  };
}

/**
 * Converts ICON1.PMF (PSP animated MPEG-PS H.264 icon) into a looping MP4 Blob URL
 * by extracting clean elementary H.264 NAL units from 0xE0 PES packets.
 */
export async function transcodeIcon1Pmf(
  ffmpeg: FFmpeg,
  _pmfPath: string,
  file?: File,
  entry?: IsoFileEntry,
): Promise<string | null> {
  if (!file || !entry) return null;
  const psmfInfo = await inspectPsmfFile(file, entry);
  const windowData = await extractPsmfWindow(file, entry, psmfInfo, {
    startSec: 0,
    audioOrderIndex: 0,
    totalDurationSec: Math.max(psmfInfo.durationSec, 15),
  });
  if (windowData.videoH264.byteLength < 256) return null;

  return runWithFFmpegLock(async () => {
    const tag = Date.now();
    const vidName = `icon1_${tag}.h264`;
    const outName = `icon1_${tag}.mp4`;
    try {
      await ffmpeg.writeFile(vidName, windowData.videoH264);
      const code = await ffmpeg.exec([
        '-f',
        'h264',
        '-framerate',
        '29.97',
        '-i',
        vidName,
        '-c:v',
        'copy',
        '-an',
        '-movflags',
        'frag_keyframe+empty_moov+default_base_moof',
        outName,
      ]);
      if (code !== 0) return null;
      const data = await ffmpeg.readFile(outName);
      const bytes = data instanceof Uint8Array ? new Uint8Array(data) : new Uint8Array();
      if (bytes.byteLength < 128) return null;
      return URL.createObjectURL(new Blob([bytes.slice().buffer], {type: 'video/mp4'}));
    } catch {
      return null;
    } finally {
      await ffmpeg.deleteFile(vidName).catch(() => {});
      await ffmpeg.deleteFile(outName).catch(() => {});
    }
  });
}

/**
 * Converts SND0.AT3 (ATRAC3+ XMB preview music) into an AAC/M4A Blob URL.
 * Reads from mounted WORKERFS at3Path when available, or falls back to direct File.slice()
 * read into MEMFS so audio previews work even if WORKERFS is unavailable.
 */
export async function transcodeSnd0At3(
  ffmpeg: FFmpeg,
  at3Path: string,
  file?: File,
  entry?: IsoFileEntry,
): Promise<string | null> {
  return runWithFFmpegLock(async () => {
    const tag = Date.now();
    const outName = `snd0_${tag}.m4a`;
    const memName = `snd0_in_${tag}.at3`;
    let usedMemInput = false;
    try {
      let code = -1;
      if (at3Path) {
        try {
          code = await ffmpeg.exec([
            '-i',
            at3Path,
            '-c:a',
            'aac',
            '-b:a',
            '160k',
            '-f',
            'ipod',
            outName,
          ]);
        } catch {
          code = -1;
        }
      }
      if (code !== 0 && file && entry && entry.size > 0 && entry.size <= 16 * 1024 * 1024) {
        const at3Buf = await readEntryBuffer(file, entry);
        await ffmpeg.writeFile(memName, new Uint8Array(at3Buf));
        usedMemInput = true;
        code = await ffmpeg.exec([
          '-i',
          memName,
          '-c:a',
          'aac',
          '-b:a',
          '160k',
          '-f',
          'ipod',
          outName,
        ]);
      }
      if (code !== 0) return null;
      const data = await ffmpeg.readFile(outName);
      const bytes = data instanceof Uint8Array ? new Uint8Array(data) : new Uint8Array();
      if (bytes.byteLength < 128) return null;
      return URL.createObjectURL(new Blob([bytes.slice().buffer], {type: 'audio/mp4'}));
    } catch {
      return null;
    } finally {
      await ffmpeg.deleteFile(outName).catch(() => {});
      if (usedMemInput) {
        await ffmpeg.deleteFile(memName).catch(() => {});
      }
    }
  });
}

/**
 * Extracts real keyframe JPEG thumbnails for each chapter timestamp by demuxing a tiny
 * File.slice() elementary H.264 chunk (never feeding raw .MPS to FFmpeg).
 */
export async function extractChapterThumbnails(
  ffmpeg: FFmpeg,
  _inputPath: string,
  chapters: UmdChapter[],
  signal: AbortSignal,
  onThumbnail: (chapterIndex: number, blobUrl: string) => void,
  file?: File,
  entry?: IsoFileEntry,
  totalDurationSec = 3600,
): Promise<void> {
  if (!file || !entry) return;
  const psmfInfo = await inspectPsmfFile(file, entry);

  for (const chapter of chapters) {
    if (signal.aborted) return;
    const seekSec = Math.max(0.5, chapter.timestampSec + 1);
    const slice = await extractPsmfWindow(file, entry, psmfInfo, {
      startSec: seekSec,
      durationSec: 2.5,
      audioOrderIndex: 0,
      totalDurationSec: Math.max(psmfInfo.durationSec || totalDurationSec, 10),
    });
    if (signal.aborted || slice.videoH264.byteLength < 256) continue;

    await runWithFFmpegLock(async () => {
      if (signal.aborted) return;
      const tag = `${chapter.index}_${Date.now()}`;
      const vidName = `thumb_${tag}.h264`;
      const outName = `thumb_${tag}.jpg`;
      try {
        await ffmpeg.writeFile(vidName, slice.videoH264);
        const code = await ffmpeg.exec([
          '-f',
          'h264',
          '-framerate',
          '29.97',
          '-i',
          vidName,
          '-vframes',
          '1',
          '-vf',
          'scale=160:90:force_original_aspect_ratio=decrease,pad=160:90:(ow-iw)/2:(oh-ih)/2',
          '-q:v',
          '4',
          '-f',
          'image2',
          outName,
        ]);
        if (signal.aborted) return;
        if (code === 0) {
          const data = await ffmpeg.readFile(outName);
          const bytes = data instanceof Uint8Array ? new Uint8Array(data) : new Uint8Array();
          if (bytes.byteLength > 100) {
            const url = URL.createObjectURL(new Blob([bytes.slice().buffer], {type: 'image/jpeg'}));
            onThumbnail(chapter.index, url);
          }
        }
      } catch {
        // Ignore single thumbnail error
      } finally {
        await ffmpeg.deleteFile(vidName).catch(() => {});
        await ffmpeg.deleteFile(outName).catch(() => {});
      }
    }, 'background');
  }
}

export interface TransmuxSegmentOptions {
  startSec?: number;
  durationSec?: number;
  audioOrderIndex?: number;
  startByteOffset?: number;
  audioLookbackBytes?: number;
  cachedPsmfInfo?: PsmfHeaderInfo;
  requireAudioTrack?: boolean;
  allowEmptyAtEof?: boolean;
  source?: {
    file: File;
    entry: IsoFileEntry;
    totalDurationSec: number;
    clpAudioStreams?: ClpAudioStreamInfo[];
    clpSubtitleStreams?: ClpSubtitleStreamInfo[];
  };
}

export interface TransmuxSegmentResult {
  bytes: Uint8Array;
  psmfInfo: PsmfHeaderInfo;
  nextPackOffset: number;
  eofReached: boolean;
  hasAudio: boolean;
  baseVideoTs90k: number | null;
  avcCodecString?: string | null;
}

/**
 * Internal worker shared by `transmuxMpsSegment` and `MseStreamController`.
 * Prefers clean synthesized video-only MPEG-PS (`videoPesMpeg`, 0xBA + 0xBC + 0xE0 only,
 * preserving exact studio 90 kHz PTS/DTS for B-frame ordering) with detected-FPS
 * elementary `video.h264` fallback. Syncs audio via `adelay` (silence-padded from 0.000s,
 * avoiding empty MSE buffer seams) or sample-accurate `atrim` so audio and people's voices
 * stay locked to video frames. NEVER feeds raw `.MPS` directly to FFmpeg.
 */
async function transmuxMpsSegmentWithMeta(
  ffmpeg: FFmpeg,
  _inputPath: string,
  options: TransmuxSegmentOptions = {},
): Promise<TransmuxSegmentResult> {
  if (!options.source) {
    throw new FFmpegTransmuxError(
      'Missing ISO file slice reference for MPEG-PS elementary demuxing.',
      [],
    );
  }

  const psmfInfo =
    options.cachedPsmfInfo ??
    (await inspectPsmfFile(
      options.source.file,
      options.source.entry,
      options.source.clpAudioStreams,
      options.source.clpSubtitleStreams,
    ));

  const windowData = await extractPsmfWindow(
    options.source.file,
    options.source.entry,
    psmfInfo,
    {
      startSec: options.startSec ?? 0,
      durationSec: options.durationSec,
      audioOrderIndex: options.audioOrderIndex ?? 0,
      totalDurationSec: options.source.totalDurationSec,
      startByteOffset: options.startByteOffset,
      audioLookbackBytes: options.audioLookbackBytes,
    },
  );

  const verifiedVideoH264 = h264StartsAtAnnexBSps(windowData.videoH264)
    ? windowData.videoH264
    : ensureH264StartsAtSps(windowData.videoH264, psmfInfo.spsPpsHeader).bytes;

  if (verifiedVideoH264.byteLength < 128 || !h264StartsAtAnnexBSps(verifiedVideoH264)) {
    if (options.allowEmptyAtEof && windowData.eofReached) {
      return {
        bytes: new Uint8Array(0),
        psmfInfo,
        nextPackOffset: windowData.nextPackOffset,
        eofReached: true,
        hasAudio: false,
        baseVideoTs90k: windowData.baseVideoTs90k,
        avcCodecString: windowData.avcCodecString ?? null,
      };
    }
    throw new FFmpegTransmuxError(
      'No clean Annex-B H.264 SPS (nal_unit_type 7) keyframe sequence found in the requested .MPS window.',
      [],
    );
  }

  const hasEa3Audio = Boolean(
    windowData.audioEa3 &&
      windowData.atracFrameCount > 0 &&
      windowData.audioEa3.byteLength > 96,
  );
  const useSilenceFallback = !hasEa3Audio && Boolean(options.requireAudioTrack);
  const effectiveHasAudio = hasEa3Audio || useSilenceFallback;

  const bytes = await runWithFFmpegLock(async () => {
    const tag = `${Date.now()}_${Math.floor(Math.random() * 1000)}`;
    const pesName = `video_pes_${tag}.mpg`;
    const vidName = `video_${tag}.h264`;
    const audName = `audio_${tag}.ea3`;
    const silenceName = `silence_${tag}.pcm`;
    const outName = `output_${tag}.mp4`;
    const stderrLogs: string[] = [];
    const logHandler = ({message}: {message: string}) => {
      const trimmed = message.trim();
      if (trimmed) stderrLogs.push(trimmed);
    };

    const appendAudioAndOutArgs = (baseArgs: string[], withAudioSync: boolean): string[] => {
      const args = [...baseArgs];
      const offsetSec = windowData.audioOffsetSec;

      if (hasEa3Audio && windowData.audioEa3) {
        args.push('-f', 'oma', '-i', audName);
      } else if (useSilenceFallback) {
        args.push('-f', 's16le', '-ar', '44100', '-ac', '2', '-i', silenceName);
      }

      if (effectiveHasAudio) {
        args.push(
          '-map',
          '0:v:0',
          '-map',
          '1:a:0',
          '-c:v',
          'copy',
          '-c:a',
          'aac',
          '-b:a',
          '192k',
          '-max_muxing_queue_size',
          '1024',
        );
        if (withAudioSync && hasEa3Audio) {
          if (offsetSec < -0.002) {
            args.push('-af', `atrim=start=${(-offsetSec).toFixed(4)},asetpts=PTS-STARTPTS`);
          } else if (offsetSec > 0.002) {
            const delayMs = Math.max(1, Math.round(offsetSec * 1000));
            args.push('-af', `adelay=${delayMs}:all=1,asetpts=PTS-STARTPTS`);
          }
        }
      } else {
        args.push('-map', '0:v:0', '-c:v', 'copy', '-an', '-max_muxing_queue_size', '1024');
      }

      args.push('-movflags', 'frag_keyframe+empty_moov+default_base_moof', outName);
      return args;
    };

    ffmpeg.on('log', logHandler);
    try {
      if (hasEa3Audio && windowData.audioEa3) {
        await ffmpeg.writeFile(audName, windowData.audioEa3);
      } else if (useSilenceFallback) {
        // 0.1s stereo 44.1kHz s16le silence to keep MSE moov track layout consistent
        await ffmpeg.writeFile(silenceName, new Uint8Array(44100 * 2 * 2 * 0.1));
      }

      let code = -1;
      const canUsePes = Boolean(windowData.videoPesMpeg && windowData.videoPesMpeg.byteLength > 128);
      if (canUsePes && windowData.videoPesMpeg) {
        await ffmpeg.writeFile(pesName, windowData.videoPesMpeg);
        const pesArgs = appendAudioAndOutArgs(
          ['-fflags', '+genpts', '-analyzeduration', '10M', '-probesize', '10M', '-f', 'mpeg', '-i', pesName],
          true,
        );
        code = await ffmpeg.exec(pesArgs);
      }

      if (code !== 0) {
        if (canUsePes && stderrLogs.length > 0) {
          console.warn('[UMD] video_pes.mpg transmux fell back to elementary H.264:', stderrLogs.slice(-5));
        }
        // Fallback to clean elementary Annex-B H.264 stream with detected FPS (never raw .MPS)
        stderrLogs.length = 0;
        await ffmpeg.deleteFile(outName).catch(() => {});
        await ffmpeg.writeFile(vidName, verifiedVideoH264);
        const h264Args = appendAudioAndOutArgs(
          [
            '-fflags',
            '+genpts',
            '-f',
            'h264',
            '-framerate',
            String(windowData.detectedFps || 29.97),
            '-i',
            vidName,
          ],
          true,
        );
        code = await ffmpeg.exec(h264Args);
      }

      if (code !== 0) {
        const last5 = stderrLogs.slice(-5);
        throw new FFmpegTransmuxError(
          `FFmpeg transmux exited with code ${code}`,
          last5.length > 0 ? last5 : ['No FFmpeg log lines captured.'],
        );
      }

      const raw = await ffmpeg.readFile(outName);
      if (!(raw instanceof Uint8Array) || raw.byteLength === 0) {
        throw new FFmpegTransmuxError(
          'FFmpeg produced an empty fragmented MP4 segment.',
          stderrLogs.slice(-5),
        );
      }
      return new Uint8Array(raw);
    } catch (err) {
      if (err instanceof FFmpegTransmuxError) throw err;
      throw new FFmpegTransmuxError(
        err instanceof Error ? err.message : 'FFmpeg transmux failed.',
        stderrLogs.slice(-5),
      );
    } finally {
      ffmpeg.off('log', logHandler);
      await ffmpeg.deleteFile(pesName).catch(() => {});
      await ffmpeg.deleteFile(vidName).catch(() => {});
      await ffmpeg.deleteFile(audName).catch(() => {});
      await ffmpeg.deleteFile(silenceName).catch(() => {});
      await ffmpeg.deleteFile(outName).catch(() => {});
    }
  }, 'playback');

  return {
    bytes,
    psmfInfo,
    nextPackOffset: windowData.nextPackOffset,
    eofReached: windowData.eofReached,
    hasAudio: effectiveHasAudio,
    baseVideoTs90k: windowData.baseVideoTs90k,
    avcCodecString: windowData.avcCodecString ?? null,
  };
}

/**
 * Demuxes a zero-RAM File.slice() window of an .MPS stream into clean elementary streams
 * (`video_pes.mpg` / `video.h264` + `audio.ea3`) and muxes them into fragmented MP4.
 * NEVER feeds raw .MPS into FFmpeg.
 */
export async function transmuxMpsSegment(
  ffmpeg: FFmpeg,
  inputPath: string,
  options: {
    startSec?: number;
    durationSec?: number;
    audioOrderIndex?: number;
    source?: {
      file: File;
      entry: IsoFileEntry;
      totalDurationSec: number;
      clpAudioStreams?: ClpAudioStreamInfo[];
      clpSubtitleStreams?: ClpSubtitleStreamInfo[];
    };
  } = {},
): Promise<Uint8Array> {
  const result = await transmuxMpsSegmentWithMeta(ffmpeg, inputPath, options);
  return result.bytes;
}

/**
 * MediaSource Extensions (MSE) streaming controller for fragmented MP4 playback.
 * Chains exact GOP-aligned byte offsets across 12s/20s segments, caches PSMF metadata,
 * evicts old buffer history, and bridges micro-gaps across chunk seams.
 */
export class MseStreamController {
  private mediaSource: MediaSource | null = null;
  private sourceBuffer: SourceBuffer | null = null;
  private objectUrl: string | null = null;
  private aborted = false;
  private boundVideo: HTMLVideoElement | null = null;
  private gapHandler: (() => void) | null = null;
  private continuousPlayer: ContinuousFmp4Player | null = null;

  public async playStream(
    video: HTMLVideoElement,
    ffmpeg: FFmpeg,
    inputPath: string,
    options: {
      startSec: number;
      totalDurationSec: number;
      audioOrderIndex: number;
      clipSizeBytes: number;
      file?: File;
      entry?: IsoFileEntry;
      clpAudioStreams?: ClpAudioStreamInfo[];
      clpSubtitleStreams?: ClpSubtitleStreamInfo[];
      onFirstFrameReady?: () => void;
      onBufferingChange?: (buffering: boolean) => void;
    },
  ): Promise<void> {
    this.dispose(video);
    this.aborted = false;

    const source =
      options.file && options.entry
        ? {
            file: options.file,
            entry: options.entry,
            totalDurationSec: options.totalDurationSec,
            clpAudioStreams: options.clpAudioStreams,
            clpSubtitleStreams: options.clpSubtitleStreams,
          }
        : undefined;

    const isSmallClip =
      options.clipSizeBytes <= 50 * 1024 * 1024 && options.totalDurationSec <= 120;

    const supportsMse =
      typeof MediaSource !== 'undefined' &&
      MediaSource.isTypeSupported('video/mp4; codecs="avc1.4D401E, mp4a.40.2"');

    if (isSmallClip || !supportsMse) {
      options.onBufferingChange?.(true);
      const bytes = await transmuxMpsSegment(ffmpeg, inputPath, {
        startSec: options.startSec,
        durationSec: isSmallClip ? undefined : 120,
        audioOrderIndex: options.audioOrderIndex,
        source,
      });
      if (this.aborted) return;
      const url = URL.createObjectURL(new Blob([bytes.slice().buffer], {type: 'video/mp4'}));
      this.objectUrl = url;
      video.src = url;
      options.onBufferingChange?.(false);
      options.onFirstFrameReady?.();
      return;
    }

    if (options.file && options.entry && ContinuousFmp4Player.isSupported()) {
      const cp = new ContinuousFmp4Player();
      this.continuousPlayer = cp;
      let firstFrameEmitted = false;
      try {
        await cp.play({
          video,
          ffmpeg,
          file: options.file,
          entry: options.entry,
          startSec: options.startSec,
          totalDurationSec: options.totalDurationSec,
          audioOrderIndex: options.audioOrderIndex,
          clpAudioStreams: options.clpAudioStreams,
          clpSubtitleStreams: options.clpSubtitleStreams,
          runSerializedFfmpeg: (fn) => runWithFFmpegLock(fn, 'playback'),
          onBufferingChange: options.onBufferingChange,
          onFirstFrameReady: () => {
            firstFrameEmitted = true;
            options.onFirstFrameReady?.();
          },
        });
        return;
      } catch (err) {
        cp.dispose(video);
        if (this.continuousPlayer === cp) {
          this.continuousPlayer = null;
        }
        if (this.aborted) return;
        if (firstFrameEmitted) {
          throw err;
        }
        console.warn('[UMD] Continuous MP4Box streaming fell back to chunked FFmpeg MSE:', err);
      }
    }

    // MSE progressive GOP-chained streaming for .MPS files > 50 MB (fallback path)
    options.onBufferingChange?.(true);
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

    // Demux & mux the opening 6s GOP chunk in parallel with MediaSource initialization for fast startup
    const firstChunkPromise = transmuxMpsSegmentWithMeta(ffmpeg, inputPath, {
      startSec: options.startSec,
      durationSec: 6,
      audioOrderIndex: options.audioOrderIndex,
      source,
    });

    const [, firstResult] = await Promise.all([sourceOpenPromise, firstChunkPromise]);
    if (this.aborted || ms.readyState !== 'open') return;

    const probedAvc = firstResult.avcCodecString;
    const mimeCandidates = firstResult.hasAudio
      ? [
          ...(probedAvc ? [`video/mp4; codecs="${probedAvc}, mp4a.40.2"`] : []),
          'video/mp4; codecs="avc1.4D401E, mp4a.40.2"',
          'video/mp4; codecs="avc1.640028, mp4a.40.2"',
          'video/mp4; codecs="avc1.42E01E, mp4a.40.2"',
        ]
      : [
          ...(probedAvc ? [`video/mp4; codecs="${probedAvc}"`] : []),
          'video/mp4; codecs="avc1.4D401E"',
          'video/mp4; codecs="avc1.640028"',
          'video/mp4; codecs="avc1.42E01E"',
        ];
    const chosenMime =
      mimeCandidates.find((m) => MediaSource.isTypeSupported(m)) ?? mimeCandidates[0];

    const sb = ms.addSourceBuffer(chosenMime);
    sb.mode = 'segments';
    sb.timestampOffset = 0;
    this.sourceBuffer = sb;

    // Attach automatic MSE buffer-seam gap bridging so playback never stalls on chunk boundaries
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

    await this.appendChunkWithQuotaRecovery(sb, firstResult.bytes, video);
    if (this.aborted || ms.readyState !== 'open') return;
    this.bridgeBufferGap(video);

    options.onBufferingChange?.(false);
    options.onFirstFrameReady?.();

    const expectedAudio = firstResult.hasAudio;
    const cachedPsmfInfo = firstResult.psmfInfo;
    const originVideoTs90k = firstResult.baseVideoTs90k;
    let prevByteOffset = -1;
    let nextByteOffset = firstResult.nextPackOffset;
    let eofReached = firstResult.eofReached;

    while (
      !this.aborted &&
      !eofReached &&
      ms.readyState === 'open' &&
      nextByteOffset > prevByteOffset
    ) {
      while (
        !this.aborted &&
        ms.readyState === 'open' &&
        sb.buffered.length > 0 &&
        sb.buffered.end(sb.buffered.length - 1) - video.currentTime > 45
      ) {
        await new Promise((r) => setTimeout(r, 250));
      }
      if (this.aborted || ms.readyState !== 'open') break;

      const chunk = await transmuxMpsSegmentWithMeta(ffmpeg, inputPath, {
        durationSec: 14,
        audioOrderIndex: options.audioOrderIndex,
        startByteOffset: nextByteOffset,
        audioLookbackBytes: 49152,
        cachedPsmfInfo,
        requireAudioTrack: expectedAudio,
        allowEmptyAtEof: true,
        source,
      });

      if (this.aborted || ms.readyState !== 'open') break;

      if (chunk.bytes.byteLength > 0) {
        if (
          sb.buffered.length > 0 &&
          video.currentTime > 45 &&
          sb.buffered.start(0) < video.currentTime - 30
        ) {
          await this.removeRange(sb, 0, Math.floor(video.currentTime - 25));
          if (this.aborted || ms.readyState !== 'open') break;
        }

        const fallbackEnd =
          sb.buffered.length > 0 ? sb.buffered.end(sb.buffered.length - 1) : 0;
        const timelineOffsetSec =
          originVideoTs90k !== null && chunk.baseVideoTs90k !== null
            ? Math.max(0, (chunk.baseVideoTs90k - originVideoTs90k) / 90000)
            : fallbackEnd;

        if (!sb.updating && ms.readyState === 'open') {
          sb.timestampOffset = timelineOffsetSec;
        }

        await this.appendChunkWithQuotaRecovery(sb, chunk.bytes, video);
        this.bridgeBufferGap(video);
      }

      prevByteOffset = nextByteOffset;
      nextByteOffset = chunk.nextPackOffset;
      eofReached = chunk.eofReached;
    }

    if (!this.aborted && ms.readyState === 'open' && !sb.updating) {
      try {
        ms.endOfStream();
      } catch {
        // Ignore if already ended
      }
    }
  }

  private bridgeBufferGap(video: HTMLVideoElement): boolean {
    const buffered = video.buffered;
    if (!buffered || buffered.length === 0) return false;

    const t = video.currentTime;
    const firstStart = buffered.start(0);
    if (t + 0.02 < firstStart && firstStart - t <= 2.5) {
      video.currentTime = firstStart + 0.008;
      if (!video.paused) void video.play().catch(() => {});
      return true;
    }

    for (let i = 0; i < buffered.length - 1; i++) {
      const endCur = buffered.end(i);
      const startNext = buffered.start(i + 1);
      const gap = startNext - endCur;
      if (gap > 0 && gap <= 2.5 && t >= endCur - 0.15 && t <= startNext + 0.05) {
        video.currentTime = startNext + 0.008;
        if (!video.paused) void video.play().catch(() => {});
        return true;
      }
    }
    return false;
  }

  private removeRange(sb: SourceBuffer, start: number, end: number): Promise<void> {
    if (this.aborted || end <= start || sb.updating) {
      return Promise.resolve();
    }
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

  private appendChunk(sb: SourceBuffer, data: Uint8Array): Promise<void> {
    return new Promise((resolve, reject) => {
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
  }

  public dispose(video?: HTMLVideoElement | null): void {
    this.aborted = true;
    if (this.continuousPlayer) {
      this.continuousPlayer.dispose(video);
      this.continuousPlayer = null;
    }
    const targetVideo = video ?? this.boundVideo;
    if (targetVideo && this.gapHandler) {
      targetVideo.removeEventListener('waiting', this.gapHandler);
      targetVideo.removeEventListener('timeupdate', this.gapHandler);
    }
    this.gapHandler = null;
    this.boundVideo = null;

    if (this.mediaSource && this.mediaSource.readyState === 'open') {
      try {
        if (this.sourceBuffer && !this.sourceBuffer.updating) {
          this.mediaSource.endOfStream();
        }
      } catch {
        // Ignore cleanup errors
      }
    }
    this.sourceBuffer = null;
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
