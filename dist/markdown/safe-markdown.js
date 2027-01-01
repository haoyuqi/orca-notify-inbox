import { DEFAULT_MAX_MARKDOWN_BLOCKS, DEFAULT_MAX_MARKDOWN_INPUT_CHARS, DEFAULT_MAX_MARKDOWN_INLINE_NODES, DEFAULT_MAX_MARKDOWN_NESTING_DEPTH, DEFAULT_MAX_MARKDOWN_URL_LENGTH, } from "./types.js";
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;
const FORMAT_CHAR_RE = /[\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/;
const SCHEME_PREFIX_RE = /^(https?|mailto):/i;
const SAFE_CODE_LANG_RE = /^[A-Za-z0-9_+-]{1,32}$/;
const HEADING_RE = /^(#{1,6})(?:[ \t]+(.*?))?[ \t]*$/;
const HR_RE = /^[ ]{0,3}(?:(\*[ \t]*){3,}|(-[ \t]*){3,}|(_[ \t]*){3,})$/;
const FENCE_OPEN_RE = /^[ ]{0,3}(`{3,})([^`]*)$/;
const BLOCKQUOTE_RE = /^[ ]{0,3}>[ ]?(.*)$/;
const UNORDERED_LIST_RE = /^([ ]{0,3})([-*+])[ \t]+(.*)$/;
const ORDERED_LIST_RE = /^([ ]{0,3})(\d{1,9})[.)][ \t]+(.*)$/;
const CLASS_PREFIX_RE = /^[a-z][a-z0-9-]{0,31}$/;
/**
 * Wrapping-safe stylesheet for rendered notification Markdown. Uses logical
 * properties for RTL compatibility and neutral custom properties for light/dark
 * themes.
 */
export const SAFE_MARKDOWN_CSS = [
    '.oni-md {',
    '  min-width: 0;',
    '  max-width: 100%;',
    '  overflow-wrap: anywhere;',
    '  word-break: break-word;',
    '  line-height: 1.5;',
    '}',
    '.oni-md-plain {',
    '  white-space: pre-wrap;',
    '  overflow-wrap: anywhere;',
    '  word-break: break-word;',
    '}',
    '.oni-md-heading {',
    '  margin: 0.75em 0 0.35em;',
    '  font-weight: 600;',
    '  line-height: 1.3;',
    '  overflow-wrap: anywhere;',
    '  word-break: break-word;',
    '}',
    '.oni-md-heading:first-child { margin-top: 0; }',
    '.oni-md-p { margin: 0 0 0.6em; overflow-wrap: anywhere; word-break: break-word; }',
    '.oni-md-p:last-child { margin-bottom: 0; }',
    '.oni-md-code-block {',
    '  margin: 0 0 0.6em;',
    '  padding: 8px 10px;',
    '  max-width: 100%;',
    '  overflow-x: auto;',
    '  border-radius: 6px;',
    '  border: 1px solid var(--border, rgba(128, 128, 128, 0.24));',
    '  background: var(--surface, rgba(128, 128, 128, 0.12));',
    '  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;',
    '  font-size: 12px;',
    '  line-height: 1.45;',
    '  white-space: pre;',
    '}',
    '.oni-md-code {',
    '  padding: 1px 4px;',
    '  border-radius: 4px;',
    '  background: var(--surface, rgba(128, 128, 128, 0.16));',
    '  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;',
    '  font-size: 0.92em;',
    '  overflow-wrap: anywhere;',
    '  word-break: break-word;',
    '}',
    '.oni-md-quote {',
    '  margin: 0 0 0.6em;',
    '  padding-inline-start: 10px;',
    '  border-inline-start: 3px solid var(--border, rgba(128, 128, 128, 0.4));',
    '  color: var(--muted, inherit);',
    '  overflow-wrap: anywhere;',
    '  word-break: break-word;',
    '}',
    '.oni-md-list {',
    '  margin: 0 0 0.6em;',
    '  padding-inline-start: 1.4em;',
    '  overflow-wrap: anywhere;',
    '  word-break: break-word;',
    '}',
    '.oni-md-list-item { margin: 0.2em 0; }',
    '.oni-md-hr {',
    '  margin: 0.75em 0;',
    '  border: 0;',
    '  border-top: 1px solid var(--border, rgba(128, 128, 128, 0.3));',
    '}',
    '.oni-md-link {',
    '  color: var(--accent, #2563eb);',
    '  text-decoration: underline;',
    '  overflow-wrap: anywhere;',
    '  word-break: break-word;',
    '}',
    '.oni-md-link:focus-visible {',
    '  outline: 2px solid var(--accent, #2563eb);',
    '  outline-offset: 2px;',
    '  border-radius: 2px;',
    '}',
    '.oni-md-image-placeholder {',
    '  display: inline;',
    '  color: var(--muted, inherit);',
    '  font-style: italic;',
    '  overflow-wrap: anywhere;',
    '  word-break: break-word;',
    '}',
].join('\n');
export function escapeHtml(value) {
    return value
        .replaceAll('&', '&amp;')
        .replaceAll('<', '&lt;')
        .replaceAll('>', '&gt;')
        .replaceAll('"', '&quot;')
        .replaceAll("'", '&#39;');
}
export function escapeHtmlAttribute(value) {
    return escapeHtml(value);
}
function normalizeLineEndings(input) {
    return input.replaceAll('\r\n', '\n').replaceAll('\r', '\n');
}
function truncateUtf16Safe(value, maxUnits) {
    if (maxUnits <= 0) {
        return { text: '', truncated: value.length > 0 };
    }
    if (value.length <= maxUnits) {
        return { text: value, truncated: false };
    }
    let end = maxUnits;
    const lastCode = value.charCodeAt(end - 1);
    if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
        end -= 1;
    }
    return { text: value.slice(0, end), truncated: true };
}
function sanitizeCodeLanguage(rawInfo) {
    const token = rawInfo.trim().split(/\s+/)[0] ?? '';
    return SAFE_CODE_LANG_RE.test(token) ? token : null;
}
function resolveClassPrefix(rawPrefix) {
    if (rawPrefix !== undefined && CLASS_PREFIX_RE.test(rawPrefix)) {
        return rawPrefix;
    }
    return 'oni-md';
}
function resolveLimit(value, fallback) {
    if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
        return Math.floor(value);
    }
    return fallback;
}
/**
 * Strictly validates Markdown link destinations. Allows only explicit
 * `https:`, `http:`, and `mailto:` URLs without control/format characters or
 * obfuscated schemes. Returns `null` for all rejected destinations.
 */
export function sanitizeMarkdownUrl(rawUrl, maxUrlLength = DEFAULT_MAX_MARKDOWN_URL_LENGTH) {
    if (typeof rawUrl !== 'string') {
        return null;
    }
    const limit = resolveLimit(maxUrlLength, DEFAULT_MAX_MARKDOWN_URL_LENGTH);
    const trimmed = rawUrl.trim();
    if (trimmed.length === 0 || trimmed.length > limit) {
        return null;
    }
    if (CONTROL_CHAR_RE.test(trimmed) || FORMAT_CHAR_RE.test(trimmed)) {
        return null;
    }
    if (trimmed.startsWith('//') || trimmed.startsWith('\\\\')) {
        return null;
    }
    const schemeMatch = SCHEME_PREFIX_RE.exec(trimmed);
    if (!schemeMatch) {
        return null;
    }
    const scheme = schemeMatch[1].toLowerCase();
    if ((scheme === 'http' || scheme === 'https') && !/^https?:\/\//i.test(trimmed)) {
        return null;
    }
    if (scheme === 'mailto' && !/^mailto:[^\s/?#]/i.test(trimmed)) {
        return null;
    }
    if (/\s/.test(trimmed)) {
        return null;
    }
    let parsed;
    try {
        parsed = new URL(trimmed);
    }
    catch {
        return null;
    }
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:' && parsed.protocol !== 'mailto:') {
        return null;
    }
    if ((parsed.protocol === 'https:' || parsed.protocol === 'http:') && parsed.hostname.length === 0) {
        return null;
    }
    if (parsed.protocol === 'mailto:' && parsed.pathname.length === 0) {
        return null;
    }
    const normalized = parsed.href;
    if (normalized.length > limit || CONTROL_CHAR_RE.test(normalized)) {
        return null;
    }
    return normalized;
}
class MarkdownLimitError extends Error {
    reason;
    constructor(reason) {
        super(reason);
        this.reason = reason;
    }
}
function recordBlock(ctx) {
    ctx.blockCount += 1;
    if (ctx.blockCount > ctx.maxBlocks) {
        throw new MarkdownLimitError('too_many_blocks');
    }
}
function recordInline(ctx) {
    ctx.inlineCount += 1;
    if (ctx.inlineCount > ctx.maxInlineNodes) {
        throw new MarkdownLimitError('inline_limit');
    }
}
function isWordChar(ch) {
    if (!ch) {
        return false;
    }
    return /^[A-Za-z0-9]$/.test(ch);
}
function findClosingInlineDelimiter(text, start, delimiter, requireWordBoundary) {
    const len = delimiter.length;
    for (let i = start; i <= text.length - len; i += 1) {
        if (text[i] === '\\' && i + 1 < text.length) {
            i += 1;
            continue;
        }
        if (text.startsWith(delimiter, i)) {
            if (requireWordBoundary && isWordChar(text[i + len])) {
                continue;
            }
            if (i > start) {
                return i;
            }
        }
    }
    return -1;
}
function findMatchingBracket(text, openIndex) {
    let depth = 0;
    for (let i = openIndex; i < text.length; i += 1) {
        const ch = text[i];
        if (ch === '\\' && i + 1 < text.length) {
            i += 1;
            continue;
        }
        if (ch === '[') {
            depth += 1;
        }
        else if (ch === ']') {
            depth -= 1;
            if (depth === 0) {
                return i;
            }
        }
    }
    return -1;
}
function findMatchingParen(text, openIndex) {
    let depth = 0;
    for (let i = openIndex; i < text.length; i += 1) {
        const ch = text[i];
        if (ch === '\\' && i + 1 < text.length) {
            i += 1;
            continue;
        }
        if (ch === '(') {
            depth += 1;
        }
        else if (ch === ')') {
            depth -= 1;
            if (depth === 0) {
                return i;
            }
        }
    }
    return -1;
}
function appendPlainText(out, value, ctx) {
    if (value.length === 0) {
        return;
    }
    const prev = out[out.length - 1];
    if (prev && prev.type === 'text') {
        out[out.length - 1] = { type: 'text', value: prev.value + value };
        return;
    }
    recordInline(ctx);
    out.push({ type: 'text', value });
}
function flattenInlineText(nodes) {
    let result = '';
    for (const node of nodes) {
        switch (node.type) {
            case 'text':
            case 'code':
                result += node.value;
                break;
            case 'image_placeholder':
                result += formatImagePlaceholder(node.alt);
                break;
            case 'linebreak':
                result += '\n';
                break;
            case 'strong':
            case 'em':
            case 'del':
            case 'link':
                result += flattenInlineText(node.children);
                break;
        }
    }
    return result;
}
function formatImagePlaceholder(alt) {
    const cleaned = alt.replace(/\s+/g, ' ').trim();
    return cleaned.length > 0 ? `[image: ${cleaned}]` : '[image]';
}
function parseInlines(text, ctx, depth) {
    if (depth > ctx.maxNestingDepth) {
        throw new MarkdownLimitError('nesting_limit');
    }
    const out = [];
    let i = 0;
    while (i < text.length) {
        const ch = text[i];
        // Backslash escape for punctuation
        if (ch === '\\' && i + 1 < text.length && /[\\`*_{}[\]()#+\-.!~<>|]/.test(text[i + 1])) {
            appendPlainText(out, text[i + 1], ctx);
            i += 2;
            continue;
        }
        // Hard line break (embedded newline inside paragraph)
        if (ch === '\n') {
            recordInline(ctx);
            out.push({ type: 'linebreak' });
            i += 1;
            continue;
        }
        // Inline code span
        if (ch === '`') {
            let tickCount = 1;
            while (i + tickCount < text.length && text[i + tickCount] === '`') {
                tickCount += 1;
            }
            const fence = '`'.repeat(tickCount);
            const closeIndex = text.indexOf(fence, i + tickCount);
            if (closeIndex !== -1) {
                let code = text.slice(i + tickCount, closeIndex);
                if (code.length >= 2 && code.startsWith(' ') && code.endsWith(' ') && /\S/.test(code)) {
                    code = code.slice(1, -1);
                }
                recordInline(ctx);
                out.push({ type: 'code', value: code });
                i = closeIndex + tickCount;
                continue;
            }
            appendPlainText(out, fence, ctx);
            i += tickCount;
            continue;
        }
        // Markdown image syntax: NEVER emit <img>; render safe plain-text placeholder
        if (ch === '!' && text[i + 1] === '[') {
            const closeBracket = findMatchingBracket(text, i + 1);
            if (closeBracket !== -1 && text[closeBracket + 1] === '(') {
                const closeParen = findMatchingParen(text, closeBracket + 1);
                if (closeParen !== -1) {
                    const alt = text.slice(i + 2, closeBracket);
                    recordInline(ctx);
                    out.push({ type: 'image_placeholder', alt });
                    i = closeParen + 1;
                    continue;
                }
            }
        }
        // Safe link syntax
        if (ch === '[') {
            const closeBracket = findMatchingBracket(text, i);
            if (closeBracket !== -1 && text[closeBracket + 1] === '(') {
                const closeParen = findMatchingParen(text, closeBracket + 1);
                if (closeParen !== -1) {
                    const labelRaw = text.slice(i + 1, closeBracket);
                    const urlRaw = text.slice(closeBracket + 2, closeParen);
                    const safeUrl = sanitizeMarkdownUrl(urlRaw, ctx.maxUrlLength);
                    const labelChildren = parseInlines(labelRaw, ctx, depth + 1);
                    if (safeUrl !== null) {
                        recordInline(ctx);
                        out.push({ type: 'link', href: safeUrl, children: labelChildren });
                    }
                    else {
                        // Downgrade rejected links strictly to escaped plain text.
                        appendPlainText(out, flattenInlineText(labelChildren), ctx);
                    }
                    i = closeParen + 1;
                    continue;
                }
            }
        }
        // Strikethrough ~~...~~
        if (text.startsWith('~~', i)) {
            const closeIndex = findClosingInlineDelimiter(text, i + 2, '~~', false);
            if (closeIndex !== -1) {
                const inner = text.slice(i + 2, closeIndex);
                recordInline(ctx);
                out.push({ type: 'del', children: parseInlines(inner, ctx, depth + 1) });
                i = closeIndex + 2;
                continue;
            }
        }
        // Bold **...** or __...__
        if (text.startsWith('**', i) || text.startsWith('__', i)) {
            const delimiter = text.slice(i, i + 2);
            const isUnderscore = delimiter === '__';
            const prevChar = i > 0 ? text[i - 1] : undefined;
            if (!isUnderscore || !isWordChar(prevChar)) {
                const closeIndex = findClosingInlineDelimiter(text, i + 2, delimiter, isUnderscore);
                if (closeIndex !== -1) {
                    const inner = text.slice(i + 2, closeIndex);
                    recordInline(ctx);
                    out.push({ type: 'strong', children: parseInlines(inner, ctx, depth + 1) });
                    i = closeIndex + 2;
                    continue;
                }
            }
        }
        // Italic *...* or _..._
        if (ch === '*' || ch === '_') {
            const isUnderscore = ch === '_';
            const prevChar = i > 0 ? text[i - 1] : undefined;
            if (!isUnderscore || !isWordChar(prevChar)) {
                const closeIndex = findClosingInlineDelimiter(text, i + 1, ch, isUnderscore);
                if (closeIndex !== -1) {
                    const inner = text.slice(i + 1, closeIndex);
                    if (inner.length > 0 && !inner.startsWith(ch) && !inner.endsWith(ch)) {
                        recordInline(ctx);
                        out.push({ type: 'em', children: parseInlines(inner, ctx, depth + 1) });
                        i = closeIndex + 1;
                        continue;
                    }
                }
            }
        }
        appendPlainText(out, ch, ctx);
        i += 1;
    }
    return out;
}
function isBlockBoundary(line) {
    return (line.trim().length === 0 ||
        FENCE_OPEN_RE.test(line) ||
        HEADING_RE.test(line) ||
        HR_RE.test(line) ||
        BLOCKQUOTE_RE.test(line) ||
        UNORDERED_LIST_RE.test(line) ||
        ORDERED_LIST_RE.test(line));
}
function parseBlocks(lines, ctx, depth) {
    if (depth > ctx.maxNestingDepth) {
        throw new MarkdownLimitError('nesting_limit');
    }
    const blocks = [];
    let i = 0;
    while (i < lines.length) {
        const line = lines[i];
        // Blank lines
        if (line.trim().length === 0) {
            i += 1;
            continue;
        }
        // Fenced code block
        const fenceMatch = FENCE_OPEN_RE.exec(line);
        if (fenceMatch) {
            const fenceTicks = fenceMatch[1];
            const language = sanitizeCodeLanguage(fenceMatch[2] ?? '');
            const closeFenceRe = new RegExp(`^[ ]{0,3}\`{${fenceTicks.length},}[ \\t]*$`);
            const codeLines = [];
            i += 1;
            while (i < lines.length && !closeFenceRe.test(lines[i])) {
                codeLines.push(lines[i]);
                i += 1;
            }
            if (i < lines.length) {
                i += 1; // skip closing fence
            }
            recordBlock(ctx);
            blocks.push({
                type: 'code_block',
                language,
                value: codeLines.join('\n'),
            });
            continue;
        }
        // Heading (# .. ######)
        const headingMatch = HEADING_RE.exec(line);
        if (headingMatch) {
            const level = headingMatch[1].length;
            const content = (headingMatch[2] ?? '').replace(/[ \t]+#+[ \t]*$/, '').trim();
            recordBlock(ctx);
            blocks.push({
                type: 'heading',
                level,
                children: parseInlines(content, ctx, depth),
            });
            i += 1;
            continue;
        }
        // Horizontal rule
        if (HR_RE.test(line)) {
            recordBlock(ctx);
            blocks.push({ type: 'hr' });
            i += 1;
            continue;
        }
        // Blockquote
        if (BLOCKQUOTE_RE.test(line)) {
            const quoteLines = [];
            while (i < lines.length) {
                const quoteMatch = BLOCKQUOTE_RE.exec(lines[i]);
                if (!quoteMatch) {
                    break;
                }
                quoteLines.push(quoteMatch[1]);
                i += 1;
            }
            recordBlock(ctx);
            blocks.push({
                type: 'blockquote',
                children: parseBlocks(quoteLines, ctx, depth + 1),
            });
            continue;
        }
        // Unordered or ordered list
        const unorderedMatch = UNORDERED_LIST_RE.exec(line);
        const orderedMatch = !unorderedMatch ? ORDERED_LIST_RE.exec(line) : null;
        if (unorderedMatch || orderedMatch) {
            const ordered = orderedMatch !== null;
            const start = ordered ? Number.parseInt(orderedMatch[2], 10) : 1;
            const items = [];
            while (i < lines.length) {
                const current = lines[i];
                const match = ordered ? ORDERED_LIST_RE.exec(current) : UNORDERED_LIST_RE.exec(current);
                if (!match) {
                    break;
                }
                const itemLines = [match[3]];
                i += 1;
                while (i < lines.length) {
                    const next = lines[i];
                    if (next.trim().length === 0) {
                        break;
                    }
                    if (UNORDERED_LIST_RE.test(next) || ORDERED_LIST_RE.test(next)) {
                        if (/^[ ]{2,}/.test(next)) {
                            itemLines.push(next.replace(/^[ ]{1,4}/, ''));
                            i += 1;
                            continue;
                        }
                        break;
                    }
                    if (/^[ ]{2,}/.test(next)) {
                        itemLines.push(next.replace(/^[ ]{1,4}/, ''));
                        i += 1;
                        continue;
                    }
                    break;
                }
                const itemBlocks = parseBlocks(itemLines, ctx, depth + 1);
                items.push({ children: itemBlocks });
            }
            recordBlock(ctx);
            blocks.push({
                type: 'list',
                ordered,
                start: Number.isFinite(start) && start >= 0 ? start : 1,
                items,
            });
            continue;
        }
        // Paragraph (consume consecutive non-boundary lines)
        const paraLines = [line];
        i += 1;
        while (i < lines.length && !isBlockBoundary(lines[i])) {
            paraLines.push(lines[i]);
            i += 1;
        }
        recordBlock(ctx);
        blocks.push({
            type: 'paragraph',
            children: parseInlines(paraLines.join('\n'), ctx, depth),
        });
    }
    return blocks;
}
/**
 * Parses notification Markdown into a safe, typed AST. Falls back to plain
 * text when `mode: 'plain'` is requested or when input length, block count,
 * inline node count, or nesting depth exceeds safe bounds.
 */
export function parseSafeMarkdown(input, options = {}) {
    const normalized = normalizeLineEndings(typeof input === 'string' ? input : '');
    const maxInputChars = resolveLimit(options.maxInputChars, DEFAULT_MAX_MARKDOWN_INPUT_CHARS);
    const maxBlocks = resolveLimit(options.maxBlocks, DEFAULT_MAX_MARKDOWN_BLOCKS);
    const maxNestingDepth = resolveLimit(options.maxNestingDepth, DEFAULT_MAX_MARKDOWN_NESTING_DEPTH);
    const maxInlineNodes = resolveLimit(options.maxInlineNodes, DEFAULT_MAX_MARKDOWN_INLINE_NODES);
    const maxUrlLength = resolveLimit(options.maxUrlLength, DEFAULT_MAX_MARKDOWN_URL_LENGTH);
    const bounded = truncateUtf16Safe(normalized, maxInputChars);
    const plainResult = (reason) => ({
        mode: 'plain',
        fellBackToPlain: true,
        fallbackReason: reason,
        truncated: bounded.truncated,
        blocks: [],
        plainText: bounded.text,
    });
    if (options.mode === 'plain') {
        return plainResult('requested_plain');
    }
    if (bounded.truncated) {
        return plainResult('input_too_large');
    }
    const ctx = {
        maxBlocks,
        maxNestingDepth,
        maxInlineNodes,
        maxUrlLength,
        blockCount: 0,
        inlineCount: 0,
    };
    try {
        const blocks = parseBlocks(bounded.text.split('\n'), ctx, 0);
        return {
            mode: 'markdown',
            fellBackToPlain: false,
            fallbackReason: null,
            truncated: false,
            blocks,
            plainText: bounded.text,
        };
    }
    catch (err) {
        if (err instanceof MarkdownLimitError) {
            return plainResult(err.reason);
        }
        return plainResult('nesting_limit');
    }
}
function renderInlineHtml(node, prefix) {
    switch (node.type) {
        case 'text':
            return escapeHtml(node.value);
        case 'code':
            return `<code class="${prefix}-code">${escapeHtml(node.value)}</code>`;
        case 'strong':
            return `<strong>${node.children.map((c) => renderInlineHtml(c, prefix)).join('')}</strong>`;
        case 'em':
            return `<em>${node.children.map((c) => renderInlineHtml(c, prefix)).join('')}</em>`;
        case 'del':
            return `<del>${node.children.map((c) => renderInlineHtml(c, prefix)).join('')}</del>`;
        case 'link': {
            const safeHref = sanitizeMarkdownUrl(node.href);
            const inner = node.children.map((c) => renderInlineHtml(c, prefix)).join('');
            if (safeHref === null) {
                return escapeHtml(flattenInlineText(node.children));
            }
            return `<a class="${prefix}-link" href="${escapeHtmlAttribute(safeHref)}" target="_blank" rel="noopener noreferrer">${inner}</a>`;
        }
        case 'image_placeholder':
            return `<span class="${prefix}-image-placeholder">${escapeHtml(formatImagePlaceholder(node.alt))}</span>`;
        case 'linebreak':
            return '<br>';
    }
}
function renderBlockHtml(block, prefix) {
    switch (block.type) {
        case 'heading': {
            const tag = `h${block.level}`;
            const inner = block.children.map((c) => renderInlineHtml(c, prefix)).join('');
            return `<${tag} class="${prefix}-heading ${prefix}-h${block.level}">${inner}</${tag}>`;
        }
        case 'paragraph': {
            const inner = block.children.map((c) => renderInlineHtml(c, prefix)).join('');
            return `<p class="${prefix}-p">${inner}</p>`;
        }
        case 'code_block': {
            const langClass = block.language ? ` language-${escapeHtmlAttribute(block.language)}` : '';
            return `<pre class="${prefix}-code-block"><code class="${prefix}-code-block-inner${langClass}">${escapeHtml(block.value)}</code></pre>`;
        }
        case 'blockquote': {
            const inner = block.children.map((b) => renderBlockHtml(b, prefix)).join('');
            return `<blockquote class="${prefix}-quote">${inner}</blockquote>`;
        }
        case 'list': {
            const tag = block.ordered ? 'ol' : 'ul';
            const startAttr = block.ordered && block.start !== 1 ? ` start="${block.start}"` : '';
            const itemsHtml = block.items
                .map((item) => {
                const itemInner = item.children.map((b) => renderBlockHtml(b, prefix)).join('');
                return `<li class="${prefix}-list-item">${itemInner}</li>`;
            })
                .join('');
            return `<${tag} class="${prefix}-list"${startAttr}>${itemsHtml}</${tag}>`;
        }
        case 'hr':
            return `<hr class="${prefix}-hr">`;
    }
}
/**
 * Renders strictly escaped plain text preserving line breaks with wrapping-safe
 * classes. Never interprets Markdown or raw HTML.
 */
export function renderPlainTextFallback(input, options = {}) {
    const prefix = resolveClassPrefix(options.classPrefix);
    const maxInputChars = resolveLimit(options.maxInputChars, DEFAULT_MAX_MARKDOWN_INPUT_CHARS);
    const normalized = normalizeLineEndings(typeof input === 'string' ? input : '');
    const bounded = truncateUtf16Safe(normalized, maxInputChars);
    const escaped = escapeHtml(bounded.text).replaceAll('\n', '<br>');
    return `<div class="${prefix} ${prefix}-plain">${escaped}</div>`;
}
/**
 * Parses and renders notification Markdown into strictly escaped, wrapping-safe
 * HTML with zero raw HTML passthrough, zero `<img>` output, and strict link
 * protocol sanitization. Automatically falls back to plain text on safe limits.
 */
export function renderSafeMarkdownHtml(input, options = {}) {
    const prefix = resolveClassPrefix(options.classPrefix);
    const parsed = parseSafeMarkdown(input, options);
    if (parsed.fellBackToPlain) {
        const escaped = escapeHtml(parsed.plainText).replaceAll('\n', '<br>');
        return `<div class="${prefix} ${prefix}-plain">${escaped}</div>`;
    }
    const inner = parsed.blocks.map((block) => renderBlockHtml(block, prefix)).join('');
    return `<div class="${prefix}">${inner}</div>`;
}
