import type {FFmpeg} from '@ffmpeg/ffmpeg';

export const ISO_SECTOR_SIZE = 2048;
export const ISO_PVD_SECTOR = 16;
export const ISO_PVD_OFFSET = ISO_PVD_SECTOR * ISO_SECTOR_SIZE; // 32768

export interface IsoExtent {
  sector: number;
  offset: number;
  size: number;
}

export interface IsoFileEntry {
  name: string;
  path: string;
  sector: number;
  offset: number;
  size: number;
  isDirectory: boolean;
  extents: IsoExtent[];
}

export interface IsoIndex {
  volumeLabel: string;
  totalSectors: number;
  logicalBlockSize: number;
  totalSize: number;
  entries: Map<string, IsoFileEntry>;
  files: IsoFileEntry[];
}

/**
 * Zero-RAM slice reader: reads only [offset, offset + length) from disk via File.slice().
 */
export async function readSlice(
  file: File,
  offset: number,
  length: number,
): Promise<ArrayBuffer> {
  if (length <= 0 || offset >= file.size) {
    return new ArrayBuffer(0);
  }
  const safeStart = Math.max(0, offset);
  const safeEnd = Math.min(file.size, safeStart + length);
  return file.slice(safeStart, safeEnd).arrayBuffer();
}

/**
 * Reads an indexed ISO entry (supporting single or multi-extent files) into an ArrayBuffer.
 * Should only be called for metadata, images, and small resource files.
 */
export async function readEntryBuffer(file: File, entry: IsoFileEntry): Promise<ArrayBuffer> {
  if (entry.extents.length <= 1) {
    return readSlice(file, entry.offset, entry.size);
  }
  const total = entry.extents.reduce((acc, ext) => acc + ext.size, 0);
  const merged = new Uint8Array(total);
  let cursor = 0;
  for (const ext of entry.extents) {
    const chunk = new Uint8Array(await readSlice(file, ext.offset, ext.size));
    merged.set(chunk, cursor);
    cursor += chunk.byteLength;
  }
  return merged.buffer;
}

/**
 * Zero-RAM extent-aware slice reader: reads [relOffset, relOffset + length) within an IsoFileEntry,
 * supporting both single-extent and multi-extent ISO-9660 files cleanly.
 */
export async function readEntrySlice(
  file: File,
  entry: IsoFileEntry,
  relOffset: number,
  length: number,
): Promise<ArrayBuffer> {
  if (length <= 0 || relOffset >= entry.size) {
    return new ArrayBuffer(0);
  }
  const safeRelStart = Math.max(0, relOffset);
  const safeRelEnd = Math.min(entry.size, safeRelStart + length);
  if (entry.extents.length <= 1) {
    return readSlice(file, entry.offset + safeRelStart, safeRelEnd - safeRelStart);
  }

  const targetLen = safeRelEnd - safeRelStart;
  const out = new Uint8Array(targetLen);
  let writePos = 0;
  let extCursor = 0;

  for (const ext of entry.extents) {
    const extEnd = extCursor + ext.size;
    if (extEnd > safeRelStart && extCursor < safeRelEnd) {
      const sliceStartInExt = Math.max(0, safeRelStart - extCursor);
      const sliceEndInExt = Math.min(ext.size, safeRelEnd - extCursor);
      const chunkLen = sliceEndInExt - sliceStartInExt;
      if (chunkLen > 0) {
        const buf = await readSlice(file, ext.offset + sliceStartInExt, chunkLen);
        out.set(new Uint8Array(buf), writePos);
        writePos += buf.byteLength;
      }
    }
    extCursor = extEnd;
    if (extCursor >= safeRelEnd) break;
  }

  return writePos === targetLen ? out.buffer : out.subarray(0, writePos).buffer;
}

/**
 * Creates a zero-RAM File view over an ISO entry using Blob/File slicing.
 */
export function createEntryFileSlice(file: File, entry: IsoFileEntry, fileName?: string): File {
  const safeName = fileName || entry.name;
  if (entry.extents.length <= 1) {
    return new File([file.slice(entry.offset, entry.offset + entry.size)], safeName, {
      type: 'application/octet-stream',
    });
  }
  const slices = entry.extents.map((ext) => file.slice(ext.offset, ext.offset + ext.size));
  return new File(slices, safeName, {type: 'application/octet-stream'});
}

function decodeIsoName(bytes: Uint8Array): string {
  const raw = new TextDecoder('utf-8', {fatal: false}).decode(bytes);
  // Strip ISO-9660 version suffix like ";1"
  const semiIdx = raw.indexOf(';');
  const clean = semiIdx >= 0 ? raw.slice(0, semiIdx) : raw;
  return clean.replace(/\0+$/g, '').trim();
}

/**
 * Pure TypeScript zero-RAM ISO-9660 parser.
 * Reads Primary Volume Descriptor at sector 16 (byte offset 32768) and recursively indexes
 * all directory records without loading the ISO payload into memory.
 */
export async function parseIso9660(file: File): Promise<IsoIndex> {
  if (file.size < ISO_PVD_OFFSET + ISO_SECTOR_SIZE) {
    throw new Error('File is smaller than an ISO-9660 Primary Volume Descriptor (34 KB minimum).');
  }

  const pvdBuffer = await readSlice(file, ISO_PVD_OFFSET, ISO_SECTOR_SIZE);
  const pvdView = new DataView(pvdBuffer);
  const pvdBytes = new Uint8Array(pvdBuffer);

  const volumeType = pvdView.getUint8(0);
  const standardId = String.fromCharCode(
    pvdBytes[1],
    pvdBytes[2],
    pvdBytes[3],
    pvdBytes[4],
    pvdBytes[5],
  );

  if (volumeType !== 0x01 || standardId !== 'CD001') {
    throw new Error('Invalid ISO-9660 image: Primary Volume Descriptor signature (CD001) not found at sector 16.');
  }

  const volumeLabel = new TextDecoder('ascii', {fatal: false})
    .decode(pvdBytes.slice(40, 72))
    .replace(/\0+$/g, '')
    .trim();

  const totalSectors = pvdView.getUint32(80, true);
  const logicalBlockSize = pvdView.getUint16(128, true) || ISO_SECTOR_SIZE;

  // Root Directory Record starts at byte 156 inside PVD
  const rootRecordOffset = 156;
  const rootExtentSector = pvdView.getUint32(rootRecordOffset + 2, true);
  const rootDataLength = pvdView.getUint32(rootRecordOffset + 10, true);

  const entries = new Map<string, IsoFileEntry>();
  const files: IsoFileEntry[] = [];
  const visitedDirSectors = new Set<number>();

  async function walkDirectory(dirPath: string, sector: number, dataLength: number): Promise<void> {
    if (sector === 0 || dataLength === 0 || visitedDirSectors.has(sector)) {
      return;
    }
    visitedDirSectors.add(sector);

    const dirOffset = sector * logicalBlockSize;
    const dirBuffer = await readSlice(file, dirOffset, dataLength);
    const dirView = new DataView(dirBuffer);
    const dirBytes = new Uint8Array(dirBuffer);

    let pos = 0;
    const subDirs: Array<{path: string; sector: number; size: number}> = [];

    while (pos < dirBytes.byteLength) {
      const recordLen = dirView.getUint8(pos);
      if (recordLen === 0) {
        // ISO-9660 pads remaining bytes at sector boundaries with 0x00
        const nextSectorBoundary = (Math.floor(pos / logicalBlockSize) + 1) * logicalBlockSize;
        if (nextSectorBoundary <= pos || nextSectorBoundary >= dirBytes.byteLength) {
          break;
        }
        pos = nextSectorBoundary;
        continue;
      }

      if (pos + recordLen > dirBytes.byteLength || recordLen < 34) {
        break;
      }

      const extentSector = dirView.getUint32(pos + 2, true);
      const fileSize = dirView.getUint32(pos + 10, true);
      const flags = dirView.getUint8(pos + 25);
      const nameLen = dirView.getUint8(pos + 32);

      const isDirectory = (flags & 0x02) !== 0;

      if (nameLen > 0 && pos + 33 + nameLen <= dirBytes.byteLength) {
        const firstByte = dirBytes[pos + 33];
        // Skip "." (0x00) and ".." (0x01)
        if (!(nameLen === 1 && (firstByte === 0x00 || firstByte === 0x01))) {
          const name = decodeIsoName(dirBytes.slice(pos + 33, pos + 33 + nameLen));
          if (name) {
            const fullPath = dirPath === '/' ? `/${name}` : `${dirPath}/${name}`;
            const normalizedKey = fullPath.toUpperCase();
            const byteOffset = extentSector * logicalBlockSize;
            const extent: IsoExtent = {
              sector: extentSector,
              offset: byteOffset,
              size: fileSize,
            };

            const existing = entries.get(normalizedKey);
            if (existing && !isDirectory && !existing.isDirectory) {
              // Multi-extent file support
              existing.extents.push(extent);
              existing.size += fileSize;
            } else if (!existing) {
              const entry: IsoFileEntry = {
                name,
                path: fullPath,
                sector: extentSector,
                offset: byteOffset,
                size: fileSize,
                isDirectory,
                extents: [extent],
              };
              entries.set(normalizedKey, entry);
              if (isDirectory) {
                subDirs.push({path: fullPath, sector: extentSector, size: fileSize});
              } else {
                files.push(entry);
              }
            }
          }
        }
      }

      pos += recordLen;
    }

    for (const sub of subDirs) {
      await walkDirectory(sub.path, sub.sector, sub.size);
    }
  }

  await walkDirectory('/', rootExtentSector, rootDataLength);

  return {
    volumeLabel: volumeLabel || file.name.replace(/\.iso$/i, ''),
    totalSectors,
    logicalBlockSize,
    totalSize: file.size,
    entries,
    files,
  };
}

export function findIsoEntry(index: IsoIndex, targetPath: string): IsoFileEntry | undefined {
  const normalized = (targetPath.startsWith('/') ? targetPath : `/${targetPath}`).toUpperCase();
  return index.entries.get(normalized);
}

export function listIsoDirectory(index: IsoIndex, dirPrefix: string): IsoFileEntry[] {
  const normalizedPrefix = (dirPrefix.startsWith('/') ? dirPrefix : `/${dirPrefix}`)
    .replace(/\/+$/, '')
    .toUpperCase();
  return index.files.filter((entry) => entry.path.toUpperCase().startsWith(`${normalizedPrefix}/`));
}

/**
 * Mounts the raw ISO File into FFmpeg's WORKERFS at /iso without loading it into RAM.
 */
export async function mountIsoInFFmpeg(ffmpeg: FFmpeg, file: File): Promise<string> {
  try {
    await ffmpeg.unmount('/iso');
  } catch {
    // Not mounted yet
  }
  try {
    await ffmpeg.createDir('/iso');
  } catch {
    // Directory already exists
  }

  await ffmpeg.mount('WORKERFS' as Parameters<FFmpeg['mount']>[0], {files: [file]}, '/iso');
  return `/iso/${file.name}`;
}

/**
 * Mounts zero-RAM File slices of indexed ISO entries into FFmpeg's WORKERFS at /streams
 * so FFmpeg can read .MPS, .PMF, and .AT3 elementary streams directly from disk via File.slice().
 */
export function buildLogicalStreamPathMap(entries: IsoFileEntry[]): Map<string, string> {
  const pathMap = new Map<string, string>();
  const usedNames = new Set<string>();
  for (const entry of entries) {
    if (entry.isDirectory || entry.size <= 0) continue;
    let safeName = entry.path.replace(/^\/+/, '').replace(/\//g, '__');
    if (usedNames.has(safeName)) {
      safeName = `${entry.sector}_${safeName}`;
    }
    usedNames.add(safeName);
    pathMap.set(entry.path.toUpperCase(), `/streams/${safeName}`);
  }
  return pathMap;
}

export async function mountIsoSlicesInFFmpeg(
  ffmpeg: FFmpeg,
  file: File,
  entries: IsoFileEntry[],
): Promise<Map<string, string>> {
  try {
    await ffmpeg.unmount('/streams');
  } catch {
    // Not mounted yet
  }
  try {
    await ffmpeg.createDir('/streams');
  } catch {
    // Directory already exists
  }

  const virtualFiles: File[] = [];
  const pathMap = new Map<string, string>();
  const usedNames = new Set<string>();

  for (const entry of entries) {
    if (entry.isDirectory || entry.size <= 0) continue;
    let safeName = entry.path.replace(/^\/+/, '').replace(/\//g, '__');
    if (usedNames.has(safeName)) {
      safeName = `${entry.sector}_${safeName}`;
    }
    usedNames.add(safeName);
    virtualFiles.push(createEntryFileSlice(file, entry, safeName));
    pathMap.set(entry.path.toUpperCase(), `/streams/${safeName}`);
  }

  if (virtualFiles.length > 0) {
    await ffmpeg.mount(
      'WORKERFS' as Parameters<FFmpeg['mount']>[0],
      {files: virtualFiles},
      '/streams',
    );
  }

  return pathMap;
}
