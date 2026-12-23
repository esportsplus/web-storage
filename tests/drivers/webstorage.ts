import { beforeEach, describe, expect, it, vi } from 'vitest';

import { LocalStorageDriver } from '~/drivers/localstorage';
import { compress } from '~/lz';


type Value = { items: number[]; text: string };


const KEY = 'cache:1:a';


function value(text: string): Value {
    return { items: [1, 2, 3], text: text.repeat(100) };
}

async function scan(driver: LocalStorageDriver<Record<string, unknown>>): Promise<[string, number][]> {
    let entries: [string, number][] = [];

    await driver.scan((key, expires) => { entries.push([key, expires]); });

    return entries.sort(([a], [b]) => a < b ? -1 : 1);
}


describe('WebStorageDriver — decompressed text is reused only while storage is unchanged', () => {
    let driver: LocalStorageDriver<Record<string, unknown>>;

    beforeEach(() => {
        localStorage.clear();
        driver = new LocalStorageDriver('cache', 1);
    });


    it('sees values written by another instance', async () => {
        let other = new LocalStorageDriver<Record<string, unknown>>('cache', 1);

        await driver.set('a', value('x'));
        expect(await driver.get('a')).toEqual(value('x'));

        await other.set('a', value('y'));
        expect(await driver.get('a')).toEqual(value('y'));
        expect(await driver.all()).toEqual({ a: value('y') });
        expect(await driver.only(['a'])).toEqual(new Map([['a', value('y')]]));
        expect((await driver.peek(['a']))()).toEqual(new Map([['a', value('y')]]));
    });

    it('sees direct changes to storage', async () => {
        await driver.set('a', value('x'));

        localStorage.setItem(KEY, '\x01' + compress(JSON.stringify(value('z'))));
        expect(await driver.get('a')).toEqual(value('z'));

        localStorage.setItem(KEY, '1');
        expect(await driver.get('a')).toBe(1);

        localStorage.setItem(KEY, '\x01broken');
        expect(await driver.get('a')).toBeUndefined();
        expect(await scan(driver)).toEqual([]);

        localStorage.removeItem(KEY);
        expect(await driver.get('a')).toBeUndefined();
        expect(await driver.all()).toEqual({});
    });

    it('scan sees a changed expiry', async () => {
        await driver.set('a', { __e: 5, __v: value('x') });
        await driver.set('b', value('x'));
        expect(await scan(driver)).toEqual([['a', 5], ['b', Infinity]]);
        expect(await scan(driver)).toEqual([['a', 5], ['b', Infinity]]);

        localStorage.setItem(KEY, '\x01' + compress(JSON.stringify({ __e: 9, __v: value('x') })));
        expect(await scan(driver)).toEqual([['a', 9], ['b', Infinity]]);
    });

    it('scan takes the expiry from the stored JSON, not from the object that was set', async () => {
        await driver.set('a', { __e: NaN, __v: value('x') });
        await driver.set('b', { __e: undefined, __v: value('x') });

        // NaN is stored as null, undefined is not stored at all
        expect(await scan(driver)).toEqual([['a', null], ['b', Infinity]]);
    });

    it('changing a returned or a stored object does not change later reads', async () => {
        let stored = value('x');

        await driver.set('a', stored);
        stored.items.push(4);

        for (let i = 0; i < 3; i++) {
            let result = await driver.get('a') as Value;

            expect(result).toEqual(value('x'));
            result.items.push(5);
            result.text = '';
        }
    });

    it('setting the same value again still writes it', async () => {
        await driver.set('a', value('x'));

        let raw = localStorage.getItem(KEY);

        localStorage.removeItem(KEY);
        await driver.set('a', value('x'));
        expect(localStorage.getItem(KEY)).toBe(raw);
    });

    it('setting a value that was stored uncompressed compresses it', async () => {
        let json = JSON.stringify(value('x'));

        // Same JSON, but not the text this driver would write
        localStorage.setItem(KEY, json);
        expect(await driver.get('a')).toEqual(value('x'));
        await driver.set('a', value('x'));
        expect(localStorage.getItem(KEY)).toBe('\x01' + compress(json));
    });

    it('a failed write keeps the old value readable', async () => {
        await driver.set('a', value('x'));

        let spy = vi.spyOn(localStorage, 'setItem').mockImplementationOnce(() => { throw new Error('quota'); });

        expect(await driver.set('a', value('y'))).toBe(false);
        spy.mockRestore();
        expect(await driver.get('a')).toEqual(value('x'));
    });

    it('peek returns the values from before a write', async () => {
        await driver.set('a', value('x'));
        await driver.set('b', 2);

        let old = await driver.peek(['b', 'missing', 'a']);

        await driver.set('a', value('y'));
        await driver.delete(['b']);

        expect([...old()]).toEqual([['b', 2], ['a', value('x')]]);
        expect(await driver.get('a')).toEqual(value('y'));
    });

    it('more data than the cache holds stays readable', async () => {
        let big = 'abcdefghij'.repeat(120_000);

        for (let i = 0; i < 6; i++) {
            await driver.set('k' + i, i + big);
        }

        for (let round = 0; round < 2; round++) {
            for (let i = 0; i < 6; i++) {
                expect(await driver.get('k' + i) === i + big).toBe(true);
            }
        }
    });
});
