import type { TTLEnvelope } from './types';


// Expiry of an envelope that only protects its value (see `protect`). Not Infinity: JSON cannot store that.
const NEVER = Number.MAX_SAFE_INTEGER;


// Expiry timestamp of a stored value, Infinity when it has no TTL
function expiry(value: unknown): number {
    return isEnvelope(value) ? value.__e : Infinity;
}

function isEnvelope<V>(value: unknown): value is TTLEnvelope<V> {
    return value !== null
        && typeof value === 'object'
        && '__e' in (value as Record<string, unknown>)
        && '__v' in (value as Record<string, unknown>);
}

// A value that looks like an envelope would be taken for one when it is read back. Stored inside a real
// envelope it is not, and versions that do not know about this read it correctly too.
function protect<V>(value: V): V | TTLEnvelope<V> {
    return isEnvelope(value) ? { __e: NEVER, __v: value } : value;
}


export { expiry, isEnvelope, NEVER, protect };
