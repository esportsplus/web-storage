type Reader = { bits: number; buffer: number; end: number; position: number; source: string };
type Writer = { bits: number; buffer: number; output: string; position: number };


let CHUNK = 8192;
let COPY_WITHIN = 32;
let MAX_DECOMPRESSED_SIZE = 10_485_760;
let MAX_RETAINED_CHARS = 262_144;
let MAX_RETAINED_DICTIONARY = 65_536;
let MIN_DICTIONARY = 1024;


// Scratch memory shared by all calls (both functions are synchronous), so short values do not pay for
// allocations. Anything that grew past the MAX_RETAINED limits is dropped again by `release`.
let chars = new Uint16Array(CHUNK),
    decoder = new TextDecoder(),
    packed: number[] = new Array(CHUNK).fill(0),
    prefixes = new Int32Array(MIN_DICTIONARY),
    slots = new Int32Array(MIN_DICTIONARY * 2),
    starts = new Int32Array(MIN_DICTIONARY),
    suffixes = new Uint16Array(MIN_DICTIONARY);


function grow<T extends Int32Array | Uint16Array>(source: T, size: number): T {
    let target = new (source.constructor as new (size: number) => T)(size);

    target.set(source);

    return target;
}

function hash(wKey: number, cCode: number): number {
    let h = Math.imul(wKey ^ (cCode << 15), 0x9E3779B1);

    return h ^ (h >>> 15);
}

function readBits(reader: Reader, n: number): number {
    let high = 0;

    // Less than 16 bits are pending between reads, so 16 more always fit in the int32 buffer
    if (n > 16) {
        high = readBits(reader, n - 16) << 16;
        n = 16;
    }

    if (reader.bits < n) {
        if (reader.position >= reader.end) {
            throw new Error('LZ: unexpected end of compressed data');
        }

        reader.buffer = (reader.buffer << 16) | ((reader.source.charCodeAt(reader.position++) - 1) & 0xFFFF);
        reader.bits += 16;
    }

    reader.bits -= n;

    let value = reader.buffer >>> reader.bits;

    reader.buffer &= (1 << reader.bits) - 1;

    return high | value;
}

function rehash(dictSize: number, mask: number): typeof slots {
    if (slots.length <= mask) {
        slots = new Int32Array(mask + 1);
    }
    else {
        slots.fill(0, 0, mask + 1);
    }

    for (let code = 3; code < dictSize; code++) {
        let slot = hash(prefixes[code], suffixes[code]) & mask;

        while (slots[slot] !== 0) {
            slot = (slot + 1) & mask;
        }

        slots[slot] = code;
    }

    return slots;
}

function release() {
    if (chars.length > MAX_RETAINED_CHARS) {
        chars = new Uint16Array(CHUNK);
    }

    if (prefixes.length > MAX_RETAINED_DICTIONARY) {
        prefixes = new Int32Array(MIN_DICTIONARY);
        slots = new Int32Array(MIN_DICTIONARY * 2);
        suffixes = new Uint16Array(MIN_DICTIONARY);
    }

    if (starts.length > MAX_RETAINED_DICTIONARY) {
        starts = new Int32Array(MIN_DICTIONARY);
    }
}

function toText(length: number, ascii: boolean): string {
    let codes = chars.subarray(0, length);

    if (ascii) {
        return decoder.decode(new Uint8Array(codes));
    }

    // `fatal` because a lone surrogate would otherwise be replaced by U+FFFD
    try {
        return new TextDecoder('utf-16le', { fatal: true, ignoreBOM: true }).decode(codes);
    }
    catch {
        let result = '';

        for (let i = 0; i < length; i += CHUNK) {
            result += String.fromCharCode(...codes.subarray(i, i + CHUNK));
        }

        return result;
    }
}

function writeBits(writer: Writer, n: number, value: number) {
    // Less than 16 bits are pending between writes, so 16 more always fit in the int32 buffer
    if (n > 16) {
        writeBits(writer, n - 16, value >>> 16);
        n = 16;
        value &= 0xFFFF;
    }

    writer.buffer = (writer.buffer << n) | value;
    writer.bits += n;

    if (writer.bits > 15) {
        writer.bits -= 16;

        if (writer.position === CHUNK) {
            writer.output += String.fromCharCode(...packed);
            writer.position = 0;
        }

        packed[writer.position++] = (writer.buffer >>> writer.bits) + 1;
        writer.buffer &= (1 << writer.bits) - 1;
    }
}

function writeCode(writer: Writer, numBits: number, wCode: number, wKey: number) {
    if (wCode > 0) {
        writeBits(writer, numBits, wCode);
    }
    else if (wKey < 256) {
        writeBits(writer, numBits, 0);
        writeBits(writer, 8, wKey);
    }
    else {
        writeBits(writer, numBits, 1);
        writeBits(writer, 16, wKey);
    }
}


const compress = (input: string): string => {
    if (!input) {
        return '';
    }

    // The dictionary is an open addressing hash table: `slots` holds codes (0 = empty, real codes start
    // at 3) and (prefixes[code], suffixes[code]) is the pair (wKey, charCode) the code stands for.
    // wKey is the char code (0..65535) when w is a single char, else 65536 + dictCode for a dictionary
    // entry. Ranges never overlap, so the pair uniquely identifies the string w + c.
    let dictSize = 3,
        mask = 255,
        numBits = 2,
        prefix = prefixes,
        suffix = suffixes,
        table = slots,
        wCode = 0,
        wKey = input.charCodeAt(0),
        writer: Writer = { bits: 0, buffer: 0, output: '', position: 0 };

    table.fill(0, 0, mask + 1);

    for (let i = 1, n = input.length; i < n; i++) {
        let cCode = input.charCodeAt(i),
            slot = hash(wKey, cCode) & mask,
            hit = table[slot];

        while (hit !== 0 && (prefix[hit] !== wKey || suffix[hit] !== cCode)) {
            slot = (slot + 1) & mask;
            hit = table[slot];
        }

        if (hit !== 0) {
            wCode = hit;
            wKey = 65536 + hit;
            continue;
        }

        writeCode(writer, numBits, wCode, wKey);

        if (dictSize === prefix.length) {
            prefix = prefixes = grow(prefix, dictSize * 2);
            suffix = suffixes = grow(suffix, dictSize * 2);
        }

        prefix[dictSize] = wKey;
        table[slot] = dictSize;
        suffix[dictSize++] = cCode;

        if (dictSize * 2 > mask) {
            mask = mask * 4 + 3;
            table = rehash(dictSize, mask);
        }

        if (dictSize > (1 << numBits)) {
            numBits++;
        }

        wCode = 0;
        wKey = cCode;
    }

    writeCode(writer, numBits, wCode, wKey);

    // Trailing dict advance mirrors the decompressor's placeholder growth before it reads EOF.
    dictSize++;

    if (dictSize > (1 << numBits)) {
        numBits++;
    }

    writeBits(writer, numBits, 2);

    let trailing = writer.bits || 16;

    if (writer.bits > 0) {
        writeBits(writer, 16 - writer.bits, 0);
    }

    let result = writer.output + String.fromCharCode(...packed.slice(0, writer.position), trailing + 1);

    release();

    return result;
};

const decompress = (compressed: string): string => {
    if (!compressed) {
        return '';
    }

    let numBits = 2,
        reader: Reader = { bits: 0, buffer: 0, end: compressed.length - 1, position: 0, source: compressed },
        code = readBits(reader, numBits);

    if (code > 1) {
        return '';
    }

    code = readBits(reader, code === 0 ? 8 : 16);

    // A dictionary entry is "previous entry + first char of the next entry", which is always a slice of
    // the text decoded so far. So the dictionary is a list of offsets, no strings are built: entry k
    // spans starts[k]..starts[k + 1], both inclusive.
    let length = 1,
        offsets = starts,
        seen = code,
        text = chars;

    offsets[0] = 0;
    text[0] = code;

    for (let slot = 0; ; slot++) {
        // Reserve the dict slot before reading, matching the compressor's add-before-next-emit timing.
        if (slot + 1 === offsets.length) {
            offsets = starts = grow(offsets, offsets.length * 2);
        }

        offsets[slot + 1] = length;

        if (slot + 4 > (1 << numBits)) {
            numBits++;
        }

        code = readBits(reader, numBits);

        if (code === 2) {
            break;
        }

        if (code < 2) {
            code = readBits(reader, code === 0 ? 8 : 16);

            if (length === MAX_DECOMPRESSED_SIZE) {
                throw new Error('LZ: decompressed output exceeds size limit');
            }

            if (length === text.length) {
                text = chars = grow(text, length * 2);
            }

            seen |= code;
            text[length++] = code;
            continue;
        }

        if (code - 3 > slot) {
            throw new Error('LZ: invalid decompression code');
        }

        let from = offsets[code - 3],
            to = offsets[code - 2],
            total = length + to - from + 1;

        if (total > MAX_DECOMPRESSED_SIZE) {
            throw new Error('LZ: decompressed output exceeds size limit');
        }

        if (total > text.length) {
            text = chars = grow(text, Math.max(total, text.length * 2));
        }

        // The last char is copied on its own, for the entry of the current slot it is the first char of
        // this very copy.
        if (to - from > COPY_WITHIN) {
            text.copyWithin(length, from, to);
        }
        else {
            for (let i = length; from < to; i++, from++) {
                text[i] = text[from];
            }
        }

        text[total - 1] = text[to];
        length = total;
    }

    let result = toText(length, seen < 128);

    release();

    return result;
};


export { compress, decompress };
