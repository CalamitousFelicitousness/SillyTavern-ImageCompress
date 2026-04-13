/* global VideoEncoder, AudioEncoder, VideoFrame, MediaStreamTrackProcessor */
import { saveSettingsDebounced } from '../../../../script.js';
import { extension_settings, renderExtensionTemplateAsync } from '../../../extensions.js';
import { Message, oai_settings, chat_completion_sources } from '../../../openai.js';
import { calculateThumbnailSize, getBase64Async, isDataURL } from '../../../utils.js';

const MODULE_NAME = 'media_compress';
const EXTENSION_FOLDER = 'SillyTavern-MediaCompress';

const defaultSettings = {
    image: {
        enabled: false,
        maxDimension: 2048,
        sizeThreshold: 2,
        format: 'image/jpeg',
        quality: 0.85,
    },
    video: {
        enabled: false,
        sizeThreshold: 10,
        maxDimension: 720,
        fps: 15,
        qualityPreset: 'medium',
        dropAudio: false,
        autoTrim: true,
        manualDuration: 60,
        sources: {
            custom: true,
            gemini: true,
            vertex: true,
        },
    },
};

const PRESET_BPP = { low: 0.08, medium: 0.15, high: 0.30 };
const FALLBACK_BITRATES = { low: 500_000, medium: 1_500_000, high: 4_000_000 };
const NOMINAL_RESOLUTIONS = {
    480: { width: 854, height: 480 },
    720: { width: 1280, height: 720 },
    1080: { width: 1920, height: 1080 },
};
const SAFE_VIDEO_MIME_TYPES = [
    'video/mp4',
    'video/webm',
    'video/quicktime',
    'video/mpeg',
    'video/x-m4v',
];
const AUDIO_BITRATE = 128_000;

const PROVIDER_MAX_SECONDS = {
    [chat_completion_sources.MAKERSUITE]: 60,
    [chat_completion_sources.VERTEXAI]: 60,
    [chat_completion_sources.CUSTOM]: null,
};

const SOURCE_LABELS = {
    [chat_completion_sources.MAKERSUITE]: 'Gemini',
    [chat_completion_sources.VERTEXAI]: 'Vertex',
    [chat_completion_sources.CUSTOM]: 'Custom',
};

const ENCODER_LABELS = {
    webcodecs: 'WebCodecs',
    mediarecorder: 'MediaRecorder',
};

const originalCompressImage = Message.prototype.compressImage;
const originalAddVideo = Message.prototype.addVideo;

let cachedEncoderKind = undefined;

const VIDEO_CACHE_MAX_ENTRIES = 5;
const videoCompressCache = new Map();

function videoCacheGet(key) {
    if (!videoCompressCache.has(key)) return undefined;
    const value = videoCompressCache.get(key);
    videoCompressCache.delete(key);
    videoCompressCache.set(key, value);
    return value;
}

function videoCacheSet(key, value) {
    videoCompressCache.set(key, value);
    while (videoCompressCache.size > VIDEO_CACHE_MAX_ENTRIES) {
        const firstKey = videoCompressCache.keys().next().value;
        videoCompressCache.delete(firstKey);
    }
}

function videoCacheClear() {
    videoCompressCache.clear();
}

// ---------- shared helpers ----------

function extractMime(dataUrl) {
    return dataUrl?.split(';')?.[0]?.split(':')?.[1] ?? '';
}

function dataUrlByteSize(dataUrl) {
    const commaIdx = dataUrl.indexOf(',');
    const base64 = commaIdx >= 0 ? dataUrl.slice(commaIdx + 1) : dataUrl;
    return Math.floor(base64.length * 0.75);
}

function blobToDataUrl(blob) {
    return new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(reader.result);
        reader.onerror = () => reject(reader.error);
        reader.readAsDataURL(blob);
    });
}

async function ensureDataUrl(source) {
    if (isDataURL(source)) return source;
    const response = await fetch(source, { method: 'GET', cache: 'force-cache' });
    if (!response.ok) throw new Error('Failed to fetch media');
    const blob = await response.blob();
    return await getBase64Async(blob);
}

function makeEven(n) {
    const rounded = Math.round(n);
    return rounded - (rounded % 2);
}

function scaleForShortSide(width, height, target) {
    const shortSide = Math.min(width, height);
    if (shortSide <= target) {
        return { width: makeEven(width), height: makeEven(height) };
    }
    const scale = target / shortSide;
    return {
        width: makeEven(width * scale),
        height: makeEven(height * scale),
    };
}

// ---------- image path (preserved) ----------

function resizeImage(dataUrl, maxWidth, maxHeight, type, quality) {
    if (!dataUrl.includes('data:')) {
        dataUrl = `data:image/jpeg;base64,${dataUrl}`;
    }

    return new Promise((resolve, reject) => {
        const img = new Image();
        img.src = dataUrl;
        img.onload = () => {
            const canvas = document.createElement('canvas');
            const ctx = canvas.getContext('2d');
            const { thumbnailWidth, thumbnailHeight } = calculateThumbnailSize(img.width, img.height, maxWidth, maxHeight);

            canvas.width = thumbnailWidth;
            canvas.height = thumbnailHeight;
            ctx.imageSmoothingEnabled = true;
            ctx.imageSmoothingQuality = 'high';
            ctx.fillStyle = 'white';
            ctx.fillRect(0, 0, thumbnailWidth, thumbnailHeight);
            ctx.drawImage(img, 0, 0, thumbnailWidth, thumbnailHeight);

            const result = canvas.toDataURL(type, quality);
            resolve(result);
        };
        img.onerror = () => reject(new Error('Failed to load the image.'));
    });
}

async function patchedCompressImage(image) {
    const settings = extension_settings[MODULE_NAME]?.image;

    if (settings?.enabled && oai_settings.chat_completion_source === chat_completion_sources.CUSTOM) {
        const sizeThresholdBytes = settings.sizeThreshold * 1024 * 1024;
        const dataSize = image.length * 0.75;
        const quality = settings.format === 'image/png' ? undefined : settings.quality;

        if (dataSize > sizeThresholdBytes || settings.sizeThreshold === 0) {
            const maxSide = settings.maxDimension;
            image = await resizeImage(image, maxSide, maxSide, settings.format, quality);
        }

        const safeMimeTypes = ['image/jpeg', 'image/png', 'image/webp'];
        const mimeType = extractMime(image);
        if (!safeMimeTypes.includes(mimeType)) {
            image = await resizeImage(image, null, null, settings.format, quality);
        }

        return image;
    }

    return originalCompressImage.call(this, image);
}

// ---------- video path ----------

function computeVideoBitrate(width, height, fps, preset) {
    if (!width || !height || !fps) {
        return FALLBACK_BITRATES[preset] ?? FALLBACK_BITRATES.medium;
    }
    return Math.round(width * height * fps * (PRESET_BPP[preset] ?? PRESET_BPP.medium));
}

function sourceIsEnabled(source, sources) {
    switch (source) {
        case chat_completion_sources.CUSTOM: return !!sources.custom;
        case chat_completion_sources.MAKERSUITE: return !!sources.gemini;
        case chat_completion_sources.VERTEXAI: return !!sources.vertex;
        default: return false;
    }
}

function anyCapSourceEnabled(sources) {
    return !!(sources.gemini || sources.vertex);
}

function resolveTrim(settings, activeSource) {
    const autoEffective = settings.autoTrim && anyCapSourceEnabled(settings.sources);
    if (autoEffective) {
        return PROVIDER_MAX_SECONDS[activeSource] ?? null;
    }
    return settings.manualDuration > 0 ? settings.manualDuration : null;
}

function pickEncoder() {
    if (cachedEncoderKind !== undefined) return cachedEncoderKind;
    const webCodecsOk =
        typeof VideoEncoder !== 'undefined' &&
        typeof AudioEncoder !== 'undefined' &&
        typeof VideoFrame !== 'undefined' &&
        typeof MediaStreamTrackProcessor !== 'undefined' &&
        typeof OffscreenCanvas !== 'undefined' &&
        typeof HTMLVideoElement !== 'undefined' &&
        'requestVideoFrameCallback' in HTMLVideoElement.prototype;
    if (webCodecsOk) {
        cachedEncoderKind = 'webcodecs';
    } else if (typeof MediaRecorder !== 'undefined') {
        cachedEncoderKind = 'mediarecorder';
    } else {
        cachedEncoderKind = null;
    }
    return cachedEncoderKind;
}

function createHiddenVideo(dataUrl) {
    return new Promise((resolve, reject) => {
        const video = document.createElement('video');
        video.style.cssText = 'position:fixed;left:-10000px;top:-10000px;width:1px;height:1px;';
        video.muted = true;
        video.playsInline = true;
        video.preload = 'auto';
        video.crossOrigin = 'anonymous';
        video.src = dataUrl;
        video.onloadedmetadata = () => resolve(video);
        video.onerror = () => reject(new Error('Failed to load video'));
        document.body.appendChild(video);
    });
}

function cleanupVideo(video) {
    try {
        video.pause();
        video.removeAttribute('src');
        video.load();
        video.remove();
    } catch {
        // best effort
    }
}

async function pickSupportedVideoCodec(width, height, bitrate, framerate) {
    const candidates = [
        'avc1.640028',
        'avc1.42E028',
        'avc1.640020',
        'avc1.42E020',
        'avc1.42E01F',
    ];
    for (const codec of candidates) {
        try {
            const support = await VideoEncoder.isConfigSupported({
                codec, width, height, bitrate, framerate,
            });
            if (support?.supported) return support.config;
        } catch {
            // try next
        }
    }
    throw new Error('No supported H.264 codec configuration found');
}

async function pickSupportedAudioCodec(sampleRate, numberOfChannels, bitrate) {
    const candidates = ['mp4a.40.2', 'mp4a.40.5'];
    for (const codec of candidates) {
        try {
            const support = await AudioEncoder.isConfigSupported({
                codec, sampleRate, numberOfChannels, bitrate,
            });
            if (support?.supported) return support.config;
        } catch {
            // try next
        }
    }
    throw new Error('No supported AAC codec configuration found');
}

async function encodeWithWebCodecs(videoEl, opts) {
    const { width, height, fps, videoBitrate, audioBitrate, trimSeconds, dropAudio } = opts;

    const { Muxer, ArrayBufferTarget } = await import('./lib/mp4-muxer.js');

    const videoConfig = await pickSupportedVideoCodec(width, height, videoBitrate, fps);

    const muxerOptions = {
        target: new ArrayBufferTarget(),
        video: {
            codec: 'avc',
            width,
            height,
            frameRate: fps,
        },
        fastStart: 'in-memory',
    };
    if (!dropAudio) {
        muxerOptions.audio = {
            codec: 'aac',
            numberOfChannels: 2,
            sampleRate: 48000,
        };
    }
    const muxer = new Muxer(muxerOptions);

    let encoderError = null;
    const videoEncoder = new VideoEncoder({
        output: (chunk, meta) => muxer.addVideoChunk(chunk, meta),
        error: (err) => { encoderError = err; },
    });
    videoEncoder.configure(videoConfig);

    let audioCleanup = null;
    if (!dropAudio) {
        try {
            audioCleanup = await setupWebCodecsAudio(videoEl, muxer, audioBitrate);
        } catch (err) {
            console.warn('[media_compress] audio setup failed, continuing video-only', err);
        }
    }

    const canvas = new OffscreenCanvas(width, height);
    const ctx = canvas.getContext('2d', { alpha: false });

    const stopTime = trimSeconds ?? Infinity;
    const frameDurationMicros = Math.round(1_000_000 / fps);
    let frameCount = 0;
    let done = false;

    await new Promise((resolve, reject) => {
        const finish = (err) => {
            if (done) return;
            done = true;
            if (err) reject(err); else resolve();
        };
        const onFrame = (_now, metadata) => {
            if (encoderError) return finish(encoderError);
            if (done) return;
            if (videoEl.currentTime >= stopTime || videoEl.ended) return finish();
            try {
                ctx.drawImage(videoEl, 0, 0, width, height);
                const timestamp = Math.round((metadata.mediaTime ?? videoEl.currentTime) * 1_000_000);
                const frame = new VideoFrame(canvas, { timestamp, duration: frameDurationMicros });
                const keyFrame = frameCount % (fps * 2) === 0;
                videoEncoder.encode(frame, { keyFrame });
                frame.close();
                frameCount++;
            } catch (err) {
                return finish(err);
            }
            videoEl.requestVideoFrameCallback(onFrame);
        };
        videoEl.onended = () => finish();
        videoEl.onerror = () => finish(new Error('Video playback failed'));
        videoEl.requestVideoFrameCallback(onFrame);
        videoEl.play().catch(finish);
    });

    await videoEncoder.flush();
    videoEncoder.close();
    if (audioCleanup) await audioCleanup();
    muxer.finalize();

    if (encoderError) throw encoderError;
    return new Blob([muxer.target.buffer], { type: 'video/mp4' });
}

async function setupWebCodecsAudio(videoEl, muxer, audioBitrate) {
    const audioCtx = new AudioContext({ sampleRate: 48000 });
    const source = audioCtx.createMediaElementSource(videoEl);
    const dest = audioCtx.createMediaStreamDestination();
    source.connect(dest);

    const audioTrack = dest.stream.getAudioTracks()[0];
    if (!audioTrack) {
        try { await audioCtx.close(); } catch { /* ignore */ }
        return null;
    }

    const audioConfig = await pickSupportedAudioCodec(48000, 2, audioBitrate);
    const audioEncoder = new AudioEncoder({
        output: (chunk, meta) => muxer.addAudioChunk(chunk, meta),
        error: (err) => console.warn('[media_compress] audio encoder error', err),
    });
    audioEncoder.configure(audioConfig);

    const processor = new MediaStreamTrackProcessor({ track: audioTrack });
    const reader = processor.readable.getReader();

    const pump = (async () => {
        while (true) {
            const { value, done } = await reader.read();
            if (done || !value) break;
            try {
                audioEncoder.encode(value);
            } catch (err) {
                console.warn('[media_compress] audio encode error', err);
            } finally {
                value.close();
            }
        }
    })();

    return async () => {
        try { await reader.cancel(); } catch { /* ignore */ }
        await pump;
        try { await audioEncoder.flush(); } catch { /* ignore */ }
        try { audioEncoder.close(); } catch { /* ignore */ }
        try { await audioCtx.close(); } catch { /* ignore */ }
    };
}

async function encodeWithMediaRecorder(videoEl, opts) {
    const { width, height, fps, videoBitrate, audioBitrate, trimSeconds, dropAudio } = opts;

    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d', { alpha: false });

    const canvasStream = canvas.captureStream(fps);

    let audioCtx = null;
    if (!dropAudio) {
        try {
            audioCtx = new AudioContext();
            const source = audioCtx.createMediaElementSource(videoEl);
            const dest = audioCtx.createMediaStreamDestination();
            source.connect(dest);
            dest.stream.getAudioTracks().forEach(t => canvasStream.addTrack(t));
        } catch (err) {
            console.warn('[media_compress] audio route failed, continuing video-only', err);
            audioCtx = null;
        }
    }

    const mimeCandidates = [
        'video/webm;codecs=vp9,opus',
        'video/webm;codecs=vp8,opus',
        'video/webm;codecs=vp9',
        'video/webm;codecs=vp8',
        'video/webm',
    ];
    const mimeType = mimeCandidates.find(m => MediaRecorder.isTypeSupported(m)) ?? 'video/webm';

    const recorder = new MediaRecorder(canvasStream, {
        mimeType,
        videoBitsPerSecond: videoBitrate,
        audioBitsPerSecond: audioBitrate,
    });

    const chunks = [];
    recorder.ondataavailable = (e) => { if (e.data && e.data.size) chunks.push(e.data); };

    const recordingDone = new Promise((resolve, reject) => {
        recorder.onstop = () => resolve(new Blob(chunks, { type: mimeType }));
        recorder.onerror = (e) => reject(e.error ?? new Error('MediaRecorder error'));
    });

    recorder.start();

    const stopTime = trimSeconds ?? Infinity;
    let stopped = false;
    const stop = () => {
        if (stopped) return;
        stopped = true;
        try { recorder.state !== 'inactive' && recorder.stop(); } catch { /* ignore */ }
    };

    const drawFrame = () => {
        if (stopped) return;
        if (videoEl.currentTime >= stopTime || videoEl.ended) {
            stop();
            return;
        }
        ctx.drawImage(videoEl, 0, 0, width, height);
        requestAnimationFrame(drawFrame);
    };

    videoEl.onended = stop;
    videoEl.onerror = () => stop();

    try {
        await videoEl.play();
    } catch (err) {
        stop();
        if (audioCtx) { try { await audioCtx.close(); } catch { /* ignore */ } }
        throw err;
    }
    requestAnimationFrame(drawFrame);

    const blob = await recordingDone;
    if (audioCtx) { try { await audioCtx.close(); } catch { /* ignore */ } }
    return blob;
}

function compressVideo(dataUrl, settings, activeSource) {
    const cacheKey = `${activeSource}|${dataUrl}`;
    const cached = videoCacheGet(cacheKey);
    if (cached !== undefined) return cached;

    const promise = compressVideoInner(dataUrl, settings, activeSource);
    videoCacheSet(cacheKey, promise);
    return promise;
}

async function compressVideoInner(dataUrl, settings, activeSource) {
    const mimeType = extractMime(dataUrl);
    const sizeBytes = dataUrlByteSize(dataUrl);
    const thresholdBytes = settings.sizeThreshold * 1024 * 1024;
    const trimTarget = resolveTrim(settings, activeSource);

    let videoEl;
    try {
        videoEl = await createHiddenVideo(dataUrl);
    } catch (err) {
        console.warn('[media_compress] failed to load video, passing through', err);
        return dataUrl;
    }

    const duration = Number.isFinite(videoEl.duration) ? videoEl.duration : Infinity;
    const origWidth = videoEl.videoWidth;
    const origHeight = videoEl.videoHeight;

    const needsTrim = trimTarget != null && duration > trimTarget;
    const isSafeMime = SAFE_VIDEO_MIME_TYPES.includes(mimeType);
    const isBelowThreshold = settings.sizeThreshold > 0 && sizeBytes <= thresholdBytes;

    if (isBelowThreshold && isSafeMime && !needsTrim) {
        cleanupVideo(videoEl);
        return dataUrl;
    }

    const encoderKind = pickEncoder();
    if (!encoderKind) {
        console.warn('[media_compress] no encoder available in this browser, passing through');
        toastr.warning('Video compression unavailable in this browser; sending original.');
        cleanupVideo(videoEl);
        return dataUrl;
    }

    const targetSize = settings.maxDimension > 0
        ? scaleForShortSide(origWidth || 1280, origHeight || 720, settings.maxDimension)
        : { width: makeEven(origWidth || 1280), height: makeEven(origHeight || 720) };
    const targetFps = settings.fps > 0 ? settings.fps : 30;
    const videoBitrate = computeVideoBitrate(targetSize.width, targetSize.height, targetFps, settings.qualityPreset);

    const encoderLabel = ENCODER_LABELS[encoderKind] ?? encoderKind;
    const progressToast = toastr.info(`Compressing video... (${encoderLabel})`, '', {
        timeOut: 0,
        extendedTimeOut: 0,
        closeButton: false,
        tapToDismiss: false,
    });

    let blob;
    try {
        const opts = {
            width: targetSize.width,
            height: targetSize.height,
            fps: targetFps,
            videoBitrate,
            audioBitrate: AUDIO_BITRATE,
            trimSeconds: needsTrim ? trimTarget : null,
            dropAudio: settings.dropAudio,
        };
        blob = encoderKind === 'webcodecs'
            ? await encodeWithWebCodecs(videoEl, opts)
            : await encodeWithMediaRecorder(videoEl, opts);
    } catch (err) {
        console.error('[media_compress] video encode failed, passing through', err);
        toastr.clear(progressToast);
        cleanupVideo(videoEl);
        toastr.warning('Video compression failed; sending original.');
        return dataUrl;
    }

    toastr.clear(progressToast);
    cleanupVideo(videoEl);

    if (needsTrim) {
        const label = SOURCE_LABELS[activeSource] ?? 'provider';
        toastr.info(`Video trimmed to ${trimTarget}s for ${label}`);
    }

    try {
        return await blobToDataUrl(blob);
    } catch (err) {
        console.error('[media_compress] failed to serialize encoded blob', err);
        return dataUrl;
    }
}

async function patchedAddVideo(video) {
    const settings = extension_settings[MODULE_NAME]?.video;
    const activeSource = oai_settings.chat_completion_source;

    if (!settings?.enabled || !sourceIsEnabled(activeSource, settings.sources)) {
        return originalAddVideo.call(this, video);
    }

    try {
        const normalized = await ensureDataUrl(video);
        const processed = await compressVideo(normalized, settings, activeSource);
        return originalAddVideo.call(this, processed);
    } catch (err) {
        console.error('[media_compress] video compression failed, falling back to original', err);
        return originalAddVideo.call(this, video);
    }
}

// ---------- settings load / migration ----------

function deepMergeDefaults(target, defaults) {
    for (const [key, value] of Object.entries(defaults)) {
        if (target[key] === undefined) {
            target[key] = Array.isArray(value)
                ? [...value]
                : (value && typeof value === 'object' ? structuredClone(value) : value);
        } else if (value && typeof value === 'object' && !Array.isArray(value)) {
            deepMergeDefaults(target[key], value);
        }
    }
}

function migrateFromImageCompress() {
    if (extension_settings.image_compress && !extension_settings[MODULE_NAME]) {
        extension_settings[MODULE_NAME] = {
            image: { ...defaultSettings.image, ...extension_settings.image_compress },
            video: structuredClone(defaultSettings.video),
        };
        delete extension_settings.image_compress;
    }
}

function loadSettings() {
    migrateFromImageCompress();

    if (!extension_settings[MODULE_NAME]) {
        extension_settings[MODULE_NAME] = {};
    }
    deepMergeDefaults(extension_settings[MODULE_NAME], defaultSettings);

    const settings = extension_settings[MODULE_NAME];

    // Image
    $('#media_compress_image_enabled').prop('checked', settings.image.enabled);
    $('#media_compress_image_max_dimension').val(settings.image.maxDimension);
    $('#media_compress_image_size_threshold').val(settings.image.sizeThreshold);
    $('#media_compress_image_format').val(settings.image.format);
    $('#media_compress_image_quality').val(settings.image.quality);
    $('#media_compress_image_quality_range').val(settings.image.quality);

    // Video
    $('#media_compress_video_enabled').prop('checked', settings.video.enabled);
    $('#media_compress_video_size_threshold').val(settings.video.sizeThreshold);
    $('#media_compress_video_max_dimension').val(String(settings.video.maxDimension));
    $('#media_compress_video_fps').val(String(settings.video.fps));
    $('#media_compress_video_quality_preset').val(settings.video.qualityPreset);
    $('#media_compress_video_drop_audio').prop('checked', settings.video.dropAudio);
    $('#media_compress_video_auto_trim').prop('checked', settings.video.autoTrim);
    $('#media_compress_video_manual_duration').val(settings.video.manualDuration);
    $('#media_compress_video_source_custom').prop('checked', settings.video.sources.custom);
    $('#media_compress_video_source_gemini').prop('checked', settings.video.sources.gemini);
    $('#media_compress_video_source_vertex').prop('checked', settings.video.sources.vertex);

    toggleImageOptionsVisibility();
    toggleImageQualityVisibility();
    toggleVideoOptionsVisibility();
    refreshKbpsLabel();
    refreshAutoTrimDim();
    refreshEncoderWarning();
}

// ---------- UI refresh ----------

function toggleImageOptionsVisibility() {
    $('#media_compress_image_options').toggle(!!extension_settings[MODULE_NAME]?.image?.enabled);
}

function toggleImageQualityVisibility() {
    const isPng = extension_settings[MODULE_NAME]?.image?.format === 'image/png';
    $('#media_compress_image_quality_block').toggle(!isPng);
}

function toggleVideoOptionsVisibility() {
    $('#media_compress_video_options').toggle(!!extension_settings[MODULE_NAME]?.video?.enabled);
}

function refreshKbpsLabel() {
    const s = extension_settings[MODULE_NAME]?.video;
    if (!s) return;
    const nominal = NOMINAL_RESOLUTIONS[s.maxDimension];
    const isEstimate = !nominal || s.fps === 0;
    let kbps;
    if (isEstimate) {
        kbps = Math.round((FALLBACK_BITRATES[s.qualityPreset] ?? FALLBACK_BITRATES.medium) / 1000);
    } else {
        kbps = Math.round(computeVideoBitrate(nominal.width, nominal.height, s.fps, s.qualityPreset) / 1000);
    }
    const suffix = isEstimate ? ' (estimate)' : '';
    $('#media_compress_video_kbps_label').text(`~${kbps} kbps${suffix}`);
}

function refreshAutoTrimDim() {
    const s = extension_settings[MODULE_NAME]?.video;
    if (!s) return;
    const anyCap = anyCapSourceEnabled(s.sources);
    const $autoTrim = $('#media_compress_video_auto_trim');
    const $autoTrimRow = $('#media_compress_video_auto_trim_row');
    $autoTrim.prop('disabled', !anyCap);
    $autoTrimRow.css('opacity', anyCap ? '' : '0.5');

    const effectiveAutoOn = s.autoTrim && anyCap;
    $('#media_compress_video_manual_duration').prop('disabled', effectiveAutoOn);
}

function refreshEncoderWarning() {
    const kind = pickEncoder();
    $('#media_compress_video_encoder_warning').toggle(kind === null);
}

// ---------- jQuery init ----------

jQuery(async () => {
    const html = await renderExtensionTemplateAsync(`third-party/${EXTENSION_FOLDER}`, 'settings');
    $('#extensions_settings').append(html);

    loadSettings();

    Message.prototype.compressImage = patchedCompressImage;
    Message.prototype.addVideo = patchedAddVideo;

    // Image handlers
    $('#media_compress_image_enabled').on('change', function () {
        extension_settings[MODULE_NAME].image.enabled = !!$(this).prop('checked');
        toggleImageOptionsVisibility();
        saveSettingsDebounced();
    });

    $('#media_compress_image_max_dimension').on('input', function () {
        extension_settings[MODULE_NAME].image.maxDimension = Number($(this).val());
        saveSettingsDebounced();
    });

    $('#media_compress_image_size_threshold').on('input', function () {
        extension_settings[MODULE_NAME].image.sizeThreshold = Number($(this).val());
        saveSettingsDebounced();
    });

    $('#media_compress_image_format').on('change', function () {
        extension_settings[MODULE_NAME].image.format = String($(this).val());
        toggleImageQualityVisibility();
        saveSettingsDebounced();
    });

    $('#media_compress_image_quality').on('input', function () {
        const val = Number($(this).val());
        extension_settings[MODULE_NAME].image.quality = val;
        $('#media_compress_image_quality_range').val(val);
        saveSettingsDebounced();
    });

    $('#media_compress_image_quality_range').on('input', function () {
        const val = Number($(this).val());
        extension_settings[MODULE_NAME].image.quality = val;
        $('#media_compress_image_quality').val(val);
        saveSettingsDebounced();
    });

    // Video handlers
    $('#media_compress_video_enabled').on('change', function () {
        extension_settings[MODULE_NAME].video.enabled = !!$(this).prop('checked');
        toggleVideoOptionsVisibility();
        videoCacheClear();
        saveSettingsDebounced();
    });

    $('#media_compress_video_size_threshold').on('input', function () {
        extension_settings[MODULE_NAME].video.sizeThreshold = Number($(this).val());
        videoCacheClear();
        saveSettingsDebounced();
    });

    $('#media_compress_video_max_dimension').on('change', function () {
        extension_settings[MODULE_NAME].video.maxDimension = Number($(this).val());
        refreshKbpsLabel();
        videoCacheClear();
        saveSettingsDebounced();
    });

    $('#media_compress_video_fps').on('change', function () {
        extension_settings[MODULE_NAME].video.fps = Number($(this).val());
        refreshKbpsLabel();
        videoCacheClear();
        saveSettingsDebounced();
    });

    $('#media_compress_video_quality_preset').on('change', function () {
        extension_settings[MODULE_NAME].video.qualityPreset = String($(this).val());
        refreshKbpsLabel();
        videoCacheClear();
        saveSettingsDebounced();
    });

    $('#media_compress_video_drop_audio').on('change', function () {
        extension_settings[MODULE_NAME].video.dropAudio = !!$(this).prop('checked');
        videoCacheClear();
        saveSettingsDebounced();
    });

    $('#media_compress_video_auto_trim').on('change', function () {
        extension_settings[MODULE_NAME].video.autoTrim = !!$(this).prop('checked');
        refreshAutoTrimDim();
        videoCacheClear();
        saveSettingsDebounced();
    });

    $('#media_compress_video_manual_duration').on('input', function () {
        extension_settings[MODULE_NAME].video.manualDuration = Number($(this).val());
        videoCacheClear();
        saveSettingsDebounced();
    });

    $('#media_compress_video_source_custom').on('change', function () {
        extension_settings[MODULE_NAME].video.sources.custom = !!$(this).prop('checked');
        refreshAutoTrimDim();
        videoCacheClear();
        saveSettingsDebounced();
    });

    $('#media_compress_video_source_gemini').on('change', function () {
        extension_settings[MODULE_NAME].video.sources.gemini = !!$(this).prop('checked');
        refreshAutoTrimDim();
        videoCacheClear();
        saveSettingsDebounced();
    });

    $('#media_compress_video_source_vertex').on('change', function () {
        extension_settings[MODULE_NAME].video.sources.vertex = !!$(this).prop('checked');
        refreshAutoTrimDim();
        videoCacheClear();
        saveSettingsDebounced();
    });
});
