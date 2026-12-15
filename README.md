# PSP UMD Theater

A zero-RAM, client-side Sony PSP **UMD™ Video** player and disc archival theater running directly in the browser. Drop any 1 GB–1.8 GB Sony UMD Video `.iso` image to mount it sector-by-sector via `File.slice()` and `WORKERFS`, parse authentic Sony disc metadata (`PARAM.SFO`, `PLAYLIST.UMD`, `CLIPINF/*.CLP`, `.RCO`/VSMX), extract studio UI sprites, and stream 480×272 / 720×480 MPEG-PS (`PSMF` H.264/AVC + Sony ATRAC3+) continuously through Media Source Extensions (MSE) with single-`SourceBuffer` muxed fMP4 compatibility for both desktop and mobile browsers (including Android Kiwi Browser / Chrome).

All processing runs 100% locally in the browser—your `.iso` file never leaves your device.

---

## Table of Contents

1. [Key Capabilities](#key-capabilities)
2. [System Architecture & Data Flow](#system-architecture--data-flow)
3. [Deep Dive Into Each Engine](#deep-dive-into-each-engine)
   - [1. Zero-RAM ISO-9660 Reader & WORKERFS Mounting (`src/utils/isoReader.ts`)](#1-zero-ram-iso-9660-reader--workerfs-mounting-srcutilsisoreaderts)
   - [2. Binary UMD Disc Metadata Parsers (`src/utils/umdParser.ts`)](#2-binary-umd-disc-metadata-parsers-srcutilsumdparserts)
   - [3. `.RCO` Zlib Extractor & `VSMX` Stack Bytecode VM (`src/utils/rcoEngine.ts`)](#3-rco-zlib-extractor--vsmx-stack-bytecode-vm-srcutilsrcoenginets)
   - [4. MPEG-PS / `PSMF` Demuxer & Class-Agnostic ATRAC3+ EA3 Wrapper (`src/utils/psmfDemuxer.ts`)](#4-mpeg-ps--psmf-demuxer--class-agnostic-atrac3-ea3-wrapper-srcutilspsmfdemuxerts)
   - [5. Stateful Annex-B H.264 RBSP & Access Unit Timestamp Engine (`src/utils/h264AuParser.ts`)](#5-stateful-annex-b-h264-rbsp--access-unit-timestamp-engine-srcutilsh264auparserts)
   - [6. Continuous Single-SourceBuffer MP4Box Muxer & Hybrid WebCodecs/FFmpeg Audio Pipeline (`src/utils/continuousFmp4Player.ts` & `src/utils/ffmpegPipeline.ts`)](#6-continuous-single-sourcebuffer-mp4box-muxer--hybrid-webcodecsffmpeg-audio-pipeline-srcutilscontinuousfmp4playerts--srcutilsffmpegpipelinets)
   - [7. Web Audio PSP Sound Synthesizer (`src/utils/pspAudio.ts`)](#7-web-audio-psp-sound-synthesizer-srcutilspspaudiots)
   - [8. Keyboard & Gamepad Controller Layer (`src/hooks/useGamepadAndKeys.ts`)](#8-keyboard--gamepad-controller-layer-srchooksusegamepadandkeysts)
4. [UI Stages & Playback Flow](#ui-stages--playback-flow)
5. [Controls Reference](#controls-reference)
6. [Cross-Origin Isolation (COOP/COEP) & FFmpeg WASM Assets](#cross-origin-isolation-coopcoep--ffmpeg-wasm-assets)
7. [Project Structure](#project-structure)
8. [Local Development & Build](#local-development--build)
9. [Browser Compatibility & Mobile Engineering Notes](#browser-compatibility--mobile-engineering-notes)

---

## Key Capabilities

- **Zero-RAM `.ISO` Streaming**: Reads only Sector 16 PVD headers, small metadata files, and active `1.5 MB` stream slices directly from disk via `File.slice()` + Emscripten `WORKERFS`. Never loads a 1.8 GB `.iso` into JavaScript heap memory.
- **Authentic Sony UMD Binary Parsing**:
  - `PARAM.SFO` (`\0PSF`) parser for `TITLE`, `DISC_ID`, `DISC_VERSION`, `REGION`, `PARENTAL_LEVEL`, and `CATEGORY`.
  - `PLAYLIST.UMD` (`UMDV` / `UMDA` / `MPLS`) parser reading 45 kHz PlayItems (`inTicks`/`outTicks`) and `PlayListMark` chapter marks, classifying `.MPS` streams into `intro`, `menu`, `feature`, and `extra`.
  - `CLIPINF/*.CLP` parser reading `ProgramInfo` (`0x0C`) multi-audio/subtitle language descriptors (`JPN`, `ENG`, `FRE`, `SPA`, etc.) and `CPI` Entry Point maps (`0x10`) for frame-accurate chapters.
- **XMB Disc Jacket & Studio Menu Experience**:
  - Displays `PIC1.PNG` full-bleed backdrop, `ICON0.PNG` cover art, animated `ICON1.PMF` looping preview, and `SND0.AT3` background music.
  - `.RCO` resource extractor (`DecompressionStream('deflate')`) extracting studio PNG sprites into `ImageBitmap` objects and executing button actions through a stack-based `VSMX` bytecode VM (`Player.play`, `Page.open`, `Player.setAudio`, `Player.setSubtitle`).
- **Continuous Artifact-Free Video & Audio**:
  - Strict `pesPacketLength`-bounded MPEG-PS demuxer (never feeds raw `.MPS` into FFmpeg, preventing AC-3 misdetection on `0xBD` Sony ATRAC3+ packets).
  - Stateful cross-chunk H.264 Annex-B Access Unit builder preserving multi-slice IDR/I/P/B frames and normalizing 90 kHz DTS/PTS ordering.
  - Class-agnostic ATRAC3+ sync detector (`0x0F` + class `0xC0..0xFF`) wrapping extracted frames in a 96-byte OMA/EA3 header, decoded via audio-only FFmpeg WASM and re-encoded continuously via WebCodecs `AudioEncoder` (with FFmpeg+MP4Box fallback) with sample-accurate PTS drift compensation.
  - Unified **single-`SourceBuffer` muxed fMP4 (`avc1 + mp4a`)** emitted by `mp4box` so **Android Kiwi Browser / mobile Chrome** (which enforce a 1-`SourceBuffer` hardware MediaCodec limit) stream smoothly without falling back to heavy full-chunk transmuxing.
- **Chapter Thumbnails & Transport OSD**: Priority-locked background JPEG keyframe thumbnails when browsing menus, chapter markers, 1x–8x speed cycling, `Original 480×272` / `Zoom` / `Stretch` / `Fullscreen` aspect modes, audio/subtitle switchers, and Display Info HUD.

---

## System Architecture & Data Flow

```text
+-----------------------------------------------------------------------------+
|                        Local Sony UMD Video (.iso)                          |
+--------------------------------------+--------------------------------------+
                                       | File.slice() (Zero-RAM disk reads)
                                       v
+-----------------------------------------------------------------------------+
|  1. ISO-9660 Volume Indexer (src/utils/isoReader.ts)                        |
|     - Sector 16 PVD (0x8000, CD001) + recursive directory walk              |
|     - Multi-extent file mapping & WORKERFS virtual file mounting (/streams) |
+--------------------------------------+--------------------------------------+
          |                            |                             |
          v                            v                             v
+-------------------+     +-------------------------+     +-------------------+
| UMD Metadata      |     | RCO / VSMX Engine       |     | XMB Assets        |
| (umdParser.ts)    |     | (rcoEngine.ts)          |     | (ffmpegPipeline)  |
| - PARAM.SFO       |     | - Zlib section inflate  |     | - ICON0 / PIC1    |
| - PLAYLIST.UMD    |     | - PNG -> ImageBitmap    |     | - ICON1.PMF->MP4  |
| - CLIPINF/*.CLP   |     | - VSMX Stack VM         |     | - SND0.AT3->M4A   |
+-------------------+     +-------------------------+     +-------------------+
                                       |
                                       v (Clip launched / Seek / Audio switch)
+-----------------------------------------------------------------------------+
|  2. Stateful MPEG-PS / PSMF Reader (src/utils/psmfDemuxer.ts)               |
|     - Binary search 90 kHz PTS seek via 128 KB File.slice() probes          |
|     - Strict pesPacketLength slicing + carry-over across 1.5 MB reads       |
|       * 0xE0..0xEF (Video) ---> Annex-B NAL chunks + 90 kHz PTS/DTS spans   |
|       * 0xBD subId 0x00..0x0F -> Hist-verified ATRAC3+ -> 96-byte .EA3      |
+---------------------+-----------------------------------+-------------------+
                      |                                   |
                      v                                   v
+---------------------------------------+   +---------------------------------+
| 3a. H.264 AU Engine (h264AuParser.ts) |   | 3b. Continuous Audio Pipeline   |
| - EBSP -> RBSP SPS/VUI/Slice parser   |   | (continuousFmp4Player.ts)       |
| - Cross-chunk multi-slice AU builder  |   | - FFmpeg OMA -> s16le PCM       |
| - Ascending-PTS lookahead DTS solver  |   | - PTS-locked initial trim/pad   |
| - Length-prefixed AVCC sample output  |   | - PCM drift lock (+/-20ms)      |
+---------------------+-----------------+   | - SharedArrayBuffer staging     |
                      |                     | - WebCodecs / FFmpeg+MP4Box     |
                      |                     +-----------------+---------------+
                      +-------------------+-------------------+
                                          |
                                          v
+-----------------------------------------------------------------------------+
|  4. Unified Single-SourceBuffer MP4Box Muxer (continuousFmp4Player.ts)      |
|     - Single init segment: ftyp + moov (Track 1 avc1 + Track 2 mp4a)        |
|     - Monotonic dual-traf moof + mdat fragments (one SourceBuffer)          |
|     - 20s forward buffer cap, >15s eviction behind playhead, Quota recovery |
+--------------------------------------+--------------------------------------+
                                       |
                                       v
                       <video> HTMLMediaElement (MSE)
```

---

## Deep Dive Into Each Engine

### 1. Zero-RAM ISO-9660 Reader & `WORKERFS` Mounting (`src/utils/isoReader.ts`)

Because PSP UMD Video `.iso` dumps are typically 1.0–1.8 GB, reading the image into memory with `FileReader.readAsArrayBuffer()` or `MEMFS` would exhaust browser RAM (especially on 32-bit WebAssembly heaps or mobile browsers).

- **`readSlice(file, offset, length)` & `readEntrySlice(file, entry, relOffset, length)`**: Perform extent-aware `file.slice(start, end).arrayBuffer()` reads strictly for the requested byte window. Supports both contiguous single-extent files and multi-extent ISO-9660 entries (`entry.extents[]`).
- **`parseIso9660(file)`**: Reads Sector 16 (`0x8000`, 2048 bytes), validates the `CD001` Primary Volume Descriptor, extracts the Root Directory Record at byte offset `156`, and recursively traverses directory records while stripping ISO-9660 `;1` version suffixes and respecting sector-boundary zero padding.
- **`mountIsoInFFmpeg` / `mountIsoSlicesInFFmpeg`**: Wraps each stream entry into a virtual `File` backed by `file.slice()` (`createEntryFileSlice`) and mounts them into Emscripten's `WORKERFS` at `/iso` and `/streams` with zero data copying.

---

### 2. Binary UMD Disc Metadata Parsers (`src/utils/umdParser.ts`)

Modeled after the open-source Sony UMD specifications documented in `UMDPlay` and `umd-player`:

- **`parseParamSfo(buffer)`**: Validates the `\0PSF` (`0x00 0x50 0x53 0x46`) header, resolves `keyTableOffset` (`0x08`) and `dataTableOffset` (`0x0C`), and decodes both UTF-8 (`!= 0x0404`) and `uint32` (`0x0404`) entries (`TITLE`, `DISC_ID`, `DISC_VERSION`, `REGION`, `PARENTAL_LEVEL`, `CATEGORY`).
- **`parsePlaylistUmd(buffer, mpsEntries, clpBuffers)`**:
  - Recognizes `UMDV`, `UMDA`, and `MPLS` containers.
  - Parses structured `PlayList` (`0x08`) and `PlayListMark` (`0x0C`) tables plus fallback 5-digit clip ID scanning (`00001`, `00002`, ...) to extract **45 kHz (`UMD_TICK_RATE = 45000`)** `inTicks`/`outTicks` pairs and chapter marks.
  - Classifies every `/UMD_VIDEO/STREAM/*.MPS` file into `feature` (largest stream), `intro` (first/index-0 short clip under 30s), `menu` (looping background clip typically 8s–180s), or `extra` (bonus featurettes/trailers).
- **`parseClipInf(buffer, ...)` & `parseClipInfStreams(buffer)`**:
  - Reads `ProgramInfo_start_address` (`0x0C`) for `0x11xx`/`0xBDxx` audio substreams and `0x12xx` PGS subtitle streams with ISO 639-2 language codes (`JPN`, `ENG`, `FRE`, `SPA`, `GER`, `ITA`, `KOR`, `CHI`, etc.).
  - Reads `CPI` Entry Point start pointer (`0x10`), parsing coarse/fine `EP_map` tables (with direct 8-byte table and monotonic 45 kHz heuristic fallbacks) and merging `PlayListMark` timestamps or 5-minute interval chapters if absent.

---

### 3. `.RCO` Zlib Extractor & `VSMX` Stack Bytecode VM (`src/utils/rcoEngine.ts`)

Modeled after `RCOMage` and `jpcsp`'s `VSMXInterpreter`:

- **`parseRcoFile(buffer, fileName)`**:
  - Scans `/UMD_VIDEO/RESOURCE/*.RCO` (preferring `EN*.RCO`) for raw PNG signatures (`89 50 4E 47`) and `PRF\0` zlib section pointers (`0x10..0x38` and `0x78 0x9C/0xDA/0x01/0x5E` stream headers).
  - Inflates candidate sections natively via browser `DecompressionStream('deflate')` and decodes embedded button/menu sprites directly to `ImageBitmap` (filtering out 1×1 spacers `< 12px`).
  - Detects `VSMX` bytecode signatures as well as legacy `MIG.00.1PSP` (GIM) / `TIM2` textures.
- **`VsmxVm`**:
  - Stack-based bytecode interpreter executing `PUSH_INT`, `PUSH_STRING`, `GET_PROP`, `CALL_METHOD`, `JUMP`, `JUMP_IF_FALSE`, `POP`, `DUP`, and `RETURN` (with a 2048-step execution safety guard).
  - Bridges `Player.play(playlist, chapter)`, `Page.open(pageId)`, `Player.setAudio(track)`, and `Player.setSubtitle(track)` opcodes directly to React theater actions—used both on the interactive 480×272 `<canvas>` (`renderRcoCanvas`) and from HUD/Menu audio and subtitle switchers (`createAudioSwitchProgram`, `createSubtitleSwitchProgram`).

---

### 4. MPEG-PS / `PSMF` Demuxer & Class-Agnostic ATRAC3+ EA3 Wrapper (`src/utils/psmfDemuxer.ts`)

Raw `.MPS` files contain Sony-proprietary `0xBD` private stream packets carrying ATRAC3+ audio; feeding raw `.MPS` to FFmpeg causes FFmpeg's MPEG-PS probe to misidentify `0xBD` as AC-3 (`[ac3] Sample rate 0 invalid`). `psmfDemuxer.ts` **never passes raw `.MPS` to FFmpeg**.

- **`inspectPsmfFile`**:
  - Reads only the first `<= 768 KB` of an `.MPS` entry. Reads optional `PSMF` header fields (`mpegOffset @ 0x08`, `mpegSize @ 0x0C`, start/end 90 kHz PTS `@ 0x56`/`0x5C`, header language tags), or locates the first PES start code directly if `PSMF` is absent.
  - Scans `0xE0..0xEF` packets to cache the initial Annex-B SPS+PPS header (`spsPpsHeader`) for clean mid-file seeks, and scans `0xBD` private substreams (`subId < 0x20`) to discover all audio language/channel tracks.
- **Strict PES Packet Boundary Slicing**:
  - Every `0x00 0x00 0x01 <streamId>` packet enforces `packetEnd = pos + 6 + pesPacketLength`, slices strictly `payloadStart = pos + 9 + headerDataLen` through `packetEnd`, and jumps `pos = packetEnd` so `0xBA` pack headers, `0xBB` system headers, and `0xBE` padding streams **never leak into H.264 video**.
- **`ContinuousPsmfReader`**:
  - Stateful sequential reader maintaining carry-over buffers across `1.5 MB` `File.slice()` reads (`carryPsBytes`, `carryAudioRaw`, `carryAudioSpans`, and `AnnexBToAccessUnitStream`) so PES packets, 3/4-byte Annex-B start codes, multi-slice frames, and ATRAC3+ frames straddling chunk boundaries are never dropped or corrupted.
  - Binary-search PTS seeking (`createContinuousPsmfReader` + `probePtsAtByteOffset`) converges within ~1.2 seconds of any chapter or scrub target using tiny `128 KB` slices.
- **Class-Agnostic ATRAC3+ Extractor & 96-Byte OMA/EA3 Builder (`buildOmaEa3Header`)**:
  - Scans `0xBD` substream payloads matching the selected `audioOrderIndex` (`0x00`, `0x01`, ...), matching Sony ATRAC3+ headers `0x0F` + class byte `(b & 0xC0) === 0xC0` (covering `0xD0..0xDF` variants) and validating `(sampleRateIdx, channelId, frameSize = ((cfg & 0x03FF) + 1) * 8)`.
  - Uses multi-step stride scoring across candidate private frame header offsets `[8, 4, 0]` to lock onto exact 696-byte UMD Video (`8 + 688`) or 1720-byte UMD Music (`8 + 1712`) frame cadences, re-syncing cleanly if any corruption occurs, and prepends a valid 96-byte `EA3\x01\x00\x60\xff\xff` OMA header (`codecId = 1` + 24-bit codec params) readable by FFmpeg's `-f oma` demuxer.

---

### 5. Stateful Annex-B H.264 RBSP & Access Unit Timestamp Engine (`src/utils/h264AuParser.ts`)

Instead of chopping H.264 streams blindly between chunks (which breaks Open-GOP B-frames, bisects multi-slice IDRs, and stalls decoders around 30–45 seconds), `h264AuParser.ts` implements an ISO/IEC 14496-10 / 14496-15 parser in pure TypeScript:

- **Full Bitstream RBSP / SPS / VUI Parser (`parseH264Sps`, `ebspToRbsp`, `BitReader`)**:
  - Strips emulation-prevention bytes (`00 00 03 -> 00 00`), parses Exp-Golomb `ue(v)`/`se(v)` syntax, handles High Profile scaling matrices (`profile_idc` 100/110/122/244/etc.), calculates exact cropped pixel width/height and `avc1.PPCCLL` codec string, and reads VUI `time_scale / (2 * num_units_in_tick)` FPS.
  - Builds valid `AVCDecoderConfigurationRecord` (`buildAvcDecoderConfigRecord`) for the MP4 `avcC` box.
- **Cross-Chunk Access Unit Assembly (`AnnexBToAccessUnitStream`)**:
  - Buffers trailing bytes cleanly across PES and disk-read boundaries without breaking split `00 00 00 01` start codes.
  - Parses each VCL slice header (`first_mb_in_slice`, `slice_type % 5`, `pps_id`, `frame_num`, `field_pic_flag`) to group multi-slice pictures into complete Access Units, retains SEI NALs (`type 6`), drops redundant AUD/filler NALs (`9`/`12`), and packs samples into 4-byte length-prefixed **AVCC** payloads.
- **Lookahead DTS/PTS Timestamp Assigner**:
  - Holds a small 4-AU lookahead tail (`pendingTimestampAus`) so B-frame display reordering (`pts < prevPts`) is detected ahead of time, deriving monotonic 90 kHz `dts90k`, `pts90k`, and exact per-sample `duration90k` from PES headers and consecutive DTS deltas.

---

### 6. Continuous Single-SourceBuffer MP4Box Muxer & Hybrid WebCodecs/FFmpeg Audio Pipeline (`src/utils/continuousFmp4Player.ts` & `src/utils/ffmpegPipeline.ts`)

- **Why `ContinuousFmp4Player` Exists**:
  Re-running `ffmpeg.exec()` on independent 12–20s video chunks resets the H.264 Decoded Picture Buffer (DPB) at every boundary, dropping Open-GOP trailing frames and causing macroblock artifacts or playback stalls.
  `ContinuousFmp4Player` emits **one single `ftyp + moov` initialization segment** for the entire feature and appends continuous, monotonic `moof + mdat` fragments generated directly in TypeScript via `mp4box` (`BoxParser.box.avcC`, `BoxParser.box.esds`, `iso.createMoof()`).
- **Single-SourceBuffer Unified Muxing (`createMuxedInitSegment`, `serializeMuxedFragment`)**:
  - Packages Track 1 (`avc1` / `90000` Hz) and Track 2 (`mp4a` / `44100` or `48000` Hz) into **one single `MediaSource` `SourceBuffer`** (`video/mp4; codecs="avc1.xxxxxx, mp4a.40.2"`), writing dual-`traf` `moof+mdat` fragments with independent Track 1/Track 2 `trun.data_offset` patching and monotonic `mfhd.sequence_number`.
  - Uses a `v1` signed `trun` composition-time offset table when B-frames produce `cts < dts`, and drops `trun` CTS flags on Track 2 audio.
  - Pre-decodes opening audio blocks before adding the `SourceBuffer`, anchors startup on the first IDR (or Open-GOP I-frame with leading RASL B-frame pruning), and bridges micro-gaps across buffer seams (`bridgeBufferGap`).
- **Audio Decode, Sync & Hybrid AAC Encode (`PersistentAacPipeline`)**:
  - Audio-only FFmpeg WASM decodes each chunk's `.ea3` payload to stereo `s16le` PCM (`~25ms` per chunk) under a priority-aware WASM lock (`playback` tasks always preempt `background` thumbnail tasks).
  - `ContinuousPsmfReader` anchors `firstAudioPts90k` from untouched PES packet boundaries (`isFreshStart`) so multi-chunk `carryAudioRaw` leftovers never shift audio PTS earlier, and `ContinuousFmp4Player` tracks drift directly on the uncompressed PCM timeline (`-1024`-sample AAC priming compensated consistently across every block) with a tight **±20ms** lip-sync lock and `SharedArrayBuffer` chunk staging (`src/utils/sharedBuffer.ts`).
  - Encodes PCM via browser **WebCodecs `AudioEncoder`** (`mp4a.40.2`, 192 kbps) with automatic **7/9-byte ADTS header stripping** (for Android MediaCodec backends that emit ADTS-wrapped frames), and automatically falls back to FFmpeg WASM + `MP4Box` sample extraction (`encodePcmViaFfmpegMp4Box`, trimming per-call priming and flush tail frames) if WebCodecs is unavailable or emits no frames.
- **Fallback Chunked MSE & Single-Blob Paths (`MseStreamController`)**:
  - Short clips (`<= 50 MB` and `<= 120s`) transmux directly to a single MP4 Blob (`icon1.pmf` and small extras).
  - If `ContinuousFmp4Player` cannot start, `MseStreamController` falls back to GOP-chained `transmuxMpsSegmentWithMeta` (synthesizing a clean `0xBA` + `0xBC` + `0xE0` MPEG-PS stream preserving 90 kHz PTS/DTS alongside `atrim`/`adelay`-aligned `audio.ea3`), complete with `QuotaExceededError` eviction recovery.

---

### 7. Web Audio PSP Sound Synthesizer (`src/utils/pspAudio.ts`)

`PspSoundEngine` synthesizes PSP-style UI audio cues in real time using Web Audio API oscillators, gain envelopes, and bandpass filters (zero audio asset downloads required), with a global mute toggle:
- `playNavTick()` — crisp directional tick (`1480 Hz -> 920 Hz`)
- `playConfirm()` — two-tone Cross confirm chime (`880 Hz` -> `1318.5 Hz`)
- `playCancel()` — descending Circle back tone (`740 Hz -> 420 Hz`)
- `playOsdToggle()` — Triangle OSD slide cue (`520 Hz -> 1040 Hz`)
- `playBootChime()` — ethereal C major-9th harmonic chord swell on the white PSP boot splash

---

### 8. Keyboard & Gamepad Controller Layer (`src/hooks/useGamepadAndKeys.ts`)

Supports standard W3C Gamepad API controllers (DualSense, DualShock, Xbox, Bluetooth PSP/mobile controllers) polled via `requestAnimationFrame` with analog stick deadzone debouncing (`220ms`), alongside full keyboard shortcuts.

---

## UI Stages & Playback Flow

The application (`src/App.tsx`) progresses through six hardware-inspired stages (`TheaterStage`):

1. **`dropzone` (`DiscDropZone`)**: Drag-and-drop or file picker for `.iso` images, showing SharedArrayBuffer / cross-origin isolation status, connected controller name, and progressive loading bar during indexing & probing.
2. **`xmb-preview` (`XmbDiscPreview`)**: Cross Media Bar (XMB) staging screen over `PIC1.PNG` with animated `ICON1.PMF` (or `ICON0.PNG`) jacket, looping `SND0.AT3` background audio, expandable **Disc Structure Inspector** (showing `.MPS` roles and ISO-9660 LBA offsets), and Launch trigger.
3. **`boot-splash` (`PspBootSplash`)**: Iconic 2.3-second white `PSP™ / UMD™ VIDEO` startup splash with synthesized harmonic chime and optional Skip Intro button.
4. **`intro-play` (`TheaterPlayer`)**: Plays the studio intro clip (`role === 'intro'`, if present) with a Skip Studio Intro button before entering the Root Menu.
5. **`root-menu` (`UmdRootMenu`)**: Streams any looping background menu `.MPS` clip behind either:
   - **RCO / VSMX Canvas**: 480×272 interactive canvas rendering extracted `.RCO` sprites and executing `VSMX` bytecode programs on click/hover.
   - **DVD Menu**: Resume/Play Movie, Scene Selection grid (with priority-queued background JPEG thumbnails extracted via FFmpeg), Special Features, and Audio & Subtitle Track selectors.
6. **`playback` (`TheaterPlayer`)**: Full-screen theater player with auto-hiding Triangle OSD control bar, chapter-ticked timeline scrubber, Audio/Subtitle drawers, aspect ratio cycling, speed control (`1x`, `1.5x`, `2x`, `4x`, `8x`), Square/Info HUD, and detailed error diagnostics showing the last 5 FFmpeg `stderr` lines if a stream ever fails.

---

## Controls Reference

| Action | Keyboard | Gamepad (PlayStation / Xbox) |
| :--- | :--- | :--- |
| **Navigate / Scrub Focus** | `Arrow Keys` | `D-Pad` / `Left Stick` |
| **Confirm / Select** | `Enter` | `Cross (✕)` / `A` |
| **Play / Pause** | `Space` / Click Video | `Start` |
| **Back / Top Menu / Eject** | `Esc` / `Backspace` | `Circle (◯)` / `B` |
| **Toggle Player OSD** | `T` | `Triangle (△)` / `Y` |
| **Toggle Display Info HUD** | `I` / `D` | `Square (□)` / `X` |
| **Previous Chapter** | `[` / `Q` | `L1` / `LB` |
| **Next Chapter** | `]` / `E` | `R1` / `RB` |
| **Fast Forward Cycle (`1x`–`8x`)** | `F` | — |
| **Screen Aspect Mode (`480×272`, `Zoom`, `Stretch`, `Fullscreen`)** | `M` | — |

---

## Cross-Origin Isolation (COOP/COEP/CORP), `SharedArrayBuffer` & Vercel Deployment

`@ffmpeg/ffmpeg` (`0.12.15`) + `@ffmpeg/core` (`0.12.10`) run inside an ES Module Web Worker and use `SharedArrayBuffer` staging (`src/utils/sharedBuffer.ts`) when cross-origin isolation is active.

- **Vite (`vite.config.ts`)**: Sets `Cross-Origin-Opener-Policy: same-origin`, `Cross-Origin-Embedder-Policy: require-corp`, `Cross-Origin-Resource-Policy: same-origin`, `worker: { format: 'es' }`, excludes `@ffmpeg/ffmpeg`/`@ffmpeg/util` from pre-bundling, and serves/copies `/ffmpeg-core/ffmpeg-core.js` + `ffmpeg-core.wasm` into `dist/ffmpeg-core/`.
- **Vercel (`vercel.json`) & `index.html`**: Enforces `COOP`, `COEP`, and `Cross-Origin-Resource-Policy: same-origin` on `/(.*)`, `/assets/(.*)`, `/ffmpeg-core/(.*)`, and `*.wasm` (with `Content-Type: application/wasm`), and adds `crossorigin="anonymous"` to Google Fonts in `index.html`.
- **Blob WASM Loader & WORKERFS Timeout Guards (`src/utils/ffmpegPipeline.ts` & `src/App.tsx`)**: Pre-fetches and validates JS & WASM (`\0asm` header check) into same-origin `blob:` URLs with `25s` timeout guards and jsDelivr/unpkg CDN fallback, plus `8s` non-blocking WORKERFS mount timeouts (since streaming demuxers read `.MPS` directly via zero-RAM `File.slice()`).

```http
Cross-Origin-Opener-Policy: same-origin
Cross-Origin-Embedder-Policy: require-corp
Cross-Origin-Resource-Policy: same-origin
```

---

## Project Structure

```text
├── index.html
├── metadata.json
├── package.json
├── tsconfig.json
├── vite.config.ts                  # COOP/COEP headers & /ffmpeg-core/ static asset plugin
└── src/
    ├── App.tsx                     # Root state machine (dropzone -> xmb -> splash -> menu -> theater)
    ├── main.tsx                    # React 19 entry point
    ├── index.css                   # Tailwind CSS v4 theme & animations
    ├── types/
    │   └── umd.ts                  # TheaterStage, ScreenMode, PlaybackSpeed, UmdDiscPackage, formatters
    ├── hooks/
    │   └── useGamepadAndKeys.ts    # Keyboard shortcuts + W3C Gamepad polling hook
    ├── components/
    │   ├── DiscDropZone.tsx        # ISO drag-and-drop hero & loading stage
    │   ├── XmbDiscPreview.tsx      # PSP XMB jacket, SND0.AT3 / ICON1.PMF, ISO structure inspector
    │   ├── PspBootSplash.tsx       # PSP™ / UMD™ VIDEO white boot screen
    │   ├── UmdRootMenu.tsx         # DVD menu, chapter thumbnails, RCO/VSMX interactive 480x272 canvas
    │   ├── TheaterPlayer.tsx       # Video theater, Triangle OSD, Display HUD, chapter & audio controls
    │   └── PspGlyphs.tsx           # Vector PSP Cross/Circle/Triangle/Square/Trigger glyphs & XMB wave
    └── utils/
        ├── isoReader.ts            # Zero-RAM ISO-9660 Sector 16 parser, multi-extent File.slice, WORKERFS
        ├── umdParser.ts            # PARAM.SFO, PLAYLIST.UMD (45 kHz), CLIPINF/*.CLP parsers
        ├── rcoEngine.ts            # .RCO zlib inflater, PNG->ImageBitmap extractor, VSMX bytecode VM
        ├── psmfDemuxer.ts          # Stateful MPEG-PS/PSMF demuxer, PTS binary seek, ATRAC3+ -> .EA3
        ├── h264AuParser.ts         # EBSP->RBSP SPS/VUI/Slice parser, cross-chunk AU builder, AVCC packer
        ├── continuousFmp4Player.ts # Single-SourceBuffer MP4Box muxer & WebCodecs/FFmpeg AAC sync engine
        ├── ffmpegPipeline.ts       # FFmpeg priority queue, Blob WASM/CDN loader, MseStreamController
        ├── sharedBuffer.ts         # SharedArrayBuffer & Atomics ring buffer staging helpers
        └── pspAudio.ts             # Synthesized Web Audio API PSP XMB sound effects
```

---

## Local Development & Build

### Prerequisites
- **Node.js** 18+ (or Bun)
- Modern Chromium, Firefox, Safari, or Android Chromium browser supporting **Media Source Extensions (`video/mp4; codecs="avc1.4D401E, mp4a.40.2"`)** and **WebAssembly**.

### Commands

```bash
# 1. Install dependencies
npm install

# 2. Start the development server on http://localhost:3000 (with COOP/COEP headers)
npm run dev

# 3. Type-check with TypeScript
npm run lint

# 4. Build production bundle (outputs dist/ including dist/ffmpeg-core/)
npm run build

# 5. Preview the production build locally
npm run preview
```

---

## Browser Compatibility & Mobile Engineering Notes

1. **Android Kiwi Browser / Mobile Chromium 1-`SourceBuffer` Limit**:
   Many mobile Chromium / MediaCodec builds throw `DOMException: This MediaSource has reached the limit of SourceBuffer objects it can handle` if an app opens two separate `SourceBuffer`s (one video + one audio). `ContinuousFmp4Player` solves this by muxing Track 1 (`avc1`) and Track 2 (`mp4a`) into **a single unified `SourceBuffer`** (`createMuxedInitSegment` + `serializeMuxedFragment`), avoiding the exception and preventing mobile fallback stalls.
2. **Mobile `QuotaExceededError` & Memory Management**:
   Streaming reads are capped at `1.5 MB` slices (`1536 * 1024`), forward MSE buffering pauses at `20s` ahead of the playhead, history older than `15s` behind the playhead is evicted automatically once `currentTime > 24s`, and `appendChunkWithQuotaRecovery()` immediately evicts older buffered frames and retries if a tight mobile buffer rejects an append.
3. **Mobile Autoplay & WebCodecs ADTS Normalization**:
   Mobile `AudioEncoder` implementations that wrap output chunks in 7/9-byte ADTS headers have those headers automatically stripped before `mp4a` sample packing, and if a mobile WebCodecs encoder stalls without emitting output on the first aligned PCM batch, `PersistentAacPipeline` seamlessly switches to FFmpeg+MP4Box encoding mid-stream. `TheaterPlayer` clears its buffering overlay whenever autoplay is deferred by mobile gesture timers or `loadeddata`/`canplaythrough`/`seeked` fires.
