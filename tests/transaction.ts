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
            await store.transaction(() => {
                store.delete('age');
                store.set('name', 'b');
                store.set('tags', ['x']);
            });
            expect(await store.all()).toEqual({ name: 'b', tags: ['x'] });
        });

        it('counts the last write of a key', async () => {
            let store = create(driver);

            await store.replace({ age: 1, name: 'a' });
            await store.transaction(() => {
                store.delete('name');
                store.set('name', 'b');
                store.set('age', 2);
                store.delete('age');
            });
            expect(await store.all()).toEqual({ name: 'b' });
        });

        it('sets a key with a ttl', async () => {
            let store = create(driver);

            await store.transaction(() => {
                store.set('age', 1);
                store.set('name', 'a', { ttl: 60_000 });
            });
            expect(await store.get('name')).toBe('a');
            expect(await store.ttl('name')).toBeGreaterThan(50_000);
            expect(await store.ttl('age')).toBe(-1);
        });

        it('saves nothing if the callback throws, is async or has written nothing', async () => {
            let calls = 0,
                store = create(driver);

            await store.set('name', 'a');
            store.subscribe(() => { calls++; });

            await expect(store.transaction(() => {
                store.clear();
                throw new Error('mine');
            })).rejects.toThrow('mine');

            // What comes after its first `await` is a write of its own.
            await expect(store.transaction(async () => {
                void store.set('name', 'b');
                await null;
            })).rejects.toThrow('async');

            await store.transaction(() => {});
            expect(await store.all()).toEqual({ name: 'a' });
            expect(calls).toBe(0);
        });

        it('replaces everything with clear(), also what it has set before', async () => {
            let store = create(driver);

            await store.replace({ age: 1, tags: ['x'] });
            await store.transaction(() => {
                store.set('age', 2);
                store.clear();
                store.set('name', 'b');
            });
            expect(await store.all()).toEqual({ name: 'b' });
            expect(await store.count()).toBe(1);
        });

        it('takes replace(), and a callback that returns its last write', async () => {
            let store = create(driver);

            await store.set('tags', ['x']);
            await store.transaction(() => {
                store.set('age', 1);
                store.replace({ age: 2, name: 'a' });
                store.delete('tags');
            });
            expect(await store.all()).toEqual({ age: 2, name: 'a' });
            await store.transaction(() => store.set('age', 3));
            await store.transaction(() => store.delete('name'));
            expect(await store.all()).toEqual({ age: 3 });
        });

        it('fails if the callback reads or begins another transaction, even if it hides the error', async () => {
            let store = create(driver);

            await store.set('name', 'a');

            for (let read of [() => store.get('name'), () => store.all(), () => store.persist('name'), () => store.destroy(), () => store.transaction(() => {})]) {
                await expect(store.transaction(() => {
                    store.set('name', 'b');
                    read().catch(() => {});
                })).rejects.toThrow('only set, delete, replace and clear');
            }

            expect(await store.all()).toEqual({ name: 'a' });
        });

        it('leaves out what others write at the same time', async () => {
            let store = create(driver),
                before = store.set('tags', ['x']),
                failed = store.transaction(() => {
                    store.set('name', 'b');
                    throw new Error('mine');
                }),
                after = store.set('age', 1);

            await expect(failed).rejects.toThrow('mine');
            await Promise.all([before, after]);
            expect(await store.all()).toEqual({ age: 1, tags: ['x'] });
        });

        it('tells subscribers of each key once, with the old value', async () => {
            let calls: unknown[] = [],
                store = create(driver);

            await store.replace({ age: 1, name: 'a', tags: ['x'] });
            store.subscribe((key, value, old) => { calls.push([key, value, old]); });
            await store.transaction(() => {
                store.delete('age', 'name');
                store.set('name', 'b');
            });
            expect(calls).toEqual([['age', undefined, 1], ['name', 'b', 'a']]);
            calls.length = 0;
            await store.transaction(() => {
                store.clear();
                store.set('name', 'c');
            });
            expect(calls).toEqual([['tags', undefined, ['x']], ['name', 'c', 'b']]);
        });

        it('encrypts what it sets', async () => {
            let name = 'transaction-secret-' + label,
                store = create(driver, 'secret', name);

            await store.transaction(() => { store.set('name', 'alice'); });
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
        await expect(store.transaction(() => {
            store.clear();
            store.set('name', 'b');
            store.set('other', () => {});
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

        await expect(store.transaction(() => {
            store.delete('age');
            store.set('name', 'b');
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

        await expect(store.transaction(() => {
            store.clear();
            store.set('name', 'b');
            store.set('tags', ['x']);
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
