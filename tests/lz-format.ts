import { createHash } from 'node:crypto';

import { describe, expect, it } from 'vitest';

import { compress, decompress } from '~/lz';


// Expected values were produced by v0.6.6. Stored data has to stay readable in both directions, so the
// compressed text must not change by a single bit.
function hex(input: string): string {
    return Array.from({ length: input.length }, (_, i) => input.charCodeAt(i).toString(16).padStart(4, '0')).join('');
}

function noise(length: number, range: number): string {
    let parts: string[] = [],
        x = 1;

    for (let i = 0; i < length; i++) {
        x = (Math.imul(x, 1103515245) + 12345) & 0x7fffffff;
        parts.push(String.fromCharCode((x >>> 8) % range));
    }

    return parts.join('');
}


describe('LZ format', () => {
    it.each([
        ['a', '1861000d'],
        ['aaaa', '1871c281000b'],
        ['abcdabcd', '184720c7191e20010005'],
        ['日本語日本語', '597a5673c3163ccd54f30011'],
        ['😀\ud800x', '76105de103b1001f10010006'],
        [
            '{"id":1,"name":"user1","tags":["a","b"]}',
            '1ec320d31902103b03112c03206f06116d075702101e40e706513901c4054a04a01940cf0734816d0441615d0221188122027408d081000b'
        ]
    ])('%j compresses to the same text as before', (input, expected) => {
        expect(hex(compress(input))).toBe(expected);
        expect(decompress(compress(input))).toBe(input);
    });

    it.each([
        ['JSON', JSON.stringify(Array.from({ length: 2000 }, (_, i) => ({ id: i, name: 'user' + i }))), '69fdee68b2d817770f334a399cd2c23f'],
        ['one repeated char', 'x'.repeat(50_000), 'e369712b8a24fb5f4b1ba4576a72ea36'],
        ['bytes', noise(20_000, 256), '5c415b4e228a51eec24e8dc28b759a30'],
        ['any UTF-16 unit, lone surrogates included', noise(20_000, 65_536), 'f2b93dc8863e9f07f8fca98a8d8ca74e'],
        ['more than 65536 dictionary entries, codes wider than 16 bits', noise(150_000, 65_536), '86682ea39c0e95305ac0f40fd75044f1']
    ])('%s compresses to the same text as before', (_, input, expected) => {
        let compressed = compress(input);

        expect(createHash('sha256').update(hex(compressed)).digest('hex').slice(0, 32)).toBe(expected);
        expect(decompress(compressed) === input).toBe(true);
    });

    it('large and small inputs can be mixed, calls do not leak state into each other', () => {
        let large = noise(150_000, 65_536),
            compressed = compress(large);

        for (let input of ['a', 'aaaa', 'abcdabcd']) {
            let expected = compress(input);

            expect(decompress(compressed) === large).toBe(true);
            expect(compress(input)).toBe(expected);
            expect(decompress(expected)).toBe(input);
        }

        expect(() => decompress(compressed.slice(0, 1000))).toThrow('LZ: unexpected end of compressed data');
        expect(decompress(compress('after an error'))).toBe('after an error');
    });

    it('keeps a leading byte order mark', () => {
        for (let input of ['\uFEFFabc', '\uFEFF日本語', '\uFFFE日本語']) {
            expect(decompress(compress(input))).toBe(input);
        }
    });
});
