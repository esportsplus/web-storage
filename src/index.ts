import { encryption } from '@esportsplus/utilities';
import { DriverType } from './constants';
import { isEnvelope, NEVER, protect } from './envelope';
import { IndexedDBDriver } from '~/drivers/indexeddb';
import { LocalStorageDriver } from '~/drivers/localstorage';
import { MemoryDriver } from '~/drivers/memory';
import { SessionStorageDriver } from '~/drivers/sessionstorage';

import type { Cipher } from '@esportsplus/utilities';
import type { Driver, Filter, GlobalCallback, KeyCallback, MigrationFn, Options, SetOptions, TTLEnvelope } from './types';


const VERSION_KEY = '__version__';


// Every salt (one per session that wrote to the store) needs a slow key derivation, and the cipher only
// caches a limited number of derived keys. Working salt by salt derives each key once, whatever order the
// values are in.
async function decryptAll(values: unknown[], cipher: Cipher): Promise<unknown[]> {
    let result: unknown[] = new Array(values.length),
        salts = new Map<string, number[]>();

    for (let i = 0, n = values.length; i < n; i++) {
        let value = values[i];

        if (typeof value !== 'string') {
            result[i] = deserialize(value);
            continue;
        }

        let salt = value.slice(0, value.indexOf('.')),
            indexes = salts.get(salt);

        if (indexes) {
            indexes.push(i);
        }
        else {
            salts.set(salt, [i]);
        }
    }

    for (let indexes of salts.values()) {
        for (let i = 0, n = indexes.length; i < n; i++) {
            result[indexes[i]] = await deserialize(values[indexes[i]], cipher);
        }
    }

    return result;
}

// Values that are missing or cannot be decrypted are left out
async function decryptMap<K, V>(raw: Map<K, V>, cipher: Cipher): Promise<Map<K, V>> {
    let keys = [...raw.keys()],
        result = new Map<K, V>(),
        values = await decryptAll([...raw.values()], cipher);

    for (let i = 0, n = keys.length; i < n; i++) {
        if (values[i] !== undefined) {
            result.set(keys[i], values[i] as V);
        }
    }

    return result;
}

function deserialize<V>(value: unknown): V | undefined;
function deserialize<V>(value: unknown, cipher: Cipher): Promise<V | undefined>;
function deserialize<V>(value: unknown, cipher?: Cipher): V | undefined | Promise<V | undefined> {
    if (value === undefined || value === null) {
        return undefined;
    }

    if (cipher !== undefined && typeof value === 'string') {
        try {
            return cipher.decrypt<V>(value).then((v) => v, () => undefined);
        }
        catch {
            return undefined;
        }
    }

    return value as V;
}

async function serialize<V>(value: V, cipher: Cipher | null): Promise<string | V> {
    if (value === undefined || value === null) {
        return value;
    }

    if (cipher) {
        return cipher.encrypt(value);
    }

    return value;
}

// True when `all` can hand out what the driver returned: nothing to hide, to unwrap or to expire
function isPlain(raw: Record<string, unknown>): boolean {
    if (VERSION_KEY in raw || Object.getPrototypeOf(raw) !== Object.prototype) {
        return false;
    }

    for (let key in raw) {
        let value = raw[key];

        if (value === undefined || value === null || isEnvelope(value)) {
            return false;
        }
    }

    return true;
}

function notify<T>(
    globals: Set<GlobalCallback<T>>,
    listeners: Map<keyof T, Set<KeyCallback<T>>>,
    key: keyof T,
    newValue: T[keyof T] | undefined,
    oldValue: T[keyof T] | undefined
): void {
    let set = listeners.get(key);

    if (set) {
        for (let cb of set) {
            cb(newValue, oldValue);
        }
    }

    for (let cb of globals) {
        cb(key, newValue, oldValue);
    }
}

// Old values as subscribers get them, without the TTL envelope
function previous<K, V>(raw: Map<K, V>): Map<K, V> {
    let result = new Map<K, V>();

    for (let [key, value] of raw) {
        result.set(key, unwrap<V>(value).value);
    }

    return result;
}

function unwrap<V>(value: unknown): { expired: boolean; hasTTL: boolean; value: V } {
    if (isEnvelope<V>(value)) {
        return {
            expired: Date.now() > value.__e,
            hasTTL: value.__e !== NEVER,
            value: value.__v
        };
    }

    return { expired: false, hasTTL: false, value: value as V };
}

// A stored null counts as missing
function withoutNull<K, V>(raw: Map<K, V>): Map<K, V> {
    for (let [key, value] of raw) {
        if (value === null) {
            raw.delete(key);
        }
    }

    return raw;
}

async function migrate<T>(driver: Driver<T>, migrations: Record<number, MigrationFn>, version: number): Promise<void> {
    let raw = await driver.get(VERSION_KEY as keyof T),
        stored = typeof raw === 'number' ? raw : 0;

    if (stored >= version) {
        return;
    }

    let keys = Object.keys(migrations).map(Number).filter((v) => v > stored && v <= version).sort((a, b) => a - b);

    for (let i = 0, n = keys.length; i < n; i++) {
        let all = await driver.all(),
            data: Record<string, unknown> = {};

        for (let key in all) {
            if (key !== VERSION_KEY) {
                data[key] = all[key as keyof T];
            }
        }

        let transformed = await migrations[keys[i]]({ all: () => Promise.resolve(data) });

        let entries: [keyof T, T[keyof T]][] = [];

        for (let key in transformed) {
            entries.push([key as keyof T, transformed[key] as T[keyof T]]);
        }

        await driver.clear();

        if (entries.length > 0) {
            await driver.replace(entries);
        }
    }

    await driver.set(VERSION_KEY as keyof T, version as T[keyof T]);
}


class Local<T> {

    private cipher: Cipher | null;

    private driver: Driver<T>;

    private globals: Set<GlobalCallback<T>>;

    private listeners: Map<keyof T, Set<KeyCallback<T>>>;

    private ready: Promise<void>;

    private version: number;


    constructor(options: Options, secret?: string) {
        this.cipher = null;
        this.globals = new Set();
        this.listeners = new Map();

        let { migrations, name, version = 1 } = options;

        this.version = version;

        if (options.driver === DriverType.LocalStorage) {
            this.driver = new LocalStorageDriver<T>(name, version);
        }
        else if (options.driver === DriverType.Memory) {
            this.driver = new MemoryDriver<T>(name, version);
        }
        else if (options.driver === DriverType.SessionStorage) {
            this.driver = new SessionStorageDriver<T>(name, version);
        }
        else {
            this.driver = new IndexedDBDriver<T>(name, version);
        }

        let init = secret
            ? encryption(secret).then((c) => { this.cipher = c; })
            : Promise.resolve();

        if (migrations) {
            this.ready = init.then(() => migrate(this.driver, migrations, version));
        }
        else {
            this.ready = init;
        }
    }


    // Calls `live` for every live key and returns the expired entries
    private async inspect(live: (key: keyof T) => void): Promise<[keyof T, () => T[keyof T]][]> {
        let expired: [keyof T, () => T[keyof T]][] = [];

        if (this.cipher === null) {
            await this.driver.scan((key, expires, read) => {
                if (key as string === VERSION_KEY) {
                    return;
                }

                if (expires !== Infinity && Date.now() > expires) {
                    expired.push([key, () => unwrap<T[keyof T]>(read()).value]);
                }
                else {
                    live(key);
                }
            });

            return expired;
        }

        let keys: (keyof T)[] = [],
            values: unknown[] = [];

        await this.driver.scan((key, _, read) => {
            if (key as string !== VERSION_KEY) {
                keys.push(key);
                values.push(read());
            }
        });

        values = await decryptAll(values, this.cipher);

        for (let i = 0, n = keys.length; i < n; i++) {
            if (values[i] === undefined) {
                continue;
            }

            let unwrapped = unwrap<T[keyof T]>(values[i]);

            if (unwrapped.expired) {
                expired.push([keys[i], () => unwrapped.value]);
            }
            else {
                live(keys[i]);
            }
        }

        return expired;
    }

    // Same as `inspect`, and deletes the expired entries
    private async sweep(live: (key: keyof T) => void): Promise<void> {
        let expired = await this.inspect(live);

        if (expired.length > 0) {
            await this.driver.delete(expired.map(([key]) => key));
        }
    }

    private watched(): boolean {
        if (this.globals.size > 0) {
            return true;
        }

        for (let set of this.listeners.values()) {
            if (set.size > 0) {
                return true;
            }
        }

        return false;
    }


    async all(): Promise<T> {
        await this.ready;

        let expired: (keyof T)[] = [],
            raw = await this.driver.all(),
            result = {} as T;

        if (this.cipher === null && isPlain(raw as Record<string, unknown>)) {
            return raw;
        }

        let decrypted = this.cipher === null
                ? null
                : await decryptAll(Object.values(raw as Record<string, unknown>), this.cipher),
            i = 0;

        for (let key in raw) {
            let value = decrypted === null ? deserialize(raw[key]) : decrypted[i++];

            if (key === VERSION_KEY || value === undefined) {
                continue;
            }

            let unwrapped = unwrap<T[keyof T]>(value);

            if (unwrapped.expired) {
                expired.push(key as keyof T);
                continue;
            }

            (result as Record<string, unknown>)[key] = unwrapped.value;
        }

        if (expired.length > 0) {
            await this.driver.delete(expired);
        }

        return result;
    }

    async clear(): Promise<void> {
        await this.ready;

        let allData = {} as T;

        if (this.watched()) {
            allData = await this.all();
        }
        else {
            // Nobody needs the old values. Reading a single key instead of all of them keeps the order of
            // overlapping calls: operations started right after `clear` still run before it wipes the store.
            await this.only(VERSION_KEY as keyof T);
        }

        let keys = Object.keys(allData as Record<string, unknown>) as (keyof T)[];

        await this.driver.clear();
        await this.driver.set(VERSION_KEY as keyof T, this.version as T[keyof T]);

        for (let i = 0, n = keys.length; i < n; i++) {
            notify(this.globals, this.listeners, keys[i], undefined, allData[keys[i]]);
        }
    }

    async cleanup(): Promise<void> {
        await this.ready;

        let expired = await this.inspect(() => {});

        if (expired.length > 0) {
            await this.driver.delete(expired.map(([key]) => key));

            for (let i = 0, n = expired.length; i < n; i++) {
                let [key, read] = expired[i];

                notify(this.globals, this.listeners, key, undefined, read());
            }
        }
    }

    async count(): Promise<number> {
        await this.ready;

        let total = 0;

        await this.sweep(() => { total++; });

        return total;
    }

    async delete(...keys: (keyof T)[]): Promise<void> {
        await this.ready;

        let old = await this.driver.peek(keys);

        await this.driver.delete(keys);

        if (!this.watched()) {
            return;
        }

        let oldValues = previous(this.cipher === null ? withoutNull(old()) : await decryptMap(old(), this.cipher));

        for (let i = 0, n = keys.length; i < n; i++) {
            notify(this.globals, this.listeners, keys[i], undefined, oldValues.get(keys[i]));
        }
    }

    async filter(fn: Filter<T>): Promise<T> {
        await this.ready;

        let expired: (keyof T)[] = [],
            i = 0,
            result = {} as T,
            stop = () => { stopped = true; },
            stopped = false;

        await this.driver.map(async (raw, key) => {
            if (key as string === VERSION_KEY) {
                return;
            }

            let deserialized = this.cipher === null
                    ? deserialize<T[keyof T] | TTLEnvelope<T[keyof T]>>(raw)
                    : await deserialize<T[keyof T] | TTLEnvelope<T[keyof T]>>(raw, this.cipher),
                unwrapped = unwrap<T[keyof T]>(deserialized);

            if (deserialized === undefined) {
                return;
            }

            if (unwrapped.expired) {
                expired.push(key);
                return;
            }

            if (await fn({ i: i++, key, stop, value: unwrapped.value })) {
                result[key] = unwrapped.value;
            }
        }, () => stopped);

        if (expired.length > 0) {
            await this.driver.delete(expired);
        }

        return result;
    }

    async get(key: keyof T): Promise<T[keyof T] | undefined>;
    async get(key: keyof T, factory: () => T[keyof T] | Promise<T[keyof T]>): Promise<T[keyof T]>;
    async get(key: keyof T, factory?: () => T[keyof T] | Promise<T[keyof T]>): Promise<T[keyof T] | undefined> {
        await this.ready;

        let raw = await this.driver.get(key),
            deserialized = this.cipher === null
                ? deserialize<T[keyof T] | TTLEnvelope<T[keyof T]>>(raw)
                : await deserialize<T[keyof T] | TTLEnvelope<T[keyof T]>>(raw, this.cipher),
            missing = false,
            unwrapped = unwrap<T[keyof T]>(deserialized);

        if (deserialized === undefined) {
            missing = true;
        }
        else if (unwrapped.expired) {
            await this.driver.delete([key]);
            missing = true;
        }

        if (missing) {
            if (factory) {
                let value = await factory();

                await this.set(key, value);

                return value;
            }

            return undefined;
        }

        return unwrapped.value;
    }

    async keys(): Promise<(keyof T)[]> {
        await this.ready;

        let result: (keyof T)[] = [];

        await this.sweep((key) => { result.push(key); });

        return result;
    }

    async length(): Promise<number> {
        await this.ready;

        return this.count();
    }

    async map(fn: (value: T[keyof T], key: keyof T, i: number) => void | Promise<void>): Promise<void> {
        await this.ready;

        let expired: (keyof T)[] = [],
            j = 0;

        await this.driver.map(async (raw, key) => {
            if (key as string === VERSION_KEY) {
                return;
            }

            let deserialized = this.cipher === null
                    ? deserialize<T[keyof T] | TTLEnvelope<T[keyof T]>>(raw)
                    : await deserialize<T[keyof T] | TTLEnvelope<T[keyof T]>>(raw, this.cipher),
                unwrapped = unwrap<T[keyof T]>(deserialized);

            if (deserialized === undefined) {
                return;
            }

            if (unwrapped.expired) {
                expired.push(key);
                return;
            }

            await fn(unwrapped.value, key, j++);
        });

        if (expired.length > 0) {
            await this.driver.delete(expired);
        }
    }

    async only(...keys: (keyof T)[]): Promise<T> {
        await this.ready;

        let expired: (keyof T)[] = [],
            raw = await this.driver.only(keys),
            result = {} as T;

        raw = this.cipher === null ? withoutNull(raw) : await decryptMap(raw, this.cipher);

        for (let [key, value] of raw) {
            let unwrapped = unwrap<T[keyof T]>(value);

            if (unwrapped.expired) {
                expired.push(key);
                continue;
            }

            result[key] = unwrapped.value;
        }

        if (expired.length > 0) {
            await this.driver.delete(expired);
        }

        return result;
    }

    async persist(key: keyof T): Promise<boolean> {
        await this.ready;

        let raw = await this.driver.get(key),
            deserialized = this.cipher === null
                ? deserialize<T[keyof T] | TTLEnvelope<T[keyof T]>>(raw)
                : await deserialize<T[keyof T] | TTLEnvelope<T[keyof T]>>(raw, this.cipher);

        if (deserialized === undefined) {
            return false;
        }

        let unwrapped = unwrap<T[keyof T]>(deserialized);

        if (unwrapped.expired) {
            await this.driver.delete([key]);
            return false;
        }

        if (!unwrapped.hasTTL) {
            return true;
        }

        return this.driver.set(
            key,
            await serialize(protect(unwrapped.value), this.cipher) as T[keyof T]
        );
    }

    async replace(values: Partial<T>): Promise<string[]> {
        await this.ready;

        let entries: [keyof T, unknown][] = [],
            failed: string[] = [],
            fetchKeys = Object.keys(values) as (keyof T)[],
            old = await this.driver.peek(fetchKeys);

        for (let key of fetchKeys) {
            try {
                entries.push([
                    key,
                    await serialize(protect(values[key]), this.cipher)
                ]);
            }
            catch {
                failed.push(key as string);
            }
        }

        if (entries.length > 0) {
            await this.driver.replace(entries as [keyof T, T[keyof T]][]);
        }

        if (!this.watched()) {
            return failed;
        }

        let oldValues = previous(this.cipher === null ? withoutNull(old()) : await decryptMap(old(), this.cipher));

        for (let i = 0, n = entries.length; i < n; i++) {
            let key = entries[i][0];

            notify(this.globals, this.listeners, key, values[key] as T[keyof T], oldValues.get(key));
        }

        return failed;
    }

    async set(key: keyof T, value: T[keyof T], options?: SetOptions): Promise<boolean> {
        await this.ready;

        try {
            let hasSubscribers = this.globals.size > 0 || (this.listeners.get(key)?.size ?? 0) > 0,
                oldValue: T[keyof T] | undefined,
                stored: T[keyof T] | string;

            if (hasSubscribers) {
                let raw = await this.driver.get(key),
                    oldDeserialized = this.cipher === null
                        ? deserialize<T[keyof T] | TTLEnvelope<T[keyof T]>>(raw)
                        : await deserialize<T[keyof T] | TTLEnvelope<T[keyof T]>>(raw, this.cipher);

                oldValue = oldDeserialized === undefined ? undefined : unwrap<T[keyof T]>(oldDeserialized).value;
            }

            if (options?.ttl != null && options.ttl > 0) {
                let envelope: TTLEnvelope<T[keyof T]> = {
                    __e: Date.now() + options.ttl,
                    __v: value
                };

                stored = await serialize(envelope, this.cipher) as T[keyof T];
            }
            else {
                stored = await serialize(protect(value), this.cipher) as T[keyof T];
            }

            let result = await this.driver.set(key, stored as T[keyof T]);

            if (hasSubscribers) {
                notify(this.globals, this.listeners, key, value, oldValue);
            }

            return result;
        }
        catch {
            return false;
        }
    }

    subscribe(callback: GlobalCallback<T>): () => void;
    subscribe<K extends keyof T>(key: K, callback: KeyCallback<T, K>): () => void;
    subscribe<K extends keyof T>(keyOrCallback: K | GlobalCallback<T>, callback?: KeyCallback<T, K>): () => void {
        if (typeof keyOrCallback === 'function') {
            let cb = keyOrCallback as GlobalCallback<T>;

            this.globals.add(cb);

            return () => { this.globals.delete(cb); };
        }

        let cb = callback as KeyCallback<T, K>,
            key = keyOrCallback as K,
            set = this.listeners.get(key);

        if (!set) {
            set = new Set();
            this.listeners.set(key, set);
        }

        set.add(cb as KeyCallback<T>);

        return () => { set.delete(cb as KeyCallback<T>); };
    }

    async ttl(key: keyof T): Promise<number> {
        await this.ready;

        let raw = await this.driver.get(key),
            deserialized = this.cipher === null
                ? deserialize<T[keyof T] | TTLEnvelope<T[keyof T]>>(raw)
                : await deserialize<T[keyof T] | TTLEnvelope<T[keyof T]>>(raw, this.cipher);

        if (deserialized === undefined) {
            return -1;
        }

        if (!isEnvelope(deserialized) || deserialized.__e === NEVER) {
            return -1;
        }

        let remaining = deserialized.__e - Date.now();

        if (remaining <= 0) {
            await this.driver.delete([key]);
            return -1;
        }

        return remaining;
    }
}


export default <T>(options: Options, secret?: string) => {
    return new Local<T>(options, secret);
};
export { DriverType } from './constants';
export type { Local };
