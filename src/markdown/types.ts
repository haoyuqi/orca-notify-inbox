export const DEFAULT_MAX_MARKDOWN_INPUT_CHARS = 32_768;
export const DEFAULT_MAX_MARKDOWN_BLOCKS = 256;
export const DEFAULT_MAX_MARKDOWN_NESTING_DEPTH = 4;
export const DEFAULT_MAX_MARKDOWN_INLINE_NODES = 1_024;
export const DEFAULT_MAX_MARKDOWN_URL_LENGTH = 2_048;

export const ALLOWED_MARKDOWN_PROTOCOLS = ['https:', 'http:', 'mailto:'] as const;

export type MarkdownRenderMode = 'markdown' | 'plain';

export type MarkdownFallbackReason =
  | 'requested_plain'
  | 'input_too_large'
  | 'too_many_blocks'
  | 'nesting_limit'
  | 'inline_limit';

export type MarkdownInline =
  | { readonly type: 'text'; readonly value: string }
  | { readonly type: 'code'; readonly value: string }
  | { readonly type: 'strong'; readonly children: readonly MarkdownInline[] }
  | { readonly type: 'em'; readonly children: readonly MarkdownInline[] }
  | { readonly type: 'del'; readonly children: readonly MarkdownInline[] }
  | {
      readonly type: 'link';
      readonly href: string;
      readonly children: readonly MarkdownInline[];
    }
  | { readonly type: 'image_placeholder'; readonly alt: string }
  | { readonly type: 'linebreak' };

export interface MarkdownListItem {
  readonly children: readonly MarkdownBlock[];
}

export type MarkdownBlock =
  | {
      readonly type: 'heading';
      readonly level: 1 | 2 | 3 | 4 | 5 | 6;
      readonly children: readonly MarkdownInline[];
    }
  | { readonly type: 'paragraph'; readonly children: readonly MarkdownInline[] }
  | { readonly type: 'code_block'; readonly language: string | null; readonly value: string }
  | { readonly type: 'blockquote'; readonly children: readonly MarkdownBlock[] }
  | {
      readonly type: 'list';
      readonly ordered: boolean;
      readonly start: number;
      readonly items: readonly MarkdownListItem[];
    }
  | { readonly type: 'hr' };

export interface MarkdownParseOptions {
  readonly mode?: MarkdownRenderMode;
  readonly maxInputChars?: number;
  readonly maxBlocks?: number;
  readonly maxNestingDepth?: number;
  readonly maxInlineNodes?: number;
  readonly maxUrlLength?: number;
}

export interface MarkdownParseResult {
  readonly mode: MarkdownRenderMode;
  readonly fellBackToPlain: boolean;
  readonly fallbackReason: MarkdownFallbackReason | null;
  readonly truncated: boolean;
  readonly blocks: readonly MarkdownBlock[];
  readonly plainText: string;
}

export interface MarkdownRenderOptions extends MarkdownParseOptions {
  readonly classPrefix?: string;
}
