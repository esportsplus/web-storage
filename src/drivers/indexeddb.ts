import type { Driver, DriverTransaction } from '~/types';


let connections = new Map<string, Promise<IDBDatabase>>();


function connect(name: string, version: number): Promise<IDBDatabase> {
    let key = `${name}:${version}`;

    if (!connections.has(key)) {
        let connection = new Promise<IDBDatabase>((resolve, reject) => {
            let request = indexedDB.open(name, version);

            request.onupgradeneeded = () => {
                let db = request.result;

                if (!db.objectStoreNames.contains(name)) {
                    db.createObjectStore(name);
                }
            };

            request.onerror = () => reject(request.error);
            request.onsuccess = () => {
                let db = request.result,
                    forget = () => {
                        if (connections.get(key) === connection) {
                            connections.delete(key);
                        }
                    };

                // Another tab deletes or upgrades the database, and waits until everyone has closed it.
                db.onversionchange = () => {
                    db.close();
                    forget();
                };
                db.onclose = forget;
                resolve(db);
            };
        });

        connections.set(key, connection);
        connection.catch(() => {
            if (connections.get(key) === connection) {
                connections.delete(key);
            }
        });
    }

    return connections.get(key)!;
}

// Settles once the transaction is saved or undone. When storage is full, a browser may accept every request and then
// abort the transaction, which fires neither `complete` nor `error`.
function finished(tx: IDBTransaction): Promise<void> {
    return new Promise((resolve, reject) => {
        tx.onabort = () => reject(tx.error ?? new Error('@esportsplus/web-storage: the transaction was aborted'));
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
    });
}

function promisify<T>(request: IDBRequest<T>): Promise<T> {
    return new Promise((resolve, reject) => {
        request.onerror = () => reject(request.error);
        request.onsuccess = () => resolve(request.result);
    });
}


class IndexedDBDriver<T> implements Driver<T> {

    private name: string;

    private version: number;


    constructor(name: string, version: number) {
        this.name = name;
        this.version = version;
        // Opens it early. Whoever uses it gets the error.
        connect(name, version).catch(() => {});
    }


    // Not kept, as another tab can have it closed.
    private get connection(): Promise<IDBDatabase> {
        return connect(this.name, this.version);
    }


    async all(): Promise<T> {
        let db = await this.connection,
            store = db.transaction(this.name, 'readonly').objectStore(this.name),
            [keys, values] = await Promise.all([
                promisify(store.getAllKeys()),
                promisify(store.getAll())
            ]),
            result = {} as T;

        for (let i = 0, n = keys.length; i < n; i++) {
            result[keys[i] as keyof T] = values[i] as T[keyof T];
        }

        return result;
    }

    async transaction({ clear, remove, set }: DriverTransaction<T>): Promise<void> {
        let db = await this.connection,
            tx = db.transaction(this.name, 'readwrite'),
            done = finished(tx),
            store = tx.objectStore(this.name);

        try {
            if (clear) {
                store.clear();
            }

            for (let i = 0, n = remove.length; i < n; i++) {
                store.delete(remove[i] as IDBValidKey);
            }

            for (let i = 0, n = set.length; i < n; i++) {
                store.put(set[i][1], set[i][0] as IDBValidKey);
            }
        }
        catch (error) {
            // A value that can't be stored throws here, and the requests before it would still be saved.
            done.catch(() => {});
            tx.abort();
            throw error;
        }

        return done;
    }

    async clear(): Promise<void> {
        return this.transaction({ clear: true, remove: [], set: [] });
    }

    async delete(keys: (keyof T)[]): Promise<void> {
        return this.transaction({ clear: false, remove: keys, set: [] });
    }

    async destroy(): Promise<void> {
        let db = await this.connection.catch(() => undefined);

        db?.close();
        connections.delete(`${this.name}:${this.version}`);

        // Fires `blocked` while another tab still uses the database, and goes on once that has closed it.
        await promisify(indexedDB.deleteDatabase(this.name));
    }

    async get(key: keyof T): Promise<T[keyof T] | undefined> {
        let db = await this.connection,
            store = db.transaction(this.name, 'readonly').objectStore(this.name);

        return promisify(store.get(key as IDBValidKey) as IDBRequest<T[keyof T] | undefined>);
    }

    async map(fn: (value: T[keyof T], key: keyof T, i: number) => void | Promise<void>): Promise<void> {
        let db = await this.connection,
            store = db.transaction(this.name, 'readonly').objectStore(this.name);

        return new Promise((resolve, reject) => {
            let cursor = store.openCursor(),
                i = 0;

            cursor.onerror = () => reject(cursor.error);
            cursor.onsuccess = async () => {
                let c = cursor.result;

                if (c) {
                    await fn(c.value as T[keyof T], c.key as keyof T, i++);
                    c.continue();
                }
                else {
                    resolve();
                }
            };
        });
    }

    async only(keys: (keyof T)[]): Promise<Map<keyof T, T[keyof T]>> {
        let db = await this.connection,
            results = new Map<keyof T, T[keyof T]>(),
            tx = db.transaction(this.name, 'readonly'),
            store = tx.objectStore(this.name);

        await Promise.all(
            keys.map((key) =>
                promisify(store.get(key as IDBValidKey) as IDBRequest<T[keyof T] | undefined>).then((value) => {
                    if (value !== undefined) {
                        results.set(key, value);
                    }
                })
            )
        );

        return results;
    }

    async replace(entries: [keyof T, T[keyof T]][]): Promise<void> {
        return this.transaction({ clear: false, remove: [], set: entries });
    }

    async set(key: keyof T, value: T[keyof T]): Promise<boolean> {
        try {
            await this.transaction({ clear: false, remove: [], set: [[key, value]] });

            return true;
        }
        catch {
            return false;
        }
    }
}


export { IndexedDBDriver };
