# audio-loudness-lufs-core

Zero-dependency browser and Node.js ESM DSP engine + CLI for **ITU-R BS.1770-4 LUFS loudness metering**, **EBU Tech 3342 Loudness Range (LRA)**, **4x oversampled True Peak (`dBTP`)**, **6-platform compliance grading**, and **linear target-LUFS WAV normalization**.

- **100% Browser-Local Web Workbench:** [Apps66 Audio Loudness Meter](https://apps66.com/audio-loudness-meter) (zero-upload Web Audio + Web Worker metering, interactive LUFS timeline, 6-platform compliance matrix, formula-safe CSV/JSON/Markdown exports, and 1-click normalized `.ZIP` WAV export)
- **Technical Reference Guide:** [Audio Loudness (LUFS) & True Peak (dBTP) Targets for Spotify, YouTube, Apple Music & Game Audio (2026)](https://apps66.com/blog/audio-loudness-lufs-true-peak-spotify-youtube-game-audio-2026)

## Standards Implemented

- **ITU-R BS.1770-4 K-Weighting (Arbitrary Sample Rates):** Computes Stage 1 (`+4 dB` acoustic head-diffraction high-shelf at `1681.97 Hz`) and Stage 2 (`38.14 Hz` RLB high-pass) biquad filter coefficients via bilinear transform for any sample rate (`44.1`, `48`, `96` kHz, etc.), matching Annex 1 reference coefficients at `48 kHz` within `~1e-14`.
- **Gated Integrated LUFS & Short-SFX Fallback:** Measures `400ms` momentary blocks (`100ms` hop, 75% overlap) with `-70 LKFS` absolute gating followed by `-10 LU` relative gating, ITU 5.1 surround weights (`LFE = 0.0`, `Ls/Rs = +1.5 dB`), and an explicit full-buffer fallback (`shortAudioFallback: true`) for ultra-short `<400ms` game SFX transients.
- **EBU Tech 3342 Loudness Range (LRA):** Tracks `3.0s` Short-Term sliding blocks (`10 Hz` update rate) gated at `-70 LUFS` absolute and `-20 LU` relative, reporting the `P95 - P10` dynamic spread in `LU`.
- **4x Oversampled True Peak (`dBTP`):** Interpolates `+0.25`, `+0.50`, and `+0.75` inter-sample offsets via a 4-phase Kaiser-windowed sinc polyphase FIR filter (`12` taps/phase, `beta = 6.0`), catching `+3.01 dBTP` inter-sample peaks on phase-shifted `Fs/4` signals that read `0.0 dBFS` on sample-peak meters.
- **Linear Target-LUFS Normalization + True-Peak Headroom Guard:** Applies pure linear gain (`10^(gainDb / 20)`) and clamps upward gain automatically (`headroomLimited: true`) whenever boosting toward a loudness target would breach the specified `dBTP` ceiling.

## 2026 Platform Compliance Matrix

| Platform / Standard | Target Integrated LUFS | Max True Peak | Tolerance / Policy | Normalization Behavior |
| :--- | :---: | :---: | :---: | :--- |
| **Spotify** | `-14.0 LUFS` | `-1.0 dBTP` (`-2.0 dBTP` recommended on masters `> -14 LUFS`) | `+/- 1.0 LU` | Normalizes up and down within headroom |
| **YouTube** | `-14.0 LUFS` | `-1.0 dBTP` | `+/- 1.0 LU` | Downward-only (turns down `> -14 LUFS`, never boosts quiet uploads) |
| **Apple Music** | `-16.0 LUFS` | `-1.0 dBTP` | `+/- 1.0 LU` | Sound Check normalizes playback around `-16.0 LUFS` |
| **Podcast (Apple / AES TD1008)** | `-16.0 LUFS` (`-18.0` AES) | `-1.0 dBTP` | `+/- 1.0 LU` | Target compliance for consistent mobile/earbud playback |
| **EBU R128 Broadcast** | `-23.0 LUFS` | `-1.0 dBTP` | `+/- 0.5 LU` | Broadcast compliance target (Tech 3341 / 3342) |
| **Game Audio (Sony ASWG-R001)** | `-24.0 LKFS` | `-1.0 dBTP` | `+/- 2.0 LU` | Home console dialogue & gameplay reference anchor |

## Installation & ESM Usage (Node 18+ or Browser)

```bash
npm install audio-loudness-lufs-core
```

```js
import fs from 'node:fs';
import {
  decodeWav,
  measureLoudness,
  normalizeAndEncodeWav,
  auditToMarkdown,
  auditToCsv,
} from 'audio-loudness-lufs-core';

const wavBytes = fs.readFileSync('master.wav');
const { channels, sampleRate } = decodeWav(wavBytes);

// 1. Measure LUFS, LRA, 4x True Peak (dBTP), and 6-platform compliance
const audit = measureLoudness(channels, {
  sampleRate,
  filename: 'master.wav',
});

console.log({
  integratedLufs: audit.integratedLufs,
  shortTermMaxLufs: audit.shortTermMaxLufs,
  lra: audit.lra,
  truePeakDbtp: audit.truePeakDbtp,
  spotify: audit.platforms.find((p) => p.platformId === 'spotify'),
});

// 2. Linearly normalize to -24.0 LUFS / -1.0 dBTP ceiling (Game Audio ASWG-R001)
const normalized = normalizeAndEncodeWav(channels, sampleRate, {
  targetLufs: -24.0,
  ceilingDbtp: -1.0,
  format: 'pcm16',
});
fs.writeFileSync('master.aswg.wav', normalized.wavBytes);

// 3. Export escaped Markdown or formula-safe RFC 4180 CSV reports
console.log(auditToMarkdown([audit]));
fs.writeFileSync('loudness-audit.csv', auditToCsv([audit]));
```

## CLI Usage

```bash
# Measure one or more WAV files (default output: Markdown table)
npx audio-loudness-lufs measure track1.wav track2.wav

# Output structured JSON or formula-safe RFC 4180 CSV
npx audio-loudness-lufs measure track1.wav --json
npx audio-loudness-lufs measure track1.wav track2.wav --csv > loudness-audit.csv

# Normalize WAV audio linearly to -14 LUFS / -1.0 dBTP ceiling (PCM16)
npx audio-loudness-lufs normalize master.wav master.norm.wav --target -14 --tp -1.0

# Normalize to -24 LUFS (Game Audio ASWG-R001) in 32-bit IEEE Float WAV
npx audio-loudness-lufs normalize dialogue.wav dialogue.aswg.wav --target -24 --tp -1.0 --float32
```

## Formula-Safe & Markdown-Safe Audit Exporters

- `auditToMarkdown(results)` escapes `|`, `\`, `[`, `]`, `!`, backticks, and collapses `\r`/`\n` in table cells so untrusted filenames cannot break Markdown tables or inject links.
- `auditToCsv(results)` neutralizes spreadsheet formula injection (`=`, `+`, `-`, `@`, `\t`, `\r`, including whitespace-prefixed triggers) via `sanitizeCsvCell()` before RFC 4180 quoting.
- `auditToJson(results)` returns structured batch summaries and per-track metrics with `https://apps66.com/audio-loudness-meter` attribution.

## Running Tests

```bash
node --test
```

## Related Links

- **Browser-Local Loudness Meter (No Uploads):** [https://apps66.com/audio-loudness-meter](https://apps66.com/audio-loudness-meter)
- **2026 LUFS & True Peak Reference Guide:** [https://apps66.com/blog/audio-loudness-lufs-true-peak-spotify-youtube-game-audio-2026](https://apps66.com/blog/audio-loudness-lufs-true-peak-spotify-youtube-game-audio-2026)

## License

MIT - see [LICENSE](./LICENSE).
