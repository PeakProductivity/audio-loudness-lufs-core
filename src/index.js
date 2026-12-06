/**
 * @apps66/audio-loudness-core
 * Zero-dependency pure ESM implementation of:
 * - ITU-R BS.1770-4 K-weighting filter (arbitrary sample rate via bilinear transform)
 * - Gated Integrated LUFS (-70 LKFS absolute, -10 LU relative, 400ms / 75% overlap)
 * - Short-Term (3s) & Momentary (400ms) LUFS + EBU Tech 3342 Loudness Range (LRA)
 * - 4x Oversampled True Peak (dBTP) via Kaiser-windowed sinc polyphase FIR
 * - 2026 Platform Compliance Matrix (Spotify, YouTube, Apple Music, Podcast, EBU R128, Game Audio ASWG)
 * - Linear Target-LUFS Normalizer with True-Peak Headroom Guard + PCM16/Float32 WAV codec
 * - Markdown, JSON, and formula-injection-safe CSV audit exporters
 */

export const ATTRIBUTION_URL = 'https://apps66.com/audio-loudness-meter';

const BS1770_STAGE1 = Object.freeze({
    f0: 1681.974450955533,
    gainDb: 3.999843853973347,
    q: 0.7071752369554196,
    vbExponent: 0.4996667741545416,
});

const BS1770_STAGE2 = Object.freeze({
    f0: 38.13547087602444,
    q: 0.5003270373238773,
});

const SURROUND_WEIGHT = Math.pow(10, 1.5 / 10); // +1.5 dB = ~1.4125375446227544

export const PLATFORM_TARGETS = Object.freeze([
    Object.freeze({
        id: 'spotify',
        name: 'Spotify',
        targetLufs: -14.0,
        maxTruePeakDbtp: -1.0,
        hotMasterTruePeakDbtp: -2.0,
        toleranceLu: 1.0,
        mode: 'normalize_up_down',
        standardRef: 'Spotify for Artists (-14 LUFS Normal)',
    }),
    Object.freeze({
        id: 'youtube',
        name: 'YouTube',
        targetLufs: -14.0,
        maxTruePeakDbtp: -1.0,
        toleranceLu: 1.0,
        mode: 'down_only',
        standardRef: 'YouTube Loudness Normalization (-14 LUFS down-only)',
    }),
    Object.freeze({
        id: 'apple_music',
        name: 'Apple Music',
        targetLufs: -16.0,
        maxTruePeakDbtp: -1.0,
        toleranceLu: 1.0,
        mode: 'normalize_up_down',
        standardRef: 'Apple Sound Check & Apple Digital Masters (-16 LUFS / -1.0 dBTP)',
    }),
    Object.freeze({
        id: 'podcast',
        name: 'Podcast (Apple / AES TD1008)',
        targetLufs: -16.0,
        maxTruePeakDbtp: -1.0,
        toleranceLu: 1.0,
        mode: 'target_compliance',
        standardRef: 'Apple Podcasts (-16 LUFS +/-1 LU) / AES TD1008 (-18 LUFS)',
    }),
    Object.freeze({
        id: 'ebu_r128',
        name: 'EBU R128 Broadcast',
        targetLufs: -23.0,
        maxTruePeakDbtp: -1.0,
        toleranceLu: 0.5,
        mode: 'target_compliance',
        standardRef: 'EBU R128 / Tech 3341 & 3342 (-23.0 LUFS +/-0.5 LU / -1.0 dBTP)',
    }),
    Object.freeze({
        id: 'game_audio',
        name: 'Game Audio Dialogue / SFX',
        targetLufs: -24.0,
        maxTruePeakDbtp: -1.0,
        toleranceLu: 2.0,
        mode: 'target_compliance',
        standardRef: 'Sony ASWG-R001 Home Console (-24 LKFS +/-2 LU / -1.0 dBTP)',
    }),
]);

/**
 * Resolve ITU-R BS.1770-4 channel power weights for standard channel counts.
 * 5.1 layout assumes ITU/SMPTE channel order [L, R, C, LFE, Ls, Rs].
 */
export function getDefaultChannelWeights(channelCount) {
    switch (channelCount) {
        case 1:
            return [1.0];
        case 2:
            return [1.0, 1.0];
        case 3:
            return [1.0, 1.0, 1.0];
        case 4:
            return [1.0, 1.0, SURROUND_WEIGHT, SURROUND_WEIGHT];
        case 5:
            return [1.0, 1.0, 1.0, SURROUND_WEIGHT, SURROUND_WEIGHT];
        case 6:
            return [1.0, 1.0, 1.0, 0.0, SURROUND_WEIGHT, SURROUND_WEIGHT];
        default:
            return Array.from({ length: channelCount }, () => 1.0);
    }
}

/**
 * Compute ITU-R BS.1770-4 Stage 1 (pre-filter high-shelf) and Stage 2 (RLB high-pass)
 * biquad coefficients for arbitrary sample rates via bilinear transform.
 * At 48000 Hz this matches ITU-R BS.1770-4 Annex 1 coefficients to ~1e-14.
 */
export function computeKWeightingCoefficients(sampleRate) {
    if (!Number.isFinite(sampleRate) || sampleRate < 4000) {
        throw new RangeError(`Invalid sampleRate: ${sampleRate}. Expected finite value >= 4000 Hz.`);
    }

    const k1 = Math.tan((Math.PI * BS1770_STAGE1.f0) / sampleRate);
    const vh = Math.pow(10, BS1770_STAGE1.gainDb / 20);
    const vb = Math.pow(vh, BS1770_STAGE1.vbExponent);
    const a0Stage1 = 1.0 + k1 / BS1770_STAGE1.q + k1 * k1;

    const stage1 = {
        b0: (vh + (vb * k1) / BS1770_STAGE1.q + k1 * k1) / a0Stage1,
        b1: (2.0 * (k1 * k1 - vh)) / a0Stage1,
        b2: (vh - (vb * k1) / BS1770_STAGE1.q + k1 * k1) / a0Stage1,
        a1: (2.0 * (k1 * k1 - 1.0)) / a0Stage1,
        a2: (1.0 - k1 / BS1770_STAGE1.q + k1 * k1) / a0Stage1,
    };

    const k2 = Math.tan((Math.PI * BS1770_STAGE2.f0) / sampleRate);
    const a0Stage2 = 1.0 + k2 / BS1770_STAGE2.q + k2 * k2;

    // ITU-R BS.1770-4 Annex 1 retains numerator [1, -2, 1] without dividing by a0Stage2.
    const stage2 = {
        b0: 1.0,
        b1: -2.0,
        b2: 1.0,
        a1: (2.0 * (k2 * k2 - 1.0)) / a0Stage2,
        a2: (1.0 - k2 / BS1770_STAGE2.q + k2 * k2) / a0Stage2,
    };

    return { sampleRate, stage1, stage2 };
}

/**
 * Apply a 2nd-order IIR biquad filter in Float64 Direct Form II Transposed.
 */
export function applyBiquadFilter(samples, coeff, outBuffer = null) {
    const len = samples.length;
    const out = outBuffer && outBuffer.length === len ? outBuffer : new Float64Array(len);
    const { b0, b1, b2, a1, a2 } = coeff;
    let z1 = 0.0;
    let z2 = 0.0;

    for (let i = 0; i < len; i += 1) {
        const x = samples[i];
        const y = b0 * x + z1;
        z1 = b1 * x - a1 * y + z2;
        z2 = b2 * x - a2 * y;
        out[i] = y;
    }

    return out;
}

/**
 * Filter a single channel through the two-stage ITU-R BS.1770-4 K-weighting chain.
 */
export function applyKWeighting(samples, sampleRate, precomputedCoeffs = null) {
    const coeffs = precomputedCoeffs || computeKWeightingCoefficients(sampleRate);
    const stage1Out = applyBiquadFilter(samples, coeffs.stage1);
    return applyBiquadFilter(stage1Out, coeffs.stage2, stage1Out);
}

function sinc(x) {
    if (Math.abs(x) < 1e-12) return 1.0;
    const px = Math.PI * x;
    return Math.sin(px) / px;
}

function besselI0(x) {
    let sum = 1.0;
    let term = 1.0;
    const halfX = x * 0.5;
    for (let k = 1; k < 28; k += 1) {
        const ratio = halfX / k;
        term *= ratio * ratio;
        sum += term;
        if (term < sum * 1e-15) break;
    }
    return sum;
}

function kaiserWindow(x, halfWidth, beta) {
    if (Math.abs(x) >= halfWidth) return 0.0;
    const ratio = x / halfWidth;
    const arg = beta * Math.sqrt(Math.max(0.0, 1.0 - ratio * ratio));
    return besselI0(arg) / besselI0(beta);
}

/**
 * Build a 4-phase Kaiser-windowed sinc polyphase FIR interpolator (4x oversampling).
 * Phase 0 preserves exact sample values; phases 1..3 compute +0.25, +0.50, +0.75 fractional offsets.
 */
export function createTruePeakPolyphaseFilter(tapsPerPhase = 12, beta = 6.0) {
    const oversample = 4;
    const center = Math.floor((tapsPerPhase - 1) / 2);
    const halfWidth = tapsPerPhase / 2;
    const phases = [];

    for (let p = 0; p < oversample; p += 1) {
        const h = new Float64Array(tapsPerPhase);
        if (p === 0) {
            h[center] = 1.0;
            phases.push(h);
            continue;
        }
        const frac = p / oversample;
        let sum = 0.0;
        for (let k = 0; k < tapsPerPhase; k += 1) {
            const x = (k - center) - frac;
            const w = sinc(x) * kaiserWindow(x, halfWidth, beta);
            h[k] = w;
            sum += w;
        }
        for (let k = 0; k < tapsPerPhase; k += 1) {
            h[k] /= sum;
        }
        phases.push(h);
    }

    return { oversample, tapsPerPhase, center, phases };
}

const DEFAULT_POLYPHASE = createTruePeakPolyphaseFilter(12, 6.0);

/**
 * Measure exact sample peak and 4x oversampled True Peak (linear amplitude) for one channel.
 */
export function measureChannelPeaks(samples, polyphase = DEFAULT_POLYPHASE) {
    const len = samples.length;
    if (len === 0) {
        return { samplePeakAbs: 0.0, truePeakAbs: 0.0 };
    }

    const { tapsPerPhase, center, phases } = polyphase;
    const p1 = phases[1];
    const p2 = phases[2];
    const p3 = phases[3];

    let samplePeakAbs = 0.0;
    let truePeakAbs = 0.0;

    for (let n = 0; n < len; n += 1) {
        const sAbs = Math.abs(samples[n]);
        if (!(sAbs <= samplePeakAbs)) {
            if (!Number.isFinite(sAbs)) {
                throw new RangeError('Audio input contains non-finite (NaN/Infinity) samples.');
            }
            samplePeakAbs = sAbs;
        }
        if (sAbs > truePeakAbs) truePeakAbs = sAbs;

        let acc1 = 0.0;
        let acc2 = 0.0;
        let acc3 = 0.0;

        if (n >= center && n + (tapsPerPhase - 1 - center) < len) {
            const base = n - center;
            for (let k = 0; k < tapsPerPhase; k += 1) {
                const v = samples[base + k];
                acc1 += v * p1[k];
                acc2 += v * p2[k];
                acc3 += v * p3[k];
            }
        } else {
            const base = n - center;
            for (let k = 0; k < tapsPerPhase; k += 1) {
                const idx = base + k;
                const v = idx >= 0 && idx < len ? samples[idx] : 0.0;
                acc1 += v * p1[k];
                acc2 += v * p2[k];
                acc3 += v * p3[k];
            }
        }

        const a1 = Math.abs(acc1);
        const a2 = Math.abs(acc2);
        const a3 = Math.abs(acc3);
        if (a1 > truePeakAbs) truePeakAbs = a1;
        if (a2 > truePeakAbs) truePeakAbs = a2;
        if (a3 > truePeakAbs) truePeakAbs = a3;
    }

    return { samplePeakAbs, truePeakAbs };
}

export function linearToDbfs(amp) {
    if (!Number.isFinite(amp) || amp <= 0) return -Infinity;
    return 20.0 * Math.log10(amp);
}

export function powerToLufs(power) {
    if (!Number.isFinite(power) || power <= 0) return -Infinity;
    return -0.691 + 10.0 * Math.log10(power);
}

function percentileSorted(sortedValues, p) {
    const n = sortedValues.length;
    if (n === 0) return 0.0;
    if (n === 1) return sortedValues[0];
    const pos = p * (n - 1);
    const lo = Math.floor(pos);
    const hi = Math.ceil(pos);
    if (lo === hi) return sortedValues[lo];
    const frac = pos - lo;
    return sortedValues[lo] * (1.0 - frac) + sortedValues[hi] * frac;
}

function computeIntegratedFromBlocks(blockPowers) {
    const absPassed = [];
    for (let i = 0; i < blockPowers.length; i += 1) {
        const z = blockPowers[i];
        const lufs = powerToLufs(z);
        if (lufs > -70.0) {
            absPassed.push({ z, lufs });
        }
    }

    if (absPassed.length === 0) return -Infinity;

    let absSum = 0.0;
    for (let i = 0; i < absPassed.length; i += 1) {
        absSum += absPassed[i].z;
    }
    const relThreshold = powerToLufs(absSum / absPassed.length) - 10.0;

    let relSum = 0.0;
    let relCount = 0;
    for (let i = 0; i < absPassed.length; i += 1) {
        if (absPassed[i].lufs > relThreshold) {
            relSum += absPassed[i].z;
            relCount += 1;
        }
    }

    if (relCount === 0) return -Infinity;
    return powerToLufs(relSum / relCount);
}

function computeLraFromShortTermBlocks(shortTermPowers) {
    const absPassed = [];
    for (let i = 0; i < shortTermPowers.length; i += 1) {
        const z = shortTermPowers[i];
        const lufs = powerToLufs(z);
        if (lufs >= -70.0) {
            absPassed.push({ z, lufs });
        }
    }

    if (absPassed.length < 2) return 0.0;

    let absSum = 0.0;
    for (let i = 0; i < absPassed.length; i += 1) {
        absSum += absPassed[i].z;
    }
    const relThreshold = powerToLufs(absSum / absPassed.length) - 20.0;

    const relValues = [];
    for (let i = 0; i < absPassed.length; i += 1) {
        if (absPassed[i].lufs >= relThreshold) {
            relValues.push(absPassed[i].lufs);
        }
    }

    if (relValues.length < 2) return 0.0;
    relValues.sort((a, b) => a - b);

    const p10 = percentileSorted(relValues, 0.10);
    const p95 = percentileSorted(relValues, 0.95);
    return Math.max(0.0, p95 - p10);
}

function normalizeChannelInputs(channelsOrInput, options = {}) {
    let channels;
    let opts;
    if (Array.isArray(channelsOrInput)) {
        channels = channelsOrInput;
        opts = options || {};
    } else if (channelsOrInput && Array.isArray(channelsOrInput.channels)) {
        channels = channelsOrInput.channels;
        opts = { ...channelsOrInput, ...options };
    } else {
        throw new TypeError('Expected channels array or { channels, sampleRate } object.');
    }

    if (channels.length === 0) {
        throw new RangeError('At least 1 audio channel is required.');
    }

    const numSamples = channels[0].length;
    for (let c = 1; c < channels.length; c += 1) {
        if (channels[c].length !== numSamples) {
            throw new RangeError('All audio channels must have equal sample length.');
        }
    }

    return { channels, numSamples, opts };
}

/**
 * Evaluate compliance and normalization gain deltas across all 6 target platforms.
 */
export function evaluatePlatformCompliance({ integratedLufs, truePeakDbtp, samplePeakDbfs }, targets = PLATFORM_TARGETS) {
    const isSilent = !Number.isFinite(integratedLufs);

    return targets.map((platform) => {
        if (isSilent) {
            return {
                platformId: platform.id,
                name: platform.name,
                targetLufs: platform.targetLufs,
                maxTruePeakDbtp: platform.maxTruePeakDbtp,
                toleranceLu: platform.toleranceLu,
                mode: platform.mode,
                deltaToTargetDb: Infinity,
                estimatedNormalizationGainDb: 0.0,
                projectedTruePeakAfterGainDbtp: -Infinity,
                truePeakViolation: false,
                clippingRiskAfterBoost: false,
                status: 'WARN',
                verdict: 'Silent input (below -70 LKFS gate)',
                standardRef: platform.standardRef,
            };
        }

        const deltaToTargetDb = platform.targetLufs - integratedLufs;
        const estimatedGainDb = platform.mode === 'down_only'
            ? Math.min(0.0, deltaToTargetDb)
            : deltaToTargetDb;

        const effectiveTp = Number.isFinite(truePeakDbtp) ? truePeakDbtp : samplePeakDbfs;
        const projectedTp = Number.isFinite(effectiveTp) ? effectiveTp + estimatedGainDb : -Infinity;
        const truePeakViolation = Number.isFinite(effectiveTp) && effectiveTp > platform.maxTruePeakDbtp;
        const clippingRiskAfterBoost = Number.isFinite(projectedTp) && projectedTp > platform.maxTruePeakDbtp;

        const hotSpotifyAdvice = Boolean(
            platform.id === 'spotify'
            && integratedLufs > platform.targetLufs
            && Number.isFinite(effectiveTp)
            && effectiveTp > (platform.hotMasterTruePeakDbtp ?? -2.0)
        );

        let status = 'PASS';
        let verdict = 'Compliant within target window';

        if (truePeakViolation) {
            status = 'FAIL';
            verdict = `True Peak ${effectiveTp.toFixed(2)} dBTP exceeds ${platform.maxTruePeakDbtp.toFixed(1)} dBTP ceiling`;
        } else if (platform.mode === 'target_compliance') {
            if (Math.abs(deltaToTargetDb) > platform.toleranceLu) {
                status = 'FAIL';
                const dir = deltaToTargetDb > 0 ? 'below' : 'above';
                verdict = `${Math.abs(deltaToTargetDb).toFixed(1)} LU ${dir} ${platform.targetLufs.toFixed(1)} LUFS target`;
            } else {
                verdict = `Within +/-${platform.toleranceLu.toFixed(1)} LU of ${platform.targetLufs.toFixed(1)} LUFS`;
            }
        } else if (platform.mode === 'down_only') {
            if (deltaToTargetDb < -0.1) {
                status = 'WARN';
                verdict = `Turned down by ${Math.abs(deltaToTargetDb).toFixed(1)} dB on playback`;
            } else if (deltaToTargetDb > platform.toleranceLu) {
                status = 'WARN';
                verdict = `${deltaToTargetDb.toFixed(1)} dB quieter than -14 LUFS (down-only platform will not boost)`;
            } else {
                verdict = 'Optimal headroom with near-zero downward attenuation';
            }
        } else {
            // normalize_up_down (Spotify, Apple Music)
            if (clippingRiskAfterBoost) {
                status = 'WARN';
                verdict = `Boosting ${estimatedGainDb >= 0 ? '+' : ''}${estimatedGainDb.toFixed(1)} dB risks True Peak ${projectedTp.toFixed(1)} dBTP`;
            } else if (hotSpotifyAdvice) {
                status = 'WARN';
                verdict = `Turned down by ${Math.abs(deltaToTargetDb).toFixed(1)} dB; Spotify recommends <= -2.0 dBTP for hot masters`;
            } else if (deltaToTargetDb < -platform.toleranceLu) {
                status = 'WARN';
                verdict = `Normalized down by ${Math.abs(deltaToTargetDb).toFixed(1)} dB`;
            } else if (deltaToTargetDb > platform.toleranceLu) {
                status = 'WARN';
                verdict = `Normalized up by +${deltaToTargetDb.toFixed(1)} dB`;
            } else {
                verdict = `Matches ${platform.targetLufs.toFixed(1)} LUFS target (+/-${platform.toleranceLu.toFixed(1)} LU)`;
            }
        }

        return {
            platformId: platform.id,
            name: platform.name,
            targetLufs: platform.targetLufs,
            maxTruePeakDbtp: platform.maxTruePeakDbtp,
            toleranceLu: platform.toleranceLu,
            mode: platform.mode,
            deltaToTargetDb,
            estimatedNormalizationGainDb: estimatedGainDb,
            projectedTruePeakAfterGainDbtp: projectedTp,
            truePeakViolation,
            clippingRiskAfterBoost,
            status,
            verdict,
            standardRef: platform.standardRef,
        };
    });
}

/**
 * Measure full ITU-R BS.1770-4 + EBU Tech 3342 + 4x True Peak loudness metrics.
 */
export function measureLoudness(channelsOrInput, options = {}) {
    const { channels, numSamples, opts } = normalizeChannelInputs(channelsOrInput, options);
    const sampleRate = opts.sampleRate ?? 48000;
    const filename = opts.filename ?? 'audio.wav';
    const includeTimeline = opts.includeTimeline !== false;

    const coeffs = computeKWeightingCoefficients(sampleRate);
    const channelCount = channels.length;
    const weights = Array.isArray(opts.channelWeights) && opts.channelWeights.length === channelCount
        ? opts.channelWeights
        : getDefaultChannelWeights(channelCount);

    const durationSec = numSamples / sampleRate;

    if (numSamples === 0) {
        const emptyMetrics = {
            filename,
            sampleRate,
            channelCount,
            numSamples: 0,
            durationSec: 0,
            integratedLufs: -Infinity,
            shortTermMaxLufs: -Infinity,
            momentaryMaxLufs: -Infinity,
            lra: 0.0,
            samplePeakDbfs: -Infinity,
            samplePeakLinear: 0.0,
            truePeakDbtp: -Infinity,
            truePeakLinear: 0.0,
            channelTruePeaksDbtp: channels.map(() => -Infinity),
            plr: 0.0,
            shortAudioFallback: false,
            timeline: [],
        };
        return {
            ...emptyMetrics,
            platforms: evaluatePlatformCompliance(emptyMetrics),
            attribution: ATTRIBUTION_URL,
        };
    }

    let maxSamplePeakAbs = 0.0;
    let maxTruePeakAbs = 0.0;
    const channelTruePeaksDbtp = new Array(channelCount);

    const hopSamples = Math.max(1, Math.round(0.1 * sampleRate)); // 100ms hop
    const momentaryHops = 4; // 400ms (75% overlap)
    const shortTermHops = 30; // 3.0s (10 Hz update rate)
    const fullHops = Math.floor(numSamples / hopSamples);
    const useBlocks = fullHops >= momentaryHops;
    const hopWeightedEnergy = useBlocks ? new Float64Array(fullHops) : null;
    let shortTotalEnergy = 0.0;

    const { b0: s1b0, b1: s1b1, b2: s1b2, a1: s1a1, a2: s1a2 } = coeffs.stage1;
    const { b0: s2b0, b1: s2b1, b2: s2b2, a1: s2a1, a2: s2a2 } = coeffs.stage2;

    for (let c = 0; c < channelCount; c += 1) {
        const ch = channels[c];
        const peaks = measureChannelPeaks(ch, DEFAULT_POLYPHASE);
        channelTruePeaksDbtp[c] = linearToDbfs(peaks.truePeakAbs);
        if (peaks.samplePeakAbs > maxSamplePeakAbs) maxSamplePeakAbs = peaks.samplePeakAbs;
        if (peaks.truePeakAbs > maxTruePeakAbs) maxTruePeakAbs = peaks.truePeakAbs;

        const w = weights[c];
        if (w === 0.0) continue;

        let s1z1 = 0.0;
        let s1z2 = 0.0;
        let s2z1 = 0.0;
        let s2z2 = 0.0;

        if (useBlocks) {
            for (let h = 0; h < fullHops; h += 1) {
                const start = h * hopSamples;
                const end = start + hopSamples;
                let chEnergy = 0.0;
                for (let i = start; i < end; i += 1) {
                    const x = ch[i];
                    const y1 = s1b0 * x + s1z1;
                    s1z1 = s1b1 * x - s1a1 * y1 + s1z2;
                    s1z2 = s1b2 * x - s1a2 * y1;

                    const y2 = s2b0 * y1 + s2z1;
                    s2z1 = s2b1 * y1 - s2a1 * y2 + s2z2;
                    s2z2 = s2b2 * y1 - s2a2 * y2;

                    chEnergy += y2 * y2;
                }
                hopWeightedEnergy[h] += w * chEnergy;
            }
        } else {
            let chEnergy = 0.0;
            for (let i = 0; i < numSamples; i += 1) {
                const x = ch[i];
                const y1 = s1b0 * x + s1z1;
                s1z1 = s1b1 * x - s1a1 * y1 + s1z2;
                s1z2 = s1b2 * x - s1a2 * y1;

                const y2 = s2b0 * y1 + s2z1;
                s2z1 = s2b1 * y1 - s2a1 * y2 + s2z2;
                s2z2 = s2b2 * y1 - s2a2 * y2;

                chEnergy += y2 * y2;
            }
            shortTotalEnergy += w * chEnergy;
        }
    }

    let integratedLufs = -Infinity;
    let momentaryMaxLufs = -Infinity;
    let shortTermMaxLufs = -Infinity;
    let lra = 0.0;
    let shortAudioFallback = false;
    const timeline = [];

    if (useBlocks) {
        const momentaryWinSamples = momentaryHops * hopSamples;
        const mBlockCount = fullHops - momentaryHops + 1;
        const momentaryPowers = new Float64Array(mBlockCount);

        let rolling4 = 0.0;
        for (let h = 0; h < momentaryHops; h += 1) rolling4 += hopWeightedEnergy[h];
        for (let b = 0; b < mBlockCount; b += 1) {
            if (b > 0) {
                rolling4 += hopWeightedEnergy[b + momentaryHops - 1] - hopWeightedEnergy[b - 1];
            }
            const power = Math.max(0.0, rolling4 / momentaryWinSamples);
            momentaryPowers[b] = power;
            const mLufs = powerToLufs(power);
            if (mLufs > momentaryMaxLufs) momentaryMaxLufs = mLufs;
        }

        integratedLufs = computeIntegratedFromBlocks(momentaryPowers);

        if (fullHops >= shortTermHops) {
            const shortTermWinSamples = shortTermHops * hopSamples;
            const sBlockCount = fullHops - shortTermHops + 1;
            const shortTermPowers = new Float64Array(sBlockCount);

            let rolling30 = 0.0;
            for (let h = 0; h < shortTermHops; h += 1) rolling30 += hopWeightedEnergy[h];
            for (let b = 0; b < sBlockCount; b += 1) {
                if (b > 0) {
                    rolling30 += hopWeightedEnergy[b + shortTermHops - 1] - hopWeightedEnergy[b - 1];
                }
                const power = Math.max(0.0, rolling30 / shortTermWinSamples);
                shortTermPowers[b] = power;
                const sLufs = powerToLufs(power);
                if (sLufs > shortTermMaxLufs) shortTermMaxLufs = sLufs;
            }

            lra = computeLraFromShortTermBlocks(shortTermPowers);

            if (includeTimeline) {
                for (let b = 0; b < mBlockCount; b += 1) {
                    const sIdx = b - (shortTermHops - momentaryHops);
                    timeline.push({
                        timeSec: Number((((b + momentaryHops) * hopSamples) / sampleRate).toFixed(2)),
                        momentaryLufs: powerToLufs(momentaryPowers[b]),
                        shortTermLufs: sIdx >= 0 ? powerToLufs(shortTermPowers[sIdx]) : -Infinity,
                    });
                }
            }
        } else {
            // Clip between 0.4s and 3.0s: short-term max falls back to integrated block max
            shortAudioFallback = true;
            shortTermMaxLufs = momentaryMaxLufs;
            lra = 0.0;
            if (includeTimeline) {
                for (let b = 0; b < mBlockCount; b += 1) {
                    timeline.push({
                        timeSec: Number((((b + momentaryHops) * hopSamples) / sampleRate).toFixed(2)),
                        momentaryLufs: powerToLufs(momentaryPowers[b]),
                        shortTermLufs: -Infinity,
                    });
                }
            }
        }
    } else {
        // Ultra-short game SFX (< 400ms): evaluate full sample range against -70 LKFS gate
        shortAudioFallback = true;
        const meanPower = shortTotalEnergy / numSamples;
        const lufs = powerToLufs(meanPower);
        if (lufs > -70.0) {
            integratedLufs = lufs;
            momentaryMaxLufs = lufs;
            shortTermMaxLufs = lufs;
        }
        if (includeTimeline) {
            timeline.push({
                timeSec: Number(durationSec.toFixed(3)),
                momentaryLufs: integratedLufs,
                shortTermLufs: -Infinity,
            });
        }
    }

    const samplePeakDbfs = linearToDbfs(maxSamplePeakAbs);
    const truePeakDbtp = linearToDbfs(maxTruePeakAbs);
    const plr = Number.isFinite(integratedLufs) && Number.isFinite(truePeakDbtp)
        ? truePeakDbtp - integratedLufs
        : 0.0;

    const result = {
        filename,
        sampleRate,
        channelCount,
        numSamples,
        durationSec,
        integratedLufs,
        shortTermMaxLufs,
        momentaryMaxLufs,
        lra,
        samplePeakDbfs,
        samplePeakLinear: maxSamplePeakAbs,
        truePeakDbtp,
        truePeakLinear: maxTruePeakAbs,
        channelTruePeaksDbtp,
        plr,
        shortAudioFallback,
        timeline,
        attribution: ATTRIBUTION_URL,
    };

    result.platforms = evaluatePlatformCompliance(result);
    return result;
}

/**
 * Normalize multi-channel PCM audio linearly to a target LUFS with True-Peak headroom protection.
 */
export function normalizeChannelsToTarget(channels, sampleRate, options = {}) {
    const targetLufs = options.targetLufs ?? -14.0;
    const ceilingDbtp = options.ceilingDbtp ?? -1.0;
    const preventClipping = options.preventClipping !== false;
    const measurement = options.measurement || measureLoudness(channels, {
        sampleRate,
        filename: options.filename || 'audio.wav',
        includeTimeline: false,
    });

    const isSilent = !Number.isFinite(measurement.integratedLufs);
    if (isSilent) {
        return {
            channels: channels.map((ch) => new Float32Array(ch)),
            sampleRate,
            requestedGainDb: 0.0,
            appliedGainDb: 0.0,
            gainLinear: 1.0,
            headroomLimited: false,
            achievedLufs: -Infinity,
            achievedTruePeakDbtp: -Infinity,
            sourceMeasurement: measurement,
        };
    }

    const requestedGainDb = targetLufs - measurement.integratedLufs;
    const currentTp = Number.isFinite(measurement.truePeakDbtp)
        ? measurement.truePeakDbtp
        : measurement.samplePeakDbfs;
    const maxSafeGainDb = Number.isFinite(currentTp)
        ? ceilingDbtp - currentTp
        : requestedGainDb;

    let appliedGainDb = requestedGainDb;
    let headroomLimited = false;
    if (preventClipping && requestedGainDb > maxSafeGainDb) {
        appliedGainDb = maxSafeGainDb;
        headroomLimited = true;
    }

    const gainLinear = Math.pow(10, appliedGainDb / 20);
    const normalizedChannels = channels.map((ch) => {
        const out = new Float32Array(ch.length);
        for (let i = 0; i < ch.length; i += 1) {
            let v = ch[i] * gainLinear;
            if (v > 1.0) v = 1.0;
            else if (v < -1.0) v = -1.0;
            out[i] = v;
        }
        return out;
    });

    return {
        channels: normalizedChannels,
        sampleRate,
        requestedGainDb,
        appliedGainDb,
        gainLinear,
        headroomLimited,
        achievedLufs: measurement.integratedLufs + appliedGainDb,
        achievedTruePeakDbtp: Number.isFinite(currentTp) ? currentTp + appliedGainDb : -Infinity,
        sourceMeasurement: measurement,
    };
}

/**
 * Encode channels to standard RIFF/WAVE bytes (`pcm16` or `float32`).
 */
export function encodeWav(channels, sampleRate, options = {}) {
    if (!Array.isArray(channels) || channels.length === 0) {
        throw new RangeError('encodeWav requires at least 1 audio channel.');
    }
    const format = options.format === 'float32' ? 'float32' : 'pcm16';
    const channelCount = channels.length;
    const numSamples = channels[0].length;
    const bytesPerSample = format === 'float32' ? 4 : 2;
    const audioFormatCode = format === 'float32' ? 3 : 1; // 1 = PCM, 3 = IEEE_FLOAT
    const blockAlign = channelCount * bytesPerSample;
    const dataByteLength = numSamples * blockAlign;
    const buffer = new ArrayBuffer(44 + dataByteLength);
    const view = new DataView(buffer);

    // RIFF header
    view.setUint32(0, 0x52494646, false); // "RIFF"
    view.setUint32(4, 36 + dataByteLength, true);
    view.setUint32(8, 0x57415645, false); // "WAVE"
    // fmt chunk
    view.setUint32(12, 0x666d7420, false); // "fmt "
    view.setUint32(16, 16, true);
    view.setUint16(20, audioFormatCode, true);
    view.setUint16(22, channelCount, true);
    view.setUint32(24, sampleRate, true);
    view.setUint32(28, sampleRate * blockAlign, true);
    view.setUint16(32, blockAlign, true);
    view.setUint16(34, bytesPerSample * 8, true);
    // data chunk
    view.setUint32(36, 0x64617461, false); // "data"
    view.setUint32(40, dataByteLength, true);

    const outBytes = new Uint8Array(buffer);
    let offset = 44;
    if (format === 'float32') {
        for (let i = 0; i < numSamples; i += 1) {
            for (let c = 0; c < channelCount; c += 1) {
                view.setFloat32(offset, channels[c][i], true);
                offset += 4;
            }
        }
    } else {
        for (let i = 0; i < numSamples; i += 1) {
            for (let c = 0; c < channelCount; c += 1) {
                const raw = channels[c][i];
                const s = raw > 1.0 ? 1.0 : (raw < -1.0 ? -1.0 : raw);
                let int16 = s < 0 ? Math.round(s * 32768) : Math.round(s * 32767);
                if (int16 > 32767) int16 = 32767;
                else if (int16 < -32768) int16 = -32768;
                outBytes[offset] = int16 & 0xff;
                outBytes[offset + 1] = (int16 >> 8) & 0xff;
                offset += 2;
            }
        }
    }

    return outBytes;
}

/**
 * Decode standard RIFF/WAVE PCM (8/16/24/32-bit) or IEEE Float 32-bit into Float32 channels.
 */
export function decodeWav(bytes) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    if (bytes.byteLength < 44) {
        throw new Error('WAV buffer too short.');
    }
    const riff = view.getUint32(0, false);
    const wave = view.getUint32(8, false);
    if (riff !== 0x52494646 || wave !== 0x57415645) {
        throw new Error('Invalid RIFF/WAVE header.');
    }

    let offset = 12;
    let audioFormat = 0;
    let channelCount = 0;
    let sampleRate = 0;
    let bitsPerSample = 0;
    let dataOffset = -1;
    let dataSize = 0;

    while (offset + 8 <= bytes.byteLength) {
        const chunkId = view.getUint32(offset, false);
        const chunkSize = view.getUint32(offset + 4, true);
        const bodyOffset = offset + 8;

        if (chunkId === 0x666d7420) { // "fmt "
            if (chunkSize < 16 || bodyOffset + chunkSize > bytes.byteLength) {
                throw new Error('Invalid or truncated fmt chunk in WAV.');
            }
            audioFormat = view.getUint16(bodyOffset, true);
            channelCount = view.getUint16(bodyOffset + 2, true);
            sampleRate = view.getUint32(bodyOffset + 4, true);
            bitsPerSample = view.getUint16(bodyOffset + 14, true);
            if (audioFormat === 0xfffe) {
                if (chunkSize < 40) {
                    throw new Error('Truncated WAVE_FORMAT_EXTENSIBLE fmt chunk.');
                }
                const subFormatData1 = view.getUint32(bodyOffset + 24, true);
                const guidTailMatch = (
                    view.getUint16(bodyOffset + 28, true) === 0x0000
                    && view.getUint16(bodyOffset + 30, true) === 0x0010
                    && bytes[bodyOffset + 32] === 0x80 && bytes[bodyOffset + 33] === 0x00
                    && bytes[bodyOffset + 34] === 0x00 && bytes[bodyOffset + 35] === 0xaa
                    && bytes[bodyOffset + 36] === 0x00 && bytes[bodyOffset + 37] === 0x38
                    && bytes[bodyOffset + 38] === 0x9b && bytes[bodyOffset + 39] === 0x71
                );
                if (!guidTailMatch || (subFormatData1 !== 1 && subFormatData1 !== 3)) {
                    throw new Error(`Unsupported WAVE_FORMAT_EXTENSIBLE SubFormat=0x${subFormatData1.toString(16)}`);
                }
                audioFormat = subFormatData1;
            }
        } else if (chunkId === 0x64617461) { // "data"
            dataOffset = bodyOffset;
            dataSize = Math.min(chunkSize, bytes.byteLength - bodyOffset);
            break;
        }

        offset = bodyOffset + chunkSize + (chunkSize % 2);
    }

    if (dataOffset < 0 || channelCount < 1 || sampleRate <= 0) {
        throw new Error('Missing fmt or data chunk in WAV.');
    }
    if (bitsPerSample <= 0 || bitsPerSample % 8 !== 0) {
        throw new Error(`Invalid bitsPerSample=${bitsPerSample} in WAV.`);
    }

    const bytesPerSample = bitsPerSample / 8;
    const frameCount = Math.floor(dataSize / (channelCount * bytesPerSample));
    const channels = Array.from({ length: channelCount }, () => new Float32Array(frameCount));

    let pos = dataOffset;
    for (let i = 0; i < frameCount; i += 1) {
        for (let c = 0; c < channelCount; c += 1) {
            if (audioFormat === 3 && bitsPerSample === 32) {
                const sample = view.getFloat32(pos, true);
                if (!Number.isFinite(sample)) {
                    throw new RangeError('WAV contains non-finite (NaN/Infinity) float32 samples.');
                }
                channels[c][i] = sample;
            } else if (audioFormat === 1 && bitsPerSample === 16) {
                channels[c][i] = view.getInt16(pos, true) / 32768;
            } else if (audioFormat === 1 && bitsPerSample === 24) {
                const b0 = bytes[pos];
                const b1 = bytes[pos + 1];
                const b2 = bytes[pos + 2];
                let val = b0 | (b1 << 8) | (b2 << 16);
                if (val & 0x800000) val |= ~0xffffff;
                channels[c][i] = val / 8388608;
            } else if (audioFormat === 1 && bitsPerSample === 32) {
                channels[c][i] = view.getInt32(pos, true) / 2147483648;
            } else if (audioFormat === 1 && bitsPerSample === 8) {
                channels[c][i] = (bytes[pos] - 128) / 128;
            } else {
                throw new Error(`Unsupported WAV format=${audioFormat} bitsPerSample=${bitsPerSample}`);
            }
            pos += bytesPerSample;
        }
    }

    return { channels, sampleRate, channelCount, bitsPerSample, audioFormat };
}

/**
 * Convenience pipeline: measure -> normalize linearly -> encode normalized WAV.
 */
export function normalizeAndEncodeWav(channels, sampleRate, options = {}) {
    const normalized = normalizeChannelsToTarget(channels, sampleRate, options);
    const wavBytes = encodeWav(normalized.channels, sampleRate, { format: options.format || 'pcm16' });
    return { ...normalized, wavBytes };
}

function fmtMetric(val, unit = '') {
    if (!Number.isFinite(val)) return '-Infinity';
    return `${val.toFixed(2)}${unit ? ` ${unit}` : ''}`;
}

function escapeMarkdownCell(value) {
    return String(value ?? '')
        .replace(/[\r\n]+/g, ' ')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/([\\|`[\]!])/g, '\\$1');
}

function normalizeAuditList(results) {
    return Array.isArray(results) ? results : [results];
}

/**
 * Export single or batch loudness audit results as Markdown with Apps66 citation.
 */
export function auditToMarkdown(results) {
    const list = normalizeAuditList(results).filter(Boolean);
    const lines = [
        '# Audio Loudness & True-Peak Audit',
        '',
        `Measured locally in-browser via ITU-R BS.1770-4 & EBU Tech 3342 ([Apps66 Audio Loudness Meter](${ATTRIBUTION_URL})).`,
        '',
        '| File | Sample Rate | Ch | Integrated | Short-Term Max | Momentary Max | LRA | True Peak | Spotify (-14) | YouTube (-14) | Game ASWG (-24) |',
        '| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: |',
    ];

    for (const item of list) {
        const byId = new Map((item.platforms || []).map((p) => [p.platformId, p]));
        const sp = byId.get('spotify');
        const yt = byId.get('youtube');
        const ga = byId.get('game_audio');
        const safeName = escapeMarkdownCell(item.filename || 'audio');
        const spCell = sp
            ? escapeMarkdownCell(`${sp.status} (${sp.estimatedNormalizationGainDb >= 0 ? '+' : ''}${sp.estimatedNormalizationGainDb.toFixed(1)} dB)`)
            : '-';
        const ytCell = yt
            ? escapeMarkdownCell(`${yt.status} (${yt.estimatedNormalizationGainDb >= 0 ? '+' : ''}${yt.estimatedNormalizationGainDb.toFixed(1)} dB)`)
            : '-';
        const gaCell = ga ? escapeMarkdownCell(ga.status) : '-';

        lines.push(
            `| ${safeName} | ${item.sampleRate} Hz | ${item.channelCount} | ${fmtMetric(item.integratedLufs, 'LUFS')} | ${fmtMetric(item.shortTermMaxLufs, 'LUFS')} | ${fmtMetric(item.momentaryMaxLufs, 'LUFS')} | ${fmtMetric(item.lra, 'LU')} | ${fmtMetric(item.truePeakDbtp, 'dBTP')} | ${spCell} | ${ytCell} | ${gaCell} |`
        );
    }

    lines.push('');
    lines.push(`Source: ${ATTRIBUTION_URL}`);
    return lines.join('\n');
}

/**
 * Export single or batch loudness audit results as structured JSON.
 */
export function auditToJson(results, pretty = true) {
    const list = normalizeAuditList(results).filter(Boolean);
    const sanitized = list.map(({ timeline, ...rest }) => rest);
    const payload = {
        source: ATTRIBUTION_URL,
        standard: 'ITU-R BS.1770-4 / EBU Tech 3342',
        summary: {
            totalTracks: sanitized.length,
            truePeakAboveMinus1Dbtp: sanitized.filter((t) => Number.isFinite(t.truePeakDbtp) && t.truePeakDbtp > -1.0).length,
        },
        tracks: sanitized,
    };
    return JSON.stringify(payload, null, pretty ? 2 : 0);
}

/**
 * Neutralize spreadsheet formula-injection triggers (=, +, -, @, tab, CR) and quote RFC 4180 CSV cells.
 */
export function sanitizeCsvCell(value) {
    if (value === null || value === undefined) return '';
    if (typeof value === 'number') {
        return Number.isFinite(value) ? String(Number(value.toFixed(4))) : '';
    }
    if (typeof value === 'boolean') {
        return value ? 'true' : 'false';
    }
    let str = String(value);
    if (/^[=+\-@\t\r]/.test(str) || /^[\s\u00a0]+[=+\-@]/.test(str)) {
        str = `'${str}`;
    }
    if (/[",\r\n]/.test(str)) {
        return `"${str.replace(/"/g, '""')}"`;
    }
    return str;
}

/**
 * Export single or batch mastering audit as formula-safe RFC 4180 CSV.
 */
export function auditToCsv(results) {
    const list = normalizeAuditList(results).filter(Boolean);
    const headers = [
        'filename',
        'sample_rate_hz',
        'channels',
        'duration_sec',
        'integrated_lufs',
        'short_term_max_lufs',
        'momentary_max_lufs',
        'lra_lu',
        'true_peak_dbtp',
        'sample_peak_dbfs',
        'plr_lu',
        'spotify_status',
        'spotify_gain_db',
        'youtube_status',
        'youtube_gain_db',
        'apple_music_status',
        'podcast_status',
        'ebu_r128_status',
        'game_audio_aswg_status',
        'attribution',
    ];
    const rows = [headers.join(',')];

    for (const item of list) {
        const byId = new Map((item.platforms || []).map((p) => [p.platformId, p]));
        const sp = byId.get('spotify');
        const yt = byId.get('youtube');
        const am = byId.get('apple_music');
        const pod = byId.get('podcast');
        const r128 = byId.get('ebu_r128');
        const ga = byId.get('game_audio');

        const row = [
            item.filename || 'audio',
            item.sampleRate ?? '',
            item.channelCount ?? '',
            Number.isFinite(item.durationSec) ? Number(item.durationSec.toFixed(3)) : '',
            Number.isFinite(item.integratedLufs) ? Number(item.integratedLufs.toFixed(2)) : 'N/A',
            Number.isFinite(item.shortTermMaxLufs) ? Number(item.shortTermMaxLufs.toFixed(2)) : 'N/A',
            Number.isFinite(item.momentaryMaxLufs) ? Number(item.momentaryMaxLufs.toFixed(2)) : 'N/A',
            Number.isFinite(item.lra) ? Number(item.lra.toFixed(2)) : 0,
            Number.isFinite(item.truePeakDbtp) ? Number(item.truePeakDbtp.toFixed(2)) : 'N/A',
            Number.isFinite(item.samplePeakDbfs) ? Number(item.samplePeakDbfs.toFixed(2)) : 'N/A',
            Number.isFinite(item.plr) ? Number(item.plr.toFixed(2)) : 0,
            sp?.status || '',
            sp && Number.isFinite(sp.estimatedNormalizationGainDb) ? Number(sp.estimatedNormalizationGainDb.toFixed(2)) : '',
            yt?.status || '',
            yt && Number.isFinite(yt.estimatedNormalizationGainDb) ? Number(yt.estimatedNormalizationGainDb.toFixed(2)) : '',
            am?.status || '',
            pod?.status || '',
            r128?.status || '',
            ga?.status || '',
            ATTRIBUTION_URL,
        ];
        rows.push(row.map(sanitizeCsvCell).join(','));
    }

    return `${rows.join('\r\n')}\r\n`;
}
