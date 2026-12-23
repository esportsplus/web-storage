import { expiry } from '~/envelope';
import type { Driver } from '~/types';


type Connection = { db: Promise<IDBDatabase>; reads: IDBObjectStore | null };


// A batch grows while it takes less than BATCH_FAST ms and shrinks above BATCH_SLOW ms. That bounds memory
// and blocking time for stores with large values, while small values quickly reach BATCH_MAX.
let BATCH_FAST = 8;
let BATCH_MAX = 1024;
let BATCH_MIN = 32;
let BATCH_SLOW = 32;

// Largest count IndexedDB accepts
let COUNT_MAX = 0xFFFFFFFF;

// Looking for runs costs one request, below this many keys it is cheaper to ask for each key
let RUN_MIN_KEYS = 32;


let connections = new Map<string, Connection>();


// Results of requests made in one transaction. They finish in the order they were made, so the last one
// finishing means that all did.
function collect<T>(requests: IDBRequest<T>[]): Promise<T[]> {
    return new Promise((resolve, reject) => {
        let n = requests.length;

        if (n === 0) {
            resolve([]);
            return;
        }

        for (let i = 0; i < n; i++) {
            requests[i].onerror = () => reject(requests[i].error);
        }

        requests[n - 1].onsuccess = () => resolve(requests.map((request) => request.result));
    });
}

// Not supported by every browser, without it the transaction commits by itself a little later
function commit(tx: IDBTransaction) {
    tx.commit?.();
}

// A failed request aborts its transaction, and so can the browser on its own (disk full, storage cleared).
// Only the abort event covers both, and `tx.error` is not set before it.
function completed(tx: IDBTransaction): Promise<void> {
    return new Promise((resolve, reject) => {
        tx.onabort = () => reject(tx.error ?? new DOMException('@esportsplus/web-storage: transaction aborted', 'AbortError'));
        tx.oncomplete = () => resolve();
        commit(tx);
    });
}

function connect(name: string, version: number): Connection {
    let key = `${name}:${version}`,
        connection = connections.get(key);

    if (connection === undefined) {
        connection = {
            db: new Promise((resolve, reject) => {
                let request = indexedDB.open(name, version);

                request.onupgradeneeded = () => {
                    let db = request.result;

                    if (!db.objectStoreNames.contains(name)) {
                        db.createObjectStore(name);
                    }
                };

                request.onerror = () => reject(request.error);
                request.onsuccess = () => resolve(request.result);
            }),
            reads: null
        };
        connections.set(key, connection);
    }

    return connection;
}

// Groups `keys` into runs that are neighbours in the store, so that a run can be read or deleted by one
// request without touching other entries. Returns null when asking for each key is the better choice.
async function findRuns(store: IDBObjectStore, keys: unknown[]): Promise<string[][] | null> {
    if (!keys.every((key) => typeof key === 'string')) {
        return null;
    }

    let limit = keys.length * 4,
        run: string[] | null = null,
        runs: string[][] = [],
        // The default sort compares UTF-16 code units, which is also how IndexedDB orders strings
        sorted = [...keys as string[]].sort(),
        stored = await promisify(store.getAllKeys(range(sorted), limit)),
        wanted = new Set<unknown>(keys);

    if (stored.length === limit) {
        return null;
    }

    for (let i = 0, n = stored.length; i < n; i++) {
        if (!wanted.has(stored[i])) {
            run = null;
            continue;
        }

        if (run === null) {
            run = [];
            runs.push(run);
        }

        run.push(stored[i] as string);
    }

    return runs.length * 2 > keys.length ? null : runs;
}

async function pick<T>(store: IDBObjectStore, keys: (keyof T)[]): Promise<Map<keyof T, T[keyof T]>> {
    let results = new Map<keyof T, T[keyof T]>(),
        values = await collect<T[keyof T]>(keys.map((key) => store.get(key as IDBValidKey)));

    for (let i = 0, n = keys.length; i < n; i++) {
        if (values[i] !== undefined) {
            results.set(keys[i], values[i]);
        }
    }

    return results;
}

function promisify<T>(request: IDBRequest<T>): Promise<T> {
    return new Promise((resolve, reject) => {
        request.onerror = () => reject(request.error);
        request.onsuccess = () => resolve(request.result);
    });
}

function range(sorted: string[]): IDBKeyRange {
    return IDBKeyRange.bound(sorted[0], sorted[sorted.length - 1]);
}


class IndexedDBDriver<T> implements Driver<T> {

    private connection: Connection;

    private name: string;


    constructor(name: string, version: number) {
        this.connection = connect(name, version);
        this.name = name;
    }


    // All entries in key order, from a single transaction. The browser closes it when the consumer waits for
    // something else in the meantime. Then the rest is read at once, so that a consumer that keeps adding
    // entries cannot keep this going forever.
    private async *batches(): AsyncGenerator<{ keys: IDBValidKey[]; values: T[keyof T][] }> {
        let db = await this.connection.db,
            query: IDBKeyRange | null = null,
            size = BATCH_MIN,
            store = this.open(db, 'readonly');

        while (true) {
            let request: IDBRequest<IDBValidKey[]>,
                start = performance.now();

            try {
                request = store.getAllKeys(query, size);
            }
            catch {
                size = COUNT_MAX;
                store = this.open(db, 'readonly');
                request = store.getAllKeys(query, size);
            }

            let [keys, values] = await Promise.all([
                    promisify(request),
                    promisify<T[keyof T][]>(store.getAll(query, size))
                ]),
                elapsed = performance.now() - start,
                n = keys.length;

            yield { keys, values };

            if (n < size) {
                return;
            }

            query = IDBKeyRange.lowerBound(keys[n - 1], true);

            if (elapsed < BATCH_FAST) {
                size = Math.min(size * 4, BATCH_MAX);
            }
            else if (elapsed > BATCH_SLOW) {
                size = Math.max(size >> 1, 1);
            }
        }
    }

    // A new transaction ends the sharing of the previous one (see `get`): calls keep running in the order
    // they were made, and reads see every write that was called before them.
    private open(db: IDBDatabase, mode: IDBTransactionMode): IDBObjectStore {
        this.connection.reads = null;

        return db.transaction(this.name, mode).objectStore(this.name);
    }


    async all(): Promise<T> {
        let db = await this.connection.db,
            store = this.open(db, 'readonly'),
            [keys, values] = await Promise.all([
                promisify(store.getAllKeys()),
                promisify(store.getAll())
            ]),
            result = {} as T;

        for (let i = 0, n = keys.length; i < n; i++) {
            result[keys[i] as keyof T] = values[i];
        }

        return result;
    }

    async clear(): Promise<void> {
        let db = await this.connection.db;

        await promisify(this.open(db, 'readwrite').clear());
    }

    async delete(keys: (keyof T)[]): Promise<void> {
        let db = await this.connection.db,
            store = this.open(db, 'readwrite'),
            runs = keys.length < RUN_MIN_KEYS ? null : await findRuns(store, keys);

        if (runs === null) {
            for (let i = 0, n = keys.length; i < n; i++) {
                store.delete(keys[i] as IDBValidKey);
            }
        }
        else {
            for (let i = 0, n = runs.length; i < n; i++) {
                store.delete(range(runs[i]));
            }
        }

        return completed(store.transaction);
    }

    async get(key: keyof T): Promise<T[keyof T] | undefined> {
        let connection = this.connection,
            db = await connection.db;

        // Calls made together (`Promise.all` over keys) share one transaction
        if (connection.reads === null) {
            connection.reads = this.open(db, 'readonly');
            queueMicrotask(() => { connection.reads = null; });
        }

        let request: IDBRequest<T[keyof T] | undefined> = connection.reads.get(key as IDBValidKey);

        return new Promise((resolve, reject) => {
            request.onerror = (event) => {
                // Without this a failed read would abort the transaction, and the other reads with it
                event.preventDefault();
                reject(request.error);
            };
            request.onsuccess = () => resolve(request.result);
        });
    }

    async map(fn: (value: T[keyof T], key: keyof T, i: number) => void | Promise<void>, stopped?: () => boolean): Promise<void> {
        let i = 0;

        for await (let { keys, values } of this.batches()) {
            for (let j = 0, n = keys.length; j < n; j++) {
                if (stopped?.()) {
                    return;
                }

                await fn(values[j], keys[j] as keyof T, i++);
            }
        }
    }

    async only(keys: (keyof T)[]): Promise<Map<keyof T, T[keyof T]>> {
        let db = await this.connection.db,
            store = this.open(db, 'readonly'),
            runs = keys.length < RUN_MIN_KEYS ? null : await findRuns(store, keys);

        if (runs === null) {
            return pick(store, keys);
        }

        let found = new Map<unknown, T[keyof T]>(),
            results = new Map<keyof T, T[keyof T]>(),
            values = await collect<T[keyof T][]>(runs.map((run) => store.getAll(range(run))));

        for (let i = 0, n = runs.length; i < n; i++) {
            for (let j = 0, m = runs[i].length; j < m; j++) {
                found.set(runs[i][j], values[i][j]);
            }
        }

        // In the order the keys were asked for
        for (let i = 0, n = keys.length; i < n; i++) {
            let value = found.get(keys[i]);

            if (value !== undefined) {
                results.set(keys[i], value);
            }
        }

        return results;
    }

    async peek(keys: (keyof T)[]): Promise<() => Map<keyof T, T[keyof T]>> {
        // Not `only`: a write follows, and looking for runs first would let writes that were called later
        // overtake it.
        let db = await this.connection.db,
            results = await pick<T>(this.open(db, 'readonly'), keys);

        return () => results;
    }

    async replace(entries: [keyof T, T[keyof T]][]): Promise<void> {
        let db = await this.connection.db,
            store = this.open(db, 'readwrite');

        for (let i = 0; i < entries.length; i++) {
            store.put(entries[i][1], entries[i][0] as IDBValidKey);
        }

        return completed(store.transaction);
    }

    async scan(fn: (key: keyof T, expires: number, read: () => T[keyof T]) => void): Promise<void> {
        for await (let { keys, values } of this.batches()) {
            for (let i = 0, n = keys.length; i < n; i++) {
                let value = values[i];

                if (value !== undefined && value !== null) {
                    fn(keys[i] as keyof T, expiry(value), () => value);
                }
            }
        }
    }

    async set(key: keyof T, value: T[keyof T]): Promise<boolean> {
        try {
            let db = await this.connection.db,
                store = this.open(db, 'readwrite'),
                request = store.put(value, key as IDBValidKey);

            commit(store.transaction);
            await promisify(request);

            return true;
        }
        catch {
            return false;
        }
    }
}


export { IndexedDBDriver };
