import 'fake-indexeddb/auto';

import { afterEach, describe, expect, it, vi } from 'vitest';

import createLocal, { DriverType } from '~/index';


type Data = Record<string, unknown>;


let drivers = [
        ['IndexedDB', DriverType.IndexedDB],
        ['LocalStorage', DriverType.LocalStorage],
        ['Memory', DriverType.Memory],
        ['SessionStorage', DriverType.SessionStorage]
    ] as const,
    id = 0,
    // Looks expired, looks alive, is long enough to be compressed
    lookalikes: Data = {
        alive: { __e: 8e15, __v: 'inner' },
        expired: { __e: 1, __v: 'inner' },
        extra: { __e: 1, __v: 'inner', other: true },
        large: { __e: 1, __v: 'x'.repeat(500) },
        nested: { __e: 1, __v: { __e: 1, __v: 'inner' } },
        text: { __e: 'soon', __v: null }
    };


describe.each(drivers)('%s — values with __e and __v fields of their own', (_, driver) => {
    let create = () => createLocal<Data>({ driver, name: `envelope-${++id}`, version: 1 });

    afterEach(() => { vi.useRealTimers(); });


    it.each(['set', 'replace'] as const)('%s — every read returns them unchanged', async (write) => {
        let mapped: Data = {},
            store = create();

        if (write === 'replace') {
            await store.replace(lookalikes);
        }
        else {
            for (let key in lookalikes) {
                expect(await store.set(key, lookalikes[key])).toBe(true);
            }
        }

        await store.cleanup();
        await store.map((value, key) => { mapped[key] = value; });

        expect(mapped).toEqual(lookalikes);
        expect(await store.all()).toEqual(lookalikes);
        expect(await store.count()).toBe(6);
        expect(await store.filter(() => true)).toEqual(lookalikes);
        expect((await store.keys()).sort()).toEqual(Object.keys(lookalikes));
        expect(await store.only(...Object.keys(lookalikes))).toEqual(lookalikes);

        for (let key in lookalikes) {
            expect(await store.get(key)).toEqual(lookalikes[key]);
            expect(await store.ttl(key)).toBe(-1);
        }
    });

    it('ttl and persist treat them like any other value', async () => {
        let store = create();

        await store.set('a', lookalikes.expired, { ttl: 60_000 });
        expect(await store.get('a')).toEqual(lookalikes.expired);
        expect(await store.ttl('a')).toBeGreaterThan(0);

        expect(await store.persist('a')).toBe(true);
        expect(await store.ttl('a')).toBe(-1);
        expect(await store.get('a')).toEqual(lookalikes.expired);
        expect(await store.persist('a')).toBe(true);
        expect(await store.get('a')).toEqual(lookalikes.expired);
    });

    it('subscribers get the value that was set, not how it is stored', async () => {
        let calls: unknown[] = [],
            store = create();

        store.subscribe((key, value, old) => { calls.push([key, value, old]); });

        await store.set('a', lookalikes.expired);
        await store.replace({ a: lookalikes.alive });
        await store.delete('a');

        expect(calls).toEqual([
            ['a', lookalikes.expired, undefined],
            ['a', lookalikes.alive, lookalikes.expired],
            ['a', undefined, lookalikes.alive]
        ]);
    });
});


it('stores other values exactly as before', async () => {
    let store = createLocal<Data>({ driver: DriverType.LocalStorage, name: 'plain', version: 1 });

    await store.set('a', { __e: 1 });
    await store.set('b', { __v: 1 });

    expect(localStorage.getItem('plain:1:a')).toBe('{"__e":1}');
    expect(localStorage.getItem('plain:1:b')).toBe('{"__v":1}');
});

it('an encrypted store returns them unchanged', async () => {
    let store = createLocal<Data>({ driver: DriverType.LocalStorage, name: 'secret', version: 1 }, 'secret');

    await store.set('a', lookalikes.expired);
    await store.replace({ b: lookalikes.alive });

    expect(await store.all()).toEqual({ a: lookalikes.expired, b: lookalikes.alive });
    expect(await store.count()).toBe(2);
});
