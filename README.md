# Media Compression

A [SillyTavern](https://github.com/SillyTavern/SillyTavern) extension that adds configurable client-side image and video compression before media is sent to the chat completion backend.

## Problem

SillyTavern has built-in image compression for some known providers but sends images as-is to Custom endpoints, and does not compress video at all on any path. Large images can exceed payload limits or waste vision tokens; large videos can blow through Gemini / Vertex inline size and duration caps, or simply fail to upload on a Custom backend.

## Solution

This extension monkey-patches `Message.prototype.compressImage` and `Message.prototype.addVideo` to resize, re-encode, and optionally trim media before it is attached to the outgoing request.

## Image settings

- **Enable for Custom API** - Toggle image compression on/off. Only applies to the Custom API source.
- **Max Dimension (px)** - Maximum width/height in pixels (default: 2048). Larger images are scaled down proportionally.
- **Size Threshold (MB)** - Only compress images larger than this (default: 2 MB). Set to 0 to always compress.
- **Output Format** - JPEG, PNG, or WebP (default: JPEG).
- **Quality** - Compression quality from 0.1 to 1.0 (default: 0.85). Not used for PNG.

Unsafe MIME types (anything other than JPEG, PNG, WebP) are always converted regardless of threshold.

## Video settings

- **Enable video compression** - Master toggle for the video path.
- **Size Threshold (MB)** - Only compress videos larger than this (default: 10 MB). Set to 0 to always compress.
- **Max Dimension** - 480p / 720p / 1080p / Original. Treated as a short-side cap (default: 720p).
- **Frame Rate** - 10 / 15 / 24 / 30 / Original fps (default: 15). Halving the frame rate roughly halves the output size.
- **Quality Preset** - Low / Medium / High (default: Medium). A live kbps label next to the dropdown shows the target bitrate computed from the current dimension, fps, and preset.
- **Drop audio track** - When on, strips audio from the output entirely (default: off).
- **Auto-trim to provider max duration** - When on, videos longer than the active provider's inline limit are trimmed to that limit (default: on). Gemini and Vertex cap inline video at 60 seconds. Custom has no cap, so auto-trim is a no-op when sending to Custom. If neither Gemini nor Vertex is enabled in the source list, this toggle dims out but keeps its stored state and restores when you re-enable one of them.
- **Manual trim duration** - Used when auto-trim is off. 0 disables trimming. Dims out while auto-trim is active.
- **Apply to sources** - Custom API / Gemini / Vertex (all on by default). Unchecked sources get the original untouched behaviour.

A toast appears while a video is being compressed (both encoder paths are playback-bound, so a 60-second clip takes on the order of 60 seconds). A second toast fires after the encode when a video was trimmed, naming the destination provider.

Unsafe video containers (mkv, avi, etc.) are always re-encoded even if below threshold. Safe containers are mp4, webm, mov, mpeg, and m4v.

## Browser support

The extension picks an encoder at runtime:

1. **WebCodecs path (primary)** - Chromium / Edge / recent Safari. Produces H.264 video + AAC audio in an MP4 container via a vendored copy of [`mp4-muxer`](https://github.com/Vanilagy/mp4-muxer) (MIT, bundled in `lib/mp4-muxer.js`). Works with `VideoEncoder`, `AudioEncoder`, `MediaStreamTrackProcessor`, `OffscreenCanvas`, and `requestVideoFrameCallback`.
2. **MediaRecorder fallback** - Firefox and older browsers. Produces VP9 or VP8 video + Opus audio in a WebM container. Gemini and Vertex both accept WebM, so this is functionally equivalent for those targets.
3. **None** - If neither API is available, the extension passes video through untouched and surfaces a one-time warning toast when compression would otherwise have run. The settings panel also shows an inline warning.

Audio is always routed through an `AudioContext` via `createMediaElementSource` -> `MediaStreamAudioDestinationNode`, which gives consistent behaviour across browsers but detaches the element's default output.

## Migration from SillyTavern-ImageCompress

This is a rename of [SillyTavern-ImageCompress](https://github.com/CalamitousFelicitousness/SillyTavern-ImageCompress) with video support folded in. If you had the old extension installed:

1. Uninstall `SillyTavern-ImageCompress` from the SillyTavern extensions panel.
2. Install `SillyTavern-MediaCompress` from the URL below.
3. If your `extension_settings.image_compress` key still exists in `user-settings.json`, the extension will migrate it to `extension_settings.media_compress.image` on first load. Otherwise, your four image settings just need to be re-entered.

## Installation

Use SillyTavern's built-in extension installer with this URL:

```text
https://github.com/CalamitousFelicitousness/SillyTavern-MediaCompress
```

## Known limitations

- Both encoder paths decode via a hidden `<video>` element, so compression runs at roughly real time. A 60-second clip takes about a minute.
- Very large videos (several hundred MB) may OOM low-end machines because the full data URL and encoder buffer are held in memory.
- Firefox users always use the MediaRecorder / WebM path; the WebCodecs H.264 path requires Chromium-class `VideoEncoder` + `MediaStreamTrackProcessor` support.
