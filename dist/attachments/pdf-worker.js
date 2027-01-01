import { createHash } from 'node:crypto';
import { parentPort, workerData } from 'node:worker_threads';
import { deflateSync, inflateSync } from 'node:zlib';
const PDF_HEADER_RE = /^%PDF-(?:1\.[0-7]|2\.0)(?:[\r\n \t\f]|$)/;
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const ACTIVE_CONTENT_NAMES = new Set([
    'JavaScript',
    'JS',
    'OpenAction',
    'AA',
    'Launch',
    'SubmitForm',
    'ImportData',
    'GoToR',
    'GoToE',
    'RichMedia',
    'XFA',
    'Sound',
    'Movie',
]);
const EMBEDDED_FILE_NAMES = new Set(['EmbeddedFile', 'EmbeddedFiles', 'Filespec']);
const ENCRYPTION_NAMES = new Set(['Encrypt']);
const MIN_RATIO_CHECK_BYTES = 64 * 1024;
const MAX_PAGE_TREE_DEPTH = 64;
const MAX_PDF_RENDER_DIMENSION = 1600;
const DEFAULT_RENDER_WIDTH = 960;
const DEFAULT_RENDER_HEIGHT = 1242;
const MAX_EOF_TAIL_SEARCH = 1024;
const MAX_ASCII_DECODE_INPUT = 16 * 1024 * 1024;
class WorkerPdfError extends Error {
    code;
    status;
    constructor(code, message, status = 400) {
        super(message);
        this.code = code;
        this.status = status;
    }
}
// ---------------------------------------------------------------------------
// Lexer helpers (PDF syntax & name unescaping)
// ---------------------------------------------------------------------------
function isWhitespace(byte) {
    return byte === 0x00 || byte === 0x09 || byte === 0x0a || byte === 0x0c || byte === 0x0d || byte === 0x20;
}
function isDelimiter(byte) {
    return (byte === 0x28 || // (
        byte === 0x29 || // )
        byte === 0x3c || // <
        byte === 0x3e || // >
        byte === 0x5b || // [
        byte === 0x5d || // ]
        byte === 0x7b || // {
        byte === 0x7d || // }
        byte === 0x2f || // /
        byte === 0x25 // %
    );
}
function hexDigitValue(code) {
    if (code >= 0x30 && code <= 0x39)
        return code - 0x30;
    if (code >= 0x41 && code <= 0x46)
        return code - 0x37;
    if (code >= 0x61 && code <= 0x66)
        return code - 0x57;
    return -1;
}
function decodePdfName(rawName) {
    if (!rawName.includes('#')) {
        return rawName;
    }
    const bytes = [];
    for (let i = 0; i < rawName.length; i += 1) {
        const ch = rawName.charCodeAt(i);
        if (ch === 0x23 && i + 2 < rawName.length) {
            const hi = hexDigitValue(rawName.charCodeAt(i + 1));
            const lo = hexDigitValue(rawName.charCodeAt(i + 2));
            if (hi >= 0 && lo >= 0) {
                bytes.push((hi << 4) | lo);
                i += 2;
                continue;
            }
        }
        bytes.push(ch & 0xff);
    }
    return Buffer.from(bytes).toString('latin1');
}
function skipLiteralString(text, startIndex) {
    // startIndex points at '('
    let depth = 1;
    let i = startIndex + 1;
    while (i < text.length && depth > 0) {
        const ch = text.charCodeAt(i);
        if (ch === 0x5c) {
            // backslash escape
            i += 2;
            continue;
        }
        if (ch === 0x28)
            depth += 1;
        else if (ch === 0x29)
            depth -= 1;
        i += 1;
    }
    return i;
}
function skipComment(text, startIndex) {
    let i = startIndex + 1;
    while (i < text.length) {
        const ch = text.charCodeAt(i);
        if (ch === 0x0a || ch === 0x0d) {
            break;
        }
        i += 1;
    }
    return i;
}
function readPdfNameToken(text, slashIndex) {
    let i = slashIndex + 1;
    while (i < text.length) {
        const ch = text.charCodeAt(i);
        if (isWhitespace(ch) || isDelimiter(ch)) {
            break;
        }
        i += 1;
    }
    return { name: decodePdfName(text.slice(slashIndex + 1, i)), nextIndex: i };
}
function checkForbiddenName(name) {
    if (ENCRYPTION_NAMES.has(name)) {
        throw new WorkerPdfError('pdf_encrypted', 'Encrypted PDFs are not permitted', 400);
    }
    if (EMBEDDED_FILE_NAMES.has(name)) {
        throw new WorkerPdfError('pdf_embedded_file_rejected', `PDF contains forbidden embedded file feature /${name}`, 400);
    }
    if (ACTIVE_CONTENT_NAMES.has(name)) {
        throw new WorkerPdfError('pdf_active_content_rejected', `PDF contains forbidden active content feature /${name}`, 400);
    }
}
/**
 * Scan PDF dictionary / non-stream syntax for forbidden PDF name tokens while
 * skipping literal strings `(...)`, hex strings `<...>`, and comments `%...`.
 */
function scanTextForForbiddenNames(text) {
    let i = 0;
    const len = text.length;
    while (i < len) {
        const ch = text.charCodeAt(i);
        if (ch === 0x25) {
            i = skipComment(text, i);
            continue;
        }
        if (ch === 0x28) {
            i = skipLiteralString(text, i);
            continue;
        }
        if (ch === 0x3c) {
            if (i + 1 < len && text.charCodeAt(i + 1) === 0x3c) {
                i += 2;
                continue;
            }
            // Hex string <...>
            const end = text.indexOf('>', i + 1);
            if (end === -1)
                break;
            i = end + 1;
            continue;
        }
        if (ch === 0x2f) {
            const { name, nextIndex } = readPdfNameToken(text, i);
            if (name.length > 0) {
                checkForbiddenName(name);
            }
            i = nextIndex;
            continue;
        }
        i += 1;
    }
}
/**
 * Extract top-level dictionary entries from a PDF dictionary string (starting at `<<`).
 * Values are returned as raw PDF syntax substrings for structured inspection.
 */
function parseDictionaryEntries(dictText) {
    const entries = new Map();
    const trimmed = dictText.trim();
    const start = trimmed.indexOf('<<');
    if (start === -1) {
        return entries;
    }
    let i = start + 2;
    const len = trimmed.length;
    const skipWsAndComments = () => {
        while (i < len) {
            const ch = trimmed.charCodeAt(i);
            if (isWhitespace(ch)) {
                i += 1;
            }
            else if (ch === 0x25) {
                i = skipComment(trimmed, i);
            }
            else {
                break;
            }
        }
    };
    const readBalancedValue = () => {
        skipWsAndComments();
        const valStart = i;
        if (i >= len)
            return '';
        const ch = trimmed.charCodeAt(i);
        if (ch === 0x3c && i + 1 < len && trimmed.charCodeAt(i + 1) === 0x3c) {
            let depth = 1;
            i += 2;
            while (i < len && depth > 0) {
                const c = trimmed.charCodeAt(i);
                if (c === 0x25) {
                    i = skipComment(trimmed, i);
                }
                else if (c === 0x28) {
                    i = skipLiteralString(trimmed, i);
                }
                else if (c === 0x3c && i + 1 < len && trimmed.charCodeAt(i + 1) === 0x3c) {
                    depth += 1;
                    i += 2;
                }
                else if (c === 0x3e && i + 1 < len && trimmed.charCodeAt(i + 1) === 0x3e) {
                    depth -= 1;
                    i += 2;
                }
                else {
                    i += 1;
                }
            }
            return trimmed.slice(valStart, i);
        }
        if (ch === 0x5b) {
            let depth = 1;
            i += 1;
            while (i < len && depth > 0) {
                const c = trimmed.charCodeAt(i);
                if (c === 0x25) {
                    i = skipComment(trimmed, i);
                }
                else if (c === 0x28) {
                    i = skipLiteralString(trimmed, i);
                }
                else if (c === 0x5b) {
                    depth += 1;
                    i += 1;
                }
                else if (c === 0x5d) {
                    depth -= 1;
                    i += 1;
                }
                else {
                    i += 1;
                }
            }
            return trimmed.slice(valStart, i);
        }
        if (ch === 0x28) {
            i = skipLiteralString(trimmed, i);
            return trimmed.slice(valStart, i);
        }
        if (ch === 0x3c) {
            const end = trimmed.indexOf('>', i + 1);
            i = end === -1 ? len : end + 1;
            return trimmed.slice(valStart, i);
        }
        if (ch === 0x2f) {
            const { nextIndex } = readPdfNameToken(trimmed, i);
            i = nextIndex;
            return trimmed.slice(valStart, i);
        }
        // Read scalar token or indirect reference `N G R`.
        const readScalar = () => {
            skipWsAndComments();
            const s = i;
            while (i < len && !isWhitespace(trimmed.charCodeAt(i)) && !isDelimiter(trimmed.charCodeAt(i))) {
                i += 1;
            }
            return trimmed.slice(s, i);
        };
        const first = readScalar();
        if (/^\d+$/.test(first)) {
            const saved = i;
            const second = readScalar();
            if (/^\d+$/.test(second)) {
                const third = readScalar();
                if (third === 'R') {
                    return `${first} ${second} R`;
                }
            }
            i = saved;
        }
        return first;
    };
    while (i < len) {
        skipWsAndComments();
        if (i >= len)
            break;
        if (trimmed.charCodeAt(i) === 0x3e && i + 1 < len && trimmed.charCodeAt(i + 1) === 0x3e) {
            break;
        }
        if (trimmed.charCodeAt(i) !== 0x2f) {
            i += 1;
            continue;
        }
        const { name: key, nextIndex } = readPdfNameToken(trimmed, i);
        i = nextIndex;
        const value = readBalancedValue();
        if (key.length > 0 && !entries.has(key)) {
            entries.set(key, value);
        }
    }
    return entries;
}
function findMatchingDictEnd(text, openIndex) {
    let depth = 1;
    let i = openIndex + 2;
    const len = text.length;
    while (i < len && depth > 0) {
        const ch = text.charCodeAt(i);
        if (ch === 0x25) {
            i = skipComment(text, i);
            continue;
        }
        if (ch === 0x28) {
            i = skipLiteralString(text, i);
            continue;
        }
        if (ch === 0x3c && i + 1 < len && text.charCodeAt(i + 1) === 0x3c) {
            depth += 1;
            i += 2;
            continue;
        }
        if (ch === 0x3e && i + 1 < len && text.charCodeAt(i + 1) === 0x3e) {
            depth -= 1;
            i += 2;
            continue;
        }
        i += 1;
    }
    return depth === 0 ? i : -1;
}
function extractLeadingDict(bodyText) {
    let i = 0;
    while (i < bodyText.length) {
        const ch = bodyText.charCodeAt(i);
        if (isWhitespace(ch)) {
            i += 1;
        }
        else if (ch === 0x25) {
            i = skipComment(bodyText, i);
        }
        else {
            break;
        }
    }
    if (i + 1 < bodyText.length && bodyText.charCodeAt(i) === 0x3c && bodyText.charCodeAt(i + 1) === 0x3c) {
        const end = findMatchingDictEnd(bodyText, i);
        if (end !== -1) {
            return bodyText.slice(i, end);
        }
    }
    return '';
}
function parseIndirectRef(value) {
    if (!value)
        return null;
    const m = /^(\d+)\s+\d+\s+R$/.exec(value.trim());
    if (!m)
        return null;
    const num = Number(m[1]);
    return Number.isSafeInteger(num) && num >= 0 ? num : null;
}
function parseIndirectRefArray(value) {
    if (!value)
        return [];
    const trimmed = value.trim();
    if (!trimmed.startsWith('[') || !trimmed.endsWith(']')) {
        const single = parseIndirectRef(trimmed);
        return single !== null ? [single] : [];
    }
    const refs = [];
    const re = /(\d+)\s+\d+\s+R/g;
    let match;
    while ((match = re.exec(trimmed)) !== null) {
        const num = Number(match[1]);
        if (Number.isSafeInteger(num) && num >= 0) {
            refs.push(num);
        }
    }
    return refs;
}
function parseNameValue(value) {
    if (!value)
        return null;
    const trimmed = value.trim();
    if (!trimmed.startsWith('/'))
        return null;
    return readPdfNameToken(trimmed, 0).name;
}
function parseFilterList(value) {
    if (!value)
        return [];
    const trimmed = value.trim();
    if (trimmed.startsWith('/')) {
        const name = parseNameValue(trimmed);
        return name ? [name] : [];
    }
    if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
        const inner = trimmed.slice(1, -1);
        const filters = [];
        let i = 0;
        while (i < inner.length) {
            const ch = inner.charCodeAt(i);
            if (isWhitespace(ch)) {
                i += 1;
                continue;
            }
            if (ch === 0x2f) {
                const { name, nextIndex } = readPdfNameToken(inner, i);
                if (name.length > 0)
                    filters.push(name);
                i = nextIndex;
                continue;
            }
            i += 1;
        }
        return filters;
    }
    return [];
}
function parseNumberArray(value) {
    if (!value)
        return null;
    const trimmed = value.trim();
    if (!trimmed.startsWith('[') || !trimmed.endsWith(']'))
        return null;
    const parts = trimmed
        .slice(1, -1)
        .trim()
        .split(/\s+/)
        .filter((p) => p.length > 0);
    const nums = [];
    for (const part of parts) {
        if (!/^[+-]?(?:\d+\.?\d*|\.\d+)$/.test(part))
            return null;
        const n = Number(part);
        if (!Number.isFinite(n))
            return null;
        nums.push(n);
    }
    return nums;
}
function parseIntegerValue(value) {
    if (!value)
        return null;
    const trimmed = value.trim();
    if (!/^[+-]?\d+$/.test(trimmed))
        return null;
    const n = Number(trimmed);
    return Number.isSafeInteger(n) ? n : null;
}
// ---------------------------------------------------------------------------
// Bounded stream decoding & decompression bomb protection
// ---------------------------------------------------------------------------
function decodeAsciiHex(input, maxOutputBytes) {
    if (input.length > MAX_ASCII_DECODE_INPUT) {
        throw new WorkerPdfError('pdf_decompression_bomb', 'PDF ASCIIHex stream exceeds maximum size', 400);
    }
    const out = [];
    let highNibble = -1;
    for (let i = 0; i < input.length; i += 1) {
        const b = input[i];
        if (b === 0x3e)
            break; // '>'
        if (isWhitespace(b))
            continue;
        const val = hexDigitValue(b);
        if (val < 0) {
            throw new WorkerPdfError('corrupt_pdf', 'Invalid byte in PDF ASCIIHexDecode stream', 400);
        }
        if (highNibble < 0) {
            highNibble = val;
        }
        else {
            out.push((highNibble << 4) | val);
            highNibble = -1;
            if (out.length > maxOutputBytes) {
                throw new WorkerPdfError('pdf_decompression_bomb', 'PDF stream exceeds allowed decoded size', 400);
            }
        }
    }
    if (highNibble >= 0) {
        out.push(highNibble << 4);
    }
    return Buffer.from(out);
}
function decodeAscii85(input, maxOutputBytes) {
    if (input.length > MAX_ASCII_DECODE_INPUT) {
        throw new WorkerPdfError('pdf_decompression_bomb', 'PDF ASCII85 stream exceeds maximum size', 400);
    }
    const out = [];
    const tuple = [];
    for (let i = 0; i < input.length; i += 1) {
        const b = input[i];
        if (isWhitespace(b))
            continue;
        if (b === 0x7e)
            break; // '~>'
        if (b === 0x7a && tuple.length === 0) {
            // 'z' shorthand for 4 zero bytes
            if (out.length + 4 > maxOutputBytes) {
                throw new WorkerPdfError('pdf_decompression_bomb', 'PDF stream exceeds allowed decoded size', 400);
            }
            out.push(0, 0, 0, 0);
            continue;
        }
        if (b < 0x21 || b > 0x75) {
            throw new WorkerPdfError('corrupt_pdf', 'Invalid byte in PDF ASCII85Decode stream', 400);
        }
        tuple.push(b - 0x21);
        if (tuple.length === 5) {
            let value = 0;
            for (const digit of tuple) {
                value = value * 85 + digit;
            }
            if (value > 0xffffffff || out.length + 4 > maxOutputBytes) {
                throw new WorkerPdfError('pdf_decompression_bomb', 'PDF ASCII85Decode overflow or bomb', 400);
            }
            out.push((value >>> 24) & 0xff, (value >>> 16) & 0xff, (value >>> 8) & 0xff, value & 0xff);
            tuple.length = 0;
        }
    }
    if (tuple.length > 0) {
        if (tuple.length === 1) {
            throw new WorkerPdfError('corrupt_pdf', 'Truncated PDF ASCII85Decode tuple', 400);
        }
        const count = tuple.length;
        while (tuple.length < 5)
            tuple.push(84);
        let value = 0;
        for (const digit of tuple) {
            value = value * 85 + digit;
        }
        const emit = count - 1;
        if (out.length + emit > maxOutputBytes) {
            throw new WorkerPdfError('pdf_decompression_bomb', 'PDF stream exceeds allowed decoded size', 400);
        }
        for (let k = 0; k < emit; k += 1) {
            out.push((value >>> (24 - k * 8)) & 0xff);
        }
    }
    return Buffer.from(out);
}
function inflateBounded(compressed, limits, tracker) {
    const remaining = limits.maxTotalInflatedBytes - tracker.totalInflatedBytes;
    if (remaining <= 0) {
        throw new WorkerPdfError('pdf_decompression_bomb', 'PDF total inflated stream size exceeds maximum allowed limit', 400);
    }
    const outputCap = Math.min(limits.maxInflatedStreamBytes, remaining);
    let inflated;
    try {
        inflated = inflateSync(compressed, { maxOutputLength: outputCap });
    }
    catch (error) {
        const code = error.code;
        if (code === 'ERR_BUFFER_TOO_LARGE' || error instanceof RangeError) {
            throw new WorkerPdfError('pdf_decompression_bomb', 'PDF compressed stream exceeds maximum inflated size limit', 400);
        }
        throw new WorkerPdfError('corrupt_pdf', 'Corrupt FlateDecode stream in PDF', 400);
    }
    const ratio = inflated.length / Math.max(1, compressed.length);
    if (inflated.length > MIN_RATIO_CHECK_BYTES && ratio > limits.maxDecompressionRatio) {
        throw new WorkerPdfError('pdf_decompression_bomb', 'PDF compressed stream exceeds maximum decompression ratio', 400);
    }
    tracker.totalInflatedBytes += inflated.length;
    return inflated;
}
function decodePdfStream(rawStream, filters, limits, tracker, requireSupported) {
    if (filters.length === 0) {
        return rawStream;
    }
    let data = rawStream;
    for (const filter of filters) {
        if (filter === 'FlateDecode' || filter === 'Fl') {
            data = inflateBounded(data, limits, tracker);
        }
        else if (filter === 'ASCIIHexDecode' || filter === 'AHx') {
            const cap = Math.min(limits.maxInflatedStreamBytes, limits.maxTotalInflatedBytes - tracker.totalInflatedBytes);
            if (cap <= 0) {
                throw new WorkerPdfError('pdf_decompression_bomb', 'PDF stream exceeds allowed decoded size', 400);
            }
            data = decodeAsciiHex(data, cap);
            tracker.totalInflatedBytes += data.length;
        }
        else if (filter === 'ASCII85Decode' || filter === 'A85') {
            const cap = Math.min(limits.maxInflatedStreamBytes, limits.maxTotalInflatedBytes - tracker.totalInflatedBytes);
            if (cap <= 0) {
                throw new WorkerPdfError('pdf_decompression_bomb', 'PDF stream exceeds allowed decoded size', 400);
            }
            data = decodeAscii85(data, cap);
            tracker.totalInflatedBytes += data.length;
        }
        else if (requireSupported) {
            throw new WorkerPdfError('corrupt_pdf', `Unsupported filter /${filter} in PDF object stream`, 400);
        }
        else {
            return null;
        }
    }
    return data;
}
// ---------------------------------------------------------------------------
// Object parsing, /ObjStm unpacking, security inspection & page tree walk
// ---------------------------------------------------------------------------
function matchKeywordAt(buf, pos, keyword) {
    if (pos < 0 || pos + keyword.length > buf.length)
        return false;
    for (let i = 0; i < keyword.length; i += 1) {
        if (buf[pos + i] !== keyword.charCodeAt(i))
            return false;
    }
    return true;
}
function isTokenBoundary(buf, pos) {
    if (pos < 0 || pos >= buf.length)
        return true;
    const b = buf[pos];
    return isWhitespace(b) || isDelimiter(b);
}
function verifyHeaderAndTrailer(buf, maxBytes) {
    if (buf.length === 0) {
        throw new WorkerPdfError('corrupt_pdf', 'PDF payload is empty', 400);
    }
    if (buf.length > maxBytes) {
        throw new WorkerPdfError('attachment_too_large', `Attachment exceeds maximum decoded size of ${maxBytes} bytes`, 413);
    }
    const head = buf.subarray(0, Math.min(buf.length, 32)).toString('latin1');
    if (!PDF_HEADER_RE.test(head)) {
        throw new WorkerPdfError('invalid_pdf_signature', 'Attachment bytes do not start with a valid PDF header', 400);
    }
    const tailStart = Math.max(0, buf.length - MAX_EOF_TAIL_SEARCH);
    const tail = buf.subarray(tailStart).toString('latin1');
    const eofIdx = tail.lastIndexOf('%%EOF');
    if (eofIdx === -1) {
        throw new WorkerPdfError('corrupt_pdf', 'PDF is truncated or missing %%EOF marker', 400);
    }
    const afterEof = tail.slice(eofIdx + 5);
    if (!/^[\r\n \t]*$/.test(afterEof)) {
        throw new WorkerPdfError('corrupt_pdf', 'Unexpected trailing bytes after PDF %%EOF marker', 400);
    }
}
function findStreamKeyword(buf, start, limit) {
    let i = start;
    while (i < limit) {
        const ch = buf[i];
        if (ch === 0x25) {
            while (i < limit && buf[i] !== 0x0a && buf[i] !== 0x0d)
                i += 1;
            continue;
        }
        if (ch === 0x28) {
            let depth = 1;
            i += 1;
            while (i < limit && depth > 0) {
                if (buf[i] === 0x5c) {
                    i += 2;
                    continue;
                }
                if (buf[i] === 0x28)
                    depth += 1;
                else if (buf[i] === 0x29)
                    depth -= 1;
                i += 1;
            }
            continue;
        }
        if (ch === 0x73 && matchKeywordAt(buf, i, 'stream') && isTokenBoundary(buf, i - 1)) {
            const after = i + 6;
            if (after < limit && buf[after] === 0x0d && after + 1 < limit && buf[after + 1] === 0x0a) {
                return i;
            }
            if (after < limit && buf[after] === 0x0a) {
                return i;
            }
            if (after < limit && buf[after] === 0x0d) {
                return i;
            }
        }
        if (ch === 0x65 && matchKeywordAt(buf, i, 'endobj') && isTokenBoundary(buf, i - 1) && isTokenBoundary(buf, i + 6)) {
            return -1;
        }
        i += 1;
    }
    return -1;
}
function findEndObjKeyword(buf, start) {
    let i = start;
    while (i < buf.length) {
        const ch = buf[i];
        if (ch === 0x25) {
            while (i < buf.length && buf[i] !== 0x0a && buf[i] !== 0x0d)
                i += 1;
            continue;
        }
        if (ch === 0x28) {
            let depth = 1;
            i += 1;
            while (i < buf.length && depth > 0) {
                if (buf[i] === 0x5c) {
                    i += 2;
                    continue;
                }
                if (buf[i] === 0x28)
                    depth += 1;
                else if (buf[i] === 0x29)
                    depth -= 1;
                i += 1;
            }
            continue;
        }
        if (ch === 0x65 && matchKeywordAt(buf, i, 'endobj') && isTokenBoundary(buf, i - 1) && isTokenBoundary(buf, i + 6)) {
            return i;
        }
        i += 1;
    }
    return -1;
}
function findTopLevelTrailers(rawText) {
    const trailers = [];
    const re = /(?:^|[\r\n \t])trailer\s*<</g;
    let match;
    while ((match = re.exec(rawText)) !== null) {
        const openIdx = rawText.indexOf('<<', match.index);
        if (openIdx === -1)
            continue;
        const endIdx = findMatchingDictEnd(rawText, openIdx);
        if (endIdx !== -1) {
            trailers.push(rawText.slice(openIdx, endIdx));
        }
    }
    return trailers;
}
function parseTopLevelObjects(buf, maxObjects) {
    const objects = new Map();
    const trailers = [];
    let objectCount = 0;
    let pos = 0;
    const len = buf.length;
    while (pos < len) {
        // Check for top-level `trailer << ... >>`
        if (buf[pos] === 0x74 &&
            matchKeywordAt(buf, pos, 'trailer') &&
            isTokenBoundary(buf, pos - 1) &&
            isTokenBoundary(buf, pos + 7)) {
            let scan = pos + 7;
            while (scan < len && isWhitespace(buf[scan]))
                scan += 1;
            if (scan + 1 < len && buf[scan] === 0x3c && buf[scan + 1] === 0x3c) {
                const tailText = buf.subarray(scan, Math.min(len, scan + 16384)).toString('latin1');
                const end = findMatchingDictEnd(tailText, 0);
                if (end !== -1) {
                    const trailerDict = tailText.slice(0, end);
                    trailers.push(trailerDict);
                    pos = scan + end;
                    continue;
                }
            }
            pos += 7;
            continue;
        }
        // Match indirect object header: `<num> <gen> obj`
        const b = buf[pos];
        if (b >= 0x30 && b <= 0x39 && isTokenBoundary(buf, pos - 1)) {
            let cursor = pos;
            while (cursor < len && buf[cursor] >= 0x30 && buf[cursor] <= 0x39)
                cursor += 1;
            const objNumStr = buf.subarray(pos, cursor).toString('ascii');
            if (objNumStr.length > 0 && objNumStr.length <= 10 && cursor < len && isWhitespace(buf[cursor])) {
                let ws1 = cursor;
                while (ws1 < len && isWhitespace(buf[ws1]))
                    ws1 += 1;
                let genEnd = ws1;
                while (genEnd < len && buf[genEnd] >= 0x30 && buf[genEnd] <= 0x39)
                    genEnd += 1;
                const genStr = buf.subarray(ws1, genEnd).toString('ascii');
                if (genStr.length > 0 && genStr.length <= 6 && genEnd < len && isWhitespace(buf[genEnd])) {
                    let ws2 = genEnd;
                    while (ws2 < len && isWhitespace(buf[ws2]))
                        ws2 += 1;
                    if (matchKeywordAt(buf, ws2, 'obj') && isTokenBoundary(buf, ws2 + 3)) {
                        const objNum = Number(objNumStr);
                        if (!Number.isSafeInteger(objNum) || objNum < 0) {
                            throw new WorkerPdfError('corrupt_pdf', 'Invalid PDF object number', 400);
                        }
                        objectCount += 1;
                        if (objectCount > maxObjects) {
                            throw new WorkerPdfError('pdf_object_limit_exceeded', `PDF exceeds maximum object count of ${maxObjects}`, 400);
                        }
                        const bodyStart = ws2 + 3;
                        const streamKw = findStreamKeyword(buf, bodyStart, len);
                        if (streamKw !== -1) {
                            const preStreamText = buf.subarray(bodyStart, streamKw).toString('latin1');
                            const dictText = extractLeadingDict(preStreamText);
                            const dictEntries = parseDictionaryEntries(dictText);
                            let streamDataStart = streamKw + 6;
                            if (buf[streamDataStart] === 0x0d && buf[streamDataStart + 1] === 0x0a) {
                                streamDataStart += 2;
                            }
                            else if (buf[streamDataStart] === 0x0a || buf[streamDataStart] === 0x0d) {
                                streamDataStart += 1;
                            }
                            else {
                                throw new WorkerPdfError('corrupt_pdf', 'Malformed PDF stream keyword EOL', 400);
                            }
                            const directLength = parseIntegerValue(dictEntries.get('Length'));
                            let streamEnd = -1;
                            let afterEndStream = -1;
                            if (directLength !== null) {
                                if (directLength < 0 || streamDataStart + directLength > len) {
                                    throw new WorkerPdfError('corrupt_pdf', 'PDF stream /Length exceeds file bounds', 400);
                                }
                                let check = streamDataStart + directLength;
                                // Allow optional EOL before `endstream` per ISO 32000.
                                if (buf[check] === 0x0d && buf[check + 1] === 0x0a)
                                    check += 2;
                                else if (buf[check] === 0x0a || buf[check] === 0x0d)
                                    check += 1;
                                if (matchKeywordAt(buf, check, 'endstream') && isTokenBoundary(buf, check + 9)) {
                                    streamEnd = streamDataStart + directLength;
                                    afterEndStream = check + 9;
                                }
                                else {
                                    throw new WorkerPdfError('corrupt_pdf', 'PDF stream missing endstream at declared /Length', 400);
                                }
                            }
                            else {
                                const endStreamIdx = buf.indexOf('endstream', streamDataStart, 'ascii');
                                if (endStreamIdx === -1 || !isTokenBoundary(buf, endStreamIdx + 9)) {
                                    throw new WorkerPdfError('corrupt_pdf', 'PDF stream missing endstream keyword', 400);
                                }
                                streamEnd = endStreamIdx;
                                if (streamEnd > streamDataStart && buf[streamEnd - 1] === 0x0a) {
                                    streamEnd -= 1;
                                    if (streamEnd > streamDataStart && buf[streamEnd - 1] === 0x0d) {
                                        streamEnd -= 1;
                                    }
                                }
                                else if (streamEnd > streamDataStart && buf[streamEnd - 1] === 0x0d) {
                                    streamEnd -= 1;
                                }
                                afterEndStream = endStreamIdx + 9;
                            }
                            const endObjIdx = findEndObjKeyword(buf, afterEndStream);
                            if (endObjIdx === -1) {
                                throw new WorkerPdfError('corrupt_pdf', 'PDF stream object missing endobj keyword', 400);
                            }
                            const rawStream = buf.subarray(streamDataStart, streamEnd);
                            objects.set(objNum, {
                                objNum,
                                dictText,
                                bodyText: preStreamText,
                                rawStream,
                                fromObjStm: false,
                            });
                            pos = endObjIdx + 6;
                            continue;
                        }
                        const endObjIdx = findEndObjKeyword(buf, bodyStart);
                        if (endObjIdx === -1) {
                            throw new WorkerPdfError('corrupt_pdf', 'PDF object missing endobj keyword', 400);
                        }
                        const bodyText = buf.subarray(bodyStart, endObjIdx).toString('latin1');
                        const dictText = extractLeadingDict(bodyText);
                        objects.set(objNum, {
                            objNum,
                            dictText,
                            bodyText,
                            rawStream: null,
                            fromObjStm: false,
                        });
                        pos = endObjIdx + 6;
                        continue;
                    }
                }
            }
        }
        pos += 1;
    }
    if (trailers.length === 0) {
        // Fallback regex scan for trailers inside unusual whitespace layouts.
        trailers.push(...findTopLevelTrailers(buf.toString('latin1')));
    }
    return { objects, trailers, objectCount };
}
function unpackObjectStreams(objects, initialObjectCount, limits, tracker) {
    let totalObjects = initialObjectCount;
    const objStmEntries = [];
    for (const obj of objects.values()) {
        if (obj.rawStream !== null) {
            objStmEntries.push(obj);
        }
    }
    for (const obj of objStmEntries) {
        if (!obj.rawStream)
            continue;
        const dict = parseDictionaryEntries(obj.dictText);
        const typeName = parseNameValue(dict.get('Type'));
        const filters = parseFilterList(dict.get('Filter'));
        if (typeName === 'ObjStm') {
            const n = parseIntegerValue(dict.get('N'));
            const first = parseIntegerValue(dict.get('First'));
            if (n === null || first === null || n < 0 || first < 0) {
                throw new WorkerPdfError('corrupt_pdf', 'Invalid /N or /First in PDF /ObjStm', 400);
            }
            totalObjects += n;
            if (totalObjects > limits.maxObjects) {
                throw new WorkerPdfError('pdf_object_limit_exceeded', `PDF exceeds maximum object count of ${limits.maxObjects}`, 400);
            }
            const decoded = decodePdfStream(obj.rawStream, filters, limits, tracker, true);
            if (!decoded || first > decoded.length) {
                throw new WorkerPdfError('corrupt_pdf', 'Invalid decoded bounds in PDF /ObjStm', 400);
            }
            const headerText = decoded.subarray(0, first).toString('latin1');
            const headerNums = headerText.trim().length > 0 ? headerText.trim().split(/\s+/) : [];
            if (headerNums.length < n * 2) {
                throw new WorkerPdfError('corrupt_pdf', 'Truncated header table in PDF /ObjStm', 400);
            }
            const pairs = [];
            for (let i = 0; i < n; i += 1) {
                const numStr = headerNums[i * 2];
                const offStr = headerNums[i * 2 + 1];
                if (!/^\d+$/.test(numStr) || !/^\d+$/.test(offStr)) {
                    throw new WorkerPdfError('corrupt_pdf', 'Malformed entry in PDF /ObjStm header', 400);
                }
                const innerObjNum = Number(numStr);
                const relOffset = Number(offStr);
                if (!Number.isSafeInteger(innerObjNum) || !Number.isSafeInteger(relOffset) || first + relOffset > decoded.length) {
                    throw new WorkerPdfError('corrupt_pdf', 'Out-of-bounds offset in PDF /ObjStm header', 400);
                }
                pairs.push({ objNum: innerObjNum, relOffset });
            }
            for (let i = 0; i < pairs.length; i += 1) {
                const current = pairs[i];
                const absStart = first + current.relOffset;
                const absEnd = i + 1 < pairs.length ? first + pairs[i + 1].relOffset : decoded.length;
                if (absEnd < absStart || absEnd > decoded.length) {
                    throw new WorkerPdfError('corrupt_pdf', 'Non-monotonic object offsets in PDF /ObjStm', 400);
                }
                const innerBody = decoded.subarray(absStart, absEnd).toString('latin1');
                // Inspect every compressed object body for forbidden features (JS, embedded files, encryption, etc.).
                scanTextForForbiddenNames(innerBody);
                const innerDict = extractLeadingDict(innerBody);
                // Guard against nested /ObjStm tricks.
                if (innerDict) {
                    const innerEntries = parseDictionaryEntries(innerDict);
                    if (parseNameValue(innerEntries.get('Type')) === 'ObjStm') {
                        throw new WorkerPdfError('corrupt_pdf', 'Nested /ObjStm inside PDF object stream is rejected', 400);
                    }
                }
                // Top-level objects override compressed ones only if newer; store for lookup.
                if (!objects.has(current.objNum)) {
                    objects.set(current.objNum, {
                        objNum: current.objNum,
                        dictText: innerDict,
                        bodyText: innerBody,
                        rawStream: null,
                        fromObjStm: true,
                    });
                }
            }
            continue;
        }
        // For non-ObjStm streams with FlateDecode/ASCII filters, inflate bounded to catch decompression bombs.
        if (filters.some((f) => f === 'FlateDecode' || f === 'Fl')) {
            decodePdfStream(obj.rawStream, filters, limits, tracker, false);
        }
    }
}
function parseMediaBox(value) {
    const nums = parseNumberArray(value);
    if (!nums || nums.length !== 4)
        return null;
    const [x0, y0, x1, y1] = nums;
    if (x1 <= x0 || y1 <= y0)
        return null;
    return [x0, y0, x1, y1];
}
function findRootCatalogObjNum(objects, trailers) {
    // Check classic trailers first (last trailer wins for incremental updates).
    for (let i = trailers.length - 1; i >= 0; i -= 1) {
        const dict = parseDictionaryEntries(trailers[i]);
        const rootRef = parseIndirectRef(dict.get('Root'));
        if (rootRef !== null && objects.has(rootRef)) {
            return rootRef;
        }
    }
    // Check cross-reference streams (/Type /XRef).
    let xrefRoot = null;
    for (const obj of objects.values()) {
        if (!obj.dictText)
            continue;
        const dict = parseDictionaryEntries(obj.dictText);
        if (parseNameValue(dict.get('Type')) === 'XRef') {
            const rootRef = parseIndirectRef(dict.get('Root'));
            if (rootRef !== null && objects.has(rootRef)) {
                xrefRoot = rootRef;
            }
        }
    }
    if (xrefRoot !== null) {
        return xrefRoot;
    }
    // Fallback: locate a unique /Type /Catalog object only if trailer/xref structure is present.
    for (const obj of objects.values()) {
        if (!obj.dictText)
            continue;
        const dict = parseDictionaryEntries(obj.dictText);
        if (parseNameValue(dict.get('Type')) === 'Catalog') {
            return obj.objNum;
        }
    }
    throw new WorkerPdfError('corrupt_pdf', 'PDF is missing a valid /Catalog root object', 400);
}
function collectPages(objects, rootCatalogObjNum, maxPages) {
    const catalog = objects.get(rootCatalogObjNum);
    if (!catalog) {
        throw new WorkerPdfError('corrupt_pdf', 'PDF root catalog object is missing', 400);
    }
    const catalogDict = parseDictionaryEntries(catalog.dictText);
    const catalogType = parseNameValue(catalogDict.get('Type'));
    if (catalogType !== null && catalogType !== 'Catalog') {
        throw new WorkerPdfError('corrupt_pdf', 'PDF root object is not a /Catalog', 400);
    }
    const pagesRootNum = parseIndirectRef(catalogDict.get('Pages'));
    if (pagesRootNum === null) {
        throw new WorkerPdfError('corrupt_pdf', 'PDF catalog is missing /Pages reference', 400);
    }
    const pagesRoot = objects.get(pagesRootNum);
    if (!pagesRoot) {
        throw new WorkerPdfError('corrupt_pdf', 'PDF /Pages root object is missing', 400);
    }
    const pagesRootDict = parseDictionaryEntries(pagesRoot.dictText);
    const declaredCount = parseIntegerValue(pagesRootDict.get('Count'));
    const visited = new Set();
    const pages = [];
    const defaultMediaBox = [0, 0, 612, 792];
    const walk = (objNum, inheritedMediaBox, inheritedRotate, depth) => {
        if (depth > MAX_PAGE_TREE_DEPTH) {
            throw new WorkerPdfError('corrupt_pdf', 'PDF page tree nesting depth exceeded', 400);
        }
        if (visited.has(objNum)) {
            throw new WorkerPdfError('corrupt_pdf', 'PDF page tree contains a cycle', 400);
        }
        visited.add(objNum);
        const obj = objects.get(objNum);
        if (!obj) {
            throw new WorkerPdfError('corrupt_pdf', 'PDF page tree references a missing object', 400);
        }
        const dict = parseDictionaryEntries(obj.dictText);
        const nodeType = parseNameValue(dict.get('Type'));
        const nodeMediaBox = parseMediaBox(dict.get('MediaBox')) ?? inheritedMediaBox;
        const nodeRotateRaw = parseIntegerValue(dict.get('Rotate'));
        const nodeRotate = nodeRotateRaw !== null ? ((nodeRotateRaw % 360) + 360) % 360 : inheritedRotate;
        if (nodeType === 'Pages') {
            const kids = parseIndirectRefArray(dict.get('Kids'));
            for (const kidObjNum of kids) {
                walk(kidObjNum, nodeMediaBox, nodeRotate, depth + 1);
            }
            return;
        }
        if (nodeType === 'Page') {
            pages.push({
                obj,
                mediaBox: parseMediaBox(dict.get('CropBox')) ?? nodeMediaBox,
                rotate: nodeRotate,
            });
            if (pages.length > maxPages) {
                throw new WorkerPdfError('pdf_page_limit_exceeded', `PDF exceeds maximum allowed page count of ${maxPages}`, 400);
            }
            return;
        }
        throw new WorkerPdfError('corrupt_pdf', 'PDF page tree contains an invalid node type', 400);
    };
    walk(pagesRootNum, defaultMediaBox, 0, 0);
    if (pages.length === 0) {
        throw new WorkerPdfError('corrupt_pdf', 'PDF contains zero pages', 400);
    }
    if (declaredCount !== null && declaredCount !== pages.length) {
        throw new WorkerPdfError('corrupt_pdf', 'PDF /Pages /Count does not match actual page count', 400);
    }
    return pages;
}
function inspectAndParsePdf(buf, limits) {
    verifyHeaderAndTrailer(buf, limits.maxBytes);
    const { objects, trailers, objectCount } = parseTopLevelObjects(buf, limits.maxObjects);
    if (objects.size === 0) {
        throw new WorkerPdfError('corrupt_pdf', 'PDF contains no valid indirect objects', 400);
    }
    // Require either classic `xref` table keyword (not `startxref`) or `/Type /XRef` stream.
    const hasXrefStream = [...objects.values()].some((o) => {
        if (!o.dictText)
            return false;
        return parseNameValue(parseDictionaryEntries(o.dictText).get('Type')) === 'XRef';
    });
    const hasClassicXref = /(?:^|[\r\n \t])xref(?:[\r\n \t]|$)/.test(buf.toString('latin1'));
    if (!hasClassicXref && !hasXrefStream) {
        throw new WorkerPdfError('corrupt_pdf', 'PDF is missing cross-reference structure', 400);
    }
    // Scan all trailer dictionaries and top-level non-stream bodies / stream dictionaries
    // for forbidden features BEFORE unpacking or accepting.
    for (const trailer of trailers) {
        scanTextForForbiddenNames(trailer);
    }
    for (const obj of objects.values()) {
        scanTextForForbiddenNames(obj.bodyText);
    }
    const tracker = { totalInflatedBytes: 0 };
    unpackObjectStreams(objects, objectCount, limits, tracker);
    const rootCatalogObjNum = findRootCatalogObjNum(objects, trailers);
    const pages = collectPages(objects, rootCatalogObjNum, limits.maxPages);
    return {
        objects,
        pages,
        totalInflatedBytes: tracker.totalInflatedBytes,
    };
}
// ---------------------------------------------------------------------------
// Content-stream text extraction
// ---------------------------------------------------------------------------
function decodePdfLiteralString(raw) {
    const bytes = [];
    for (let i = 0; i < raw.length; i += 1) {
        const ch = raw.charCodeAt(i);
        if (ch !== 0x5c) {
            bytes.push(ch & 0xff);
            continue;
        }
        i += 1;
        if (i >= raw.length)
            break;
        const esc = raw.charCodeAt(i);
        if (esc === 0x6e)
            bytes.push(0x0a); // \n
        else if (esc === 0x72)
            bytes.push(0x0d); // \r
        else if (esc === 0x74)
            bytes.push(0x09); // \t
        else if (esc === 0x62)
            bytes.push(0x08); // \b
        else if (esc === 0x66)
            bytes.push(0x0c); // \f
        else if (esc === 0x28 || esc === 0x29 || esc === 0x5c)
            bytes.push(esc);
        else if (esc === 0x0d) {
            if (i + 1 < raw.length && raw.charCodeAt(i + 1) === 0x0a)
                i += 1;
        }
        else if (esc === 0x0a) {
            // line continuation
        }
        else if (esc >= 0x30 && esc <= 0x37) {
            let oct = raw[i];
            if (i + 1 < raw.length && raw.charCodeAt(i + 1) >= 0x30 && raw.charCodeAt(i + 1) <= 0x37) {
                oct += raw[i + 1];
                i += 1;
                if (i + 1 < raw.length && raw.charCodeAt(i + 1) >= 0x30 && raw.charCodeAt(i + 1) <= 0x37) {
                    oct += raw[i + 1];
                    i += 1;
                }
            }
            bytes.push(parseInt(oct, 8) & 0xff);
        }
        else {
            bytes.push(esc & 0xff);
        }
    }
    return decodePdfStringBytes(Buffer.from(bytes));
}
function decodePdfHexString(raw) {
    const cleaned = raw.replace(/[\r\n \t\f]/g, '');
    const padded = cleaned.length % 2 === 1 ? `${cleaned}0` : cleaned;
    const bytes = [];
    for (let i = 0; i + 1 < padded.length; i += 2) {
        const hi = hexDigitValue(padded.charCodeAt(i));
        const lo = hexDigitValue(padded.charCodeAt(i + 1));
        if (hi < 0 || lo < 0)
            break;
        bytes.push((hi << 4) | lo);
    }
    return decodePdfStringBytes(Buffer.from(bytes));
}
function decodePdfStringBytes(bytes) {
    if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
        let out = '';
        for (let i = 2; i + 1 < bytes.length; i += 2) {
            out += String.fromCharCode((bytes[i] << 8) | bytes[i + 1]);
        }
        return out;
    }
    return bytes.toString('latin1');
}
function extractTextFromContentStream(content) {
    const lines = [];
    let currentLine = '';
    const flushLine = () => {
        const normalized = currentLine.replace(/[\r\t]+/g, ' ').replace(/\s+$/g, '');
        if (normalized.length > 0) {
            lines.push(normalized);
        }
        currentLine = '';
    };
    const operands = [];
    let inText = false;
    let i = 0;
    const len = content.length;
    while (i < len) {
        const ch = content.charCodeAt(i);
        if (isWhitespace(ch)) {
            i += 1;
            continue;
        }
        if (ch === 0x25) {
            i = skipComment(content, i);
            continue;
        }
        if (ch === 0x28) {
            const end = skipLiteralString(content, i);
            const decoded = decodePdfLiteralString(content.slice(i + 1, Math.max(i + 1, end - 1)));
            operands.push({ kind: 'string', value: decoded });
            i = end;
            continue;
        }
        if (ch === 0x3c) {
            if (i + 1 < len && content.charCodeAt(i + 1) === 0x3c) {
                const end = findMatchingDictEnd(content, i);
                i = end === -1 ? len : end;
                operands.length = 0;
                continue;
            }
            const end = content.indexOf('>', i + 1);
            if (end === -1)
                break;
            const decoded = decodePdfHexString(content.slice(i + 1, end));
            operands.push({ kind: 'string', value: decoded });
            i = end + 1;
            continue;
        }
        if (ch === 0x5b) {
            const values = [];
            let depth = 1;
            i += 1;
            while (i < len && depth > 0) {
                const c = content.charCodeAt(i);
                if (isWhitespace(c)) {
                    i += 1;
                    continue;
                }
                if (c === 0x28) {
                    const end = skipLiteralString(content, i);
                    values.push(decodePdfLiteralString(content.slice(i + 1, Math.max(i + 1, end - 1))));
                    i = end;
                    continue;
                }
                if (c === 0x3c && !(i + 1 < len && content.charCodeAt(i + 1) === 0x3c)) {
                    const end = content.indexOf('>', i + 1);
                    if (end === -1)
                        break;
                    values.push(decodePdfHexString(content.slice(i + 1, end)));
                    i = end + 1;
                    continue;
                }
                if (c === 0x5b) {
                    depth += 1;
                    i += 1;
                    continue;
                }
                if (c === 0x5d) {
                    depth -= 1;
                    i += 1;
                    continue;
                }
                // Kerning number inside TJ array: large negative offset implies space.
                const numStart = i;
                while (i < len && !isWhitespace(content.charCodeAt(i)) && !isDelimiter(content.charCodeAt(i))) {
                    i += 1;
                }
                const token = content.slice(numStart, i);
                const kern = Number(token);
                if (Number.isFinite(kern) && kern < -120) {
                    values.push(' ');
                }
            }
            operands.push({ kind: 'array', values });
            continue;
        }
        if (ch === 0x2f) {
            const { name, nextIndex } = readPdfNameToken(content, i);
            operands.push({ kind: 'other', value: `/${name}` });
            i = nextIndex;
            continue;
        }
        const tokStart = i;
        while (i < len && !isWhitespace(content.charCodeAt(i)) && !isDelimiter(content.charCodeAt(i))) {
            i += 1;
        }
        const token = content.slice(tokStart, i);
        if (token === 'BT') {
            inText = true;
            operands.length = 0;
        }
        else if (token === 'ET') {
            if (inText)
                flushLine();
            inText = false;
            operands.length = 0;
        }
        else if (inText && token === 'Tj') {
            const last = operands[operands.length - 1];
            if (last?.kind === 'string') {
                currentLine += last.value;
            }
            operands.length = 0;
        }
        else if (inText && token === 'TJ') {
            const last = operands[operands.length - 1];
            if (last?.kind === 'array') {
                currentLine += last.values.join('');
            }
            operands.length = 0;
        }
        else if (inText && (token === "'" || token === '"')) {
            flushLine();
            const last = operands[operands.length - 1];
            if (last?.kind === 'string') {
                currentLine += last.value;
            }
            operands.length = 0;
        }
        else if (inText && (token === 'Td' || token === 'TD' || token === 'T*')) {
            if (currentLine.length > 0) {
                const lastOp = operands[operands.length - 1];
                const ty = token === 'T*' ? -1 : operands.length >= 2 && lastOp && lastOp.kind !== 'array' ? Number(lastOp.value) : 0;
                if (token === 'T*' || (Number.isFinite(ty) && Math.abs(ty) > 0.5)) {
                    flushLine();
                }
                else if (!currentLine.endsWith(' ')) {
                    currentLine += ' ';
                }
            }
            operands.length = 0;
        }
        else if (inText && token === 'Tm') {
            if (currentLine.length > 0) {
                flushLine();
            }
            operands.length = 0;
        }
        else if (token === 'q' || token === 'Q' || token === 'cm' || token === 'Tf' || token === 'rg' || token === 'RG' || token === 'g' || token === 'G' || token === 're' || token === 'f' || token === 'S' || token === 'B' || token === 'Do') {
            operands.length = 0;
        }
        else {
            operands.push({ kind: 'other', value: token });
            if (operands.length > 16)
                operands.shift();
        }
    }
    flushLine();
    return lines;
}
function extractPageTextLines(doc, page, limits) {
    const dict = parseDictionaryEntries(page.obj.dictText);
    const contentRefs = parseIndirectRefArray(dict.get('Contents'));
    if (contentRefs.length === 0) {
        return [];
    }
    const tracker = { totalInflatedBytes: doc.totalInflatedBytes };
    const chunks = [];
    for (const refNum of contentRefs) {
        const contentObj = doc.objects.get(refNum);
        if (!contentObj || !contentObj.rawStream)
            continue;
        const contentDict = parseDictionaryEntries(contentObj.dictText);
        const filters = parseFilterList(contentDict.get('Filter'));
        const decoded = decodePdfStream(contentObj.rawStream, filters, limits, tracker, false);
        if (decoded) {
            chunks.push(decoded.toString('latin1'));
        }
    }
    if (chunks.length === 0) {
        return [];
    }
    return extractTextFromContentStream(chunks.join('\n'));
}
// ---------------------------------------------------------------------------
// Minimal built-in 5x7 ASCII bitmap font & pure TypeScript PNG encoder
// ---------------------------------------------------------------------------
// Each glyph is 7 rows of 5 bits (MSB on the left, 0x10..0x01).
const FONT_5X7 = Object.freeze({
    ' ': [0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00],
    '!': [0x04, 0x04, 0x04, 0x04, 0x04, 0x00, 0x04],
    '"': [0x0a, 0x0a, 0x00, 0x00, 0x00, 0x00, 0x00],
    '#': [0x0a, 0x0a, 0x1f, 0x0a, 0x1f, 0x0a, 0x0a],
    $: [0x04, 0x0f, 0x14, 0x0e, 0x05, 0x1e, 0x04],
    '%': [0x18, 0x19, 0x02, 0x04, 0x08, 0x13, 0x03],
    '&': [0x0c, 0x12, 0x14, 0x08, 0x15, 0x12, 0x0d],
    "'": [0x04, 0x04, 0x00, 0x00, 0x00, 0x00, 0x00],
    '(': [0x02, 0x04, 0x08, 0x08, 0x08, 0x04, 0x02],
    ')': [0x08, 0x04, 0x02, 0x02, 0x02, 0x04, 0x08],
    '*': [0x00, 0x04, 0x15, 0x0e, 0x15, 0x04, 0x00],
    '+': [0x00, 0x04, 0x04, 0x1f, 0x04, 0x04, 0x00],
    ',': [0x00, 0x00, 0x00, 0x00, 0x04, 0x04, 0x08],
    '-': [0x00, 0x00, 0x00, 0x1f, 0x00, 0x00, 0x00],
    '.': [0x00, 0x00, 0x00, 0x00, 0x00, 0x0c, 0x0c],
    '/': [0x00, 0x01, 0x02, 0x04, 0x08, 0x10, 0x00],
    '0': [0x0e, 0x11, 0x13, 0x15, 0x19, 0x11, 0x0e],
    '1': [0x04, 0x0c, 0x04, 0x04, 0x04, 0x04, 0x0e],
    '2': [0x0e, 0x11, 0x01, 0x02, 0x04, 0x08, 0x1f],
    '3': [0x1f, 0x02, 0x04, 0x02, 0x01, 0x11, 0x0e],
    '4': [0x02, 0x06, 0x0a, 0x12, 0x1f, 0x02, 0x02],
    '5': [0x1f, 0x10, 0x1e, 0x01, 0x01, 0x11, 0x0e],
    '6': [0x06, 0x08, 0x10, 0x1e, 0x11, 0x11, 0x0e],
    '7': [0x1f, 0x01, 0x02, 0x04, 0x08, 0x08, 0x08],
    '8': [0x0e, 0x11, 0x11, 0x0e, 0x11, 0x11, 0x0e],
    '9': [0x0e, 0x11, 0x11, 0x0f, 0x01, 0x02, 0x0c],
    ':': [0x00, 0x0c, 0x0c, 0x00, 0x0c, 0x0c, 0x00],
    ';': [0x00, 0x04, 0x04, 0x00, 0x04, 0x04, 0x08],
    '<': [0x02, 0x04, 0x08, 0x10, 0x08, 0x04, 0x02],
    '=': [0x00, 0x00, 0x1f, 0x00, 0x1f, 0x00, 0x00],
    '>': [0x08, 0x04, 0x02, 0x01, 0x02, 0x04, 0x08],
    '?': [0x0e, 0x11, 0x01, 0x02, 0x04, 0x00, 0x04],
    '@': [0x0e, 0x11, 0x01, 0x0d, 0x15, 0x15, 0x0e],
    A: [0x0e, 0x11, 0x11, 0x1f, 0x11, 0x11, 0x11],
    B: [0x1e, 0x11, 0x11, 0x1e, 0x11, 0x11, 0x1e],
    C: [0x0e, 0x11, 0x10, 0x10, 0x10, 0x11, 0x0e],
    D: [0x1c, 0x12, 0x11, 0x11, 0x11, 0x12, 0x1c],
    E: [0x1f, 0x10, 0x10, 0x1e, 0x10, 0x10, 0x1f],
    F: [0x1f, 0x10, 0x10, 0x1e, 0x10, 0x10, 0x10],
    G: [0x0e, 0x11, 0x10, 0x17, 0x11, 0x11, 0x0f],
    H: [0x11, 0x11, 0x11, 0x1f, 0x11, 0x11, 0x11],
    I: [0x0e, 0x04, 0x04, 0x04, 0x04, 0x04, 0x0e],
    J: [0x07, 0x02, 0x02, 0x02, 0x02, 0x12, 0x0c],
    K: [0x11, 0x12, 0x14, 0x18, 0x14, 0x12, 0x11],
    L: [0x10, 0x10, 0x10, 0x10, 0x10, 0x10, 0x1f],
    M: [0x11, 0x1b, 0x15, 0x15, 0x11, 0x11, 0x11],
    N: [0x11, 0x11, 0x19, 0x15, 0x13, 0x11, 0x11],
    O: [0x0e, 0x11, 0x11, 0x11, 0x11, 0x11, 0x0e],
    P: [0x1e, 0x11, 0x11, 0x1e, 0x10, 0x10, 0x10],
    Q: [0x0e, 0x11, 0x11, 0x11, 0x15, 0x12, 0x0d],
    R: [0x1e, 0x11, 0x11, 0x1e, 0x14, 0x12, 0x11],
    S: [0x0f, 0x10, 0x10, 0x0e, 0x01, 0x01, 0x1e],
    T: [0x1f, 0x04, 0x04, 0x04, 0x04, 0x04, 0x04],
    U: [0x11, 0x11, 0x11, 0x11, 0x11, 0x11, 0x0e],
    V: [0x11, 0x11, 0x11, 0x11, 0x11, 0x0a, 0x04],
    W: [0x11, 0x11, 0x11, 0x15, 0x15, 0x15, 0x0a],
    X: [0x11, 0x11, 0x0a, 0x04, 0x0a, 0x11, 0x11],
    Y: [0x11, 0x11, 0x11, 0x0a, 0x04, 0x04, 0x04],
    Z: [0x1f, 0x01, 0x02, 0x04, 0x08, 0x10, 0x1f],
    '[': [0x0e, 0x08, 0x08, 0x08, 0x08, 0x08, 0x0e],
    '\\': [0x00, 0x10, 0x08, 0x04, 0x02, 0x01, 0x00],
    ']': [0x0e, 0x02, 0x02, 0x02, 0x02, 0x02, 0x0e],
    '^': [0x04, 0x0a, 0x11, 0x00, 0x00, 0x00, 0x00],
    _: [0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x1f],
    '`': [0x08, 0x04, 0x02, 0x00, 0x00, 0x00, 0x00],
    a: [0x00, 0x00, 0x0e, 0x01, 0x0f, 0x11, 0x0f],
    b: [0x10, 0x10, 0x16, 0x19, 0x11, 0x11, 0x1e],
    c: [0x00, 0x00, 0x0e, 0x10, 0x10, 0x11, 0x0e],
    d: [0x01, 0x01, 0x0d, 0x13, 0x11, 0x11, 0x0f],
    e: [0x00, 0x00, 0x0e, 0x11, 0x1f, 0x10, 0x0e],
    f: [0x06, 0x09, 0x08, 0x1c, 0x08, 0x08, 0x08],
    g: [0x00, 0x0f, 0x11, 0x11, 0x0f, 0x01, 0x0e],
    h: [0x10, 0x10, 0x16, 0x19, 0x11, 0x11, 0x11],
    i: [0x04, 0x00, 0x0c, 0x04, 0x04, 0x04, 0x0e],
    j: [0x02, 0x00, 0x06, 0x02, 0x02, 0x12, 0x0c],
    k: [0x10, 0x10, 0x12, 0x14, 0x18, 0x14, 0x12],
    l: [0x0c, 0x04, 0x04, 0x04, 0x04, 0x04, 0x0e],
    m: [0x00, 0x00, 0x1a, 0x15, 0x15, 0x11, 0x11],
    n: [0x00, 0x00, 0x16, 0x19, 0x11, 0x11, 0x11],
    o: [0x00, 0x00, 0x0e, 0x11, 0x11, 0x11, 0x0e],
    p: [0x00, 0x00, 0x1e, 0x11, 0x1e, 0x10, 0x10],
    q: [0x00, 0x00, 0x0d, 0x13, 0x0f, 0x01, 0x01],
    r: [0x00, 0x00, 0x16, 0x19, 0x10, 0x10, 0x10],
    s: [0x00, 0x00, 0x0e, 0x10, 0x0e, 0x01, 0x1e],
    t: [0x08, 0x08, 0x1c, 0x08, 0x08, 0x09, 0x06],
    u: [0x00, 0x00, 0x11, 0x11, 0x11, 0x13, 0x0d],
    v: [0x00, 0x00, 0x11, 0x11, 0x11, 0x0a, 0x04],
    w: [0x00, 0x00, 0x11, 0x11, 0x15, 0x15, 0x0a],
    x: [0x00, 0x00, 0x11, 0x0a, 0x04, 0x0a, 0x11],
    y: [0x00, 0x00, 0x11, 0x11, 0x0f, 0x01, 0x0e],
    z: [0x00, 0x00, 0x1f, 0x02, 0x04, 0x08, 0x1f],
    '{': [0x02, 0x04, 0x04, 0x08, 0x04, 0x04, 0x02],
    '|': [0x04, 0x04, 0x04, 0x04, 0x04, 0x04, 0x04],
    '}': [0x08, 0x04, 0x04, 0x02, 0x04, 0x04, 0x08],
    '~': [0x00, 0x00, 0x08, 0x15, 0x02, 0x00, 0x00],
});
const UNKNOWN_GLYPH = [0x1f, 0x11, 0x11, 0x11, 0x11, 0x11, 0x1f];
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
function pngChunk(type, data) {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length, 0);
    const typeAndData = Buffer.concat([Buffer.from(type, 'ascii'), data]);
    let crc = 0xffffffff;
    for (let i = 0; i < typeAndData.length; i += 1) {
        crc = CRC32_TABLE[(crc ^ typeAndData[i]) & 0xff] ^ (crc >>> 8);
    }
    const crcBuf = Buffer.alloc(4);
    crcBuf.writeUInt32BE((crc ^ 0xffffffff) >>> 0, 0);
    return Buffer.concat([len, typeAndData, crcBuf]);
}
function encodeRgbPng(width, height, pixels) {
    const stride = width * 3;
    const raw = Buffer.alloc((stride + 1) * height);
    for (let y = 0; y < height; y += 1) {
        const rowOut = y * (stride + 1);
        raw[rowOut] = 0; // filter type None
        const rowIn = y * stride;
        raw.set(pixels.subarray(rowIn, rowIn + stride), rowOut + 1);
    }
    const ihdr = Buffer.alloc(13);
    ihdr.writeUInt32BE(width, 0);
    ihdr.writeUInt32BE(height, 4);
    ihdr[8] = 8; // bit depth
    ihdr[9] = 2; // RGB truecolor
    ihdr[10] = 0;
    ihdr[11] = 0;
    ihdr[12] = 0;
    const compressed = deflateSync(raw, { level: 6 });
    return Buffer.concat([
        PNG_SIGNATURE,
        pngChunk('IHDR', ihdr),
        pngChunk('IDAT', compressed),
        pngChunk('IEND', Buffer.alloc(0)),
    ]);
}
function fillRect(pixels, canvasWidth, canvasHeight, x, y, w, h, r, g, b) {
    const x0 = Math.max(0, Math.floor(x));
    const y0 = Math.max(0, Math.floor(y));
    const x1 = Math.min(canvasWidth, Math.floor(x + w));
    const y1 = Math.min(canvasHeight, Math.floor(y + h));
    for (let py = y0; py < y1; py += 1) {
        let idx = (py * canvasWidth + x0) * 3;
        for (let px = x0; px < x1; px += 1) {
            pixels[idx] = r;
            pixels[idx + 1] = g;
            pixels[idx + 2] = b;
            idx += 3;
        }
    }
}
function drawText(pixels, canvasWidth, canvasHeight, text, startX, startY, scale, r, g, b) {
    const advance = 6 * scale;
    let x = startX;
    for (let i = 0; i < text.length; i += 1) {
        if (x + 5 * scale > canvasWidth)
            break;
        const ch = text[i];
        const code = ch.charCodeAt(0);
        const glyph = ch === ' '
            ? FONT_5X7[' ']
            : code >= 0x20 && code <= 0x7e
                ? FONT_5X7[ch] ?? UNKNOWN_GLYPH
                : UNKNOWN_GLYPH;
        for (let row = 0; row < 7; row += 1) {
            const bits = glyph[row];
            if (bits === 0)
                continue;
            for (let col = 0; col < 5; col += 1) {
                if ((bits & (0x10 >> col)) !== 0) {
                    fillRect(pixels, canvasWidth, canvasHeight, x + col * scale, startY + row * scale, scale, scale, r, g, b);
                }
            }
        }
        x += advance;
    }
}
function wrapLines(lines, maxCols) {
    const result = [];
    const cap = Math.max(8, maxCols);
    for (const rawLine of lines) {
        const trimmed = rawLine.trimEnd();
        if (trimmed.length <= cap) {
            result.push(trimmed);
            continue;
        }
        let remaining = trimmed;
        while (remaining.length > cap) {
            let splitAt = remaining.lastIndexOf(' ', cap);
            if (splitAt <= 0)
                splitAt = cap;
            result.push(remaining.slice(0, splitAt).trimEnd());
            remaining = remaining.slice(splitAt).trimStart();
        }
        if (remaining.length > 0) {
            result.push(remaining);
        }
    }
    return result;
}
function computeRenderDimensions(mediaBox, rotate, maxWidth, maxHeight) {
    const safeMaxW = Math.min(MAX_PDF_RENDER_DIMENSION, Math.max(1, Math.floor(maxWidth)));
    const safeMaxH = Math.min(MAX_PDF_RENDER_DIMENSION, Math.max(1, Math.floor(maxHeight)));
    const rawW = Math.max(1, mediaBox[2] - mediaBox[0]);
    const rawH = Math.max(1, mediaBox[3] - mediaBox[1]);
    const swapped = rotate === 90 || rotate === 270;
    const ptWidth = swapped ? rawH : rawW;
    const ptHeight = swapped ? rawW : rawH;
    const scale = Math.min(safeMaxW / ptWidth, safeMaxH / ptHeight);
    const width = Math.min(safeMaxW, Math.max(1, Math.round(ptWidth * scale)));
    const height = Math.min(safeMaxH, Math.max(1, Math.round(ptHeight * scale)));
    return { width, height, ptWidth: Math.round(ptWidth), ptHeight: Math.round(ptHeight) };
}
function renderPageToPng(doc, pageNumber, maxWidth, maxHeight, limits) {
    const pageCount = doc.pages.length;
    if (!Number.isInteger(pageNumber) || pageNumber < 1 || pageNumber > pageCount) {
        throw new WorkerPdfError('pdf_page_out_of_range', `Requested PDF page ${pageNumber} is out of range (1..${pageCount})`, 400);
    }
    const page = doc.pages[pageNumber - 1];
    const { width, height, ptWidth, ptHeight } = computeRenderDimensions(page.mediaBox, page.rotate, maxWidth, maxHeight);
    const pixels = new Uint8Array(width * height * 3);
    // Outer frame background (#eef2f6)
    fillRect(pixels, width, height, 0, 0, width, height, 0xee, 0xf2, 0xf6);
    const margin = Math.max(4, Math.min(20, Math.floor(Math.min(width, height) * 0.03)));
    const sheetX = margin;
    const sheetY = margin;
    const sheetW = Math.max(1, width - margin * 2);
    const sheetH = Math.max(1, height - margin * 2);
    // Subtle page border (#cbd5e1) and crisp white paper surface (#ffffff)
    fillRect(pixels, width, height, sheetX - 1, sheetY - 1, sheetW + 2, sheetH + 2, 0xcb, 0xd5, 0xe1);
    fillRect(pixels, width, height, sheetX, sheetY, sheetW, sheetH, 0xff, 0xff, 0xff);
    const scale = width >= 640 ? 2 : 1;
    const padX = Math.max(6, Math.min(36, Math.floor(sheetW * 0.05)));
    const headerH = Math.max(16, Math.min(56, 14 * scale + 16));
    // Header bar (#1e293b)
    fillRect(pixels, width, height, sheetX, sheetY, sheetW, Math.min(headerH, sheetH), 0x1e, 0x29, 0x3b);
    const headerTextY = sheetY + Math.max(2, Math.floor((Math.min(headerH, sheetH) - 7 * scale) / 2));
    const headerLeft = `PDF  Page ${pageNumber} / ${pageCount}`;
    drawText(pixels, width, height, headerLeft, sheetX + padX, headerTextY, scale, 0xf8, 0xfa, 0xfc);
    const headerRight = `${ptWidth}x${ptHeight} pt`;
    const rightWidth = headerRight.length * 6 * scale;
    if (sheetW - padX * 2 > headerLeft.length * 6 * scale + rightWidth + 12) {
        drawText(pixels, width, height, headerRight, sheetX + sheetW - padX - rightWidth, headerTextY, scale, 0x94, 0xa3, 0xb8);
    }
    // Footer rule and label
    const footerH = Math.max(14, Math.min(40, 7 * scale + 16));
    const footerY = sheetY + sheetH - footerH;
    if (footerY > sheetY + headerH + 8) {
        fillRect(pixels, width, height, sheetX + padX, footerY, Math.max(1, sheetW - padX * 2), 1, 0xe2, 0xe8, 0xf0);
        const footerLabel = `Page ${pageNumber} of ${pageCount}`;
        const footerLabelW = footerLabel.length * 6 * 1;
        drawText(pixels, width, height, footerLabel, sheetX + Math.max(padX, Math.floor((sheetW - footerLabelW) / 2)), footerY + Math.max(3, Math.floor((footerH - 7) / 2)), 1, 0x64, 0x74, 0x8b);
    }
    // Content area text rendering
    const contentTop = sheetY + headerH + Math.max(8, Math.floor(10 * scale));
    const contentBottom = Math.max(contentTop, footerY - 8);
    const contentW = Math.max(1, sheetW - padX * 2);
    const lineAdvance = 11 * scale;
    const maxCols = Math.floor(contentW / (6 * scale));
    const extracted = extractPageTextLines(doc, page, limits);
    if (extracted.length === 0) {
        const emptyMsg = '(No extractable text on this page)';
        const msgScale = emptyMsg.length * 6 * scale <= contentW ? scale : 1;
        const msgX = sheetX + Math.max(padX, Math.floor((sheetW - emptyMsg.length * 6 * msgScale) / 2));
        const msgY = contentTop + Math.max(0, Math.floor((contentBottom - contentTop - 7 * msgScale) / 2));
        drawText(pixels, width, height, emptyMsg, msgX, msgY, msgScale, 0x64, 0x74, 0x8b);
    }
    else {
        const wrapped = wrapLines(extracted, maxCols);
        let y = contentTop;
        for (const line of wrapped) {
            if (y + 7 * scale > contentBottom)
                break;
            drawText(pixels, width, height, line, sheetX + padX, y, scale, 0x0f, 0x17, 0x2a);
            y += lineAdvance;
        }
    }
    return { width, height, png: encodeRgbPng(width, height, pixels) };
}
// ---------------------------------------------------------------------------
// Worker entrypoint
// ---------------------------------------------------------------------------
function runWorker(input) {
    const buf = Buffer.from(input.bytes.buffer, input.bytes.byteOffset, input.bytes.byteLength);
    const limits = {
        maxBytes: input.maxBytes,
        maxPages: input.maxPages,
        maxObjects: input.maxObjects,
        maxInflatedStreamBytes: input.maxInflatedStreamBytes,
        maxTotalInflatedBytes: input.maxTotalInflatedBytes,
        maxDecompressionRatio: input.maxDecompressionRatio,
    };
    const doc = inspectAndParsePdf(buf, limits);
    if (input.mode === 'inspect') {
        const sha256 = createHash('sha256').update(buf).digest('hex');
        return {
            ok: true,
            mode: 'inspect',
            metadata: {
                mimeType: 'application/pdf',
                pageCount: doc.pages.length,
                sizeBytes: buf.length,
                sha256,
            },
        };
    }
    if (input.mode === 'renderPage') {
        const maxWidth = Number.isFinite(input.maxWidth) && input.maxWidth > 0 ? input.maxWidth : DEFAULT_RENDER_WIDTH;
        const maxHeight = Number.isFinite(input.maxHeight) && input.maxHeight > 0 ? input.maxHeight : DEFAULT_RENDER_HEIGHT;
        const { width, height, png } = renderPageToPng(doc, input.pageNumber, maxWidth, maxHeight, limits);
        const sha256 = createHash('sha256').update(png).digest('hex');
        const outBytes = new Uint8Array(png.byteLength);
        outBytes.set(png);
        return {
            ok: true,
            mode: 'renderPage',
            page: {
                pageNumber: input.pageNumber,
                pageCount: doc.pages.length,
                mimeType: 'image/png',
                width,
                height,
                bytes: outBytes,
                sha256,
            },
        };
    }
    throw new WorkerPdfError('pdf_render_failed', 'Unknown PDF worker mode', 400);
}
if (parentPort) {
    try {
        const result = runWorker(workerData);
        if (result.mode === 'renderPage') {
            parentPort.postMessage(result, [result.page.bytes.buffer]);
        }
        else {
            parentPort.postMessage(result);
        }
    }
    catch (error) {
        const failure = error instanceof WorkerPdfError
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
                message: 'PDF processing failed',
            };
        parentPort.postMessage(failure);
    }
}
