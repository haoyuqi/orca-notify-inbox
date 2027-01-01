import { createHash } from 'node:crypto';
import { parentPort, workerData } from 'node:worker_threads';
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const PNG_COLOR_TYPE_BIT_DEPTHS = {
    0: [1, 2, 4, 8, 16], // Grayscale
    2: [8, 16], // Truecolor (RGB)
    3: [1, 2, 4, 8], // Indexed-color
    4: [8, 16], // Grayscale with alpha
    6: [8, 16], // Truecolor with alpha (RGBA)
};
const KNOWN_CRITICAL_PNG_CHUNKS = new Set(['IHDR', 'PLTE', 'IDAT', 'IEND']);
const JPEG_SOF_MARKERS = new Set([
    0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf,
]);
const JPEG_POST_SOS_ALLOWED_MARKERS = new Set([
    0xc4, // DHT
    0xcc, // DAC
    0xda, // SOS (progressive multi-scan)
    0xdb, // DQT
    0xdd, // DRI
    0xfe, // COM
]);
class WorkerParseError extends Error {
    code;
    status;
    constructor(code, message, status = 400) {
        super(message);
        this.code = code;
        this.status = status;
    }
}
const CRC32_TABLE = (() => {
    const table = new Uint32Array(256);
    for (let i = 0; i < 256; i += 1) {
        let c = i;
        for (let k = 0; k < 8; k += 1) {
            c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
        }
        table[i] = c >>> 0;
    }
    return table;
})();
function crc32(buf, start, end) {
    let crc = 0xffffffff;
    for (let i = start; i < end; i += 1) {
        const idx = (crc ^ buf[i]) & 0xff;
        crc = CRC32_TABLE[idx] ^ (crc >>> 8);
    }
    return (crc ^ 0xffffffff) >>> 0;
}
function isAsciiLetter(byte) {
    return (byte >= 0x41 && byte <= 0x5a) || (byte >= 0x61 && byte <= 0x7a);
}
function validateDimensions(width, height, maxWidth, maxHeight, maxPixels, format) {
    if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1) {
        throw new WorkerParseError('corrupt_image', `${format} image dimensions must be positive integers`, 400);
    }
    if (width > maxWidth || height > maxHeight || width * height > maxPixels) {
        throw new WorkerParseError('image_dimensions_exceeded', `${format} image dimensions exceed maximum allowed limits`, 400);
    }
}
function detectMimeFromMagic(buf) {
    if (buf.length >= PNG_SIGNATURE.length && buf.subarray(0, 8).equals(PNG_SIGNATURE)) {
        return 'image/png';
    }
    if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
        return 'image/jpeg';
    }
    return undefined;
}
function parsePng(buf, maxWidth, maxHeight, maxPixels) {
    // Minimum PNG: 8 (sig) + 25 (IHDR) + 12 (IDAT) + 12 (IEND) = 57 bytes.
    if (buf.length < PNG_SIGNATURE.length || !buf.subarray(0, 8).equals(PNG_SIGNATURE)) {
        throw new WorkerParseError('invalid_image_signature', 'Invalid PNG signature', 400);
    }
    if (buf.length < 45) {
        throw new WorkerParseError('corrupt_image', 'Truncated PNG stream', 400);
    }
    let offset = 8;
    let seenIHDR = false;
    let seenPLTE = false;
    let seenIDAT = false;
    let endedIDAT = false;
    let seenIEND = false;
    let width = 0;
    let height = 0;
    let colorType = 0;
    while (offset < buf.length) {
        if (offset + 12 > buf.length) {
            throw new WorkerParseError('corrupt_image', 'Truncated PNG chunk header', 400);
        }
        const chunkLength = buf.readUInt32BE(offset);
        if (chunkLength > 0x7fffffff) {
            throw new WorkerParseError('corrupt_image', 'PNG chunk length exceeds specification limit', 400);
        }
        const typeOffset = offset + 4;
        const dataStart = offset + 8;
        const dataEnd = dataStart + chunkLength;
        const nextOffset = dataEnd + 4;
        if (nextOffset > buf.length) {
            throw new WorkerParseError('corrupt_image', 'Truncated PNG chunk payload or CRC', 400);
        }
        for (let i = typeOffset; i < dataStart; i += 1) {
            if (!isAsciiLetter(buf[i])) {
                throw new WorkerParseError('corrupt_image', 'Invalid PNG chunk type bytes', 400);
            }
        }
        const chunkType = buf.toString('ascii', typeOffset, dataStart);
        const expectedCrc = buf.readUInt32BE(dataEnd);
        const actualCrc = crc32(buf, typeOffset, dataEnd);
        if (actualCrc !== expectedCrc) {
            throw new WorkerParseError('corrupt_image', `PNG CRC-32 mismatch in ${chunkType} chunk`, 400);
        }
        const isCritical = (buf[typeOffset] & 0x20) === 0;
        if (isCritical && !KNOWN_CRITICAL_PNG_CHUNKS.has(chunkType)) {
            throw new WorkerParseError('corrupt_image', `Unknown critical PNG chunk ${chunkType}`, 400);
        }
        if (chunkType === 'IHDR') {
            if (seenIHDR || offset !== 8) {
                throw new WorkerParseError('corrupt_image', 'Duplicate or misplaced PNG IHDR chunk', 400);
            }
            if (chunkLength !== 13) {
                throw new WorkerParseError('corrupt_image', 'Invalid PNG IHDR chunk length', 400);
            }
            width = buf.readUInt32BE(dataStart);
            height = buf.readUInt32BE(dataStart + 4);
            const bitDepth = buf[dataStart + 8];
            colorType = buf[dataStart + 9];
            const compressionMethod = buf[dataStart + 10];
            const filterMethod = buf[dataStart + 11];
            const interlaceMethod = buf[dataStart + 12];
            validateDimensions(width, height, maxWidth, maxHeight, maxPixels, 'PNG');
            const validBitDepths = PNG_COLOR_TYPE_BIT_DEPTHS[colorType];
            if (!validBitDepths || !validBitDepths.includes(bitDepth)) {
                throw new WorkerParseError('corrupt_image', 'Invalid PNG colorType or bitDepth', 400);
            }
            if (compressionMethod !== 0 || filterMethod !== 0) {
                throw new WorkerParseError('corrupt_image', 'Unsupported PNG compression or filter method', 400);
            }
            if (interlaceMethod !== 0 && interlaceMethod !== 1) {
                throw new WorkerParseError('corrupt_image', 'Invalid PNG interlace method', 400);
            }
            seenIHDR = true;
        }
        else if (!seenIHDR) {
            throw new WorkerParseError('corrupt_image', 'PNG must begin with IHDR chunk', 400);
        }
        else if (chunkType === 'PLTE') {
            if (seenPLTE || seenIDAT) {
                throw new WorkerParseError('corrupt_image', 'Duplicate or misplaced PNG PLTE chunk', 400);
            }
            if (colorType === 0 || colorType === 4) {
                throw new WorkerParseError('corrupt_image', 'PNG PLTE chunk not allowed for grayscale image', 400);
            }
            if (chunkLength === 0 || chunkLength % 3 !== 0 || chunkLength > 768) {
                throw new WorkerParseError('corrupt_image', 'Invalid PNG PLTE chunk length', 400);
            }
            seenPLTE = true;
        }
        else if (chunkType === 'IDAT') {
            if (endedIDAT) {
                throw new WorkerParseError('corrupt_image', 'Non-consecutive PNG IDAT chunks', 400);
            }
            seenIDAT = true;
        }
        else if (chunkType === 'IEND') {
            if (chunkLength !== 0) {
                throw new WorkerParseError('corrupt_image', 'Invalid PNG IEND chunk length', 400);
            }
            seenIEND = true;
            offset = nextOffset;
            if (offset !== buf.length) {
                throw new WorkerParseError('corrupt_image', 'Trailing bytes after PNG IEND chunk', 400);
            }
            break;
        }
        else if (seenIDAT) {
            endedIDAT = true;
        }
        offset = nextOffset;
    }
    if (!seenIHDR || !seenIDAT || !seenIEND || offset !== buf.length) {
        throw new WorkerParseError('corrupt_image', 'Incomplete PNG stream', 400);
    }
    if (colorType === 3 && !seenPLTE) {
        throw new WorkerParseError('corrupt_image', 'Indexed PNG is missing PLTE chunk', 400);
    }
    return { width, height };
}
function isAllowedPostSosMarker(marker) {
    return JPEG_POST_SOS_ALLOWED_MARKERS.has(marker) || (marker >= 0xe0 && marker <= 0xef);
}
function parseJpeg(buf, maxWidth, maxHeight, maxPixels) {
    if (buf.length < 4 || buf[0] !== 0xff || buf[1] !== 0xd8 || buf[2] !== 0xff) {
        throw new WorkerParseError('invalid_image_signature', 'Invalid JPEG SOI signature', 400);
    }
    let offset = 2;
    let seenSOF = false;
    let seenSOS = false;
    let seenEOI = false;
    let width = 0;
    let height = 0;
    while (offset < buf.length) {
        if (buf[offset] !== 0xff) {
            throw new WorkerParseError('corrupt_image', 'Expected JPEG marker prefix', 400);
        }
        while (offset < buf.length && buf[offset] === 0xff) {
            offset += 1;
        }
        if (offset >= buf.length) {
            throw new WorkerParseError('corrupt_image', 'Truncated JPEG marker', 400);
        }
        const marker = buf[offset];
        offset += 1;
        if (marker === 0x00) {
            throw new WorkerParseError('corrupt_image', 'Unexpected stuffed byte outside JPEG scan data', 400);
        }
        if (marker === 0xd8) {
            throw new WorkerParseError('corrupt_image', 'Unexpected nested JPEG SOI marker', 400);
        }
        if (marker === 0xd9) {
            seenEOI = true;
            if (offset !== buf.length) {
                throw new WorkerParseError('corrupt_image', 'Trailing bytes after JPEG EOI marker', 400);
            }
            break;
        }
        if (marker >= 0xd0 && marker <= 0xd7) {
            throw new WorkerParseError('corrupt_image', 'Unexpected JPEG restart marker outside scan data', 400);
        }
        if (marker === 0x01) {
            // TEM standalone marker
            continue;
        }
        if (seenSOS && !isAllowedPostSosMarker(marker)) {
            throw new WorkerParseError('corrupt_image', 'Unexpected JPEG marker after SOS segment', 400);
        }
        if (offset + 2 > buf.length) {
            throw new WorkerParseError('corrupt_image', 'Truncated JPEG segment length', 400);
        }
        const segLen = buf.readUInt16BE(offset);
        if (segLen < 2) {
            throw new WorkerParseError('corrupt_image', 'Invalid JPEG segment length', 400);
        }
        const segEnd = offset + segLen;
        if (segEnd > buf.length) {
            throw new WorkerParseError('corrupt_image', 'Truncated JPEG segment payload', 400);
        }
        if (JPEG_SOF_MARKERS.has(marker)) {
            if (seenSOF) {
                throw new WorkerParseError('corrupt_image', 'Multiple JPEG SOF markers encountered', 400);
            }
            if (segLen < 8) {
                throw new WorkerParseError('corrupt_image', 'Malformed JPEG SOF segment length', 400);
            }
            const precision = buf[offset + 2];
            height = buf.readUInt16BE(offset + 3);
            width = buf.readUInt16BE(offset + 5);
            const numComponents = buf[offset + 7];
            if (precision < 1 || precision > 16 || numComponents < 1 || segLen !== 8 + numComponents * 3) {
                throw new WorkerParseError('corrupt_image', 'Malformed JPEG SOF segment fields', 400);
            }
            validateDimensions(width, height, maxWidth, maxHeight, maxPixels, 'JPEG');
            seenSOF = true;
            offset = segEnd;
            continue;
        }
        if (marker === 0xda) {
            if (!seenSOF) {
                throw new WorkerParseError('corrupt_image', 'JPEG SOS segment appeared before SOF', 400);
            }
            if (segLen < 6) {
                throw new WorkerParseError('corrupt_image', 'Malformed JPEG SOS segment length', 400);
            }
            const numComponents = buf[offset + 2];
            if (numComponents < 1 || segLen !== 6 + numComponents * 2) {
                throw new WorkerParseError('corrupt_image', 'Malformed JPEG SOS component specification', 400);
            }
            seenSOS = true;
            offset = segEnd;
            // Scan entropy-coded data strictly until EOI or the next valid marker.
            while (offset < buf.length) {
                const nextFf = buf.indexOf(0xff, offset);
                if (nextFf === -1) {
                    throw new WorkerParseError('corrupt_image', 'Missing JPEG EOI marker', 400);
                }
                const markerStart = nextFf;
                let scanPos = nextFf;
                while (scanPos < buf.length && buf[scanPos] === 0xff) {
                    scanPos += 1;
                }
                if (scanPos >= buf.length) {
                    throw new WorkerParseError('corrupt_image', 'Truncated JPEG marker inside scan data', 400);
                }
                const scanMarker = buf[scanPos];
                if (scanMarker === 0x00) {
                    offset = scanPos + 1;
                    continue;
                }
                if (scanMarker >= 0xd0 && scanMarker <= 0xd7) {
                    offset = scanPos + 1;
                    continue;
                }
                if (scanMarker === 0xd9) {
                    offset = scanPos + 1;
                    seenEOI = true;
                    if (offset !== buf.length) {
                        throw new WorkerParseError('corrupt_image', 'Trailing bytes after JPEG EOI marker', 400);
                    }
                    break;
                }
                // Rewind to the marker prefix so the outer loop strictly validates the next segment.
                offset = markerStart;
                break;
            }
            if (seenEOI) {
                break;
            }
            continue;
        }
        offset = segEnd;
    }
    if (!seenSOF || !seenSOS || !seenEOI || offset !== buf.length) {
        throw new WorkerParseError('corrupt_image', 'Incomplete JPEG image stream', 400);
    }
    return { width, height };
}
function validate(input) {
    const { bytes, mimeType, maxWidth, maxHeight, maxPixels, maxBytes } = input;
    if (mimeType !== 'image/png' && mimeType !== 'image/jpeg') {
        throw new WorkerParseError('unsupported_attachment_type', `Unsupported image attachment MIME type "${mimeType}"`, 400);
    }
    const buf = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    if (buf.length === 0) {
        throw new WorkerParseError('corrupt_image', 'Image payload is empty', 400);
    }
    if (buf.length > maxBytes) {
        throw new WorkerParseError('attachment_too_large', `Attachment exceeds maximum decoded size of ${maxBytes} bytes`, 413);
    }
    const detectedMime = detectMimeFromMagic(buf);
    if (!detectedMime) {
        throw new WorkerParseError('invalid_image_signature', 'Attachment bytes do not match a valid PNG or JPEG signature', 400);
    }
    if (detectedMime !== mimeType) {
        throw new WorkerParseError('mime_mismatch', `Declared MIME type "${mimeType}" does not match actual image format "${detectedMime}"`, 400);
    }
    const dimensions = detectedMime === 'image/png'
        ? parsePng(buf, maxWidth, maxHeight, maxPixels)
        : parseJpeg(buf, maxWidth, maxHeight, maxPixels);
    const sha256 = createHash('sha256').update(buf).digest('hex');
    return {
        ok: true,
        metadata: {
            mimeType: detectedMime,
            width: dimensions.width,
            height: dimensions.height,
            sizeBytes: buf.length,
            sha256,
        },
    };
}
if (parentPort) {
    try {
        const result = validate(workerData);
        parentPort.postMessage(result);
    }
    catch (error) {
        const failure = error instanceof WorkerParseError
            ? {
                ok: false,
                code: error.code,
                status: error.status,
                message: error.message,
            }
            : {
                ok: false,
                code: 'attachment_validation_failed',
                status: 400,
                message: 'Image validation failed',
            };
        parentPort.postMessage(failure);
    }
}
