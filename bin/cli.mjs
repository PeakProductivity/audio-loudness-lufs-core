#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import {
    auditToCsv,
    auditToJson,
    auditToMarkdown,
    decodeWav,
    measureLoudness,
    normalizeAndEncodeWav,
} from '../src/index.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PKG_PATH = path.resolve(__dirname, '../package.json');

function getVersion() {
    try {
        const pkg = JSON.parse(fs.readFileSync(PKG_PATH, 'utf8'));
        return pkg.version || '1.0.0';
    } catch {
        return '1.0.0';
    }
}

function printHelp() {
    const help = [
        'audio-loudness-lufs - Zero-dependency ITU-R BS.1770-4 LUFS, EBU R128 LRA & 4x True Peak (dBTP) CLI',
        '',
        'Usage:',
        '  audio-loudness-lufs measure <file.wav...> [--json | --md | --csv]',
        '  audio-loudness-lufs normalize <in.wav> <out.wav> [--target -14] [--tp -1.0] [--float32]',
        '  audio-loudness-lufs --help | --version',
        '',
        'Commands:',
        '  measure     Decode WAV files (8/16/24/32-bit PCM or 32-bit Float) and measure Integrated LUFS,',
        '              Short-Term Max, Momentary Max, LRA, 4x True Peak (dBTP), and 6-platform compliance.',
        '              Default output format is Markdown (--md).',
        '  normalize   Linearly normalize WAV audio to a target LUFS with True-Peak ceiling protection.',
        '              Outputs PCM16 WAV by default unless --float32 is passed.',
        '',
        'Options:',
        '  --json          Output structured JSON audit report (measure)',
        '  --md            Output Markdown summary table (default for measure)',
        '  --csv           Output formula-safe RFC 4180 CSV audit report (measure)',
        '  --target <dB>   Target Integrated LUFS for normalize (default: -14)',
        '  --tp <dBTP>     Maximum True-Peak headroom ceiling for normalize (default: -1.0)',
        '  --float32       Write 32-bit IEEE Float WAV output instead of PCM16 (normalize)',
        '  -h, --help      Show this help message',
        '  -v, --version   Show package version',
        '',
        'Browser UI: https://apps66.com/audio-loudness-meter',
    ].join('\n');
    console.log(help);
}

function parseNumericFlag(flagName, rawVal) {
    if (rawVal === undefined || rawVal === null || rawVal === '') {
        throw new Error(`Missing numeric value for ${flagName}.`);
    }
    const num = Number(rawVal);
    if (!Number.isFinite(num)) {
        throw new Error(`Invalid numeric value for ${flagName}: ${rawVal}`);
    }
    return num;
}

function runMeasure(args) {
    let format = null;
    const files = [];

    for (const arg of args) {
        if (arg === '-h' || arg === '--help') {
            printHelp();
            return;
        }
        if (arg === '--json') {
            if (format && format !== 'json') {
                throw new Error('Specify only one output format flag (--json, --md, or --csv).');
            }
            format = 'json';
        } else if (arg === '--md' || arg === '--markdown') {
            if (format && format !== 'md') {
                throw new Error('Specify only one output format flag (--json, --md, or --csv).');
            }
            format = 'md';
        } else if (arg === '--csv') {
            if (format && format !== 'csv') {
                throw new Error('Specify only one output format flag (--json, --md, or --csv).');
            }
            format = 'csv';
        } else if (arg.startsWith('-')) {
            throw new Error(`Unknown measure option: ${arg}`);
        } else {
            files.push(arg);
        }
    }

    if (files.length === 0) {
        throw new Error('Missing WAV file argument. Usage: audio-loudness-lufs measure <file.wav...> [--json|--md|--csv]');
    }

    const audits = [];
    for (const filePath of files) {
        const bytes = fs.readFileSync(filePath);
        const decoded = decodeWav(bytes);
        audits.push(measureLoudness(decoded.channels, {
            sampleRate: decoded.sampleRate,
            filename: path.basename(filePath),
            includeTimeline: false,
        }));
    }

    const chosenFormat = format || 'md';
    if (chosenFormat === 'json') {
        process.stdout.write(`${auditToJson(audits)}\n`);
    } else if (chosenFormat === 'csv') {
        process.stdout.write(auditToCsv(audits));
    } else {
        process.stdout.write(`${auditToMarkdown(audits)}\n`);
    }
}

function runNormalize(args) {
    let targetLufs = -14.0;
    let ceilingDbtp = -1.0;
    let format = 'pcm16';
    const positional = [];

    for (let i = 0; i < args.length; i += 1) {
        const arg = args[i];
        if (arg === '-h' || arg === '--help') {
            printHelp();
            return;
        }
        if (arg === '--target') {
            targetLufs = parseNumericFlag('--target', args[i + 1]);
            i += 1;
        } else if (arg.startsWith('--target=')) {
            targetLufs = parseNumericFlag('--target', arg.slice('--target='.length));
        } else if (arg === '--tp') {
            ceilingDbtp = parseNumericFlag('--tp', args[i + 1]);
            i += 1;
        } else if (arg.startsWith('--tp=')) {
            ceilingDbtp = parseNumericFlag('--tp', arg.slice('--tp='.length));
        } else if (arg === '--float32') {
            format = 'float32';
        } else if (arg === '--pcm16') {
            format = 'pcm16';
        } else if (arg.startsWith('-')) {
            throw new Error(`Unknown normalize option: ${arg}`);
        } else {
            positional.push(arg);
        }
    }

    if (positional.length !== 2) {
        throw new Error('Expected <in.wav> and <out.wav>. Usage: audio-loudness-lufs normalize <in.wav> <out.wav> [--target -14] [--tp -1.0] [--float32]');
    }

    const [inPath, outPath] = positional;
    const inputBytes = fs.readFileSync(inPath);
    const decoded = decodeWav(inputBytes);
    const result = normalizeAndEncodeWav(decoded.channels, decoded.sampleRate, {
        targetLufs,
        ceilingDbtp,
        format,
        filename: path.basename(inPath),
        preventClipping: true,
    });

    const outDir = path.dirname(outPath);
    if (outDir && outDir !== '.') {
        fs.mkdirSync(outDir, { recursive: true });
    }
    fs.writeFileSync(outPath, result.wavBytes);

    const fmtDb = (val) => (Number.isFinite(val) ? val.toFixed(2) : '-Infinity');
    const gainText = `${result.appliedGainDb >= 0 ? '+' : ''}${result.appliedGainDb.toFixed(2)} dB`;
    const limitNote = result.headroomLimited ? ', headroom-limited' : '';
    console.log(
        `Normalized ${inPath} -> ${outPath} (${format}, ${decoded.sampleRate} Hz, ${decoded.channelCount}ch): `
        + `${fmtDb(result.sourceMeasurement.integratedLufs)} LUFS -> ${fmtDb(result.achievedLufs)} LUFS `
        + `(gain ${gainText}, True Peak ${fmtDb(result.achievedTruePeakDbtp)} dBTP${limitNote})`
    );
}

function main() {
    const argv = process.argv.slice(2);
    if (argv.length === 0) {
        printHelp();
        process.exitCode = 1;
        return;
    }

    const cmd = argv[0];
    if (cmd === '-h' || cmd === '--help' || cmd === 'help') {
        printHelp();
        return;
    }
    if (cmd === '-v' || cmd === '--version') {
        console.log(getVersion());
        return;
    }

    try {
        if (cmd === 'measure') {
            runMeasure(argv.slice(1));
        } else if (cmd === 'normalize') {
            runNormalize(argv.slice(1));
        } else {
            throw new Error(`Unknown command "${cmd}". Expected "measure" or "normalize".`);
        }
    } catch (err) {
        console.error(`Error: ${err && err.message ? err.message : String(err)}`);
        process.exitCode = 1;
    }
}

main();
