export const MIN_ORCA_VERSION = '1.4.248';
export const REQUIRED_HOST_API_MAJOR = 1;
export const REQUIRED_HOST_API_MINOR = 2;
export const REQUIRED_WORKER_METHODS = Object.freeze([
    'notifications.show',
    'storage.get',
    'storage.set',
    'statusBar.update',
]);
export const OPTIONAL_WORKER_METHODS = Object.freeze([
    'workspace.list',
    'project.list',
    'agents.list',
    'agent.launch',
    'agent.resume',
]);
export const REQUIRED_CAPABILITIES = Object.freeze([
    'notifications:show',
    'storage:own',
]);
export function diagnoseRuntime(orca) {
    if (!orca || !orca.host || typeof orca.host.has !== 'function' || typeof orca.host.call !== 'function') {
        return {
            level: 'unsupported',
            code: 'unsupported_runtime',
            message: 'Orca plugin host API is unavailable. Run the full Orca Electron Serve runtime (not standalone orcad).',
            minOrcaVersion: MIN_ORCA_VERSION,
            hostApiVersion: orca?.api ?? null,
            missingMethods: [...REQUIRED_WORKER_METHODS],
            missingCapabilities: [...REQUIRED_CAPABILITIES],
            optionalMissingMethods: [...OPTIONAL_WORKER_METHODS],
        };
    }
    const api = orca.api ?? null;
    if (!api ||
        api.major !== REQUIRED_HOST_API_MAJOR ||
        api.minor < REQUIRED_HOST_API_MINOR) {
        return {
            level: 'unsupported',
            code: 'unsupported_api_version',
            message: `Unsupported Orca Host API version (${api ? `${api.major}.${api.minor}` : 'unknown'}). Requires Host API >= ${REQUIRED_HOST_API_MAJOR}.${REQUIRED_HOST_API_MINOR} (Orca >= ${MIN_ORCA_VERSION}).`,
            minOrcaVersion: MIN_ORCA_VERSION,
            hostApiVersion: api,
            missingMethods: [],
            missingCapabilities: [],
            optionalMissingMethods: [],
        };
    }
    const missingMethods = REQUIRED_WORKER_METHODS.filter((method) => !orca.host.has(method));
    const optionalMissingMethods = OPTIONAL_WORKER_METHODS.filter((method) => !orca.host.has(method));
    const granted = new Set(orca.grantedCapabilities ?? []);
    const missingCapabilities = REQUIRED_CAPABILITIES.filter((cap) => !granted.has(cap));
    if (missingMethods.length > 0) {
        return {
            level: 'unsupported',
            code: 'missing_required_methods',
            message: `Missing required Orca Host API methods: ${missingMethods.join(', ')}. Requires Orca >= ${MIN_ORCA_VERSION} Electron Serve.`,
            minOrcaVersion: MIN_ORCA_VERSION,
            hostApiVersion: api,
            missingMethods,
            missingCapabilities,
            optionalMissingMethods,
        };
    }
    if (missingCapabilities.length > 0) {
        return {
            level: 'unsupported',
            code: 'missing_required_capabilities',
            message: `Missing required plugin capabilities: ${missingCapabilities.join(', ')}. Re-approve the plugin to enable delivery and storage.`,
            minOrcaVersion: MIN_ORCA_VERSION,
            hostApiVersion: api,
            missingMethods,
            missingCapabilities,
            optionalMissingMethods,
        };
    }
    if (optionalMissingMethods.length > 0) {
        return {
            level: 'degraded',
            code: 'degraded_capabilities',
            message: `Running in degraded mode; optional Host API methods unavailable: ${optionalMissingMethods.join(', ')}.`,
            minOrcaVersion: MIN_ORCA_VERSION,
            hostApiVersion: api,
            missingMethods,
            missingCapabilities,
            optionalMissingMethods,
        };
    }
    return {
        level: 'supported',
        code: 'ok',
        message: `Orca Host API ${api.major}.${api.minor} ready.`,
        minOrcaVersion: MIN_ORCA_VERSION,
        hostApiVersion: api,
        missingMethods: [],
        missingCapabilities: [],
        optionalMissingMethods: [],
    };
}
