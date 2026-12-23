// Runs a benchmark page in a real, headless Chromium (Edge or Chrome) so IndexedDB, localStorage and
// WebCrypto numbers come from the platform and not from fake-indexeddb / happy-dom.
//
//   pnpm build && node tests/bench/browser.js --baseline <dir with another build/> [--page cases.js] [--browser <exe>] [--only <text>]
//
// Without --baseline the current build is compared with itself, which shows the noise floor.
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, extname, join, normalize, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';


const BROWSERS = [
    'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
    'C:/Program Files/Google/Chrome/Application/chrome.exe',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium'
];

const TIMEOUT = 300_000;


let here = dirname(fileURLToPath(import.meta.url)),
    root = resolve(here, '../..'),
    { values: args } = parseArgs({
        options: {
            baseline: { default: root, type: 'string' },
            browser: { type: 'string' },
            only: { default: '', type: 'string' },
            page: { default: join(here, 'cases.js'), type: 'string' }
        }
    }),
    browser = args.browser ?? BROWSERS.find((path) => existsSync(path));

if (!browser) {
    throw new Error('bench: no Chromium based browser found, pass --browser <exe>');
}

let mounts = {
        bench: here,
        new: join(root, 'build'),
        old: join(resolve(args.baseline), 'build'),
        page: dirname(resolve(args.page)),
        utilities: join(root, 'node_modules/@esportsplus/utilities/build')
    },
    profile = mkdtempSync(join(tmpdir(), 'web-storage-bench-')),
    page = `/page/${resolve(args.page).slice(dirname(resolve(args.page)).length + 1)}`;

let html = `<!doctype html><meta charset="utf-8">
<script type="importmap">{ "imports": { "@esportsplus/utilities": "/utilities/index.js" } }</script>
<script type="module">
    let post = (path, body) => fetch(path, { body: JSON.stringify(body), method: 'POST' });

    addEventListener('unhandledrejection', (e) => post('/log', 'unhandled rejection: ' + e.reason));

    try {
        let { run } = await import('${page}');

        await run({
            load: (side, file) => import('/' + side + '/' + file),
            log: (line) => post('/log', line),
            only: ${JSON.stringify(args.only)}
        });
        await post('/done', null);
    }
    catch (e) {
        await post('/done', String(e?.stack ?? e));
    }
</script>`;

let child,
    server = createServer((req, res) => {
        let path = new URL(req.url, 'http://localhost').pathname;

        // Cross-origin isolation raises performance.now() from 100us to 5us resolution.
        res.setHeader('Cross-Origin-Embedder-Policy', 'require-corp');
        res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');

        if (req.method === 'POST') {
            let body = '';

            req.on('data', (chunk) => { body += chunk; });
            req.on('end', () => {
                let message = JSON.parse(body);

                res.end();

                if (path === '/log') {
                    console.log(message);
                }
                else {
                    finish(message);
                }
            });

            return;
        }

        if (path === '/') {
            res.setHeader('Content-Type', 'text/html');
            res.end(html);
            return;
        }

        let [, mount, ...rest] = path.split('/'),
            file = mounts[mount] && join(mounts[mount], normalize(rest.join('/')));

        if (!file || extname(file) !== '.js' || !file.startsWith(mounts[mount]) || !existsSync(file)) {
            res.statusCode = 404;
            res.end();
            return;
        }

        res.setHeader('Content-Type', 'text/javascript');
        res.end(readFileSync(file));
    }),
    timer = setTimeout(() => finish('bench: timed out'), TIMEOUT);

function finish(error) {
    clearTimeout(timer);
    child?.kill();
    server.close();
    server.closeAllConnections();

    if (error) {
        console.error(error);
        process.exitCode = 1;
    }
}

server.listen(0, '127.0.0.1', () => {
    child = spawn(browser, [
        '--headless=new',
        '--disable-extensions',
        '--no-default-browser-check',
        '--no-first-run',
        `--user-data-dir=${profile}`,
        `http://localhost:${server.address().port}/`
    ], { stdio: 'ignore' });
    child.once('exit', () => rmSync(profile, { force: true, maxRetries: 20, recursive: true, retryDelay: 100 }));
});
