export const CURRENT_SCHEMA_VERSION = 2;
export const SEVERITY_VALUES = ['info', 'warning', 'error', 'critical'];
export const ATTACHMENT_TYPE_VALUES = ['image/png', 'image/jpeg', 'application/pdf'];
export class ConfigError extends Error {
    code;
    constructor(code, message) {
        super(message);
        this.name = 'ConfigError';
        this.code = code;
    }
}
