import { isIP } from 'node:net';
export const DEFAULT_LISTEN_HOST = '127.0.0.1';
export const DEFAULT_LISTEN_PORT = 6766;
function parseIpv4(host) {
    const parts = host.split('.');
    if (parts.length !== 4)
        return undefined;
    let value = 0;
    for (const part of parts) {
        if (!/^(?:0|[1-9]\d{0,2})$/.test(part))
            return undefined;
        const octet = Number(part);
        if (octet < 0 || octet > 255)
            return undefined;
        value = ((value << 8) | octet) >>> 0;
    }
    return value;
}
function isAllowedPrivateIpv4(ipv4) {
    const a = (ipv4 >>> 24) & 0xff;
    const b = (ipv4 >>> 16) & 0xff;
    if (a === 127)
        return true; // 127.0.0.0/8 loopback
    if (a === 10)
        return true; // 10.0.0.0/8 RFC 1918
    if (a === 172 && b >= 16 && b <= 31)
        return true; // 172.16.0.0/12 RFC 1918
    if (a === 192 && b === 168)
        return true; // 192.168.0.0/16 RFC 1918
    if (a === 100 && b >= 64 && b <= 127)
        return true; // 100.64.0.0/10 RFC 6598 / CGNAT
    return false;
}
function parseIpv6Groups(host) {
    if (host.includes('.') || host.includes('%') || host.includes('[') || host.includes(']')) {
        return undefined;
    }
    const halves = host.split('::');
    if (halves.length > 2)
        return undefined;
    const parseSide = (side) => {
        if (side === '')
            return [];
        const tokens = side.split(':');
        const groups = [];
        for (const token of tokens) {
            if (!/^[0-9a-fA-F]{1,4}$/.test(token))
                return undefined;
            groups.push(parseInt(token, 16));
        }
        return groups;
    };
    const left = parseSide(halves[0]);
    if (!left)
        return undefined;
    if (halves.length === 1) {
        return left.length === 8 ? left : undefined;
    }
    const right = parseSide(halves[1]);
    if (!right)
        return undefined;
    const missing = 8 - (left.length + right.length);
    if (missing < 1)
        return undefined;
    return [...left, ...new Array(missing).fill(0), ...right];
}
function isAllowedPrivateIpv6(groups) {
    if (groups[0] === 0 &&
        groups[1] === 0 &&
        groups[2] === 0 &&
        groups[3] === 0 &&
        groups[4] === 0 &&
        groups[5] === 0 &&
        groups[6] === 0 &&
        groups[7] === 1) {
        return true;
    }
    if ((groups[0] & 0xfe00) === 0xfc00) {
        return true;
    }
    return false;
}
export function parsePrivateListenHost(rawHost) {
    if (rawHost !== rawHost.trim() || rawHost.length === 0 || rawHost.includes('%')) {
        return undefined;
    }
    const family = isIP(rawHost);
    if (family === 4) {
        const parsed = parseIpv4(rawHost);
        if (parsed === undefined || !isAllowedPrivateIpv4(parsed))
            return undefined;
        return { host: rawHost, family: 4 };
    }
    if (family === 6) {
        const groups = parseIpv6Groups(rawHost);
        if (!groups || !isAllowedPrivateIpv6(groups))
            return undefined;
        return { host: rawHost, family: 6 };
    }
    return undefined;
}
export function normalizeRemoteAddress(remoteAddress) {
    if (!remoteAddress)
        return 'unknown';
    const withoutZone = remoteAddress.split('%', 1)[0].trim().toLowerCase();
    if (withoutZone.startsWith('::ffff:')) {
        const embedded = withoutZone.slice('::ffff:'.length);
        if (isIP(embedded) === 4)
            return embedded;
    }
    return withoutZone || 'unknown';
}
