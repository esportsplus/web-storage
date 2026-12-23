import { expiry } from '~/envelope';
import { turn } from '~/turn';
import type { Driver } from '~/types';


let stores = new Map<string, Map<unknown, unknown>>();


class MemoryDriver<T> implements Driver<T> {

    private store: Map<keyof T, T[keyof T]>;


    constructor(name: string, _version: number) {
        let existing = stores.get(name);

        if (existing) {
            this.store = existing as Map<keyof T, T[keyof T]>;
        }
        else {
            this.store = new Map();
            stores.set(name, this.store as Map<unknown, unknown>);
        }
    }


    private pick(keys: (keyof T)[]): Map<keyof T, T[keyof T]> {
        let results = new Map<keyof T, T[keyof T]>();

        for (let i = 0, n = keys.length; i < n; i++) {
            let value = this.store.get(keys[i]);

            if (value !== undefined) {
                results.set(keys[i], value);
            }
        }

        return results;
    }


    async all(): Promise<T> {
        let result = {} as T;

        for (let [key, value] of this.store) {
            result[key] = value;
        }

        return result;
    }

    async clear(): Promise<void> {
        this.store.clear();
    }

    async delete(keys: (keyof T)[]): Promise<void> {
        for (let i = 0, n = keys.length; i < n; i++) {
            this.store.delete(keys[i]);
        }
    }

    async get(key: keyof T): Promise<T[keyof T] | undefined> {
        return this.store.get(key);
    }

    async map(fn: (value: T[keyof T], key: keyof T, i: number) => void | Promise<void>, stopped?: () => boolean): Promise<void> {
        let i = 0;

        for (let [key, value] of this.store) {
            if (stopped?.()) {
                break;
            }

            await fn(value, key, i++);
        }
    }

    async only(keys: (keyof T)[]): Promise<Map<keyof T, T[keyof T]>> {
        return this.pick(keys);
    }

    async peek(keys: (keyof T)[]): Promise<() => Map<keyof T, T[keyof T]>> {
        let results = this.pick(keys);

        return () => results;
    }

    async replace(entries: [keyof T, T[keyof T]][]): Promise<void> {
        for (let i = 0, n = entries.length; i < n; i++) {
            this.store.set(entries[i][0], entries[i][1]);
        }
    }

    async scan(fn: (key: keyof T, expires: number, read: () => T[keyof T]) => void): Promise<void> {
        await turn();

        for (let [key, value] of this.store) {
            if (value !== undefined && value !== null) {
                fn(key, expiry(value), () => value);
            }
        }
    }

    async set(key: keyof T, value: T[keyof T]): Promise<boolean> {
        this.store.set(key, value);
        return true;
    }
}


export { MemoryDriver };
