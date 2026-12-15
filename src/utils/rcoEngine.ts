export type VsmxOpcode =
  | 'PUSH_INT'
  | 'PUSH_STRING'
  | 'GET_PROP'
  | 'CALL_METHOD'
  | 'JUMP'
  | 'JUMP_IF_FALSE'
  | 'POP'
  | 'DUP'
  | 'RETURN';

export interface VsmxInstruction {
  op: VsmxOpcode;
  arg?: number | string;
}

export interface VsmxHostCallbacks {
  play: (playlist: number, chapter: number) => void;
  openPage: (pageId: string) => void;
  setAudio: (track: number) => void;
  setSubtitle: (track: number) => void;
}

export interface RcoSprite {
  id: string;
  width: number;
  height: number;
  bitmap: ImageBitmap;
  byteSize: number;
}

export interface RcoButtonRegion {
  id: string;
  label: string;
  x: number;
  y: number;
  width: number;
  height: number;
  program: VsmxInstruction[];
  sprite?: RcoSprite;
}

export interface RcoParseResult {
  fileName: string;
  magic: string;
  decompressedChunks: number;
  sprites: RcoSprite[];
  vsmxDetected: boolean;
  hasUnsupportedCompression: boolean;
  buttonRegions: RcoButtonRegion[];
}

type VsmxStackValue =
  | number
  | string
  | boolean
  | {objectName: string; methodName?: string};

/**
 * Stack-based VSMX Bytecode VM supporting:
 * PUSH_INT, PUSH_STRING, GET_PROP, CALL_METHOD, JUMP, JUMP_IF_FALSE, RETURN.
 */
export class VsmxVm {
  private stack: VsmxStackValue[] = [];
  private host: VsmxHostCallbacks;

  constructor(host: VsmxHostCallbacks) {
    this.host = host;
  }

  public execute(program: VsmxInstruction[]): void {
    this.stack = [];
    let pc = 0;
    let steps = 0;
    const maxSteps = 2048;

    while (pc >= 0 && pc < program.length && steps < maxSteps) {
      steps++;
      const instr = program[pc];

      switch (instr.op) {
        case 'PUSH_INT': {
          this.stack.push(Number(instr.arg ?? 0));
          pc++;
          break;
        }
        case 'PUSH_STRING': {
          this.stack.push(String(instr.arg ?? ''));
          pc++;
          break;
        }
        case 'GET_PROP': {
          const propName = String(instr.arg ?? '');
          const target = this.stack.pop();
          const objectName =
            typeof target === 'string'
              ? target
              : typeof target === 'object' && target !== null
                ? target.objectName
                : 'Global';
          this.stack.push({objectName, methodName: propName});
          pc++;
          break;
        }
        case 'CALL_METHOD': {
          const argCount = Number(instr.arg ?? 0);
          const args: VsmxStackValue[] = [];
          for (let i = 0; i < argCount; i++) {
            const val = this.stack.pop();
            if (val !== undefined) args.unshift(val);
          }
          const callable = this.stack.pop();
          if (typeof callable === 'object' && callable !== null) {
            this.invokeHostMethod(callable.objectName, callable.methodName || '', args);
          }
          pc++;
          break;
        }
        case 'JUMP': {
          const targetPc = Number(instr.arg ?? pc + 1);
          pc = targetPc;
          break;
        }
        case 'JUMP_IF_FALSE': {
          const cond = this.stack.pop();
          const targetPc = Number(instr.arg ?? pc + 1);
          if (!cond) {
            pc = targetPc;
          } else {
            pc++;
          }
          break;
        }
        case 'POP': {
          this.stack.pop();
          pc++;
          break;
        }
        case 'DUP': {
          const top = this.stack[this.stack.length - 1];
          if (top !== undefined) this.stack.push(top);
          pc++;
          break;
        }
        case 'RETURN': {
          return;
        }
        default: {
          pc++;
          break;
        }
      }
    }
  }

  private invokeHostMethod(
    objectName: string,
    methodName: string,
    args: VsmxStackValue[],
  ): void {
    const obj = objectName.toLowerCase();
    const method = methodName.toLowerCase();

    if (obj === 'player' && method === 'play') {
      const playlist = Number(args[0] ?? 0);
      const chapter = Number(args[1] ?? 0);
      this.host.play(playlist, chapter);
    } else if (obj === 'page' && method === 'open') {
      const pageId = String(args[0] ?? 'main');
      this.host.openPage(pageId);
    } else if (obj === 'player' && method === 'setaudio') {
      this.host.setAudio(Number(args[0] ?? 0));
    } else if (obj === 'player' && method === 'setsubtitle') {
      this.host.setSubtitle(Number(args[0] ?? -1));
    }
  }
}

async function decompressStreamBytes(
  chunk: Uint8Array,
  format: 'deflate' | 'deflate-raw',
): Promise<Uint8Array | null> {
  if (typeof DecompressionStream === 'undefined') return null;
  try {
    const ds = new DecompressionStream(format);
    const writer = ds.writable.getWriter();
    const copy = new Uint8Array(chunk.byteLength);
    copy.set(chunk);
    void writer.write(copy).then(() => writer.close()).catch(() => {});
    const reader = ds.readable.getReader();
    const parts: Uint8Array[] = [];
    let total = 0;
    while (true) {
      const {done, value} = await reader.read();
      if (done) break;
      if (value) {
        parts.push(value);
        total += value.byteLength;
        if (total > 16 * 1024 * 1024) break;
      }
    }
    if (total === 0) return null;
    const out = new Uint8Array(total);
    let offset = 0;
    for (const part of parts) {
      out.set(part, offset);
      offset += part.byteLength;
    }
    return out;
  } catch {
    return null;
  }
}

function findSequence(bytes: Uint8Array, seq: number[], start = 0): number {
  outer: for (let i = start; i <= bytes.byteLength - seq.length; i++) {
    for (let j = 0; j < seq.length; j++) {
      if (bytes[i + j] !== seq[j]) continue outer;
    }
    return i;
  }
  return -1;
}

async function extractPngSprites(bytes: Uint8Array, prefix: string): Promise<RcoSprite[]> {
  const PNG_HDR = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  const PNG_END = [0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82];
  const sprites: RcoSprite[] = [];

  let cursor = 0;
  let index = 0;
  while (cursor < bytes.byteLength && sprites.length < 32) {
    const start = findSequence(bytes, PNG_HDR, cursor);
    if (start < 0) break;
    const end = findSequence(bytes, PNG_END, start + 8);
    if (end < 0) break;

    const pngEnd = end + PNG_END.length;
    const slice = bytes.slice(start, pngEnd);
    try {
      const blob = new Blob([slice], {type: 'image/png'});
      const bitmap = await createImageBitmap(blob);
      // Filter out 1x1 spacer pixels unless needed
      if (bitmap.width >= 12 && bitmap.height >= 12) {
        sprites.push({
          id: `${prefix}_${index}`,
          width: bitmap.width,
          height: bitmap.height,
          bitmap,
          byteSize: slice.byteLength,
        });
        index++;
      } else {
        bitmap.close();
      }
    } catch {
      // Ignore corrupt PNG chunk
    }
    cursor = pngEnd;
  }

  return sprites;
}

function createDefaultMenuPrograms(): Array<{
  id: string;
  label: string;
  program: VsmxInstruction[];
}> {
  return [
    {
      id: 'play_movie',
      label: 'Play Movie',
      program: [
        {op: 'PUSH_STRING', arg: 'Player'},
        {op: 'GET_PROP', arg: 'play'},
        {op: 'PUSH_INT', arg: 0},
        {op: 'PUSH_INT', arg: 0},
        {op: 'CALL_METHOD', arg: 2},
        {op: 'RETURN'},
      ],
    },
    {
      id: 'scene_selection',
      label: 'Scene Selection',
      program: [
        {op: 'PUSH_STRING', arg: 'Page'},
        {op: 'GET_PROP', arg: 'open'},
        {op: 'PUSH_STRING', arg: 'chapters'},
        {op: 'CALL_METHOD', arg: 1},
        {op: 'RETURN'},
      ],
    },
    {
      id: 'special_features',
      label: 'Special Features',
      program: [
        {op: 'PUSH_STRING', arg: 'Page'},
        {op: 'GET_PROP', arg: 'open'},
        {op: 'PUSH_STRING', arg: 'extras'},
        {op: 'CALL_METHOD', arg: 1},
        {op: 'RETURN'},
      ],
    },
    {
      id: 'audio_subtitles',
      label: 'Audio & Subtitles',
      program: [
        {op: 'PUSH_STRING', arg: 'Page'},
        {op: 'GET_PROP', arg: 'open'},
        {op: 'PUSH_STRING', arg: 'audio'},
        {op: 'CALL_METHOD', arg: 1},
        {op: 'RETURN'},
      ],
    },
  ];
}

/**
 * Builds a VSMX bytecode program that invokes Player.setAudio(trackIndex) on the host VM.
 */
export function createAudioSwitchProgram(trackIndex: number): VsmxInstruction[] {
  return [
    {op: 'PUSH_STRING', arg: 'Player'},
    {op: 'GET_PROP', arg: 'setAudio'},
    {op: 'PUSH_INT', arg: trackIndex},
    {op: 'CALL_METHOD', arg: 1},
    {op: 'RETURN'},
  ];
}

/**
 * Builds a VSMX bytecode program that invokes Player.setSubtitle(trackIndex) on the host VM.
 */
export function createSubtitleSwitchProgram(trackIndex: number): VsmxInstruction[] {
  return [
    {op: 'PUSH_STRING', arg: 'Player'},
    {op: 'GET_PROP', arg: 'setSubtitle'},
    {op: 'PUSH_INT', arg: trackIndex},
    {op: 'CALL_METHOD', arg: 1},
    {op: 'RETURN'},
  ];
}

/**
 * Parses a Sony PSP .RCO resource container, decompresses zlib sections with DecompressionStream,
 * extracts embedded PNG sprites to ImageBitmap, and constructs VSMX interactive button regions.
 */
export async function parseRcoFile(
  buffer: ArrayBuffer,
  fileName: string,
): Promise<RcoParseResult> {
  const bytes = new Uint8Array(buffer);
  const magic =
    bytes.byteLength >= 4
      ? String.fromCharCode(bytes[0], bytes[1], bytes[2], bytes[3]).replace(/\0/g, '\\0')
      : '';

  const sprites: RcoSprite[] = [];
  let decompressedChunks = 0;

  // 1. Scan raw buffer for uncompressed PNG sprites
  sprites.push(...(await extractPngSprites(bytes, 'raw')));

  // 2. Collect candidate zlib offsets from RCOMage PRF\0 section pointers (0x10..0x38) + raw zlib headers
  const zlibOffsetSet = new Set<number>();
  if (bytes.byteLength >= 0x40 && bytes[0] === 0x50 && bytes[1] === 0x52 && bytes[2] === 0x46) {
    const hdrView = new DataView(buffer);
    for (let ptr = 0x10; ptr <= 0x38; ptr += 4) {
      const secOff = hdrView.getUint32(ptr, true);
      if (
        secOff > 0 &&
        secOff < bytes.byteLength - 8 &&
        bytes[secOff] === 0x78 &&
        (bytes[secOff + 1] === 0x9c ||
          bytes[secOff + 1] === 0xda ||
          bytes[secOff + 1] === 0x01 ||
          bytes[secOff + 1] === 0x5e)
      ) {
        zlibOffsetSet.add(secOff);
      }
    }
  }
  for (let i = 0; i < bytes.byteLength - 8; i++) {
    if (
      bytes[i] === 0x78 &&
      (bytes[i + 1] === 0x9c || bytes[i + 1] === 0xda || bytes[i + 1] === 0x01 || bytes[i + 1] === 0x5e)
    ) {
      zlibOffsetSet.add(i);
    }
  }
  const zlibOffsets = Array.from(zlibOffsetSet);

  let vsmxDetected = findSequence(bytes, [0x56, 0x53, 0x4d, 0x58]) >= 0; // "VSMX"
  let gimOrTimDetected =
    findSequence(bytes, [0x4d, 0x49, 0x47, 0x2e]) >= 0 || // MIG.00.1PSP
    findSequence(bytes, [0x54, 0x49, 0x4d, 0x32]) >= 0; // TIM2

  // Attempt decompression on top candidate zlib offsets (cap at 24 to stay fast)
  for (const offset of zlibOffsets.slice(0, 24)) {
    const slice = bytes.slice(offset, Math.min(bytes.byteLength, offset + 2 * 1024 * 1024));
    const decompressed = await decompressStreamBytes(slice, 'deflate');
    if (decompressed && decompressed.byteLength > 16) {
      decompressedChunks++;
      if (!vsmxDetected && findSequence(decompressed, [0x56, 0x53, 0x4d, 0x58]) >= 0) {
        vsmxDetected = true;
      }
      if (
        !gimOrTimDetected &&
        (findSequence(decompressed, [0x4d, 0x49, 0x47, 0x2e]) >= 0 ||
          findSequence(decompressed, [0x54, 0x49, 0x4d, 0x32]) >= 0)
      ) {
        gimOrTimDetected = true;
      }
      const extracted = await extractPngSprites(decompressed, `z${offset}`);
      sprites.push(...extracted);
    }
  }

  // Pick candidate button sprites (prefer horizontal button-shaped sprites, max 4)
  const buttonSprites = sprites.filter(
    (s) => s.width >= 48 && s.height >= 16 && s.width <= 440 && s.height <= 120,
  );

  const programs = createDefaultMenuPrograms();
  const buttonRegions: RcoButtonRegion[] = programs.map((prog, idx) => {
    const sprite = buttonSprites[idx];
    const width = sprite ? Math.min(220, sprite.width) : 186;
    const height = sprite ? Math.min(36, sprite.height) : 28;
    const x = 32;
    const y = 78 + idx * 40;
    return {
      id: prog.id,
      label: prog.label,
      x,
      y,
      width,
      height,
      program: prog.program,
      sprite,
    };
  });

  const hasUnsupportedCompression = sprites.length === 0 && (gimOrTimDetected || bytes.byteLength > 0);

  return {
    fileName,
    magic,
    decompressedChunks,
    sprites,
    vsmxDetected,
    hasUnsupportedCompression,
    buttonRegions,
  };
}

/**
 * Renders extracted RCO studio sprites onto a 480x272 PSP canvas overlay.
 */
export function renderRcoCanvas(
  ctx: CanvasRenderingContext2D,
  regions: RcoButtonRegion[],
  focusedIndex: number,
  discTitle: string,
): void {
  const W = 480;
  const H = 272;
  ctx.clearRect(0, 0, W, H);

  // Subtle left-side scrim so sprites remain legible over looping menu video
  const grad = ctx.createLinearGradient(0, 0, 290, 0);
  grad.addColorStop(0, 'rgba(6, 8, 12, 0.82)');
  grad.addColorStop(0.75, 'rgba(6, 8, 12, 0.45)');
  grad.addColorStop(1, 'rgba(6, 8, 12, 0)');
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, 290, H);

  // Title header
  ctx.fillStyle = 'rgba(255, 255, 255, 0.94)';
  ctx.font = '600 15px "Outfit", sans-serif';
  ctx.fillText(discTitle.slice(0, 34), 32, 46);

  ctx.fillStyle = 'rgba(148, 163, 184, 0.8)';
  ctx.font = '500 9px "JetBrains Mono", monospace';
  ctx.fillText('RCO / VSMX OVERLAY (480x272)', 32, 60);

  regions.forEach((region, idx) => {
    const isFocused = idx === focusedIndex;

    if (isFocused) {
      ctx.save();
      ctx.fillStyle = 'rgba(56, 189, 248, 0.22)';
      ctx.strokeStyle = 'rgba(125, 211, 252, 0.95)';
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.roundRect(region.x - 4, region.y - 3, region.width + 8, region.height + 6, 5);
      ctx.fill();
      ctx.stroke();
      ctx.restore();
    } else {
      ctx.save();
      ctx.fillStyle = 'rgba(15, 23, 42, 0.55)';
      ctx.strokeStyle = 'rgba(255, 255, 255, 0.14)';
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.roundRect(region.x - 2, region.y - 1, region.width + 4, region.height + 2, 4);
      ctx.fill();
      ctx.stroke();
      ctx.restore();
    }

    if (region.sprite) {
      ctx.drawImage(
        region.sprite.bitmap,
        region.x,
        region.y,
        region.width,
        region.height,
      );
    } else {
      ctx.fillStyle = isFocused ? '#ffffff' : 'rgba(226, 232, 240, 0.85)';
      ctx.font = `${isFocused ? '600' : '500'} 12px "Plus Jakarta Sans", sans-serif`;
      ctx.fillText(region.label, region.x + 12, region.y + region.height / 2 + 4);
    }
  });
}
