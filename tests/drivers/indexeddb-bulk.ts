import 'fake-indexeddb/auto';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { IndexedDBDriver } from '~/drivers/indexeddb';


type Data = Record<string, unknown>;


let id = 0;


function create(): IndexedDBDriver<Data> {
    return new IndexedDBDriver<Data>(`bulk-${++id}`, 1);
}

function key(i: number): string {
    return 'k' + String(i).padStart(5, '0');
}

function keys(n: number, step = 1): string[] {
    return Array.from({ length: n }, (_, i) => key(i * step));
}

async function filled(n: number): Promise<IndexedDBDriver<Data>> {
    let driver = create();

    await driver.replace(keys(n).map((k, i) => [k, i]));

    return driver;
}


describe('IndexedDBDriver — bulk access', () => {
    afterEach(() => { vi.restoreAllMocks(); });


    it.each([0, 1, 31, 32, 33, 160, 161, 2500])('map visits %i entries once, in order', async (n) => {
        let driver = await filled(n),
            seen: unknown[] = [];

        await driver.map((value, k, i) => { seen.push([value, k, i]); });

        expect(seen).toEqual(keys(n).map((k, i) => [i, k, i]));
    });

    it('map can wait for something else than the store', async () => {
        let driver = await filled(100),
            seen = 0;

        await driver.map(async (_, __, i) => {
            if (i % 20 === 0) {
                await new Promise((resolve) => setTimeout(resolve, 5));
            }

            seen++;
        });

        expect(seen).toBe(100);
    });

    it('map can write to the store and wait for it', async () => {
        let driver = await filled(100);

        await driver.map(async (value, k) => { await driver.set(k, value as number + 1); });

        expect(await driver.get(key(99))).toBe(100);
    });

    it('map ends when the callback keeps adding entries', async () => {
        let driver = await filled(100),
            seen = new Set<string>();

        await driver.map(async (value, k) => {
            seen.add(k);
            await driver.set(k + 'x', value);
        });

        expect(keys(100).every((k) => seen.has(k))).toBe(true);
        expect(seen.size).toBeLessThan(200);
    });

    it('map rejects when the callback throws', async () => {
        let driver = await filled(3);

        await expect(driver.map(() => { throw new Error('callback'); })).rejects.toThrow('callback');
    });

    it('map reads no further than needed once stopped', async () => {
        let driver = await filled(1000),
            getAll = vi.spyOn(IDBObjectStore.prototype, 'getAll'),
            seen = 0;

        await driver.map(() => { seen++; }, () => seen === 2);

        expect(seen).toBe(2);
        expect(getAll).toHaveBeenCalledTimes(1);
    });

    it('scan skips null and undefined, and reports the expiry', async () => {
        let driver = create(),
            seen: unknown[] = [];

        await driver.replace([['a', null], ['b', undefined], ['c', 0], ['d', { __e: 7, __v: 1 }]]);
        await driver.scan((k, expires, read) => { seen.push([k, expires, read()]); });

        expect(seen).toEqual([['c', Infinity, 0], ['d', 7, { __e: 7, __v: 1 }]]);
    });

    it('only returns exactly the requested entries, in the requested order', async () => {
        let driver = await filled(300),
            wanted = [...keys(60).reverse(), 'missing', key(5), ...keys(40).map((_, i) => key(200 + i)), 'k000005'];

        expect([...await driver.only(wanted)]).toEqual([
            ...keys(60).map((k, i) => [k, i] as [string, number]).reverse(),
            ...keys(40).map((_, i) => [key(200 + i), 200 + i])
        ]);
    });

    it.each([
        ['neighbours', keys(100), 200],
        ['every other key', keys(100, 2), 200],
        ['far apart', keys(40, 25), 960],
        ['with gaps and repeated keys', [...keys(50), ...keys(50), ...keys(20).map((_, i) => key(100 + i)), 'missing'], 230]
    ])('delete removes exactly the given keys: %s', async (_, removed, left) => {
        let total = left + new Set(removed).size - (removed.includes('missing') ? 1 : 0),
            driver = await filled(total);

        await driver.delete(removed);

        expect(Object.keys(await driver.all())).toEqual(keys(total).filter((k) => !removed.includes(k)));
    });

    it('only and delete work with keys that are not strings', async () => {
        let driver = create(),
            numbers = Array.from({ length: 50 }, (_, i) => i) as unknown as string[];

        await driver.replace([...numbers.map((k) => [k, 'n' + k] as [string, string]), ['1', 'string']]);

        expect((await driver.only(numbers)).size).toBe(50);
        await driver.delete(numbers);
        expect(await driver.all()).toEqual({ 1: 'string' });
    });

    it('peek asks for all keys at once, so that a write that follows it is not overtaken', async () => {
        let driver = await filled(100),
            getAll = vi.spyOn(IDBObjectStore.prototype, 'getAll'),
            getAllKeys = vi.spyOn(IDBObjectStore.prototype, 'getAllKeys');

        expect((await driver.peek([...keys(100), 'missing']))()).toEqual(new Map(keys(100).map((k, i) => [k, i])));
        expect(getAll).not.toHaveBeenCalled();
        expect(getAllKeys).not.toHaveBeenCalled();
    });

    it('gets that are made together share a transaction', async () => {
        let driver = await filled(20),
            transaction = vi.spyOn(IDBDatabase.prototype, 'transaction');

        expect(await Promise.all(keys(20).map((k) => driver.get(k)))).toEqual(keys(20).map((_, i) => i));
        expect(transaction).toHaveBeenCalledTimes(1);

        await driver.get(key(0));
        expect(transaction).toHaveBeenCalledTimes(2);
    });

    it('a get after a write sees it, also when nothing was awaited', async () => {
        let driver = await filled(2),
            results = await Promise.all([driver.get(key(0)), driver.set(key(0), 'new'), driver.get(key(0)), driver.delete([key(1)]), driver.get(key(1))]);

        expect(results).toEqual([0, true, 'new', undefined, undefined]);
    });

    it('an invalid key only fails its own get', async () => {
        let driver = await filled(2),
            [a, b, c] = await Promise.allSettled([driver.get(key(0)), driver.get(null as unknown as string), driver.get(key(1))]);

        expect(a).toEqual({ status: 'fulfilled', value: 0 });
        expect(b.status).toBe('rejected');
        expect(c).toEqual({ status: 'fulfilled', value: 1 });
    });
});
