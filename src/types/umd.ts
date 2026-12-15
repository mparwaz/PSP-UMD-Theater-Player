import type {IsoIndex} from '../utils/isoReader';
import type {MpsProbeInfo} from '../utils/ffmpegPipeline';
import type {RcoParseResult} from '../utils/rcoEngine';
import type {ParamSfoData, UmdClip, UmdPlayItem} from '../utils/umdParser';

export type TheaterStage =
  | 'dropzone'
  | 'xmb-preview'
  | 'boot-splash'
  | 'intro-play'
  | 'root-menu'
  | 'playback';

export type ScreenMode = 'original' | 'zoom' | 'stretch' | 'fullscreen';

export type PlaybackSpeed = 1 | 1.5 | 2 | 4 | 8;

export interface UmdDiscPackage {
  file: File;
  isoIndex: IsoIndex;
  sfo: ParamSfoData;
  clips: UmdClip[];
  playItems: UmdPlayItem[];
  playlistParsedFromBinary: boolean;
  streamPathMap: Map<string, string>;
  icon0Url: string | null;
  pic1Url: string | null;
  icon1VideoUrl: string | null;
  snd0AudioUrl: string | null;
  rcoResult: RcoParseResult | null;
  featureProbe: MpsProbeInfo | null;
}

export function formatTimecode(totalSeconds: number): string {
  if (!Number.isFinite(totalSeconds) || totalSeconds < 0) return '00:00:00';
  const secs = Math.floor(totalSeconds);
  const h = Math.floor(secs / 3600);
  const m = Math.floor((secs % 3600) / 60);
  const s = secs % 60;
  return [h, m, s].map((v) => String(v).padStart(2, '0')).join(':');
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}
