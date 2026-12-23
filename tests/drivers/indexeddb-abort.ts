import 'fake-indexeddb/auto';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { IndexedDBDriver } from '~/drivers/indexeddb';


type Data = Record<string, unknown>;


let id = 0;


// Aborts the next readwrite transaction once its requests are done, as a browser does when the disk is full
function abortNextWrite() {
    let original = IDBDatabase.prototype.transaction;

    vi.spyOn(IDBDatabase.prototype, 'transaction').mockImplementation(function (this: IDBDatabase, ...args) {
        let tx = original.apply(this, args);

        if (args[1] === 'readwrite') {
            tx.commit = () => {};
            queueMicrotask(() => {
                tx.objectStore(args[0] as string).count().onsuccess = () => { tx.abort(); };
            });
        }

        return tx;
    });
}

async function filled(n: number): Promise<IndexedDBDriver<Data>> {
    let driver = new IndexedDBDriver<Data>(`abort-${++id}`, 1);

    await driver.replace(Array.from({ length: n }, (_, i) => [`k${i}`, i]));

    return driver;
}


describe('IndexedDBDriver — transaction aborted by the browser', () => {
    afterEach(() => { vi.restoreAllMocks(); });


    it.each([2, 100])('delete of %i keys rejects and the driver stays usable', async (n) => {
        let driver = await filled(n),
            keys = Array.from({ length: n }, (_, i) => `k${i}`);

        abortNextWrite();
        await expect(driver.delete(keys)).rejects.toMatchObject({ name: 'AbortError' });
        vi.restoreAllMocks();

        expect(Object.keys(await driver.all())).toHaveLength(n);
        await driver.delete(keys);
        expect(await driver.all()).toEqual({});
    });

    it('replace rejects and the driver stays usable', async () => {
        let driver = await filled(1);

        abortNextWrite();
        await expect(driver.replace([['k0', 'new']])).rejects.toMatchObject({ name: 'AbortError' });
        vi.restoreAllMocks();

        expect(await driver.get('k0')).toBe(0);
        await driver.replace([['k0', 'new']]);
        expect(await driver.get('k0')).toBe('new');
    });

    it('a failed request rejects with its own error', async () => {
        let driver = await filled(1),
            put = IDBObjectStore.prototype.put;

        // `add` of an existing key fails after the call, unlike values that cannot be cloned
        vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(function (this: IDBObjectStore, value, key) {
            return key === 'k0' ? this.add(value, key) : put.call(this, value, key);
        });

        await expect(driver.replace([['k0', 'new']])).rejects.toMatchObject({ name: 'ConstraintError' });
    });
});
