import { saveSettingsDebounced } from '../../../../script.js';
import { extension_settings, renderExtensionTemplateAsync } from '../../../extensions.js';
import { Message, oai_settings, chat_completion_sources } from '../../../openai.js';
import { calculateThumbnailSize } from '../../../utils.js';

const MODULE_NAME = 'image_compress';
const EXTENSION_FOLDER = 'SillyTavern-ImageCompress';

const defaultSettings = {
    enabled: false,
    maxDimension: 2048,
    sizeThreshold: 2,
    format: 'image/jpeg',
    quality: 0.85,
};

const originalCompressImage = Message.prototype.compressImage;

/**
 * Resizes and re-encodes an image data URL with configurable quality.
 * @param {string} dataUrl The image data URL.
 * @param {number|null} maxWidth Maximum width in pixels.
 * @param {number|null} maxHeight Maximum height in pixels.
 * @param {string} type Output MIME type.
 * @param {number} [quality] Output quality (0.0-1.0). Ignored for PNG.
 * @returns {Promise<string>} The resized image data URL.
 */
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

/**
 * Patched compressImage that adds Custom API compression support.
 * @param {string} image Base64 data URL of the image.
 * @returns {Promise<string>} The (possibly compressed) image data URL.
 */
async function patchedCompressImage(image) {
    const settings = extension_settings[MODULE_NAME];

    if (settings?.enabled && oai_settings.chat_completion_source === chat_completion_sources.CUSTOM) {
        const sizeThresholdBytes = settings.sizeThreshold * 1024 * 1024;
        const dataSize = image.length * 0.75;
        const quality = settings.format === 'image/png' ? undefined : settings.quality;

        if (dataSize > sizeThresholdBytes || settings.sizeThreshold === 0) {
            const maxSide = settings.maxDimension;
            image = await resizeImage(image, maxSide, maxSide, settings.format, quality);
        }

        // Still convert unsafe MIME types even if below threshold
        const safeMimeTypes = ['image/jpeg', 'image/png', 'image/webp'];
        const mimeType = image?.split(';')?.[0]?.split(':')?.[1];
        if (!safeMimeTypes.includes(mimeType)) {
            image = await resizeImage(image, null, null, settings.format, quality);
        }

        return image;
    }

    return originalCompressImage.call(this, image);
}

function loadSettings() {
    if (!extension_settings[MODULE_NAME]) {
        extension_settings[MODULE_NAME] = {};
    }

    for (const [key, value] of Object.entries(defaultSettings)) {
        if (extension_settings[MODULE_NAME][key] === undefined) {
            extension_settings[MODULE_NAME][key] = value;
        }
    }

    const settings = extension_settings[MODULE_NAME];
    $('#image_compress_enabled').prop('checked', settings.enabled);
    $('#image_compress_max_dimension').val(settings.maxDimension);
    $('#image_compress_size_threshold').val(settings.sizeThreshold);
    $('#image_compress_format').val(settings.format);
    $('#image_compress_quality').val(settings.quality);
    $('#image_compress_quality_range').val(settings.quality);

    toggleOptionsVisibility();
    toggleQualityVisibility();
}

function toggleOptionsVisibility() {
    const enabled = extension_settings[MODULE_NAME].enabled;
    $('#image_compress_options').toggle(enabled);
}

function toggleQualityVisibility() {
    const isPng = extension_settings[MODULE_NAME].format === 'image/png';
    $('#image_compress_quality_block').toggle(!isPng);
}

jQuery(async () => {
    const html = await renderExtensionTemplateAsync(`third-party/${EXTENSION_FOLDER}`, 'settings');
    $('#extensions_settings').append(html);

    loadSettings();

    // Apply the monkey-patch
    Message.prototype.compressImage = patchedCompressImage;

    $('#image_compress_enabled').on('change', function () {
        extension_settings[MODULE_NAME].enabled = !!$(this).prop('checked');
        toggleOptionsVisibility();
        saveSettingsDebounced();
    });

    $('#image_compress_max_dimension').on('input', function () {
        extension_settings[MODULE_NAME].maxDimension = Number($(this).val());
        saveSettingsDebounced();
    });

    $('#image_compress_size_threshold').on('input', function () {
        extension_settings[MODULE_NAME].sizeThreshold = Number($(this).val());
        saveSettingsDebounced();
    });

    $('#image_compress_format').on('change', function () {
        extension_settings[MODULE_NAME].format = String($(this).val());
        toggleQualityVisibility();
        saveSettingsDebounced();
    });

    $('#image_compress_quality').on('input', function () {
        const val = Number($(this).val());
        extension_settings[MODULE_NAME].quality = val;
        $('#image_compress_quality_range').val(val);
        saveSettingsDebounced();
    });

    $('#image_compress_quality_range').on('input', function () {
        const val = Number($(this).val());
        extension_settings[MODULE_NAME].quality = val;
        $('#image_compress_quality').val(val);
        saveSettingsDebounced();
    });
});
