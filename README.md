# Image Compression

A [SillyTavern](https://github.com/SillyTavern/SillyTavern) extension that adds configurable image compression when using the Custom API chat completion source.

## Problem

SillyTavern has built-in image compression for known providers (OpenAI, Claude, etc.), but when using a Custom API endpoint the images are sent as-is. Large images can exceed payload limits, waste tokens on vision models, or slow down requests.

## Solution

This extension monkey-patches `Message.prototype.compressImage` to add compression support for the Custom API source. When enabled, images are automatically resized and re-encoded before being sent.

### Settings

- **Enable for Custom API** - Toggle compression on/off (only applies to Custom API source)
- **Max Dimension (px)** - Maximum width/height in pixels (default: 2048). Images larger than this are scaled down proportionally.
- **Size Threshold (MB)** - Only compress images larger than this size (default: 2 MB). Set to 0 to always compress.
- **Output Format** - JPEG, PNG, or WebP (default: JPEG)
- **Quality** - Compression quality from 0.1 to 1.0 (default: 0.85). Does not apply to PNG.

Unsafe MIME types (anything other than JPEG, PNG, WebP) are always converted regardless of size threshold.

## Installation

Use SillyTavern's built-in extension installer with this URL:

```text
https://github.com/CalamitousFelicitousness/SillyTavern-ImageCompress
```
