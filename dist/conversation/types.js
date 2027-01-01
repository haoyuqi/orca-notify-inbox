export const MAX_CONVERSATION_PROMPT_LENGTH = 4_096;
export const SUPPORTED_CONVERSATION_LOCALES = [
    'en',
    'zh-CN',
    'ar',
    'ru',
    'es',
    'fr',
    'ja',
    'ko',
    'pt-BR',
];
export class ConversationAuthError extends Error {
    code;
    status;
    constructor(code, message, status) {
        super(message);
        this.name = 'ConversationAuthError';
        this.code = code;
        this.status =
            status ??
                (code === 'invalid_target_path' ||
                    code === 'prompt_too_long' ||
                    code === 'invalid_prompt' ||
                    code === 'invalid_target_option'
                    ? 400
                    : 403);
    }
}
