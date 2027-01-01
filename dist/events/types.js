export class EventValidationError extends Error {
    status = 400;
    code;
    constructor(message, code = 'invalid_event') {
        super(message);
        this.name = 'EventValidationError';
        this.code = code;
    }
}
export class EventPolicyError extends Error {
    status = 403;
    code;
    constructor(code, message) {
        super(message);
        this.name = 'EventPolicyError';
        this.code = code;
    }
}
