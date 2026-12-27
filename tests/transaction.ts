import 'fake-indexeddb/auto';

import { afterEach, describe, expect, it, vi } from 'vitest';

import createLocal, { DriverType } from '~/index';


type TestData = { [key: string]: unknown; age: number; name: string; tags: string[] };


const DRIVERS = [
    ['IndexedDB', DriverType.IndexedDB],
    ['localStorage', DriverType.LocalStorage],
    ['memory', DriverType.Memory],
    ['sessionStorage', DriverType.SessionStorage]
] as const;


let id = 0;

const create = (driver: DriverType, secret?: string, name = 'transaction-' + ++id, version = 1) =>
    createLocal<TestData>({ driver, name, version }, secret);

afterEach(() => { vi.restoreAllMocks(); });


for (let [label, driver] of DRIVERS) {
    describe('transaction and destroy (' + label + ')', () => {
        it('deletes and sets', async () => {
            let store = create(driver);

            await store.replace({ age: 1, name: 'a' });
            await store.transaction((tx) => {
                tx.delete('age');
                tx.set('name', 'b');
                tx.set('tags', ['x']);
            });
            expect(await store.all()).toEqual({ name: 'b', tags: ['x'] });
        });

        it('counts the last write of a key', async () => {
            let store = create(driver);

            await store.replace({ age: 1, name: 'a' });
            await store.transaction((tx) => {
                tx.delete('name');
                tx.set('name', 'b');
                tx.set('age', 2);
                tx.delete('age');
            });
            expect(await store.all()).toEqual({ name: 'b' });
        });

        it('sets a key with a ttl', async () => {
            let store = create(driver);

            await store.transaction((tx) => {
                tx.set('age', 1);
                tx.set('name', 'a', { ttl: 60_000 });
            });
            expect(await store.get('name')).toBe('a');
            expect(await store.ttl('name')).toBeGreaterThan(50_000);
            expect(await store.ttl('age')).toBe(-1);
        });

        it('saves nothing if the callback throws, is async or has written nothing', async () => {
            let calls = 0,
                late: Promise<void> | undefined,
                store = create(driver);

            await store.set('name', 'a');
            store.subscribe(() => { calls++; });

            await expect(store.transaction((tx) => {
                tx.clear();
                throw new Error('mine');
            })).rejects.toThrow('mine');

            await expect(store.transaction((tx) => late = (async () => {
                tx.set('name', 'b');
                await null;
                tx.set('age', 1);
            })())).rejects.toThrow('async');
            await expect(late).rejects.toThrow('is over');

            await store.transaction(() => {});
            expect(await store.all()).toEqual({ name: 'a' });
            expect(calls).toBe(0);
        });

        it('replaces everything with clear(), also what it has set before', async () => {
            let store = create(driver);

            await store.replace({ age: 1, tags: ['x'] });
            await store.transaction((tx) => {
                tx.set('age', 2);
                tx.clear();
                tx.set('name', 'b');
            });
            expect(await store.all()).toEqual({ name: 'b' });
            expect(await store.count()).toBe(1);
        });

        it('tells subscribers of each key once, with the old value', async () => {
            let calls: unknown[] = [],
                store = create(driver);

            await store.replace({ age: 1, name: 'a', tags: ['x'] });
            store.subscribe((key, value, old) => { calls.push([key, value, old]); });
            await store.transaction((tx) => {
                tx.delete('age', 'name');
                tx.set('name', 'b');
            });
            expect(calls).toEqual([['age', undefined, 1], ['name', 'b', 'a']]);
            calls.length = 0;
            await store.transaction((tx) => {
                tx.clear();
                tx.set('name', 'c');
            });
            expect(calls).toEqual([['tags', undefined, ['x']], ['name', 'c', 'b']]);
        });

        it('encrypts what it sets', async () => {
            let name = 'transaction-secret-' + label,
                store = create(driver, 'secret', name);

            await store.transaction((tx) => { tx.set('name', 'alice'); });
            expect(await store.get('name')).toBe('alice');
            expect(await create(driver, undefined, name).get('name')).not.toBe('alice');
        });

        it('is empty after destroy(), and can be used again', async () => {
            let store = create(driver);

            await store.set('name', 'a');
            await store.destroy();
            expect(await store.all()).toEqual({});
            await store.set('name', 'b');
            expect(await store.get('name')).toBe('b');
        });
    });
}


describe('a transaction that fails', () => {
    it('changes nothing in IndexedDB if a value can\'t be stored', async () => {
        let store = create(DriverType.IndexedDB);

        await store.replace({ age: 1, name: 'a' });
        await expect(store.transaction((tx) => {
            tx.clear();
            tx.set('name', 'b');
            tx.set('other', () => {});
        })).rejects.toThrow();
        expect(await store.all()).toEqual({ age: 1, name: 'a' });
    });

    // As a browser does when the storage is full.
    it('rejects if IndexedDB aborts the transaction, as do the other writes', async () => {
        let store = create(DriverType.IndexedDB),
            transaction = IDBDatabase.prototype.transaction;

        await store.replace({ age: 1, name: 'a' });
        vi.spyOn(IDBDatabase.prototype, 'transaction').mockImplementation(function (this: IDBDatabase, ...args) {
            let tx = transaction.apply(this, args as Parameters<typeof transaction>);

            if (args[1] === 'readwrite') {
                queueMicrotask(() => tx.abort());
            }

            return tx;
        });

        await expect(store.transaction((tx) => {
            tx.delete('age');
            tx.set('name', 'b');
        })).rejects.toThrow();
        await expect(store.replace({ name: 'b' })).rejects.toThrow();
        await expect(store.delete('age')).rejects.toThrow();
        expect(await store.set('name', 'b')).toBe(false);
        vi.restoreAllMocks();
        expect(await store.all()).toEqual({ age: 1, name: 'a' });
    });

    it('puts everything back in localStorage if it is full', async () => {
        let set = localStorage.setItem.bind(localStorage),
            store = create(DriverType.LocalStorage),
            told = 0,
            writes = 0;

        await store.replace({ age: 1, name: 'a' });
        store.subscribe(() => { told++; });
        vi.spyOn(localStorage, 'setItem').mockImplementation((key, value) => {
            if (++writes === 2) {
                throw new Error('QuotaExceededError');
            }

            set(key, value);
        });

        await expect(store.transaction((tx) => {
            tx.clear();
            tx.set('name', 'b');
            tx.set('tags', ['x']);
        })).rejects.toThrow('Quota');
        vi.restoreAllMocks();
        expect(await store.all()).toEqual({ age: 1, name: 'a' });
        expect(told).toBe(0);
    });
});


describe('IndexedDB with other tabs', () => {
    it('does not keep another connection from upgrading, and opens again afterwards', async () => {
        let name = 'transaction-tabs-' + ++id,
            store = create(DriverType.IndexedDB, undefined, name);

        await store.set('name', 'a');

        await new Promise<void>((resolve, reject) => {
            let request = indexedDB.deleteDatabase(name);

            request.onerror = () => reject(request.error);
            request.onsuccess = () => resolve();
        });

        await store.set('age', 2);
        expect(await store.all()).toEqual({ age: 2 });
    });
});


describe('replace()', () => {
    it('reads old values only for subscribers', async () => {
        let get = vi.spyOn(IDBObjectStore.prototype, 'get'),
            store = create(DriverType.IndexedDB);

        await store.replace({ name: 'a' });
        expect(get).not.toHaveBeenCalled();
        store.subscribe('name', () => {});
        await store.replace({ name: 'b' });
        expect(get).toHaveBeenCalled();
    });
});
