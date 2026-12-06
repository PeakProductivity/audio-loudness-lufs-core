import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
    ATTRIBUTION_URL,
    computeKWeightingCoefficients,
    measureLoudness,
    normalizeChannelsToTarget,
    normalizeAndEncodeWav,
    encodeWav,
    decodeWav,
    auditToMarkdown,
    auditToJson,
    auditToCsv,
    sanitizeCsvCell,
} from '../src/index.js';

function makeSine(freqHz, sampleRate, durationSec, peakAmplitude) {
    const len = Math.round(sampleRate * durationSec);
    const out = new Float32Array(len);
    const omega = (2 * Math.PI * freqHz) / sampleRate;
    for (let i = 0; i < len; i += 1) {
        out[i] = peakAmplitude * Math.sin(omega * i);
    }
    return out;
}

test('ITU-R BS.1770-4 Annex 1 exact filter coefficients at 48 kHz and bilinear scaling at 44.1 / 96 kHz', () => {
    const c48 = computeKWeightingCoefficients(48000);
    // Reference values from ITU-R BS.1770-4 Annex 1
    assert.ok(Math.abs(c48.stage1.b0 - 1.53512485958697) < 1e-12);
    assert.ok(Math.abs(c48.stage1.b1 - (-2.69169618940638)) < 1e-12);
    assert.ok(Math.abs(c48.stage1.b2 - 1.19839281085285) < 1e-12);
    assert.ok(Math.abs(c48.stage1.a1 - (-1.69065929318241)) < 1e-12);
    assert.ok(Math.abs(c48.stage1.a2 - 0.73248077421585) < 1e-12);

    assert.equal(c48.stage2.b0, 1.0);
    assert.equal(c48.stage2.b1, -2.0);
    assert.equal(c48.stage2.b2, 1.0);
    assert.ok(Math.abs(c48.stage2.a1 - (-1.99004745483398)) < 1e-12);
    assert.ok(Math.abs(c48.stage2.a2 - 0.99007225036621) < 1e-12);

    // 44.1 kHz and 96 kHz compute distinct stable coefficients
    const c44 = computeKWeightingCoefficients(44100);
    const c96 = computeKWeightingCoefficients(96000);
    assert.notEqual(c44.stage1.b0, c48.stage1.b0);
    assert.notEqual(c96.stage1.b0, c48.stage1.b0);
});

test('1 kHz -14.0 dBFS stereo & mono sine wave measures within +/- 0.2 LU across 44.1 / 48 / 96 kHz', () => {
    const peakMinus14 = Math.pow(10, -14.0 / 20); // -14.0 dBFS peak amplitude

    for (const fs of [44100, 48000, 96000]) {
        const ch = makeSine(1000, fs, 4.0, peakMinus14);
        const stereoRes = measureLoudness([ch, ch], { sampleRate: fs, filename: `sine_${fs}.wav` });
        // BS.1770-4 stereo sum rule: dual-channel -14 dBFS peak -> ~ -14.00 LUFS
        assert.ok(
            Math.abs(stereoRes.integratedLufs - (-14.0)) <= 0.2,
            `Expected stereo -14.0 +/- 0.2 LUFS at ${fs} Hz, got ${stereoRes.integratedLufs}`
        );
        assert.ok(Math.abs(stereoRes.shortTermMaxLufs - (-14.0)) <= 0.2);
        assert.ok(Math.abs(stereoRes.momentaryMaxLufs - (-14.0)) <= 0.2);
        assert.ok(stereoRes.lra < 0.1, `Constant sine LRA should be ~0 LU, got ${stereoRes.lra}`);

        const monoRes = measureLoudness([ch], { sampleRate: fs, filename: `mono_${fs}.wav` });
        // Mono single-channel -14 dBFS peak -> ~ -17.01 LUFS
        assert.ok(
            Math.abs(monoRes.integratedLufs - (-17.01)) <= 0.2,
            `Expected mono -17.01 +/- 0.2 LUFS at ${fs} Hz, got ${monoRes.integratedLufs}`
        );
    }
});

test('4x Oversampled True Peak catches +3 dB inter-sample peaks missed by sample-peak on Fs/4 phase-shifted test signal', () => {
    const fs = 48000;
    const len = 4800;
    // Smoothly tapered Fs/4 wave sampled at +45 deg: [+1, +1, -1, -1, ...]
    // Sample peak = 1.0 (0.0 dBFS), continuous inter-sample peak = sqrt(2) (+3.0103 dBTP)
    const sig = new Float32Array(len);
    for (let i = 0; i < len; i += 1) {
        let win = 1.0;
        if (i < 64) win = 0.5 * (1 - Math.cos((Math.PI * i) / 64));
        else if (i > len - 64) win = 0.5 * (1 - Math.cos((Math.PI * (len - 1 - i)) / 64));
        sig[i] = win * (i % 4 < 2 ? 1.0 : -1.0);
    }

    const res = measureLoudness([sig], { sampleRate: fs, filename: 'isp_test.wav' });
    assert.ok(Math.abs(res.samplePeakDbfs - 0.0) < 1e-4, `Sample peak must be 0.0 dBFS, got ${res.samplePeakDbfs}`);
    assert.ok(
        Math.abs(res.truePeakDbtp - 3.0103) < 0.05,
        `4x True Peak must detect ~+3.01 dBTP inter-sample peak, got ${res.truePeakDbtp}`
    );
    assert.ok(res.truePeakDbtp > res.samplePeakDbfs + 2.9);

    // Every platform must flag True-Peak violation FAIL
    for (const p of res.platforms) {
        assert.equal(p.truePeakViolation, true);
        assert.equal(p.status, 'FAIL');
    }
});

test('EBU Tech 3342 LRA & BS.1770-4 relative gating on dynamic dual-section audio and trailing silence', () => {
    const fs = 48000;
    // 5 seconds at -12 dBFS peak + 5 seconds at -24 dBFS peak -> exact 12.00 LU spread
    const loud = makeSine(1000, fs, 5.0, Math.pow(10, -12 / 20));
    const quiet = makeSine(1000, fs, 5.0, Math.pow(10, -24 / 20));

    const dynamic = new Float32Array(loud.length + quiet.length);
    dynamic.set(loud, 0);
    dynamic.set(quiet, loud.length);

    const resDynamic = measureLoudness([dynamic, dynamic], { sampleRate: fs, filename: 'dynamic_mix.wav' });
    assert.ok(Math.abs(resDynamic.lra - 12.0) <= 0.1, `Expected LRA ~12.00 LU, got ${resDynamic.lra}`);

    // Appending 5 seconds of silence must leave Integrated LUFS identical (gated out cleanly)
    const withSilence = new Float32Array(dynamic.length + fs * 5);
    withSilence.set(dynamic, 0);
    const resWithSilence = measureLoudness([withSilence, withSilence], { sampleRate: fs, filename: 'dynamic_silence.wav' });
    assert.ok(
        Math.abs(resWithSilence.integratedLufs - resDynamic.integratedLufs) < 0.01,
        `Trailing silence must not alter Integrated LUFS (${resDynamic.integratedLufs} vs ${resWithSilence.integratedLufs})`
    );
});

test('5.1 Surround channel weighting (LFE=0, Surrounds=+1.5 dB), ultra-short <400ms game SFX & float32 WAV roundtrip', () => {
    const fs = 48000;
    const silent = new Float32Array(fs);
    const tone = makeSine(1000, fs, 1.0, Math.pow(10, -14.0 / 20));
    // Put tone ONLY in LFE (channel index 3) -> weight is 0.0 -> must measure -Infinity LUFS!
    const lfeOnly = measureLoudness([silent, silent, silent, tone, silent, silent], { sampleRate: fs });
    assert.equal(lfeOnly.integratedLufs, -Infinity);

    // Put tone ONLY in Ls + Rs (channel indices 4 and 5) -> +1.5 dB surround weighting
    const surroundOnly = measureLoudness([silent, silent, silent, silent, tone, tone], { sampleRate: fs });
    assert.ok(Math.abs(surroundOnly.integratedLufs - (-12.5)) <= 0.2, `Expected ~-12.5 LUFS, got ${surroundOnly.integratedLufs}`);

    // Short 150ms game SFX fallback
    const shortSfx = makeSine(1000, fs, 0.15, Math.pow(10, -14.0 / 20));
    const sfxRes = measureLoudness([shortSfx, shortSfx], { sampleRate: fs, filename: 'ui_click.wav' });
    assert.equal(sfxRes.shortAudioFallback, true);
    assert.ok(Math.abs(sfxRes.integratedLufs - (-14.0)) <= 0.2);

    // IEEE Float32 WAV encode -> decode roundtrip
    const wav32 = encodeWav([tone, tone], fs, { format: 'float32' });
    const dec32 = decodeWav(wav32);
    assert.equal(dec32.audioFormat, 3);
    assert.equal(dec32.bitsPerSample, 32);
    const r32 = measureLoudness(dec32.channels, { sampleRate: dec32.sampleRate });
    assert.ok(Math.abs(r32.integratedLufs - (-14.0)) <= 0.2);
});

test('Silent input returns -Infinity for LUFS and Peak metrics cleanly', () => {
    const silence = new Float32Array(48000 * 2); // 2s zeros
    const res = measureLoudness([silence, silence], { sampleRate: 48000, filename: 'silence.wav' });
    assert.equal(res.integratedLufs, -Infinity);
    assert.equal(res.shortTermMaxLufs, -Infinity);
    assert.equal(res.momentaryMaxLufs, -Infinity);
    assert.equal(res.samplePeakDbfs, -Infinity);
    assert.equal(res.truePeakDbtp, -Infinity);
    assert.equal(res.lra, 0);

    const shortSilence = new Float32Array(4800); // 100ms zeros
    const shortRes = measureLoudness([shortSilence], { sampleRate: 48000, filename: 'short_silence.wav' });
    assert.equal(shortRes.integratedLufs, -Infinity);
    assert.equal(shortRes.truePeakDbtp, -Infinity);
});

test('Platform compliance deltas + Linear Target-LUFS normalization with True-Peak clipping guard & WAV roundtrip', () => {
    const fs = 48000;
    // Hot track at -11.6 LUFS (1 kHz stereo sine at -11.6 dBFS) -> Spotify penalty -2.4 dB
    const hotCh = makeSine(1000, fs, 3.5, Math.pow(10, -11.6 / 20));
    const hotAudit = measureLoudness([hotCh, hotCh], { sampleRate: fs, filename: 'hot_master.wav' });

    const byId = new Map(hotAudit.platforms.map((p) => [p.platformId, p]));
    assert.ok(Math.abs(byId.get('spotify').estimatedNormalizationGainDb - (-2.4)) <= 0.2);
    assert.ok(Math.abs(byId.get('youtube').estimatedNormalizationGainDb - (-2.4)) <= 0.2);
    assert.ok(Math.abs(byId.get('apple_music').estimatedNormalizationGainDb - (-4.4)) <= 0.2);

    // Normalize hot track down to -24.0 LUFS (Game Audio ASWG-R001) and verify WAV roundtrip
    const norm = normalizeAndEncodeWav([hotCh, hotCh], fs, {
        targetLufs: -24.0,
        ceilingDbtp: -1.0,
        format: 'pcm16',
        measurement: hotAudit,
    });
    assert.equal(norm.headroomLimited, false);
    const decoded = decodeWav(norm.wavBytes);
    assert.equal(decoded.sampleRate, fs);
    assert.equal(decoded.channelCount, 2);
    const remeasured = measureLoudness(decoded.channels, { sampleRate: decoded.sampleRate, filename: 'normalized_aswg.wav' });
    assert.ok(Math.abs(remeasured.integratedLufs - (-24.0)) <= 0.2, `Expected -24.0 LUFS after WAV roundtrip, got ${remeasured.integratedLufs}`);
    assert.ok(remeasured.truePeakDbtp <= -1.0);

    // Quiet track with sharp transient near -1.5 dBTP: boosting to -14 LUFS must engage True-Peak headroom guard!
    const spiky = new Float32Array(fs * 2);
    for (let i = 0; i < spiky.length; i += 1) {
        spiky[i] = 0.01 * Math.sin((2 * Math.PI * 1000 * i) / fs); // very quiet bed
    }
    spiky[24000] = 0.84; // ~ -1.5 dBFS transient
    const guardNorm = normalizeChannelsToTarget([spiky, spiky], fs, {
        targetLufs: -14.0,
        ceilingDbtp: -1.0,
        preventClipping: true,
    });
    assert.equal(guardNorm.headroomLimited, true);
    assert.ok(guardNorm.achievedTruePeakDbtp <= -0.99);
});

test('Markdown, JSON, and formula-safe CSV citation exporters neutralize spreadsheet payloads', () => {
    const fs = 48000;
    const ch = makeSine(1000, fs, 3.2, Math.pow(10, -14.0 / 20));
    const safeAudit = measureLoudness([ch, ch], { sampleRate: fs, filename: 'dialogue_01.wav' });
    const maliciousAudit = measureLoudness([ch, ch], {
        sampleRate: fs,
        filename: '=HYPERLINK("https://evil.test","click")',
    });
    const plusNameAudit = measureLoudness([ch], { sampleRate: fs, filename: '+1+cmd|calc' });
    const atNameAudit = measureLoudness([ch], { sampleRate: fs, filename: '@SUM(A1:A2)' });
    const dashNameAudit = measureLoudness([ch], { sampleRate: fs, filename: '-2+3' });

    const md = auditToMarkdown([safeAudit]);
    assert.ok(md.includes(ATTRIBUTION_URL));
    assert.ok(md.includes('dialogue_01.wav'));

    const parsedJson = JSON.parse(auditToJson([safeAudit]));
    assert.equal(parsedJson.source, ATTRIBUTION_URL);
    assert.equal(parsedJson.summary.totalTracks, 1);

    const csv = auditToCsv([safeAudit, maliciousAudit, plusNameAudit, atNameAudit, dashNameAudit]);
    const rows = csv.trim().split('\r\n');
    assert.equal(rows.length, 6);
    assert.ok(rows[2].includes(`"'=HYPERLINK(`));
    assert.ok(rows[3].startsWith(`"'+1+cmd|calc"` ) || rows[3].startsWith(`'+1+cmd|calc`));
    assert.ok(rows[4].startsWith(`'@SUM(A1:A2)`));
    assert.ok(rows[5].startsWith(`'-2+3`));
    assert.ok(rows[1].endsWith(ATTRIBUTION_URL));

    assert.equal(sanitizeCsvCell('\t=1+1'), `'\t=1+1`);
    assert.equal(sanitizeCsvCell(' =cmd()'), `' =cmd()`);
    assert.equal(sanitizeCsvCell(-14.0), '-14');
});

test('auditToMarkdown escapes pipe, newline, bracket, bang, backslash, and backtick cells', () => {
    const fsRate = 48000;
    const ch = makeSine(1000, fsRate, 1.5, Math.pow(10, -14.0 / 20));
    const injectedAudit = measureLoudness([ch, ch], {
        sampleRate: fsRate,
        filename: 'bad|name_[x]!`code`\r\nline2\\slash.wav',
    });

    const md = auditToMarkdown([injectedAudit]);
    const rows = md.split('\n').filter((line) => line.startsWith('| bad'));
    assert.equal(rows.length, 1, 'Newlines in filename must collapse instead of splitting table rows');
    assert.ok(
        rows[0].includes('bad\\|name_\\[x\\]\\!\\`code\\` line2\\\\slash.wav'),
        `Expected escaped filename cell, got: ${rows[0]}`
    );
});

test('decodeWav decodes 24-bit WAVE_FORMAT_EXTENSIBLE (0xFFFE) PCM WAV and rejects unsupported SubFormat', () => {
    const fsRate = 48000;
    const channelCount = 2;
    const bitsPerSample = 24;
    const bytesPerSample = 3;
    const tone = makeSine(1000, fsRate, 0.5, Math.pow(10, -14.0 / 20));
    const frameCount = tone.length;
    const dataSize = frameCount * channelCount * bytesPerSample;
    const fmtSize = 40;
    const buf = new ArrayBuffer(12 + (8 + fmtSize) + (8 + dataSize));
    const view = new DataView(buf);
    const bytes = new Uint8Array(buf);

    // RIFF/WAVE header
    view.setUint32(0, 0x52494646, false);
    view.setUint32(4, buf.byteLength - 8, true);
    view.setUint32(8, 0x57415645, false);

    // fmt chunk (40 bytes, WAVE_FORMAT_EXTENSIBLE = 0xFFFE)
    view.setUint32(12, 0x666d7420, false);
    view.setUint32(16, fmtSize, true);
    view.setUint16(20, 0xfffe, true);
    view.setUint16(22, channelCount, true);
    view.setUint32(24, fsRate, true);
    view.setUint32(28, fsRate * channelCount * bytesPerSample, true);
    view.setUint16(32, channelCount * bytesPerSample, true);
    view.setUint16(34, bitsPerSample, true);
    view.setUint16(36, 22, true); // cbSize
    view.setUint16(38, 24, true); // wValidBitsPerSample
    view.setUint32(40, 0x3, true); // dwChannelMask (FL | FR)
    // KSDATAFORMAT_SUBTYPE_PCM: 00000001-0000-0010-8000-00aa00389b71
    view.setUint32(44, 1, true);
    view.setUint16(48, 0x0000, true);
    view.setUint16(50, 0x0010, true);
    bytes.set([0x80, 0x00, 0x00, 0xaa, 0x00, 0x38, 0x9b, 0x71], 52);

    // data chunk
    view.setUint32(60, 0x64617461, false);
    view.setUint32(64, dataSize, true);
    let pos = 68;
    for (let i = 0; i < frameCount; i += 1) {
        for (let c = 0; c < channelCount; c += 1) {
            const s = c === 0 ? tone[i] : -tone[i];
            let q = Math.round(s * 8388607);
            if (q > 8388607) q = 8388607;
            if (q < -8388608) q = -8388608;
            bytes[pos] = q & 0xff;
            bytes[pos + 1] = (q >> 8) & 0xff;
            bytes[pos + 2] = (q >> 16) & 0xff;
            pos += 3;
        }
    }

    const decoded = decodeWav(bytes);
    assert.equal(decoded.audioFormat, 1);
    assert.equal(decoded.bitsPerSample, 24);
    assert.equal(decoded.channelCount, 2);
    assert.equal(decoded.sampleRate, fsRate);
    assert.equal(decoded.channels[0].length, frameCount);

    // Verify signed 24-bit reconstruction (positive and inverted polarity channel)
    let maxErr = 0;
    for (let i = 0; i < 200; i += 1) {
        maxErr = Math.max(maxErr, Math.abs(decoded.channels[0][i] - tone[i]));
        maxErr = Math.max(maxErr, Math.abs(decoded.channels[1][i] + tone[i]));
    }
    assert.ok(maxErr < 1e-6, `Expected <1e-6 24-bit decode error, got ${maxErr}`);

    const res = measureLoudness(decoded.channels, { sampleRate: decoded.sampleRate, filename: 'ext_24bit.wav' });
    assert.ok(Math.abs(res.integratedLufs - (-14.0)) <= 0.2);

    // Unsupported extensible SubFormat must throw
    const badBytes = new Uint8Array(bytes);
    new DataView(badBytes.buffer).setUint32(44, 0x9999, true);
    assert.throws(() => decodeWav(badBytes), /Unsupported WAVE_FORMAT_EXTENSIBLE/);
});

test('measureLoudness and decodeWav reject NaN and Infinity samples', () => {
    assert.throws(
        () => measureLoudness([new Float32Array([0, Number.NaN, 0])], { sampleRate: 48000 }),
        RangeError
    );
    assert.throws(
        () => measureLoudness([new Float32Array([0, Number.POSITIVE_INFINITY, 0])], { sampleRate: 48000 }),
        RangeError
    );
    assert.throws(
        () => measureLoudness([new Float32Array([0, Number.NEGATIVE_INFINITY, 0])], { sampleRate: 48000 }),
        RangeError
    );

    const wavWithNan = encodeWav([new Float32Array([0.1, 0.2, 0.3, 0.4])], 48000, { format: 'float32' });
    const dvNan = new DataView(wavWithNan.buffer, wavWithNan.byteOffset, wavWithNan.byteLength);
    dvNan.setFloat32(48, Number.NaN, true);
    assert.throws(() => decodeWav(wavWithNan), /non-finite/i);

    const wavWithInf = encodeWav([new Float32Array([0.1, 0.2, 0.3, 0.4])], 48000, { format: 'float32' });
    const dvInf = new DataView(wavWithInf.buffer, wavWithInf.byteOffset, wavWithInf.byteLength);
    dvInf.setFloat32(48, Number.POSITIVE_INFINITY, true);
    assert.throws(() => decodeWav(wavWithInf), /non-finite/i);
});

test('auditToMarkdown escapes HTML tags such as <img onerror=...> and &', () => {
    const fsRate = 48000;
    const ch = makeSine(1000, fsRate, 1.0, Math.pow(10, -14.0 / 20));
    const xssAudit = measureLoudness([ch, ch], {
        sampleRate: fsRate,
        filename: '<img src=x onerror=alert(1)> & track.wav',
    });

    const md = auditToMarkdown([xssAudit]);
    assert.ok(!md.includes('<img'), 'Raw <img tag must not appear in Markdown output');
    assert.ok(md.includes('&lt;img src=x onerror=alert(1)&gt; &amp; track.wav'));
});

test('evaluatePlatformCompliance uses non-double-negative "Turned down by 3.0 dB" wording', async () => {
    const { evaluatePlatformCompliance } = await import('../src/index.js');

    const hotAdvice = evaluatePlatformCompliance({
        integratedLufs: -11.0,
        truePeakDbtp: -1.5,
        samplePeakDbfs: -1.6,
    });
    const byIdHot = new Map(hotAdvice.map((p) => [p.platformId, p]));
    assert.equal(byIdHot.get('youtube').verdict, 'Turned down by 3.0 dB on playback');
    assert.equal(
        byIdHot.get('spotify').verdict,
        'Turned down by 3.0 dB; Spotify recommends <= -2.0 dBTP for hot masters'
    );

    const cleanHot = evaluatePlatformCompliance({
        integratedLufs: -11.0,
        truePeakDbtp: -2.5,
        samplePeakDbfs: -2.6,
    });
    const byIdClean = new Map(cleanHot.map((p) => [p.platformId, p]));
    assert.equal(byIdClean.get('youtube').verdict, 'Turned down by 3.0 dB on playback');
    assert.equal(byIdClean.get('spotify').verdict, 'Normalized down by 3.0 dB');
    assert.equal(byIdClean.get('apple_music').verdict, 'Normalized down by 5.0 dB');
});

test('CLI smoke test supports measure (--json|--md|--csv) and normalize (--target --tp --float32)', () => {
    const __dirname = path.dirname(fileURLToPath(import.meta.url));
    const cliPath = path.resolve(__dirname, '../bin/cli.mjs');
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'audio-loudness-cli-'));

    try {
        const fsRate = 48000;
        const hotCh = makeSine(1000, fsRate, 2.0, Math.pow(10, -11.6 / 20));
        const inWavPath = path.join(tmpDir, 'hot.wav');
        const outWavPath = path.join(tmpDir, 'norm_f32.wav');
        fs.writeFileSync(inWavPath, encodeWav([hotCh, hotCh], fsRate, { format: 'pcm16' }));

        const versionOut = execFileSync(process.execPath, [cliPath, '--version'], { encoding: 'utf8' }).trim();
        assert.equal(versionOut, '1.0.0');

        const helpOut = execFileSync(process.execPath, [cliPath, '--help'], { encoding: 'utf8' });
        assert.ok(helpOut.includes('measure') && helpOut.includes('normalize'));

        const jsonOut = execFileSync(process.execPath, [cliPath, 'measure', inWavPath, '--json'], { encoding: 'utf8' });
        const parsed = JSON.parse(jsonOut);
        assert.equal(parsed.source, ATTRIBUTION_URL);
        assert.equal(parsed.summary.totalTracks, 1);
        assert.equal(parsed.tracks[0].filename, 'hot.wav');
        assert.ok(Math.abs(parsed.tracks[0].integratedLufs - (-11.6)) <= 0.2);

        const mdOut = execFileSync(process.execPath, [cliPath, 'measure', inWavPath, '--md'], { encoding: 'utf8' });
        assert.ok(mdOut.includes('| hot.wav |') && mdOut.includes(ATTRIBUTION_URL));

        const csvOut = execFileSync(process.execPath, [cliPath, 'measure', inWavPath, '--csv'], { encoding: 'utf8' });
        const csvLines = csvOut.trim().split('\r\n');
        assert.equal(csvLines.length, 2);
        assert.ok(csvLines[1].startsWith('hot.wav,') && csvLines[1].endsWith(ATTRIBUTION_URL));

        const normOut = execFileSync(
            process.execPath,
            [cliPath, 'normalize', inWavPath, outWavPath, '--target', '-16', '--tp', '-1.0', '--float32'],
            { encoding: 'utf8' }
        );
        assert.ok(normOut.includes('Normalized') && normOut.includes('float32'));

        const decoded = decodeWav(fs.readFileSync(outWavPath));
        assert.equal(decoded.audioFormat, 3);
        assert.equal(decoded.bitsPerSample, 32);
        const remeasured = measureLoudness(decoded.channels, { sampleRate: decoded.sampleRate, filename: 'norm_f32.wav' });
        assert.ok(Math.abs(remeasured.integratedLufs - (-16.0)) <= 0.2);
        assert.ok(remeasured.truePeakDbtp <= -1.0);
    } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
});
