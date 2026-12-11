import { test } from 'node:test';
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

function createIsolatedEnv(fakeHome, extraEnv = {}) {
    return {
        ...process.env,
        HOME: fakeHome,
        USERPROFILE: fakeHome,
        XDG_CONFIG_HOME: path.join(fakeHome, '.config'),
        XDG_DATA_HOME: path.join(fakeHome, '.local', 'share'),
        XDG_CACHE_HOME: path.join(fakeHome, '.cache'),
        XDG_STATE_HOME: path.join(fakeHome, '.local', 'state'),
        APPDATA: path.join(fakeHome, 'AppData', 'Roaming'),
        LOCALAPPDATA: path.join(fakeHome, 'AppData', 'Local'),
        ...extraEnv
    };
}

function runCli(args, { cwd, env }) {
    return new Promise((resolve, reject) => {
        const child = spawn(process.execPath, [CLI_PATH, ...args], {
            cwd,
            env,
            stdio: ['ignore', 'pipe', 'pipe']
        });
        let stdout = '';
        let stderr = '';
        child.stdout.on('data', (chunk) => {
            stdout += chunk.toString('utf8');
        });
        child.stderr.on('data', (chunk) => {
            stderr += chunk.toString('utf8');
        });
        child.on('error', reject);
        child.on('close', (code) => {
            resolve({ code, stdout, stderr });
        });
    });
}

async function createTarballServer(tempRoot) {
    const stageDir = path.join(tempRoot, 'tar-stage');
    const archiveRoot = path.join(stageDir, 'local-addon-boilerplate-master');
    fs.ensureDirSync(path.join(archiveRoot, 'src'));
    fs.writeJsonSync(path.join(archiveRoot, 'package.json'), {
        name: 'local-addon-boilerplate',
        slug: 'local-addon-boilerplate',
        productName: 'Local Add-on Boilerplate',
        version: '1.0.0'
    });
    fs.writeFileSync(path.join(archiveRoot, 'src', 'renderer.jsx'), 'export default function () {}\n');

    const tarballBuffer = await new Promise((resolve, reject) => {
        const chunks = [];
        tar.pack(stageDir)
            .on('error', reject)
            .pipe(createGzip())
            .on('error', reject)
            .on('data', (chunk) => chunks.push(chunk))
            .on('end', () => resolve(Buffer.concat(chunks)));
    });

    const server = http.createServer((req, res) => {
        res.writeHead(200, { 'Content-Type': 'application/gzip' });
        res.end(tarballBuffer);
    });

    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();
    return {
        url: `http://127.0.0.1:${port}/master.tar.gz`,
        close: () => new Promise((resolve) => server.close(resolve))
    };
}

test('CLI --help prints usage documentation and exits 0 without a Local installation', async () => {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'create-local-addon-cli-help-'));
    try {
        const fakeHome = path.join(tempRoot, 'home');
        const workDir = path.join(tempRoot, 'work');
        fs.ensureDirSync(fakeHome);
        fs.ensureDirSync(workDir);

        const result = await runCli(['--help'], {
            cwd: workDir,
            env: createIsolatedEnv(fakeHome)
        });

        assert.equal(result.code, 0, `expected exit 0, got ${result.code}\nstderr: ${result.stderr}`);
        assert.match(result.stdout, /Usage:/);
        assert.match(result.stdout, /npx create-local-addon/);
        assert.match(result.stdout, /--place-directly/);
        assert.match(result.stdout, /--do-not-symlink/);
        assert.match(result.stdout, /--disable/);
        assert.match(result.stdout, /--beta/);
    } finally {
        fs.removeSync(tempRoot);
    }
});

test('CLI forwards positional arguments with spaces and flags through minimist into yeoman-environment', async () => {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'create-local-addon-cli-args-'));
    const server = await createTarballServer(tempRoot);
    try {
        const fakeHome = path.join(tempRoot, 'home');
        const workDir = path.join(tempRoot, 'work');
        const localDir = getLocalAppDir(fakeHome, 'Local');
        fs.ensureDirSync(path.join(localDir, 'addons'));
        fs.writeJsonSync(path.join(localDir, 'enabled-addons.json'), {});
        fs.ensureDirSync(workDir);
        seedInsightOptOut(fakeHome);

        const result = await runCli(
            ['My Multi Word Addon', 'my-multi-word-addon', '--do-not-symlink', '--disable'],
            {
                cwd: workDir,
                env: createIsolatedEnv(fakeHome, {
                    CREATE_LOCAL_ADDON_BOILERPLATE_URL: server.url
                })
            }
        );

        assert.equal(result.code, 0, `expected exit 0, got ${result.code}\nstdout: ${result.stdout}\nstderr: ${result.stderr}`);

        const generatedPkgPath = path.join(workDir, 'my-multi-word-addon', 'package.json');
        assert.equal(fs.existsSync(generatedPkgPath), true, 'expected generated package.json');

        const generatedPkg = fs.readJsonSync(generatedPkgPath);
        assert.equal(generatedPkg.productName, 'My Multi Word Addon');
        assert.equal(generatedPkg.name, 'my-multi-word-addon');
        assert.equal(generatedPkg.slug, 'my-multi-word-addon');

        // Confirm --do-not-symlink and --disable flags were forwarded
        assert.equal(
            fs.existsSync(path.join(localDir, 'addons', 'my-multi-word-addon')),
            false,
            'expected --do-not-symlink to skip creating symlink'
        );
        assert.deepEqual(fs.readJsonSync(path.join(localDir, 'enabled-addons.json')), {});
    } finally {
        await server.close();
        fs.removeSync(tempRoot);
    }
});

test('CLI exits non-zero with descriptive error when no Local installation is found', async () => {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'create-local-addon-cli-nolocal-'));
    try {
        const fakeHome = path.join(tempRoot, 'home');
        const workDir = path.join(tempRoot, 'work');
        fs.ensureDirSync(fakeHome);
        fs.ensureDirSync(workDir);
        seedInsightOptOut(fakeHome);

        const result = await runCli(['My Addon', 'my-addon', '--disable'], {
            cwd: workDir,
            env: createIsolatedEnv(fakeHome)
        });

        assert.notEqual(result.code, 0, 'expected non-zero exit when no Local installation exists');
        const combined = `${result.stdout}\n${result.stderr}`;
        assert.match(combined, /No installations of Local found/i);
    } finally {
        fs.removeSync(tempRoot);
    }
});
