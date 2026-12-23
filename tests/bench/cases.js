// Old vs new for every public operation on every driver. Loaded by browser.js, see there for how to run it.
// A full run takes some minutes, `--only "LocalStorage 1000"`, `--only count` or `--only sessions` runs a part.
//
// Runs of both builds are interleaved, each number is the median of ROUNDS rounds. The last column counts
// platform calls for one run (old -> new), which does not depend on how busy the machine is.
//
// "cold": a new store instance for every run, so nothing decompressed before can be reused.
const HANG = 5_000;

const ROUNDS = 7;


let counters = {},
    drivers = { IndexedDB: 0, LocalStorage: 1, Memory: 2, SessionStorage: 3 },
    id = 0;


function count(target, name, label) {
    let original = target[name];

    counters[label] = 0;
    target[name] = function (...args) {
        counters[label]++;
        return original.apply(this, args);
    };
}

function instrument() {
    count(IDBDatabase.prototype, 'transaction', 'tx');

    for (let name of ['clear', 'delete', 'get', 'getAll', 'getAllKeys', 'openCursor', 'put']) {
        count(IDBObjectStore.prototype, name, 'idb.' + name);
    }

    count(IDBCursor.prototype, 'continue', 'idb.continue');
    count(JSON, 'parse', 'parse');
    count(JSON, 'stringify', 'stringify');
    count(Storage.prototype, 'getItem', 'getItem');
    count(Storage.prototype, 'setItem', 'setItem');
    count(SubtleCrypto.prototype, 'decrypt', 'decrypt');
    count(SubtleCrypto.prototype, 'deriveKey', 'deriveKey');
    count(SubtleCrypto.prototype, 'encrypt', 'encrypt');
}

function key(i) {
    return 'key' + String(i).padStart(6, '0');
}

function median(values) {
    return values.sort((a, b) => a - b)[values.length >> 1];
}

function range(n, fn) {
    return Array.from({ length: n }, (_, i) => fn(i));
}

function small(i) {
    return { id: i, name: 'user' + i, tags: ['a', 'b'] };
}

// About 2KB of JSON
function large(i) {
    return range(20, (j) => ({ active: j % 3 === 0, email: `user${i}.${j}@example.com`, id: i * 100 + j, name: `User ${i} ${j}`, role: 'member' }));
}

function timeout(promise) {
    let timer;

    return Promise.race([
        promise.then(() => true),
        new Promise((resolve) => { timer = setTimeout(() => resolve(false), HANG); })
    ]).finally(() => clearTimeout(timer));
}


let operations = {
    'all': (s) => s.all(),
    'all (cold)': { cold: true, run: (s) => s.all() },
    'cleanup, half expired': { expired: true, refill: true, run: (s) => s.cleanup() },
    'cleanup, nothing expired': (s) => s.cleanup(),
    'clear': { refill: true, run: (s) => s.clear() },
    'clear, subscribed': { refill: true, run: (s) => s.clear(), subscribed: true },
    'count': (s) => s.count(),
    'count (cold)': { cold: true, run: (s) => s.count() },
    'delete, one key x20': { refill: true, run: async (s) => { for (let i = 0; i < 20; i++) { await s.delete(key(i)); } } },
    'delete, half of the keys': { refill: true, run: (s, n) => s.delete(...range(n >> 1, key)) },
    'delete, every other key': { refill: true, run: (s, n) => s.delete(...range(n >> 1, (i) => key(i * 2))) },
    'filter, all entries': (s) => s.filter(({ value }) => value !== null),
    'filter, stop at first': (s) => s.filter(({ stop }) => { stop(); return true; }),
    'get x50, sequential': async (s, n) => { for (let i = 0; i < 50; i++) { await s.get(key(i * 7 % n)); } },
    'get x50, sequential (cold)': { cold: true, run: async (s, n) => { for (let i = 0; i < 50; i++) { await s.get(key(i * 7 % n)); } } },
    'get x50, Promise.all': (s, n) => Promise.all(range(50, (i) => s.get(key(i * 7 % n)))),
    'keys': (s) => s.keys(),
    'map': (s) => s.map(() => {}),
    'only, half of the keys': (s, n) => s.only(...range(n >> 1, key)),
    'only, 10 keys': (s) => s.only(...range(10, key)),
    'persist + ttl x20': async (s) => { for (let i = 0; i < 20; i++) { await s.persist(key(i)); await s.ttl(key(i)); } },
    'replace, half, new values': (s, n, value, round) => s.replace(Object.fromEntries(range(n >> 1, (i) => [key(i), value(i + round + 1)]))),
    'replace, half, same values': (s, n, value) => s.replace(Object.fromEntries(range(n >> 1, (i) => [key(i), value(i)]))),
    'set x20': async (s, n, value, round) => { for (let i = 0; i < 20; i++) { await s.set(key(i), value(i + round * 20 + 1)); } },
    'set x20, subscribed': { run: async (s, n, value, round) => { for (let i = 0; i < 20; i++) { await s.set(key(i), value(i + round * 20 + 1)); } }, subscribed: true }
};

let suites = [
    { driver: 'Memory', n: 100, value: small },
    { driver: 'Memory', n: 10_000, value: small },
    { driver: 'LocalStorage', n: 100, value: small },
    { driver: 'LocalStorage', n: 2_000, value: small },
    { driver: 'LocalStorage', n: 1_000, value: large },
    { driver: 'SessionStorage', n: 1_000, value: large },
    { driver: 'IndexedDB', n: 100, value: small },
    { driver: 'IndexedDB', n: 5_000, value: small },
    { driver: 'IndexedDB', n: 1_000, value: large },
    { driver: 'LocalStorage', n: 500, secret: 'secret', value: small },
    { driver: 'IndexedDB', n: 500, secret: 'secret', value: small }
];


async function compare(suite, name, operation, modules) {
    let sides = {};

    for (let side of ['old', 'new']) {
        let options = { driver: drivers[suite.driver], name: `bench-${side}-${++id}`, version: 1 },
            create = () => {
                let store = modules[side].default(options, suite.secret);

                if (operation.subscribed) {
                    store.subscribe(() => {});
                }

                return store;
            },
            store = create();

        sides[side] = {
            counts: '',
            create,
            fill: async () => {
                await store.replace(Object.fromEntries(range(suite.n, (i) => [key(i), suite.value(i)])));

                // Expired from the start: Date.now() is moved back while writing
                if (operation.expired) {
                    let now = Date.now;

                    Date.now = () => now() - 1e6;

                    for (let i = 0; i < suite.n; i += 2) {
                        await store.set(key(i), suite.value(i), { ttl: 1 });
                    }

                    Date.now = now;
                }
            },
            hangs: false,
            store,
            times: []
        };
        await sides[side].fill();
    }

    for (let round = -1; round < ROUNDS; round++) {
        for (let side of round & 1 ? ['old', 'new'] : ['new', 'old']) {
            let s = sides[side];

            if (s.hangs) {
                continue;
            }

            if (operation.refill && round > -1) {
                await s.fill();
            }

            let store = operation.cold ? s.create() : s.store;

            await store.get('ready');

            let before = { ...counters },
                start = performance.now(),
                finished = await timeout(operation.run(store, suite.n, suite.value, round)),
                time = performance.now() - start;

            s.hangs = !finished;

            // The first round only warms up
            if (round > -1) {
                s.times.push(time);
            }

            if (round === ROUNDS - 1) {
                s.counts = { ...counters };

                for (let label in counters) {
                    s.counts[label] -= before[label];
                }
            }
        }
    }

    for (let side in sides) {
        await sides[side].store.clear();
    }

    return sides;
}

function format(suite, name, sides) {
    let calls = [],
        ms = (s) => s.hangs ? 'never settles' : median(s.times).toFixed(3) + ' ms',
        ratio = sides.old.hangs || sides.new.hangs ? '-' : (median(sides.old.times) / median(sides.new.times)).toFixed(1) + 'x';

    for (let label in counters) {
        let a = sides.old.counts[label] ?? '?',
            b = sides.new.counts[label] ?? '?';

        if (a !== b) {
            calls.push(`${label} ${a} -> ${b}`);
        }
    }

    return `| ${suite.driver}${suite.secret ? ' + secret' : ''} ${suite.n} x ${suite.value === large ? '2KB' : '45B'} | ${name} | ${ms(sides.old)} | ${ms(sides.new)} | ${ratio} | ${calls.join(', ')} |`;
}

// A store written to by many sessions: every session has its own salt, so its own key derivation
async function sessions(modules, log) {
    for (let salts of [8, 80]) {
        let derived = {},
            times = { new: [], old: [] };

        for (let side of ['old', 'new']) {
            let options = { driver: drivers.LocalStorage, name: `bench-${side}-${++id}`, version: 1 };

            for (let i = 0; i < salts; i++) {
                let store = modules[side].default(options, 'secret');

                for (let j = 0; j < 4; j++) {
                    await store.set(key(i + salts * j), small(i));
                }
            }

            for (let i = 0; i < 3; i++) {
                let store = modules[side].default(options, 'secret'),
                    start;

                await store.get('ready');
                derived[side] = counters.deriveKey;
                start = performance.now();
                await store.all();
                times[side].push(performance.now() - start);
                derived[side] = counters.deriveKey - derived[side];
            }

            await modules[side].default(options).clear();
        }

        let a = median(times.old),
            b = median(times.new);

        log(`| LocalStorage + secret, ${salts * 4} entries by ${salts} sessions | all (cold) | ${a.toFixed(1)} ms | ${b.toFixed(1)} ms | ${(a / b).toFixed(1)}x | deriveKey ${derived.old} -> ${derived.new} |`);
    }
}


async function run({ load, log, only }) {
    let modules = { new: await load('new', 'index.js'), old: await load('old', 'index.js') };

    localStorage.clear();
    sessionStorage.clear();
    instrument();

    await log(navigator.userAgent);
    await log('| store | operation | old | new | ratio | calls per run, old -> new |\n|---|---|---|---|---|---|');

    for (let suite of suites) {
        for (let name in operations) {
            let operation = typeof operations[name] === 'function' ? { run: operations[name] } : operations[name],
                line = `${suite.driver}${suite.secret ? '+secret' : ''} ${suite.n} ${suite.value.name} ${name}`;

            if (line.includes(only)) {
                await log(format(suite, name, await compare(suite, name, operation, modules)));
            }
        }
    }

    if ('sessions'.includes(only)) {
        await sessions(modules, log);
    }
}


export { run };
