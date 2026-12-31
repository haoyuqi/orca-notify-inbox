import assert from 'node:assert/strict';
import test from 'node:test';

import {
  DEFAULT_MAX_MARKDOWN_INPUT_CHARS,
  SAFE_MARKDOWN_CSS,
  SUPPORTED_UI_LOCALES,
  UI_MESSAGES,
  UI_MESSAGE_KEYS,
  UI_THEME_AND_LAYOUT_CSS,
  createTranslator,
  escapeHtml,
  escapeHtmlAttribute,
  getLayoutAttributes,
  getLocaleDirection,
  normalizeUiLocale,
  normalizeUiTheme,
  parseSafeMarkdown,
  renderPlainTextFallback,
  renderSafeMarkdownHtml,
  sanitizeMarkdownUrl,
} from '../../src/index.ts';

test('safe markdown renders headings, emphasis, strike, inline code, code blocks, lists, blockquotes, and hr', () => {
  const input = [
    '# Alert Title',
    '### Details',
    '',
    'This is **bold**, __also bold__, *italic*, _also italic_, ~~old~~, and `code_val`.',
    'Keep snake_case_ident untouched.',
    '',
    '> Quoted line one',
    '> Quoted line two',
    '',
    '- item one',
    '- item two',
    '  - nested item',
    '',
    '3. step three',
    '4. step four',
    '',
    '---',
    '',
    '```ts',
    'const msg = "<script>alert(1)</script>";',
    '```',
  ].join('\n');

  const ast = parseSafeMarkdown(input);
  assert.equal(ast.mode, 'markdown');
  assert.equal(ast.fellBackToPlain, false);
  assert.equal(ast.fallbackReason, null);
  assert.equal(ast.truncated, false);
  assert.ok(ast.blocks.some((b) => b.type === 'heading' && b.level === 1));
  assert.ok(ast.blocks.some((b) => b.type === 'heading' && b.level === 3));
  assert.ok(ast.blocks.some((b) => b.type === 'blockquote'));
  assert.ok(ast.blocks.some((b) => b.type === 'list' && !b.ordered));
  assert.ok(ast.blocks.some((b) => b.type === 'list' && b.ordered && b.start === 3));
  assert.ok(ast.blocks.some((b) => b.type === 'hr'));
  assert.ok(ast.blocks.some((b) => b.type === 'code_block' && b.language === 'ts'));

  const html = renderSafeMarkdownHtml(input);
  assert.match(html, /<h1 class="oni-md-heading oni-md-h1">Alert Title<\/h1>/);
  assert.match(html, /<h3 class="oni-md-heading oni-md-h3">Details<\/h3>/);
  assert.match(html, /<strong>bold<\/strong>/);
  assert.match(html, /<strong>also bold<\/strong>/);
  assert.match(html, /<em>italic<\/em>/);
  assert.match(html, /<em>also italic<\/em>/);
  assert.match(html, /<del>old<\/del>/);
  assert.match(html, /<code class="oni-md-code">code_val<\/code>/);
  assert.match(html, /Keep snake_case_ident untouched\./);
  assert.match(html, /<blockquote class="oni-md-quote">/);
  assert.match(html, /<ul class="oni-md-list">/);
  assert.match(html, /<ol class="oni-md-list" start="3">/);
  assert.match(html, /<hr class="oni-md-hr">/);
  assert.match(html, /<pre class="oni-md-code-block"><code class="oni-md-code-block-inner language-ts">/);
  assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
  assert.doesNotMatch(html, /<script\b/i);
});

test('safe markdown sanitizes code fence languages and unclosed code fences', () => {
  const html = renderSafeMarkdownHtml([
    '```js" onclick="alert(1)',
    'console.log(1);',
  ].join('\n'));
  assert.doesNotMatch(html, /onclick=/i);
  assert.doesNotMatch(html, /language-js/);
  assert.match(html, /<pre class="oni-md-code-block">/);
  assert.match(html, /console\.log\(1\);/);
});

test('safe markdown allows only https, http, and mailto links with safe target and rel', () => {
  const input = [
    '[Docs](https://example.com/docs?a=1&b=2)',
    '[Local](http://example.org/status)',
    '[Mail](mailto:ops@example.com)',
    '[Wiki](https://en.wikipedia.org/wiki/Foo_(bar))',
  ].join('\n');

  const html = renderSafeMarkdownHtml(input);
  assert.match(
    html,
    /<a class="oni-md-link" href="https:\/\/example\.com\/docs\?a=1&amp;b=2" target="_blank" rel="noopener noreferrer">Docs<\/a>/,
  );
  assert.match(
    html,
    /<a class="oni-md-link" href="http:\/\/example\.org\/status" target="_blank" rel="noopener noreferrer">Local<\/a>/,
  );
  assert.match(
    html,
    /<a class="oni-md-link" href="mailto:ops@example\.com" target="_blank" rel="noopener noreferrer">Mail<\/a>/,
  );
  assert.match(
    html,
    /<a class="oni-md-link" href="https:\/\/en\.wikipedia\.org\/wiki\/Foo_\(bar\)" target="_blank" rel="noopener noreferrer">Wiki<\/a>/,
  );
});

test('safe markdown blocks raw HTML XSS payloads and never emits img tags', () => {
  const payloads = [
    '<script>alert(1)</script>',
    '<img src="https://evil.example/x.png" onerror="alert(1)">',
    '<svg onload="alert(1)"></svg>',
    '<iframe src="https://evil.example"></iframe>',
    '<style>body { display: none; }</style>',
    '<object data="https://evil.example/a.swf"></object>',
    '![tracking pixel](https://evil.example/pixel.png)',
    '![<img src=x onerror=alert(1)>](https://evil.example/bad.png)',
    '![](https://evil.example/empty-alt.png)',
  ];

  const html = renderSafeMarkdownHtml(payloads.join('\n\n'));
  assert.doesNotMatch(html, /<script\b/i);
  assert.doesNotMatch(html, /<img\b/i);
  assert.doesNotMatch(html, /<svg\b/i);
  assert.doesNotMatch(html, /<iframe\b/i);
  assert.doesNotMatch(html, /<style\b/i);
  assert.doesNotMatch(html, /<object\b/i);
  assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
  assert.match(html, /&lt;img src=&quot;https:\/\/evil\.example\/x\.png&quot; onerror=&quot;alert\(1\)&quot;&gt;/);
  assert.match(html, /\[image: tracking pixel\]/);
  assert.match(html, /\[image: &lt;img src=x onerror=alert\(1\)&gt;\]/);
  assert.match(html, /\[image\]/);
});

test('sanitizeMarkdownUrl rejects dangerous, protocol-relative, and obfuscated schemes', () => {
  const rejected = [
    '',
    '   ',
    'javascript:alert(1)',
    'JaVaScRiPt:alert(1)',
    '  java\tscript:alert(1)',
    'java\nscript:alert(1)',
    '\u0001javascript:alert(1)',
    '\u200bjavascript:alert(1)',
    '&#106;avascript:alert(1)',
    '&#x6a;avascript:alert(1)',
    'javascript&colon;alert(1)',
    'vbscript:msgbox(1)',
    'data:text/html,<script>alert(1)</script>',
    'file:///etc/passwd',
    'blob:https://example.com/uuid',
    '//evil.example/path',
    '\\\\evil.example\\share',
    'https:alert(1)',
    'https://example.com/foo bar',
    'mailto:',
    'mailto://evil',
    `https://example.com/${'a'.repeat(3000)}`,
  ];

  for (const url of rejected) {
    assert.equal(sanitizeMarkdownUrl(url), null, `expected rejected url: ${JSON.stringify(url)}`);
  }

  assert.equal(sanitizeMarkdownUrl('HTTPS://Example.COM/path'), 'https://example.com/path');
  assert.equal(sanitizeMarkdownUrl('http://example.com/a'), 'http://example.com/a');
  assert.equal(sanitizeMarkdownUrl('mailto:team@example.com'), 'mailto:team@example.com');

  const md = rejected
    .filter((u) => u.trim().length > 0 && u.length < 100 && !u.includes('\n'))
    .map((u, idx) => `[label-${idx}](${u})`)
    .join('\n');
  const html = renderSafeMarkdownHtml(md);
  assert.doesNotMatch(html, /<a\b/i);
  assert.doesNotMatch(html, /href=/i);
  assert.match(html, /label-0/);
});

test('plain-text fallback mode, complexity limits, and wrapping-safe classes work cleanly', () => {
  const plainInput = '# Not a heading\n<b>raw</b>\nline 3';
  const parsedPlain = parseSafeMarkdown(plainInput, { mode: 'plain' });
  assert.equal(parsedPlain.mode, 'plain');
  assert.equal(parsedPlain.fellBackToPlain, true);
  assert.equal(parsedPlain.fallbackReason, 'requested_plain');

  const plainHtml = renderSafeMarkdownHtml(plainInput, { mode: 'plain' });
  assert.equal(plainHtml, renderPlainTextFallback(plainInput));
  assert.match(plainHtml, /^<div class="oni-md oni-md-plain">/);
  assert.match(plainHtml, /# Not a heading<br>&lt;b&gt;raw&lt;\/b&gt;<br>line 3/);
  assert.doesNotMatch(plainHtml, /<h1\b/i);
  assert.doesNotMatch(plainHtml, /<b>/i);

  // Deep nesting triggers clean fallback without throwing
  const deeplyNested = `${'> '.repeat(20)}deep message`;
  const deepParsed = parseSafeMarkdown(deeplyNested);
  assert.equal(deepParsed.fellBackToPlain, true);
  assert.equal(deepParsed.fallbackReason, 'nesting_limit');
  const deepHtml = renderSafeMarkdownHtml(deeplyNested);
  assert.match(deepHtml, /oni-md-plain/);
  assert.match(deepHtml, /deep message/);

  // Oversized input triggers safe UTF-16 truncation + plain fallback
  const oversized = `${'x'.repeat(DEFAULT_MAX_MARKDOWN_INPUT_CHARS - 1)}😀tail`;
  const hugeParsed = parseSafeMarkdown(oversized);
  assert.equal(hugeParsed.fellBackToPlain, true);
  assert.equal(hugeParsed.fallbackReason, 'input_too_large');
  assert.equal(hugeParsed.truncated, true);
  assert.equal(hugeParsed.plainText.length, DEFAULT_MAX_MARKDOWN_INPUT_CHARS - 1);

  // Too many blocks falls back cleanly
  const manyBlocks = Array.from({ length: 20 }, (_, i) => `para ${i}`).join('\n\n');
  const blockLimitParsed = parseSafeMarkdown(manyBlocks, { maxBlocks: 5 });
  assert.equal(blockLimitParsed.fellBackToPlain, true);
  assert.equal(blockLimitParsed.fallbackReason, 'too_many_blocks');

  // Long unbroken token and long code line keep wrapping-safe classes and CSS rules
  const longToken = 'A'.repeat(1_500);
  const longHtml = renderSafeMarkdownHtml(`${longToken}\n\n\`\`\`\n${'B'.repeat(1_500)}\n\`\`\``);
  assert.match(longHtml, /class="oni-md"/);
  assert.match(longHtml, /class="oni-md-p"/);
  assert.match(longHtml, /class="oni-md-code-block"/);
  assert.match(SAFE_MARKDOWN_CSS, /overflow-wrap:\s*anywhere/);
  assert.match(SAFE_MARKDOWN_CSS, /word-break:\s*break-word/);
  assert.match(SAFE_MARKDOWN_CSS, /overflow-x:\s*auto/);

  // Escapers handle all HTML metacharacters
  assert.equal(escapeHtml(`<>&"'`), '&lt;&gt;&amp;&quot;&#39;');
  assert.equal(escapeHtmlAttribute(`" onclick='x'`), '&quot; onclick=&#39;x&#39;');
});

test('all 9 locales have identical non-empty message keys', () => {
  assert.deepEqual(SUPPORTED_UI_LOCALES, [
    'en',
    'zh-CN',
    'ar',
    'ru',
    'es',
    'fr',
    'ja',
    'ko',
    'pt-BR',
  ]);

  const expectedKeys = [...UI_MESSAGE_KEYS].sort();

  for (const locale of SUPPORTED_UI_LOCALES) {
    const catalog = UI_MESSAGES[locale];
    assert.ok(catalog, `missing catalog for ${locale}`);
    const actualKeys = Object.keys(catalog).sort();
    assert.deepEqual(actualKeys, expectedKeys, `key mismatch for locale ${locale}`);

    for (const key of UI_MESSAGE_KEYS) {
      const value = catalog[key];
      assert.equal(typeof value, 'string', `${locale}.${key} must be a string`);
      assert.ok(value.trim().length > 0, `${locale}.${key} must be non-empty`);
    }
  }
});

test('locale normalization, RTL direction, interpolation, and fallback work reliably', () => {
  assert.equal(normalizeUiLocale('en-US'), 'en');
  assert.equal(normalizeUiLocale('zh'), 'zh-CN');
  assert.equal(normalizeUiLocale('zh-Hans'), 'zh-CN');
  assert.equal(normalizeUiLocale('zh_CN'), 'zh-CN');
  assert.equal(normalizeUiLocale('pt'), 'pt-BR');
  assert.equal(normalizeUiLocale('pt_BR'), 'pt-BR');
  assert.equal(normalizeUiLocale('ar-SA'), 'ar');
  assert.equal(normalizeUiLocale('ru_RU'), 'ru');
  assert.equal(normalizeUiLocale('es-MX'), 'es');
  assert.equal(normalizeUiLocale('fr-CA'), 'fr');
  assert.equal(normalizeUiLocale('ja-JP'), 'ja');
  assert.equal(normalizeUiLocale('ko-KR'), 'ko');
  assert.equal(normalizeUiLocale(''), 'en');
  assert.equal(normalizeUiLocale('   '), 'en');
  assert.equal(normalizeUiLocale('xx-UNKNOWN'), 'en');
  assert.equal(normalizeUiLocale(undefined), 'en');

  assert.equal(getLocaleDirection('ar'), 'rtl');
  assert.equal(getLocaleDirection('ar-EG'), 'rtl');
  assert.equal(getLocaleDirection('en'), 'ltr');
  assert.equal(getLocaleDirection('zh-CN'), 'ltr');
  assert.equal(getLocaleDirection('xx-UNKNOWN'), 'ltr');

  const enT = createTranslator('en');
  assert.equal(enT.locale, 'en');
  assert.equal(enT.dir, 'ltr');
  assert.equal(enT.t('badge.unread', { count: 4 }), '4 unread');
  assert.equal(enT.t('detail.imageBlocked', { alt: 'chart' }), '[image: chart]');
  assert.equal(enT.t('badge.unread'), '{count} unread');
  assert.equal(enT.t('badge.unread', { toString: 'polluted' } as never), '{count} unread');

  const zhT = createTranslator('zh_CN');
  assert.equal(zhT.locale, 'zh-CN');
  assert.equal(zhT.dir, 'ltr');
  assert.equal(zhT.t('inbox.title'), '通知');
  assert.equal(zhT.t('badge.critical', { count: 2 }), '2 条严重');
  assert.equal(zhT.t('agent.confirmStart'), '开始调查');

  const arT = createTranslator('ar-SA');
  assert.equal(arT.locale, 'ar');
  assert.equal(arT.dir, 'rtl');
  assert.equal(arT.t('inbox.title'), 'الإشعارات');
  assert.equal(arT.t('badge.unread', { count: 5 }), '5 غير مقروء');

  const fallbackT = createTranslator('klingon');
  assert.equal(fallbackT.locale, 'en');
  assert.equal(fallbackT.dir, 'ltr');
  assert.equal(fallbackT.t('inbox.title'), 'Notifications');
});

test('layout attributes and theme CSS support light/dark, RTL, focus-visible, and narrow viewports', () => {
  assert.equal(normalizeUiTheme('light'), 'light');
  assert.equal(normalizeUiTheme('dark'), 'dark');
  assert.equal(normalizeUiTheme('system'), 'system');
  assert.equal(normalizeUiTheme('invalid'), 'system');

  assert.deepEqual(getLayoutAttributes('ar-SA', 'dark'), {
    lang: 'ar',
    dir: 'rtl',
    theme: 'dark',
  });
  assert.deepEqual(getLayoutAttributes('zh_CN', 'light'), {
    lang: 'zh-CN',
    dir: 'ltr',
    theme: 'light',
  });
  assert.deepEqual(getLayoutAttributes('unknown', 'bad-theme'), {
    lang: 'en',
    dir: 'ltr',
    theme: 'system',
  });

  assert.match(UI_THEME_AND_LAYOUT_CSS, /\[data-theme="light"\]/);
  assert.match(UI_THEME_AND_LAYOUT_CSS, /\[data-theme="dark"\]/);
  assert.match(UI_THEME_AND_LAYOUT_CSS, /prefers-color-scheme:\s*light/);
  assert.match(UI_THEME_AND_LAYOUT_CSS, /\[dir="rtl"\]/);
  assert.match(UI_THEME_AND_LAYOUT_CSS, /:focus-visible/);
  assert.match(UI_THEME_AND_LAYOUT_CSS, /@media \(max-width:\s*480px\)/);
});
