import { test } from 'node:test';
import assert from 'node:assert/strict';
import chalk from 'chalk';

import {
    formatLink,
    formatPath,
    formatCommand,
    formatCommandBlock,
    formatSectionHeader,
    formatSectionSubheader,
    formatLeadIn
} from '../app/styles.js';

const stripAnsi = (str) => str.replace(/\x1b\[[0-9;]*m/g, '');

test('styles formatLink, formatPath, formatSectionHeader, formatSectionSubheader, and formatLeadIn apply chalk styling', () => {
    const prevLevel = chalk.level;
    chalk.level = 3;
    try {
        for (const [formatted, raw] of [
            [formatLink('https://localwp.com'), 'https://localwp.com'],
            [formatPath('/path/to/addon'), '/path/to/addon'],
            [formatSectionHeader('NEXT STEPS'), 'NEXT STEPS'],
            [formatSectionSubheader('Making changes:'), 'Making changes:'],
            [formatLeadIn('→ '), '→ ']
        ]) {
            assert.equal(stripAnsi(formatted), raw);
            assert.notEqual(formatted, raw, 'expected ANSI escape codes when chalk.level = 3');
        }
    } finally {
        chalk.level = prevLevel;
    }
});

test('formatCommand wraps commands in single-space padding', () => {
    const formatted = formatCommand('npm run build');
    assert.equal(stripAnsi(formatted), ' npm run build ');
});

test('formatCommandBlock indents and pads commands to uniform width with outdent', () => {
    const commands = ['cd my-addon', 'npm run build --watch'];
    const block = formatCommandBlock(commands, 2);
    const lines = stripAnsi(block).split('\n').filter((line) => line.length > 0);

    assert.equal(lines.length, 2);
    assert.ok(lines[0].startsWith('\t\t '), 'first line should start with 2 tabs and leading space');
    assert.ok(lines[1].startsWith('\t\t '), 'second line should start with 2 tabs and leading space');
    assert.equal(lines[0].length, lines[1].length, 'all command block lines should be padded to equal width');
    assert.ok(lines[0].includes('cd my-addon'));
    assert.ok(lines[1].includes('npm run build --watch'));
});
