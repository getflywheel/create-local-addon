import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs-extra';
import os from 'node:os';
import path from 'node:path';

import {
    apps,
    platforms,
    getLocalDirectory,
    confirmLocalInstallations,
    confirmExistingLocalAddons,
    confirmExistingLocalAddonNames,
    confirmExistingLocalAddonDirectories,
    getDirectoryContents,
    enableAddon,
    removeDirectory
} from '../app/utils.js';

let tempHome;
let originalHome;
let originalUserProfile;

beforeEach(() => {
    originalHome = process.env.HOME;
    originalUserProfile = process.env.USERPROFILE;
    tempHome = fs.mkdtempSync(path.join(os.tmpdir(), 'create-local-addon-utils-'));
    process.env.HOME = tempHome;
    process.env.USERPROFILE = tempHome;
});

afterEach(() => {
    if (originalHome === undefined) {
        delete process.env.HOME;
    } else {
        process.env.HOME = originalHome;
    }
    if (originalUserProfile === undefined) {
        delete process.env.USERPROFILE;
    } else {
        process.env.USERPROFILE = originalUserProfile;
    }
    fs.removeSync(tempHome);
});

test('getLocalDirectory returns the platform-specific Local application path', () => {
    const localDir = getLocalDirectory(apps.local);
    const betaDir = getLocalDirectory(apps.localBeta);
    const platform = os.platform();

    if (platform === platforms.macOS) {
        assert.equal(localDir, path.join(tempHome, 'Library', 'Application Support', 'Local'));
        assert.equal(betaDir, path.join(tempHome, 'Library', 'Application Support', 'Local Beta'));
    } else if (platform === platforms.linux) {
        assert.equal(localDir, path.join(tempHome, '.config', 'Local'));
        assert.equal(betaDir, path.join(tempHome, '.config', 'Local Beta'));
    } else if (platform === platforms.windows) {
        assert.equal(localDir, path.join(tempHome, 'AppData', 'Roaming', 'Local'));
        assert.equal(betaDir, path.join(tempHome, 'AppData', 'Roaming', 'Local Beta'));
    }
});

test('confirmLocalInstallations detects none, Local only, Local Beta only, and both', () => {
    assert.deepEqual(confirmLocalInstallations(), new Set());

    const localDir = getLocalDirectory(apps.local);
    const betaDir = getLocalDirectory(apps.localBeta);

    fs.ensureDirSync(localDir);
    assert.deepEqual(confirmLocalInstallations(), new Set([apps.local]));

    fs.ensureDirSync(betaDir);
    assert.deepEqual(confirmLocalInstallations(), new Set([apps.local, apps.localBeta]));

    fs.removeSync(localDir);
    assert.deepEqual(confirmLocalInstallations(), new Set([apps.localBeta]));
});

test('confirmExistingLocalAddons, confirmExistingLocalAddonNames, and confirmExistingLocalAddonDirectories inspect Local add-ons', () => {
    const addonsDir = path.join(getLocalDirectory(apps.local), 'addons');
    fs.ensureDirSync(addonsDir);

    fs.ensureDirSync(path.join(addonsDir, 'addon-one'));
    fs.writeJsonSync(path.join(addonsDir, 'addon-one', 'package.json'), {
        name: 'addon-one',
        productName: 'Addon One'
    });

    fs.ensureDirSync(path.join(addonsDir, 'addon-two'));
    fs.writeJsonSync(path.join(addonsDir, 'addon-two', 'package.json'), {
        name: 'addon-two',
        productName: 'Addon Two'
    });

    // Entries that should be ignored by addon metadata inspection
    fs.ensureDirSync(path.join(addonsDir, '.hidden-addon'));
    fs.writeJsonSync(path.join(addonsDir, '.hidden-addon', 'package.json'), {
        name: 'hidden',
        productName: 'Hidden Addon'
    });
    fs.ensureDirSync(path.join(addonsDir, 'no-package-json'));
    fs.writeFileSync(path.join(addonsDir, 'notes.txt'), 'not a directory');

    assert.deepEqual(
        confirmExistingLocalAddons(apps.local),
        new Map([
            ['Addon One', 'addon-one'],
            ['Addon Two', 'addon-two']
        ])
    );

    assert.deepEqual(
        confirmExistingLocalAddonNames(apps.local),
        new Set(['Addon One', 'Addon Two'])
    );

    assert.deepEqual(
        confirmExistingLocalAddonDirectories(apps.local),
        new Set(['addon-one', 'addon-two', '.hidden-addon', 'no-package-json', 'notes.txt'])
    );
});

test('getDirectoryContents returns a Set of all entries in a directory', () => {
    const sampleDir = path.join(tempHome, 'sample');
    fs.ensureDirSync(path.join(sampleDir, 'nested'));
    fs.writeFileSync(path.join(sampleDir, 'file-a.txt'), 'a');
    fs.writeFileSync(path.join(sampleDir, '.dotfile'), 'dot');

    assert.deepEqual(
        getDirectoryContents(sampleDir),
        new Set(['nested', 'file-a.txt', '.dotfile'])
    );
});

test('enableAddon adds the add-on entry to enabled-addons.json while preserving existing entries', () => {
    const localDir = getLocalDirectory(apps.local);
    const enabledPath = path.join(localDir, 'enabled-addons.json');
    fs.ensureDirSync(localDir);
    fs.writeJsonSync(enabledPath, { 'existing-addon': true });

    enableAddon(apps.local, 'my-new-addon');

    assert.deepEqual(fs.readJsonSync(enabledPath), {
        'existing-addon': true,
        'my-new-addon': true
    });
});

test('removeDirectory handles non-existent paths, single files, and nested directories', () => {
    const missingPath = path.join(tempHome, 'does-not-exist');
    assert.doesNotThrow(() => removeDirectory(missingPath));

    const singleFile = path.join(tempHome, 'single.txt');
    fs.writeFileSync(singleFile, 'hello');
    removeDirectory(singleFile);
    assert.equal(fs.existsSync(singleFile), false);

    const nestedRoot = path.join(tempHome, 'tree');
    fs.ensureDirSync(path.join(nestedRoot, 'a', 'b'));
    fs.writeFileSync(path.join(nestedRoot, 'root.txt'), 'r');
    fs.writeFileSync(path.join(nestedRoot, 'a', 'mid.txt'), 'm');
    fs.writeFileSync(path.join(nestedRoot, 'a', 'b', 'leaf.txt'), 'l');

    removeDirectory(nestedRoot);
    assert.equal(fs.existsSync(nestedRoot), false);
});
