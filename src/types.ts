import { DriverType } from './constants';


// What the callback of a transaction has written so far.
type Transaction<T> = {
    cleared: boolean;
    error?: Error;
    /** What the last write returned. A callback may return it, as in `() => store.set('a', 1)`. */
    returned?: Promise<unknown>;
    /** The last write of each key, in the order in which they were made. `null` deletes. */
    writes: Map<keyof T, { stored: unknown; value: T[keyof T] | undefined } | null>;
};

interface Driver<T> {
    all(): Promise<T>;
    transaction(transaction: DriverTransaction<T>): Promise<void>;
    clear(): Promise<void>;
    delete(keys: (keyof T)[]): Promise<void>;
    destroy(): Promise<void>;
    get(key: keyof T): Promise<T[keyof T] | undefined>;
    map(fn: (value: T[keyof T], key: keyof T, i: number) => void | Promise<void>): Promise<void>;
    only(keys: (keyof T)[]): Promise<Map<keyof T, T[keyof T]>>;
    replace(entries: [keyof T, T[keyof T]][]): Promise<void>;
    set(key: keyof T, value: T[keyof T]): Promise<boolean>;
}

// Clears first. A key is in `remove` or in `set`, never in both.
type DriverTransaction<T> = {
    clear: boolean;
    remove: (keyof T)[];
    set: [keyof T, T[keyof T]][];
};

type Filter<T> = (data: { i: number; key: keyof T; stop: VoidFunction; value: T[keyof T] }) => boolean | Promise<boolean>;

type MigrationContext = {
    all(): Promise<Record<string, unknown>>;
};

type MigrationFn = (old: MigrationContext) => Promise<Record<string, unknown>>;

type Options = {
    driver?: DriverType.IndexedDB | DriverType.LocalStorage | DriverType.Memory | DriverType.SessionStorage;
    migrations?: Record<number, MigrationFn>;
    name: string;
    version: number;
};

type SetOptions = {
    ttl?: number;
};

type TTLEnvelope<V> = {
    __e: number;
    __v: V;
};


type GlobalCallback<T> = (key: keyof T, newValue: T[keyof T] | undefined, oldValue: T[keyof T] | undefined) => void;

type KeyCallback<T, K extends keyof T = keyof T> = (newValue: T[K] | undefined, oldValue: T[K] | undefined) => void;


export type { Driver, DriverTransaction, Filter, GlobalCallback, KeyCallback, MigrationFn, Options, SetOptions, Transaction, TTLEnvelope };