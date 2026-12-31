import {
  AttachmentValidationError,
  MAX_ATTACHMENT_BYTES,
  MAX_ATTACHMENT_FILENAME_LENGTH,
} from './types.ts';

const STRICT_BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/;
const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f]/gu;
const RESERVED_DISPLAY_NAMES = new Set(['.', '..']);

function base64CharValue(code: number): number {
  if (code >= 65 && code <= 90) return code - 65; // A-Z
  if (code >= 97 && code <= 122) return code - 71; // a-z
  if (code >= 48 && code <= 57) return code + 4; // 0-9
  if (code === 43) return 62; // +
  if (code === 47) return 63; // /
  return -1;
}

function truncateUtf16Safe(value: string, maxUnits: number): string {
  if (value.length <= maxUnits) {
    return value;
  }
  let end = maxUnits;
  if (end > 0) {
    const code = value.charCodeAt(end - 1);
    if (code >= 0xd800 && code <= 0xdbff) {
      end -= 1;
    }
  }
  return value.slice(0, end);
}

/**
 * Strictly decode RFC 4648 standard Base64 without whitespace, URL-safe chars,
 * malformed padding, non-canonical trailing bits, or payloads exceeding `maxDecodedBytes`.
 */
export function decodeStrictBase64(
  input: string,
  maxDecodedBytes: number = MAX_ATTACHMENT_BYTES,
): Buffer {
  if (typeof input !== 'string' || input.length === 0) {
    throw new AttachmentValidationError(
      'invalid_attachment_base64',
      'Attachment contentBase64 must be a non-empty string',
      400,
    );
  }

  if (!Number.isInteger(maxDecodedBytes) || maxDecodedBytes < 1) {
    throw new RangeError('maxDecodedBytes must be a positive integer');
  }

  // Pre-check encoded length before running regex or allocating a decoded Buffer.
  const maxEncodedLength = Math.ceil(maxDecodedBytes / 3) * 4;
  if (input.length > maxEncodedLength) {
    throw new AttachmentValidationError(
      'attachment_too_large',
      `Attachment exceeds maximum decoded size of ${maxDecodedBytes} bytes`,
      413,
    );
  }

  if (input.length % 4 !== 0 || !STRICT_BASE64_RE.test(input)) {
    throw new AttachmentValidationError(
      'invalid_attachment_base64',
      'Attachment contentBase64 is not valid canonical Base64',
      400,
    );
  }

  const padding = input.endsWith('==') ? 2 : input.endsWith('=') ? 1 : 0;
  const expectedDecodedLength = (input.length / 4) * 3 - padding;

  if (expectedDecodedLength > maxDecodedBytes) {
    throw new AttachmentValidationError(
      'attachment_too_large',
      `Attachment exceeds maximum decoded size of ${maxDecodedBytes} bytes`,
      413,
    );
  }

  if (expectedDecodedLength <= 0) {
    throw new AttachmentValidationError(
      'invalid_attachment_base64',
      'Attachment contentBase64 decodes to empty content',
      400,
    );
  }

  // Reject non-zero unused trailing padding bits (RFC 4648 Section 3.5).
  if (padding === 1) {
    const val = base64CharValue(input.charCodeAt(input.length - 2));
    if (val < 0 || (val & 0x03) !== 0) {
      throw new AttachmentValidationError(
        'invalid_attachment_base64',
        'Attachment contentBase64 has non-canonical padding bits',
        400,
      );
    }
  } else if (padding === 2) {
    const val = base64CharValue(input.charCodeAt(input.length - 3));
    if (val < 0 || (val & 0x0f) !== 0) {
      throw new AttachmentValidationError(
        'invalid_attachment_base64',
        'Attachment contentBase64 has non-canonical padding bits',
        400,
      );
    }
  }

  const decoded = Buffer.from(input, 'base64');
  if (decoded.length !== expectedDecodedLength) {
    throw new AttachmentValidationError(
      'invalid_attachment_base64',
      'Attachment contentBase64 decoded length mismatch',
      400,
    );
  }

  if (decoded.length > maxDecodedBytes) {
    throw new AttachmentValidationError(
      'attachment_too_large',
      `Attachment exceeds maximum decoded size of ${maxDecodedBytes} bytes`,
      413,
    );
  }

  return decoded;
}

/**
 * Sanitize caller-supplied filename strictly for display. The returned value must
 * never be used to construct filesystem paths.
 */
export function sanitizeDisplayFilename(
  raw: string,
  fallback: string = 'attachment',
  maxLength: number = MAX_ATTACHMENT_FILENAME_LENGTH,
): string {
  if (typeof raw !== 'string') {
    return fallback;
  }

  // Strip null bytes and control characters first.
  const withoutControls = raw.replace(CONTROL_CHARS_RE, '');

  // Split on any POSIX or Windows path separator and keep the last non-traversal segment.
  const segments = withoutControls.split(/[/\\]+/).filter((seg) => seg.trim().length > 0);
  let candidate = '';
  for (let i = segments.length - 1; i >= 0; i -= 1) {
    const seg = segments[i]!.trim();
    if (seg.length > 0 && !RESERVED_DISPLAY_NAMES.has(seg)) {
      candidate = seg;
      break;
    }
  }

  // Remove any remaining ".." sequences inside the filename itself.
  while (candidate.includes('..')) {
    candidate = candidate.replaceAll('..', '');
  }

  candidate = candidate.trim();
  if (candidate.length === 0 || RESERVED_DISPLAY_NAMES.has(candidate)) {
    return fallback;
  }

  const bounded = truncateUtf16Safe(candidate, maxLength).trim();
  if (bounded.length === 0 || RESERVED_DISPLAY_NAMES.has(bounded)) {
    return fallback;
  }

  return bounded;
}
