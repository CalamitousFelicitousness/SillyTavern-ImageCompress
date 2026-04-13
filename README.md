# Media Compression

A [SillyTavern](https://github.com/SillyTavern/SillyTavern) extension that resizes, re-encodes, and optionally trims images and videos before they are sent to the chat completion backend.

Monkey-patches `Message.prototype.compressImage` and `Message.prototype.addVideo`.

## Image settings

Only applies to the Custom API source (SillyTavern handles the others natively).

- **Max Dimension** - px, long-side cap (default 2048).
- **Size Threshold** - MB, only compress above this (default 2, 0 = always).
- **Output Format** - JPEG / PNG / WebP (default JPEG).
- **Quality** - 0.1-1.0 (default 0.85, ignored for PNG).

Unsafe MIME types are always converted.

## Video settings

Applies to Custom, Gemini, and Vertex (per-source checkboxes).

- **Size Threshold** - MB (default 10, 0 = always compress).
- **Max Dimension** - 480p / 720p / 1080p / Original, short-side cap (default 720p).
- **Frame Rate** - 10 / 15 / 24 / 30 / Original (default 15).
- **Quality Preset** - Low / Medium / High (default Medium). A live kbps label shows the target bitrate for the current dimension, fps, and preset.
- **Drop audio track** - Strips audio from the output (default off).
- **Auto-trim to provider max duration** - Trims videos longer than the active provider's inline cap (default on). Gemini and Vertex cap inline video at 60 seconds; Custom has no cap. Dims out when no cap source is enabled, and restores its previous state when one is.
- **Manual trim duration** - Seconds, used when auto-trim is off. 0 disables.
- **Apply to sources** - Custom / Gemini / Vertex (all on by default).

Safe containers (mp4, webm, mov, mpeg, m4v) below threshold and not needing trim are passed through; everything else is re-encoded. A toast shows during the encode (real-time), and a second toast fires when a video was trimmed.

## Browser support

1. **WebCodecs** (primary) - Chromium / Edge / recent Safari. Outputs H.264 + AAC in MP4 via a vendored [`mp4-muxer`](https://github.com/Vanilagy/mp4-muxer) (MIT, `lib/mp4-muxer.js`).
2. **MediaRecorder** (fallback) - Firefox and older browsers. Outputs VP9/VP8 + Opus in WebM. Gemini and Vertex both accept WebM.
3. Neither available - passes video through untouched with a warning.

Audio is routed through an `AudioContext` -> `MediaStreamAudioDestinationNode` on both paths.

## Installation

```text
https://github.com/CalamitousFelicitousness/SillyTavern-MediaCompress
```

### Migration from SillyTavern-ImageCompress

This extension is a rename of [SillyTavern-ImageCompress](https://github.com/CalamitousFelicitousness/SillyTavern-ImageCompress) with video support added. Uninstall the old extension before installing this one. Existing `extension_settings.image_compress` values are migrated automatically on first load.

## Known limitations

- Encoding is playback-bound: a 60-second clip takes about a minute.
- Very large videos may OOM low-end machines.
- Firefox always uses MediaRecorder / WebM.
