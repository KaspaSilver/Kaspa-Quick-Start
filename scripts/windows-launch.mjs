#!/usr/bin/env node
// Checks the PowerShell the desktop app builds to run install.ps1 and uninstall.ps1 elevated
// on Windows (windowsCommand in desktop-installer/installer.js), with made-up but realistic
// inputs:
//   - what goes through Start-Process -Verb RunAs stays well under the 2,048 characters
//     ShellExecuteEx may cut it at;
//   - the encoded command decodes back to the script;
//   - the scripts take the parameters it passes and write the result file it waits for.
// Given a folder, it also writes each command there as a .ps1, for CI to parse with the
// Windows PowerShell 5.1 parser:  node scripts/windows-launch.mjs <folder>
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import installer from '../desktop-installer/installer.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const { windowsCommand } = installer;
const outFolder = process.argv[2] || null;
const LIMIT = 2000;

const outDir = 'C:\\ProgramData\\kqs-out-0123456789abcdef';
const sid = 'S-1-5-21-1234567890-1234567890-1234567890-1001';
// A long but ordinary profile folder, with a space and a quote in it.
const dir = "C:\\Users\\Firstname O'Longsurname-Example\\.kaspa-node";
const cases = [
    ['install', 'install.ps1', ['-Yes', '-GuiPort', '8420', '-Dir', dir]],
    ['uninstall', 'uninstall.ps1', ['-Yes', '-DeleteData', '-Dir', dir]],
];

let bad = 0;
const fail = (msg) => { console.error(msg); bad += 1; };

for (const [base, file, args] of cases) {
    const { inner, params, outer } = windowsCommand(file, args, outDir, sid);
    console.log(`${base}: script ${inner.length} characters, elevated arguments ${params.length} (limit ${LIMIT})`);
    if (params.length >= LIMIT) fail(`${base}: the elevated arguments are ${params.length} characters, not under ${LIMIT}`);
    const b64 = params.split(' ').pop();
    if (Buffer.from(b64, 'base64').toString('utf16le') !== inner) fail(`${base}: the encoded command does not decode to the script`);
    if (!inner.includes(`kaspa-quick-start-${base}.log`)) fail(`${base}: the log is not where the app tails it`);

    const script = fs.readFileSync(path.join(root, file), 'utf8');
    for (const p of ['OutDir', 'OutUser', 'ExitCode']) {
        if (!new RegExp(`\\[(string|int)\\]\\s+\\$${p}\\b`).test(script)) fail(`${file}: no -${p} parameter`);
    }
    if (!script.includes(`'kaspa-quick-start-${base}.done'`)) fail(`${file}: does not write kaspa-quick-start-${base}.done`);

    if (outFolder) {
        fs.mkdirSync(outFolder, { recursive: true });
        fs.writeFileSync(path.join(outFolder, `${base}-elevated.ps1`), `${inner}\n`);
        fs.writeFileSync(path.join(outFolder, `${base}-launcher.ps1`), `${outer}\n`);
    }
}

// The longest profile folder that still fits, for the record.
let longest = 0;
for (let n = 10; n < 400; n += 1) {
    try { windowsCommand('uninstall.ps1', ['-Yes', '-DeleteData', '-Dir', `C:\\Users\\${'x'.repeat(n)}\\.kaspa-node`], outDir, sid); longest = n; } catch { break; }
}
console.log(`a user folder name of up to ${longest} characters fits`);
if (longest < 60) fail('the elevated command leaves too little room for the user folder');

if (bad) process.exit(1);
console.log('The Windows elevated command checks out.');
