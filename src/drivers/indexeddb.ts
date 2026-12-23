import type { Driver } from '~/types';


let connections = new Map<string, Promise<IDBDatabase>>();


function connect(name: string, version: number): Promise<IDBDatabase> {
    let key = `${name}:${version}`;

    if (!connections.has(key)) {
        connections.set(key, new Promise((resolve, reject) => {
            let request = indexedDB.open(name, version);

            request.onupgradeneeded = () => {
                let db = request.result;

                if (!db.objectStoreNames.contains(name)) {
                    db.createObjectStore(name);
                }
            };

            request.onerror = () => reject(request.error);
            request.onsuccess = () => resolve(request.result);
        }));
    }

    return connections.get(key)!;
}

function promisify<T>(request: IDBRequest<T>): Promise<T> {
    return new Promise((resolve, reject) => {
        request.onerror = () => reject(request.error);
        request.onsuccess = () => resolve(request.result);
    });
}


class IndexedDBDriver<T> implements Driver<T> {

    private connection: Promise<IDBDatabase>;

    private name: string;


    constructor(name: string, version: number) {
        this.connection = connect(name, version);
        this.name = name;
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

    async clear(): Promise<void> {
        let db = await this.connection,
            store = db.transaction(this.name, 'readwrite').objectStore(this.name);

        await promisify(store.clear());
    }

    async delete(keys: (keyof T)[]): Promise<void> {
        let db = await this.connection,
            tx = db.transaction(this.name, 'readwrite'),
            store = tx.objectStore(this.name);

        for (let i = 0, n = keys.length; i < n; i++) {
            store.delete(keys[i] as IDBValidKey);
        }

        return new Promise((resolve, reject) => {
            tx.oncomplete = () => resolve();
            tx.onerror = () => reject(tx.error);
        });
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
        let db = await this.connection,
            tx = db.transaction(this.name, 'readwrite'),
            store = tx.objectStore(this.name);

        for (let i = 0; i < entries.length; i++) {
            store.put(entries[i][1], entries[i][0] as IDBValidKey);
        }

        return new Promise((resolve, reject) => {
            tx.oncomplete = () => resolve();
            tx.onerror = () => reject(tx.error);
        });
    }

    async set(key: keyof T, value: T[keyof T]): Promise<boolean> {
        try {
            let db = await this.connection,
                store = db.transaction(this.name, 'readwrite').objectStore(this.name);

            await promisify(store.put(value, key as IDBValidKey));

            return true;
        }
        catch {
            return false;
        }
    }
}


export { IndexedDBDriver };
