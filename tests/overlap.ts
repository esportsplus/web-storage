import 'fake-indexeddb/auto';

import { beforeEach, describe, expect, it, vi } from 'vitest';

import createLocal, { DriverType } from '~/index';


type Data = Record<string, unknown>;


let drivers = [
        ['IndexedDB', DriverType.IndexedDB],
        ['LocalStorage', DriverType.LocalStorage],
        ['Memory', DriverType.Memory],
        ['SessionStorage', DriverType.SessionStorage]
    ] as const,
    id = 0;


function entries(n: number, value: unknown): Data {
    return Object.fromEntries(Array.from({ length: n }, (_, i) => ['k' + String(i).padStart(4, '0'), value]));
}


describe.each(drivers)('%s — calls that are not awaited', (_, driver) => {
    let store: ReturnType<typeof createLocal<Data>>;

    beforeEach(async () => {
        localStorage.clear();
        sessionStorage.clear();
        store = createLocal<Data>({ driver, name: `overlap-${++id}`, version: 1 });
        await store.replace(entries(50, 0));
    });


    it('the last replace wins', async () => {
        await Promise.all([store.replace(entries(50, 1)), store.replace(entries(50, 2))]);
        expect(await store.all()).toEqual(entries(50, 2));
    });

    it('a replace after a delete wins', async () => {
        await Promise.all([store.delete(...Object.keys(entries(50, 0))), store.replace(entries(50, 2))]);
        expect(await store.all()).toEqual(entries(50, 2));
    });

    // Not what one might expect, but how it has always been: clear reads before it wipes
    it('a set right after clear is wiped as well', async () => {
        await Promise.all([store.clear(), store.set('k0001', 1)]);
        expect(await store.all()).toEqual({});
    });

    it('keys and count that follow a delete', async () => {
        await store.set('last', 1);

        let [, keys, count] = await Promise.all([store.delete('last'), store.keys(), store.count()]),
            seen = driver === DriverType.IndexedDB ? 51 : 50;

        expect(keys).toHaveLength(seen);
        expect(count).toBe(seen);
        expect(await store.count()).toBe(50);
    });

    it('a subscriber added right after the call is notified with the old value', async () => {
        let calls: unknown[] = [],
            pending = store.delete('k0001');

        store.subscribe('k0001', (value, old) => { calls.push([value, old]); });
        await pending;
        expect(calls).toEqual([[undefined, 0]]);

        pending = store.clear();
        store.subscribe('k0002', (value, old) => { calls.push([value, old]); });
        await pending;
        expect(calls).toEqual([[undefined, 0], [undefined, 0]]);
    });
});


describe.each(drivers)('%s — results', (_, driver) => {
    let store: ReturnType<typeof createLocal<Data>>;

    beforeEach(() => {
        localStorage.clear();
        sessionStorage.clear();
        store = createLocal<Data>({ driver, name: `results-${++id}`, version: 1 });
    });


    it('null counts as missing everywhere', async () => {
        let calls: unknown[] = [];

        await store.set('a', null);
        await store.set('b', 1);

        expect(await store.all()).toEqual({ b: 1 });
        expect(await store.count()).toBe(1);
        expect(await store.keys()).toEqual(['b']);
        expect(await store.only('a', 'b')).toEqual({ b: 1 });

        store.subscribe('a', (value, old) => { calls.push([value, old]); });
        await store.replace({ a: 2 });
        await store.delete('a');
        expect(calls).toEqual([[2, undefined], [undefined, 2]]);
    });

    it('filter stops after the current entry', async () => {
        await store.replace(entries(200, 'x'));

        let seen: number[] = [],
            result = await store.filter(({ i, stop }) => {
                seen.push(i);

                if (i === 2) {
                    stop();
                }

                return true;
            });

        expect(seen).toEqual([0, 1, 2]);
        expect(Object.keys(result)).toHaveLength(3);
    });

    it('expired entries are reported by cleanup only, with their value', async () => {
        let calls: unknown[] = [],
            now = Date.now(),
            spy = vi.spyOn(Date, 'now').mockImplementation(() => now),
            text = 'long enough to be compressed '.repeat(10);

        store.subscribe((key, value, old) => { calls.push([key, value, old]); });
        await store.set('live', text, { ttl: 1000 });
        await store.set('a', text, { ttl: 10 });
        calls.length = 0;

        expect(await store.count()).toBe(2);
        now += 11;
        await store.cleanup();
        expect(calls).toEqual([['a', undefined, text]]);
        expect(await store.count()).toBe(1);

        now += 1000;
        expect(await store.keys()).toEqual([]);
        expect(calls).toHaveLength(1);
        spy.mockRestore();
    });
});


describe('clear without subscribers', () => {
    it('does not read the values', async () => {
        let store = createLocal<Data>({ driver: DriverType.LocalStorage, name: `clear-${++id}`, version: 1 });

        await store.replace(entries(50, 'x'));

        let getItem = vi.spyOn(localStorage, 'getItem');

        await store.clear();
        expect(getItem.mock.calls.length).toBeLessThan(2);
        getItem.mockRestore();
        expect(await store.count()).toBe(0);
    });
});


describe('encrypted store written by several sessions', () => {
    it.each([['IndexedDB', DriverType.IndexedDB], ['LocalStorage', DriverType.LocalStorage]] as const)('%s — derives each key once', async (_, driver) => {
        let deriveKey = vi.spyOn(crypto.subtle, 'deriveKey'),
            name = `sessions-${++id}`,
            open = () => createLocal<Data>({ driver, name, version: 1 }, 'secret');

        for (let i = 0; i < 3; i++) {
            let store = open();

            await store.replace({ ['a' + i]: i, ['b' + i]: { i } });
        }

        await createLocal<Data>({ driver, name, version: 1 }).set('broken', 'not.a.cipher');

        let store = open();

        await store.get('ready');
        deriveKey.mockClear();

        let expected = { a0: 0, a1: 1, a2: 2, b0: { i: 0 }, b1: { i: 1 }, b2: { i: 2 } };

        expect(await store.all()).toEqual(expected);
        expect(await store.only('b1', 'a1')).toEqual({ a1: 1, b1: { i: 1 } });
        expect(await store.count()).toBe(6);
        expect((await store.keys()).sort()).toEqual(Object.keys(expected));
        expect(deriveKey.mock.calls.length).toBeLessThanOrEqual(3 + 4);
        deriveKey.mockRestore();

        let calls: unknown[] = [];

        store.subscribe((key, value, old) => { calls.push([key, value, old]); });
        await store.replace({ a0: 'new' });
        await store.delete('b2');
        expect(calls).toEqual([['a0', 'new', 0], ['b2', undefined, { i: 2 }]]);
    }, 20_000);
});
