export const STORE_SCHEMA_VERSION = 2;
export const EVENT_STATUS_VALUES = ['failed', 'accepted', 'opened'];
export const CONVERSATION_STATUS_VALUES = [
    'none',
    'launching',
    'active',
    'resumable',
    'uncertain',
    'failed',
];
export class EventStoreError extends Error {
    code;
    constructor(code, message) {
        super(message);
        this.name = 'EventStoreError';
        this.code = code;
    }
}
