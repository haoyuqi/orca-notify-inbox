export class StrictJsonError extends Error {
    kind;
    constructor(kind) {
        super(kind === 'duplicate_key'
            ? 'Duplicate JSON key'
            : kind === 'forbidden_key'
                ? 'Forbidden JSON key'
                : 'Invalid JSON');
        this.name = 'StrictJsonError';
        this.kind = kind;
    }
}
const MAX_JSON_DEPTH = 32;
export function parseStrictJson(raw) {
    let index = 0;
    const length = raw.length;
    function skipWhitespace() {
        while (index < length) {
            const code = raw.charCodeAt(index);
            if (code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0d) {
                index += 1;
            }
            else {
                break;
            }
        }
    }
    function scanString(decode) {
        if (raw.charCodeAt(index) !== 0x22) {
            throw new StrictJsonError('invalid_json');
        }
        const start = index;
        index += 1;
        let hasEscape = false;
        while (index < length) {
            const code = raw.charCodeAt(index);
            if (code === 0x22) {
                index += 1;
                if (!decode)
                    return '';
                if (!hasEscape)
                    return raw.slice(start + 1, index - 1);
                try {
                    return JSON.parse(raw.slice(start, index));
                }
                catch {
                    throw new StrictJsonError('invalid_json');
                }
            }
            if (code === 0x5c) {
                hasEscape = true;
                index += 2;
                if (index > length)
                    throw new StrictJsonError('invalid_json');
                continue;
            }
            if (code < 0x20)
                throw new StrictJsonError('invalid_json');
            index += 1;
        }
        throw new StrictJsonError('invalid_json');
    }
    function scanLiteral(expected) {
        if (!raw.startsWith(expected, index)) {
            throw new StrictJsonError('invalid_json');
        }
        index += expected.length;
    }
    function scanNumber() {
        const start = index;
        if (raw.charCodeAt(index) === 0x2d)
            index += 1;
        if (index >= length)
            throw new StrictJsonError('invalid_json');
        if (raw.charCodeAt(index) === 0x30) {
            index += 1;
        }
        else if (raw.charCodeAt(index) >= 0x31 && raw.charCodeAt(index) <= 0x39) {
            while (index < length && raw.charCodeAt(index) >= 0x30 && raw.charCodeAt(index) <= 0x39) {
                index += 1;
            }
        }
        else {
            throw new StrictJsonError('invalid_json');
        }
        if (raw.charCodeAt(index) === 0x2e) {
            index += 1;
            const fracStart = index;
            while (index < length && raw.charCodeAt(index) >= 0x30 && raw.charCodeAt(index) <= 0x39) {
                index += 1;
            }
            if (index === fracStart)
                throw new StrictJsonError('invalid_json');
        }
        const exp = raw.charCodeAt(index);
        if (exp === 0x65 || exp === 0x45) {
            index += 1;
            const sign = raw.charCodeAt(index);
            if (sign === 0x2b || sign === 0x2d)
                index += 1;
            const expStart = index;
            while (index < length && raw.charCodeAt(index) >= 0x30 && raw.charCodeAt(index) <= 0x39) {
                index += 1;
            }
            if (index === expStart)
                throw new StrictJsonError('invalid_json');
        }
        if (index === start)
            throw new StrictJsonError('invalid_json');
    }
    function scanValue(depth) {
        if (depth > MAX_JSON_DEPTH)
            throw new StrictJsonError('invalid_json');
        skipWhitespace();
        if (index >= length)
            throw new StrictJsonError('invalid_json');
        const code = raw.charCodeAt(index);
        if (code === 0x7b) {
            index += 1;
            skipWhitespace();
            if (raw.charCodeAt(index) === 0x7d) {
                index += 1;
                return;
            }
            const keys = new Set();
            for (;;) {
                skipWhitespace();
                const key = scanString(true);
                if (key === '__proto__')
                    throw new StrictJsonError('forbidden_key');
                if (keys.has(key))
                    throw new StrictJsonError('duplicate_key');
                keys.add(key);
                skipWhitespace();
                if (raw.charCodeAt(index) !== 0x3a)
                    throw new StrictJsonError('invalid_json');
                index += 1;
                scanValue(depth + 1);
                skipWhitespace();
                const sep = raw.charCodeAt(index);
                if (sep === 0x2c) {
                    index += 1;
                    continue;
                }
                if (sep === 0x7d) {
                    index += 1;
                    return;
                }
                throw new StrictJsonError('invalid_json');
            }
        }
        if (code === 0x5b) {
            index += 1;
            skipWhitespace();
            if (raw.charCodeAt(index) === 0x5d) {
                index += 1;
                return;
            }
            for (;;) {
                scanValue(depth + 1);
                skipWhitespace();
                const sep = raw.charCodeAt(index);
                if (sep === 0x2c) {
                    index += 1;
                    continue;
                }
                if (sep === 0x5d) {
                    index += 1;
                    return;
                }
                throw new StrictJsonError('invalid_json');
            }
        }
        if (code === 0x22) {
            scanString(false);
            return;
        }
        if (code === 0x74) {
            scanLiteral('true');
            return;
        }
        if (code === 0x66) {
            scanLiteral('false');
            return;
        }
        if (code === 0x6e) {
            scanLiteral('null');
            return;
        }
        if (code === 0x2d || (code >= 0x30 && code <= 0x39)) {
            scanNumber();
            return;
        }
        throw new StrictJsonError('invalid_json');
    }
    scanValue(0);
    skipWhitespace();
    if (index !== length)
        throw new StrictJsonError('invalid_json');
    try {
        return JSON.parse(raw);
    }
    catch {
        throw new StrictJsonError('invalid_json');
    }
}
