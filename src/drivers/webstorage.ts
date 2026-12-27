import { compress, decompress } from '~/lz';
import type { Driver, DriverTransaction } from '~/types';


class WebStorageDriver<T> implements Driver<T> {

    private prefix: string;
    private storage: Storage;


    constructor(storage: Storage, name: string, version: number) {
        this.prefix = `${name}:${version}:`;
        this.storage = storage;
    }


    private getKeys(): string[] {
        let keys: string[] = [];

        for (let i = 0, n = this.storage.length; i < n; i++) {
            let key = this.storage.key(i);

            if (key && key.startsWith(this.prefix)) {
                keys.push(key.slice(this.prefix.length));
            }
        }

        return keys;
    }

    private key(key: keyof T): string {
        return this.prefix + String(key);
    }

    private parse(value: string | null): unknown {
        if (value === null) {
            return undefined;
        }

        try {
            if (value.charCodeAt(0) === 1) {
                return JSON.parse(decompress(value.slice(1)));
            }

            return JSON.parse(value);
        }
        catch (_unreadable) {
            return undefined;
        }
    }

    private serialize(value: T[keyof T]): string {
        let json = JSON.stringify(value);

        return json.length >= 100 ? '\x01' + compress(json) : json;
    }


    async all(): Promise<T> {
        let keys = this.getKeys(),
            result = {} as T;

        for (let i = 0, n = keys.length; i < n; i++) {
            let value = this.parse(this.storage.getItem(this.prefix + keys[i]));

            if (value !== undefined) {
                result[keys[i] as keyof T] = value as T[keyof T];
            }
        }

        return result;
    }

    // Nothing else runs in between, and if the storage is full, what was changed is put back.
    async transaction({ clear, remove, set }: DriverTransaction<T>): Promise<void> {
        let before = new Map<string, string | null>(),
            entries = set.map(([key, value]): [string, string] => [this.key(key), this.serialize(value)]),
            gone = remove.map((key) => this.key(key)),
            storage = this.storage;

        if (clear) {
            gone = gone.concat(this.getKeys().map((key) => this.prefix + key));
        }

        try {
            for (let i = 0, n = gone.length; i < n; i++) {
                if (!before.has(gone[i])) {
                    before.set(gone[i], storage.getItem(gone[i]));
                }

                storage.removeItem(gone[i]);
            }

            for (let i = 0, n = entries.length; i < n; i++) {
                let [key, value] = entries[i];

                if (!before.has(key)) {
                    before.set(key, storage.getItem(key));
                }

                storage.setItem(key, value);
            }
        }
        catch (error) {
            // First make room, or the old values may not fit.
            for (let key of before.keys()) {
                storage.removeItem(key);
            }

            for (let [key, value] of before) {
                if (value !== null) {
                    storage.setItem(key, value);
                }
            }

            throw error;
        }
    }

    async clear(): Promise<void> {
        let keys = this.getKeys();

        for (let i = 0, n = keys.length; i < n; i++) {
            this.storage.removeItem(this.prefix + keys[i]);
        }
    }

    async delete(keys: (keyof T)[]): Promise<void> {
        for (let i = 0, n = keys.length; i < n; i++) {
            this.storage.removeItem(this.key(keys[i]));
        }
    }

    async destroy(): Promise<void> {
        return this.clear();
    }

    async get(key: keyof T): Promise<T[keyof T] | undefined> {
        return this.parse(this.storage.getItem(this.key(key))) as T[keyof T] | undefined;
    }

    async map(fn: (value: T[keyof T], key: keyof T, i: number) => void | Promise<void>): Promise<void> {
        let keys = this.getKeys();

        for (let i = 0, n = keys.length; i < n; i++) {
            let value = this.parse(this.storage.getItem(this.prefix + keys[i]));

            if (value !== undefined) {
                await fn(value as T[keyof T], keys[i] as keyof T, i);
            }
        }
    }

    async only(keys: (keyof T)[]): Promise<Map<keyof T, T[keyof T]>> {
        let results = new Map<keyof T, T[keyof T]>();

        for (let i = 0, n = keys.length; i < n; i++) {
            let value = this.parse(this.storage.getItem(this.key(keys[i])));

            if (value !== undefined) {
                results.set(keys[i], value as T[keyof T]);
            }
        }

        return results;
    }

    async replace(entries: [keyof T, T[keyof T]][]): Promise<void> {
        for (let i = 0, n = entries.length; i < n; i++) {
            this.storage.setItem(this.key(entries[i][0]), this.serialize(entries[i][1]));
        }
    }

    async set(key: keyof T, value: T[keyof T]): Promise<boolean> {
        try {
            this.storage.setItem(this.key(key), this.serialize(value));
            return true;
        }
        catch {
            return false;
        }
    }
}


export { WebStorageDriver };
