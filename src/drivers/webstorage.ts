import { expiry } from '~/envelope';
import { compress, decompress } from '~/lz';
import { turn } from '~/turn';
import type { Driver } from '~/types';


type Unpacked = { expires?: number; json: string; own: boolean; raw: string };


// Total chars (compressed + decompressed) kept per driver
let MAX_UNPACKED = 4_194_304;


class WebStorageDriver<T> implements Driver<T> {

    private prefix: string;
    private storage: Storage;

    // Decompressed text by storage key. Never trusted on its own: an entry only counts while its `raw`
    // equals what storage returns right now, so writes by other tabs, instances or direct access are
    // always seen. `own` marks text that was compressed here, only then is `raw` what we would write.
    private unpacked: Map<string, Unpacked>;

    private unpackedSize: number;


    constructor(storage: Storage, name: string, version: number) {
        this.prefix = `${name}:${version}:`;
        this.storage = storage;
        this.unpacked = new Map();
        this.unpackedSize = 0;
    }


    private forget(key: string) {
        let entry = this.unpacked.get(key);

        if (entry !== undefined) {
            this.unpacked.delete(key);
            this.unpackedSize -= entry.json.length + entry.raw.length;
        }
    }

    // Storage keys, prefix included
    private getKeys(): string[] {
        let keys: string[] = [];

        for (let i = 0, n = this.storage.length; i < n; i++) {
            let key = this.storage.key(i);

            if (key && key.startsWith(this.prefix)) {
                keys.push(key);
            }
        }

        return keys;
    }

    private key(key: keyof T): string {
        return this.prefix + String(key);
    }

    private parse(key: string, raw: string | null): unknown {
        if (raw === null) {
            return undefined;
        }

        try {
            return JSON.parse(raw.charCodeAt(0) === 1 ? this.unpack(key, raw) : raw);
        }
        catch {
            return undefined;
        }
    }

    private remember(key: string, entry: Unpacked) {
        let size = entry.json.length + entry.raw.length;

        this.forget(key);

        if (size > MAX_UNPACKED) {
            return;
        }

        this.unpacked.set(key, entry);
        this.unpackedSize += size;

        for (let oldest of this.unpacked.keys()) {
            if (this.unpackedSize <= MAX_UNPACKED) {
                break;
            }

            this.forget(oldest);
        }
    }

    private unpack(key: string, raw: string): string {
        let entry = this.unpacked.get(key);

        if (entry !== undefined && entry.raw === raw) {
            return entry.json;
        }

        let json = decompress(raw.slice(1));

        this.remember(key, { json, own: false, raw });

        return json;
    }

    private write(key: string, value: T[keyof T]) {
        let json = JSON.stringify(value);

        if (json.length < 100) {
            this.storage.setItem(key, json);
            this.forget(key);
            return;
        }

        let entry = this.unpacked.get(key);

        if (entry === undefined || !entry.own || entry.json !== json) {
            entry = { json, own: true, raw: '\x01' + compress(json) };
        }

        this.storage.setItem(key, entry.raw);
        this.remember(key, entry);
    }


    async all(): Promise<T> {
        let keys = this.getKeys(),
            result = {} as T;

        for (let i = 0, n = keys.length; i < n; i++) {
            let value = this.parse(keys[i], this.storage.getItem(keys[i]));

            if (value !== undefined) {
                result[keys[i].slice(this.prefix.length) as keyof T] = value as T[keyof T];
            }
        }

        return result;
    }

    async clear(): Promise<void> {
        let keys = this.getKeys();

        for (let i = 0, n = keys.length; i < n; i++) {
            this.storage.removeItem(keys[i]);
        }

        this.unpacked.clear();
        this.unpackedSize = 0;
    }

    async delete(keys: (keyof T)[]): Promise<void> {
        for (let i = 0, n = keys.length; i < n; i++) {
            let key = this.key(keys[i]);

            this.storage.removeItem(key);
            this.forget(key);
        }
    }

    async get(key: keyof T): Promise<T[keyof T] | undefined> {
        let k = this.key(key);

        return this.parse(k, this.storage.getItem(k)) as T[keyof T] | undefined;
    }

    async map(fn: (value: T[keyof T], key: keyof T, i: number) => void | Promise<void>, stopped?: () => boolean): Promise<void> {
        let keys = this.getKeys();

        for (let i = 0, n = keys.length; i < n && !stopped?.(); i++) {
            let value = this.parse(keys[i], this.storage.getItem(keys[i]));

            if (value !== undefined) {
                await fn(value as T[keyof T], keys[i].slice(this.prefix.length) as keyof T, i);
            }
        }
    }

    async only(keys: (keyof T)[]): Promise<Map<keyof T, T[keyof T]>> {
        let results = new Map<keyof T, T[keyof T]>();

        for (let i = 0, n = keys.length; i < n; i++) {
            let key = this.key(keys[i]),
                value = this.parse(key, this.storage.getItem(key));

            if (value !== undefined) {
                results.set(keys[i], value as T[keyof T]);
            }
        }

        return results;
    }

    async peek(keys: (keyof T)[]): Promise<() => Map<keyof T, T[keyof T]>> {
        let entries: [keyof T, string][] = [];

        for (let i = 0, n = keys.length; i < n; i++) {
            let key = this.key(keys[i]),
                known = this.unpacked.get(key),
                raw = this.storage.getItem(key);

            if (raw !== null) {
                // JSON text never starts with \x01, so decompressed and compressed text cannot be confused
                entries.push([keys[i], known?.raw === raw ? known.json : raw]);
            }
        }

        return () => {
            let results = new Map<keyof T, T[keyof T]>();

            for (let i = 0, n = entries.length; i < n; i++) {
                let [key, text] = entries[i];

                try {
                    results.set(key, JSON.parse(text.charCodeAt(0) === 1 ? decompress(text.slice(1)) : text));
                }
                catch {}
            }

            return results;
        };
    }

    async replace(entries: [keyof T, T[keyof T]][]): Promise<void> {
        for (let i = 0, n = entries.length; i < n; i++) {
            this.write(this.key(entries[i][0]), entries[i][1]);
        }
    }

    async scan(fn: (key: keyof T, expires: number, read: () => T[keyof T]) => void): Promise<void> {
        let keys = this.getKeys();

        await turn();

        for (let i = 0, n = keys.length; i < n; i++) {
            let key = keys[i],
                known = this.unpacked.get(key),
                raw = this.storage.getItem(key);

            // This exact text was looked at before: answer without parsing it again
            if (known?.expires !== undefined && known.raw === raw) {
                let { expires, json } = known;

                fn(key.slice(this.prefix.length) as keyof T, expires, () => JSON.parse(json));
                continue;
            }

            let value = this.parse(key, raw) as T[keyof T];

            if (value === undefined || value === null) {
                continue;
            }

            let expires = expiry(value);

            known = this.unpacked.get(key);

            if (known?.raw === raw) {
                known.expires = expires;
            }

            fn(key.slice(this.prefix.length) as keyof T, expires, () => value);
        }
    }

    async set(key: keyof T, value: T[keyof T]): Promise<boolean> {
        try {
            this.write(this.key(key), value);
            return true;
        }
        catch {
            return false;
        }
    }
}


export { WebStorageDriver };
