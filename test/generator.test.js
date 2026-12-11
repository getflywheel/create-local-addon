import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createGzip } from 'node:zlib';
import { fileURLToPath } from 'node:url';
import fs from 'fs-extra';
import tar from 'tar-fs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI_PATH = path.join(REPO_ROOT, 'index.js');

function getLocalAppDir(fakeHome, appName) {
    if (process.platform === 'darwin') {
        return path.join(fakeHome, 'Library', 'Application Support', appName);
    }
    if (process.platform === 'win32') {
        return path.join(fakeHome, 'AppData', 'Roaming', appName);
    }
    return path.join(fakeHome, '.config', appName);
}

function seedInsightOptOut(fakeHome) {
    const configLocations = [
        path.join(fakeHome, 'Library', 'Preferences', 'create-local-addon-nodejs'),
        path.join(fakeHome, '.config', 'create-local-addon-nodejs'),
        path.join(fakeHome, 'AppData', 'Roaming', 'create-local-addon-nodejs', 'Config')
    ];
    for (const dir of configLocations) {
        fs.ensureDirSync(dir);
        fs.writeJsonSync(path.join(dir, 'insight-create-local-addon.json'), {
            optOut: true,
            clientId: 1
        });
    }
}

function readNpmLog(logPath) {
    if (!fs.existsSync(logPath)) {
        return [];
    }
    return fs
        .readFileSync(logPath, 'utf8')
        .trim()
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line));
}

function setupSandbox({ installLocal = true, installLocalBeta = false, seedInsight = true } = {}) {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'create-local-addon-gen-'));
    const fakeHome = path.join(tempRoot, 'home');
    const workDir = path.join(tempRoot, 'work');
    const npmCacheDir = path.join(tempRoot, 'npm-cache');
    const npmConfigPath = path.join(tempRoot, '.npmrc');
    const logPath = path.join(tempRoot, 'npm-events.jsonl');
    fs.ensureDirSync(fakeHome);
    fs.ensureDirSync(workDir);
    fs.ensureDirSync(npmCacheDir);
    fs.writeFileSync(npmConfigPath, '');
    if (seedInsight) {
        seedInsightOptOut(fakeHome);
    }

    const localDir = getLocalAppDir(fakeHome, 'Local');
    const localBetaDir = getLocalAppDir(fakeHome, 'Local Beta');

    if (installLocal) {
        fs.ensureDirSync(path.join(localDir, 'addons'));
        fs.writeJsonSync(path.join(localDir, 'enabled-addons.json'), {});
    }
    if (installLocalBeta) {
        fs.ensureDirSync(path.join(localBetaDir, 'addons'));
        fs.writeJsonSync(path.join(localBetaDir, 'enabled-addons.json'), {});
    }

    const env = {
        ...process.env,
        HOME: fakeHome,
        USERPROFILE: fakeHome,
        XDG_CONFIG_HOME: path.join(fakeHome, '.config'),
        XDG_DATA_HOME: path.join(fakeHome, '.local', 'share'),
        XDG_CACHE_HOME: path.join(fakeHome, '.cache'),
        XDG_STATE_HOME: path.join(fakeHome, '.local', 'state'),
        APPDATA: path.join(fakeHome, 'AppData', 'Roaming'),
        LOCALAPPDATA: path.join(fakeHome, 'AppData', 'Local'),
        NPM_CONFIG_CACHE: npmCacheDir,
        NPM_CONFIG_USERCONFIG: npmConfigPath,
        NPM_CONFIG_OFFLINE: 'true',
        NPM_CONFIG_AUDIT: 'false',
        NPM_CONFIG_FUND: 'false',
        NPM_CONFIG_UPDATE_NOTIFIER: 'false',
        TEST_NPM_LOG: logPath
    };

    return {
        tempRoot,
        fakeHome,
        workDir,
        localDir,
        localBetaDir,
        logPath,
        env,
        cleanup: () => fs.removeSync(tempRoot)
    };
}

function runGenerator(args, { cwd, env, promptResponses } = {}) {
    return new Promise((resolve, reject) => {
        const hasPrompts = Array.isArray(promptResponses) && promptResponses.length > 0;
        const child = spawn(process.execPath, [CLI_PATH, ...args], {
            cwd,
            env,
            stdio: [hasPrompts ? 'pipe' : 'ignore', 'pipe', 'pipe']
        });
        let stdout = '';
        let stderr = '';
        let nextPromptIdx = 0;

        const maybeAnswerPrompt = () => {
            const normalized = stdout
                .replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '')
                .replace(/\s+/g, ' ');
            while (hasPrompts && nextPromptIdx < promptResponses.length) {
                const { match, answer } = promptResponses[nextPromptIdx];
                if (match.test(normalized)) {
                    nextPromptIdx += 1;
                    child.stdin.write(`${answer}\n`);
                } else {
                    break;
                }
            }
        };

        child.stdout.on('data', (chunk) => {
            stdout += chunk.toString('utf8');
            maybeAnswerPrompt();
        });
        child.stderr.on('data', (chunk) => {
            stderr += chunk.toString('utf8');
        });
        child.on('error', reject);
        child.on('close', (code) => resolve({ code, stdout, stderr }));
    });
}

async function packTarball(stageRoot, files) {
    const archiveRoot = path.join(stageRoot, 'local-addon-boilerplate-master');
    fs.ensureDirSync(archiveRoot);
    for (const [relPath, content] of Object.entries(files)) {
        const fullPath = path.join(archiveRoot, relPath);
        fs.ensureDirSync(path.dirname(fullPath));
        fs.writeFileSync(fullPath, content);
    }

    return new Promise((resolve, reject) => {
        const chunks = [];
        tar.pack(stageRoot, {
            // Match GitHub git-archive tarballs where directory entries carry a trailing slash
            map: (header) => ({
                ...header,
                name: header.type === 'directory' && !header.name.endsWith('/') ? `${header.name}/` : header.name
            })
        })
            .on('error', reject)
            .pipe(createGzip())
            .on('error', reject)
            .on('data', (chunk) => chunks.push(chunk))
            .on('end', () => resolve(Buffer.concat(chunks)));
    });
}

let serverTempRoot;
let server;
let baseUrl;

before(async () => {
    serverTempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'create-local-addon-server-'));

    const validTarball = await packTarball(path.join(serverTempRoot, 'valid'), {
        'package.json': JSON.stringify(
            {
                name: 'local-addon-boilerplate',
                slug: 'local-addon-boilerplate',
                productName: 'Local Add-on Boilerplate',
                version: '1.0.0',
                scripts: {
                    postinstall:
                        "node -e \"if(process.env.TEST_NPM_LOG)require('fs').appendFileSync(process.env.TEST_NPM_LOG,JSON.stringify({event:'install',cwd:process.cwd(),loglevel:process.env.npm_config_loglevel})+String.fromCharCode(10))\"",
                    build:
                        "node -e \"if(process.env.TEST_NPM_LOG)require('fs').appendFileSync(process.env.TEST_NPM_LOG,JSON.stringify({event:'build',cwd:process.cwd()})+String.fromCharCode(10))\""
                }
            },
            null,
            2
        ),
        'src/renderer.jsx': 'export default function Renderer() { return null; }\n',
        'src/Boilerplate.jsx': 'export default function Boilerplate() { return null; }\n'
    });

    const missingPackageTarball = await packTarball(path.join(serverTempRoot, 'missing-pkg'), {
        'README.md': '# Archive without package.json\n'
    });

    server = http.createServer((req, res) => {
        if (req.url === '/master.tar.gz') {
            res.writeHead(200, { 'Content-Type': 'application/gzip' });
            res.end(validTarball);
            return;
        }
        if (req.url === '/missing-pkg.tar.gz') {
            res.writeHead(200, { 'Content-Type': 'application/gzip' });
            res.end(missingPackageTarball);
            return;
        }
        if (req.url === '/corrupt.tar.gz') {
            res.writeHead(200, { 'Content-Type': 'application/gzip' });
            res.end(Buffer.from('this-is-not-a-valid-tar-or-gzip-stream'));
            return;
        }
        res.writeHead(404, { 'Content-Type': 'text/plain' });
        res.end('Not Found');
    });

    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();
    baseUrl = `http://127.0.0.1:${port}`;
});

after(async () => {
    if (server) {
        await new Promise((resolve) => server.close(resolve));
    }
    if (serverTempRoot) {
        fs.removeSync(serverTempRoot);
    }
});

test('scaffolds offline from loopback tarball, strips archive prefix, and rewrites package.json', async () => {
    const sandbox = setupSandbox();
    try {
        const result = await runGenerator(['Sample Product', 'sample-addon', '--disable'], {
            cwd: sandbox.workDir,
            env: { ...sandbox.env, CREATE_LOCAL_ADDON_BOILERPLATE_URL: `${baseUrl}/master.tar.gz` }
        });

        assert.equal(result.code, 0, `expected exit 0, got ${result.code}\nstdout: ${result.stdout}\nstderr: ${result.stderr}`);

        const addonDir = path.join(sandbox.workDir, 'sample-addon');
        assert.equal(fs.existsSync(path.join(addonDir, 'local-addon-boilerplate-master')), false, 'archive prefix directory should be stripped');
        assert.equal(fs.existsSync(path.join(addonDir, 'src', 'renderer.jsx')), true, 'nested archive files should be extracted');
        assert.equal(fs.existsSync(path.join(addonDir, 'src', 'Boilerplate.jsx')), true);

        const pkg = fs.readJsonSync(path.join(addonDir, 'package.json'));
        assert.equal(pkg.name, 'sample-addon');
        assert.equal(pkg.slug, 'sample-addon');
        assert.equal(pkg.productName, 'Sample Product');
        assert.equal(pkg.version, '1.0.0');
    } finally {
        sandbox.cleanup();
    }
});

test('default scaffolding creates symlink in Local addons directory pointing to generated add-on', async () => {
    const sandbox = setupSandbox();
    try {
        const result = await runGenerator(['Linked Addon', 'linked-addon'], {
            cwd: sandbox.workDir,
            env: { ...sandbox.env, CREATE_LOCAL_ADDON_BOILERPLATE_URL: `${baseUrl}/master.tar.gz` }
        });

        assert.equal(result.code, 0, `expected exit 0, got ${result.code}\nstdout: ${result.stdout}\nstderr: ${result.stderr}`);

        const addonDir = path.join(sandbox.workDir, 'linked-addon');
        const symlinkPath = path.join(sandbox.localDir, 'addons', 'linked-addon');

        assert.equal(fs.lstatSync(symlinkPath).isSymbolicLink(), true, 'expected symlink in Local/addons');
        assert.equal(fs.realpathSync(symlinkPath), fs.realpathSync(addonDir));
    } finally {
        sandbox.cleanup();
    }
});

test('--place-directly extracts add-on directly into Local addons directory as a real directory', async () => {
    const sandbox = setupSandbox();
    try {
        const result = await runGenerator(['Direct Addon', 'direct-addon', '--place-directly'], {
            cwd: sandbox.workDir,
            env: { ...sandbox.env, CREATE_LOCAL_ADDON_BOILERPLATE_URL: `${baseUrl}/master.tar.gz` }
        });

        assert.equal(result.code, 0, `expected exit 0, got ${result.code}\nstdout: ${result.stdout}\nstderr: ${result.stderr}`);

        const directPath = path.join(sandbox.localDir, 'addons', 'direct-addon');
        const workDirPath = path.join(sandbox.workDir, 'direct-addon');

        assert.equal(fs.existsSync(workDirPath), false, 'add-on should not be created in working directory');
        const stat = fs.lstatSync(directPath);
        assert.equal(stat.isSymbolicLink(), false, 'add-on should not be a symlink');
        assert.equal(stat.isDirectory(), true, 'add-on should be a real directory inside Local/addons');

        const pkg = fs.readJsonSync(path.join(directPath, 'package.json'));
        assert.equal(pkg.name, 'direct-addon');
        assert.equal(pkg.productName, 'Direct Addon');

        const npmCalls = readNpmLog(sandbox.logPath);
        assert.equal(npmCalls.length, 2, `expected 2 npm calls, got ${JSON.stringify(npmCalls)}`);
        assert.equal(npmCalls[0].event, 'install');
        assert.equal(npmCalls[0].loglevel, 'warn');
        assert.equal(fs.realpathSync(npmCalls[0].cwd), fs.realpathSync(directPath));
        assert.equal(npmCalls[1].event, 'build');
        assert.equal(fs.realpathSync(npmCalls[1].cwd), fs.realpathSync(directPath));
        assert.deepEqual(fs.readJsonSync(path.join(sandbox.localDir, 'enabled-addons.json')), {
            'direct-addon': true
        });
    } finally {
        sandbox.cleanup();
    }
});

test('--do-not-symlink leaves add-on in working directory without symlink or enabling it', async () => {
    const sandbox = setupSandbox();
    try {
        const result = await runGenerator(['Standalone Addon', 'standalone-addon', '--do-not-symlink'], {
            cwd: sandbox.workDir,
            env: { ...sandbox.env, CREATE_LOCAL_ADDON_BOILERPLATE_URL: `${baseUrl}/master.tar.gz` }
        });

        assert.equal(result.code, 0, `expected exit 0, got ${result.code}\nstdout: ${result.stdout}\nstderr: ${result.stderr}`);

        assert.equal(fs.existsSync(path.join(sandbox.workDir, 'standalone-addon', 'package.json')), true);
        assert.equal(fs.existsSync(path.join(sandbox.localDir, 'addons', 'standalone-addon')), false);
        assert.deepEqual(fs.readJsonSync(path.join(sandbox.localDir, 'enabled-addons.json')), {});
        assert.deepEqual(readNpmLog(sandbox.logPath), [], 'npm install/build should not run when --do-not-symlink is set');
    } finally {
        sandbox.cleanup();
    }
});

test('--disable skips npm install and build and does not enable add-on in enabled-addons.json', async () => {
    const sandbox = setupSandbox();
    try {
        const result = await runGenerator(['Disabled Addon', 'disabled-addon', '--disable'], {
            cwd: sandbox.workDir,
            env: { ...sandbox.env, CREATE_LOCAL_ADDON_BOILERPLATE_URL: `${baseUrl}/master.tar.gz` }
        });

        assert.equal(result.code, 0, `expected exit 0, got ${result.code}\nstdout: ${result.stdout}\nstderr: ${result.stderr}`);

        assert.equal(
            fs.lstatSync(path.join(sandbox.localDir, 'addons', 'disabled-addon')).isSymbolicLink(),
            true,
            'symlink should still be created when only --disable is passed'
        );
        assert.deepEqual(readNpmLog(sandbox.logPath), [], 'npm install/build must be skipped with --disable');
        assert.deepEqual(fs.readJsonSync(path.join(sandbox.localDir, 'enabled-addons.json')), {});
    } finally {
        sandbox.cleanup();
    }
});

test('enabled scaffolding runs npm install and build via spawnCommandSync and enables add-on', async () => {
    const sandbox = setupSandbox();
    try {
        const result = await runGenerator(['Enabled Addon', 'enabled-addon'], {
            cwd: sandbox.workDir,
            env: { ...sandbox.env, CREATE_LOCAL_ADDON_BOILERPLATE_URL: `${baseUrl}/master.tar.gz` }
        });

        assert.equal(result.code, 0, `expected exit 0, got ${result.code}\nstdout: ${result.stdout}\nstderr: ${result.stderr}`);

        const addonDir = path.join(sandbox.workDir, 'enabled-addon');
        const npmCalls = readNpmLog(sandbox.logPath);
        assert.equal(npmCalls.length, 2, `expected 2 npm calls, got ${JSON.stringify(npmCalls)}`);
        assert.equal(npmCalls[0].event, 'install');
        assert.equal(npmCalls[0].loglevel, 'warn');
        assert.equal(fs.realpathSync(npmCalls[0].cwd), fs.realpathSync(addonDir));
        assert.equal(npmCalls[1].event, 'build');
        assert.equal(fs.realpathSync(npmCalls[1].cwd), fs.realpathSync(addonDir));

        assert.deepEqual(fs.readJsonSync(path.join(sandbox.localDir, 'enabled-addons.json')), {
            'enabled-addon': true
        });
    } finally {
        sandbox.cleanup();
    }
});

test('--beta targets Local Beta when both exist and falls back to Local when only Local exists', async () => {
    // Case 1: Both Local and Local Beta installed -> targets Local Beta
    const bothSandbox = setupSandbox({ installLocal: true, installLocalBeta: true });
    try {
        const result = await runGenerator(['Beta Addon', 'beta-addon', '--beta', '--disable'], {
            cwd: bothSandbox.workDir,
            env: { ...bothSandbox.env, CREATE_LOCAL_ADDON_BOILERPLATE_URL: `${baseUrl}/master.tar.gz` }
        });

        assert.equal(result.code, 0, `expected exit 0, got ${result.code}\nstdout: ${result.stdout}\nstderr: ${result.stderr}`);
        assert.equal(
            fs.lstatSync(path.join(bothSandbox.localBetaDir, 'addons', 'beta-addon')).isSymbolicLink(),
            true,
            'expected symlink in Local Beta/addons when both installations exist'
        );
        assert.equal(fs.existsSync(path.join(bothSandbox.localDir, 'addons', 'beta-addon')), false);
    } finally {
        bothSandbox.cleanup();
    }

    // Case 2: Only Local installed -> falls back to Local even with --beta
    const localOnlySandbox = setupSandbox({ installLocal: true, installLocalBeta: false });
    try {
        const result = await runGenerator(['Fallback Addon', 'fallback-addon', '--beta', '--disable'], {
            cwd: localOnlySandbox.workDir,
            env: { ...localOnlySandbox.env, CREATE_LOCAL_ADDON_BOILERPLATE_URL: `${baseUrl}/master.tar.gz` }
        });

        assert.equal(result.code, 0, `expected exit 0, got ${result.code}\nstdout: ${result.stdout}\nstderr: ${result.stderr}`);
        assert.equal(
            fs.lstatSync(path.join(localOnlySandbox.localDir, 'addons', 'fallback-addon')).isSymbolicLink(),
            true,
            'expected fallback symlink in Local/addons when only Local exists'
        );
    } finally {
        localOnlySandbox.cleanup();
    }
});

test('replaces spaces in directoryname with dashes and prints warning', async () => {
    const sandbox = setupSandbox();
    try {
        const result = await runGenerator(['Spaced Addon', 'my spaced addon', '--disable'], {
            cwd: sandbox.workDir,
            env: { ...sandbox.env, CREATE_LOCAL_ADDON_BOILERPLATE_URL: `${baseUrl}/master.tar.gz` }
        });

        assert.equal(result.code, 0, `expected exit 0, got ${result.code}\nstdout: ${result.stdout}\nstderr: ${result.stderr}`);

        const combined = `${result.stdout}\n${result.stderr}`;
        assert.match(combined, /contains spaces/i);
        assert.match(combined, /replaced with dashes/i);

        const normalizedDir = path.join(sandbox.workDir, 'my-spaced-addon');
        assert.equal(fs.existsSync(normalizedDir), true);
        const pkg = fs.readJsonSync(path.join(normalizedDir, 'package.json'));
        assert.equal(pkg.name, 'my-spaced-addon');
        assert.equal(pkg.slug, 'my-spaced-addon');
        assert.equal(pkg.productName, 'Spaced Addon');
    } finally {
        sandbox.cleanup();
    }
});

test('aborts cleanly with non-zero exit on failed tarball fetch, corrupt archive, or missing package.json', async () => {
    // Sub-case A: HTTP 404 fetch failure
    const httpErrorSandbox = setupSandbox();
    try {
        const result = await runGenerator(['Broken Fetch', 'broken-fetch', '--disable'], {
            cwd: httpErrorSandbox.workDir,
            env: { ...httpErrorSandbox.env, CREATE_LOCAL_ADDON_BOILERPLATE_URL: `${baseUrl}/not-found` }
        });

        assert.notEqual(result.code, 0, 'expected non-zero exit on HTTP 404 fetch');
        const combined = `${result.stdout}\n${result.stderr}`;
        assert.match(combined, /problem retrieving the Local add-on boilerplate archive/i);
    } finally {
        httpErrorSandbox.cleanup();
    }

    // Sub-case B: Corrupt tar/gzip stream
    const corruptSandbox = setupSandbox();
    try {
        const result = await runGenerator(['Corrupt Archive', 'corrupt-archive', '--disable'], {
            cwd: corruptSandbox.workDir,
            env: { ...corruptSandbox.env, CREATE_LOCAL_ADDON_BOILERPLATE_URL: `${baseUrl}/corrupt.tar.gz` }
        });

        assert.notEqual(result.code, 0, 'expected non-zero exit on corrupt tarball');
        const combined = `${result.stdout}\n${result.stderr}`;
        assert.match(combined, /problem retrieving the Local add-on boilerplate archive/i);
    } finally {
        corruptSandbox.cleanup();
    }

    // Sub-case C: Valid archive missing package.json
    const missingPkgSandbox = setupSandbox();
    try {
        const result = await runGenerator(['Missing Pkg', 'missing-pkg', '--disable'], {
            cwd: missingPkgSandbox.workDir,
            env: { ...missingPkgSandbox.env, CREATE_LOCAL_ADDON_BOILERPLATE_URL: `${baseUrl}/missing-pkg.tar.gz` }
        });

        assert.notEqual(result.code, 0, 'expected non-zero exit when package.json is missing');
        const combined = `${result.stdout}\n${result.stderr}`;
        assert.match(combined, /problem setting up your add-on/i);
    } finally {
        missingPkgSandbox.cleanup();
    }
});

test('--verbose prints ASCII banner and verbose progress output without errors', async () => {
    const sandbox = setupSandbox();
    try {
        const result = await runGenerator(['Verbose Addon', 'verbose-addon', '--verbose', '--disable'], {
            cwd: sandbox.workDir,
            env: { ...sandbox.env, CREATE_LOCAL_ADDON_BOILERPLATE_URL: `${baseUrl}/master.tar.gz` }
        });

        assert.equal(result.code, 0, `expected exit 0, got ${result.code}\nstdout: ${result.stdout}\nstderr: ${result.stderr}`);

        const combined = `${result.stdout}\n${result.stderr}`;
        assert.match(combined, /██╗/);
        assert.match(combined, /INFO:/);
        assert.match(combined, /DONE:/);
        assert.match(combined, /Checking on your existing Local installations/i);
    } finally {
        sandbox.cleanup();
    }
});

test('interactive prompting collects product name, directory name, and re-prompts on collision via this.prompt()', async () => {
    const sandbox = setupSandbox();
    try {
        // Pre-create a colliding directory so the while-loop re-prompt is also exercised.
        fs.ensureDirSync(path.join(sandbox.workDir, 'taken-addon'));

        const result = await runGenerator(['--do-not-symlink'], {
            cwd: sandbox.workDir,
            env: { ...sandbox.env, CREATE_LOCAL_ADDON_BOILERPLATE_URL: `${baseUrl}/master.tar.gz` },
            promptResponses: [
                { match: /What is the name of your addon\?/i, answer: 'Prompted Addon' },
                { match: /What would you like to name this directory\?/i, answer: 'taken-addon' },
                { match: /already exists\. Please choose another\./i, answer: 'prompted-addon' }
            ]
        });

        assert.equal(result.code, 0, `expected exit 0, got ${result.code}\nstdout: ${result.stdout}\nstderr: ${result.stderr}`);

        const addonDir = path.join(sandbox.workDir, 'prompted-addon');
        assert.equal(fs.existsSync(path.join(addonDir, 'package.json')), true);

        const pkg = fs.readJsonSync(path.join(addonDir, 'package.json'));
        assert.equal(pkg.name, 'prompted-addon');
        assert.equal(pkg.slug, 'prompted-addon');
        assert.equal(pkg.productName, 'Prompted Addon');
    } finally {
        sandbox.cleanup();
    }
});

test('non-TTY run without seeded Insight config completes without sending analytics', async () => {
    const sandbox = setupSandbox({ seedInsight: false });
    try {
        const result = await runGenerator(['No Insight Addon', 'no-insight-addon', '--do-not-symlink'], {
            cwd: sandbox.workDir,
            env: { ...sandbox.env, CREATE_LOCAL_ADDON_BOILERPLATE_URL: `${baseUrl}/master.tar.gz` }
        });

        assert.equal(result.code, 0, `expected exit 0, got ${result.code}\nstdout: ${result.stdout}\nstderr: ${result.stderr}`);

        const pkg = fs.readJsonSync(path.join(sandbox.workDir, 'no-insight-addon', 'package.json'));
        assert.equal(pkg.name, 'no-insight-addon');

        // Confirm Insight never opted the user in during a non-TTY run.
        const configPaths = [
            path.join(sandbox.fakeHome, 'Library', 'Preferences', 'create-local-addon-nodejs', 'insight-create-local-addon.json'),
            path.join(sandbox.fakeHome, '.config', 'create-local-addon-nodejs', 'insight-create-local-addon.json'),
            path.join(sandbox.fakeHome, 'AppData', 'Roaming', 'create-local-addon-nodejs', 'Config', 'insight-create-local-addon.json')
        ];
        for (const cfgPath of configPaths) {
            if (fs.existsSync(cfgPath)) {
                const cfg = fs.readJsonSync(cfgPath);
                assert.notEqual(cfg.optOut, false, 'non-TTY run must never opt into analytics');
            }
        }
    } finally {
        sandbox.cleanup();
    }
});
