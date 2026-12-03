import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const root = process.cwd();
const api = fs.readFileSync(path.join(root, 'api', '_bfa-handler-entry.ts'), 'utf8').replace(/\r\n/g, '\n');
const server = fs.readFileSync(path.join(root, 'server.ts'), 'utf8').replace(/\r\n/g, '\n');

function check(name: string, condition: boolean) {
  assert.equal(condition, true, name);
  console.log(`PASS: ${name}`);
}

// Vercel API must never select or initialize Legacy as an implicit target.
check(
  'Vercel API defaults to UNVERIFIED rather than Legacy',
  api.includes("const targetProject = allowProductionTarget ? rawConfiguredProject : 'UNVERIFIED';")
);
check(
  'Vercel API has explicit fail-closed configuration error',
  api.includes('Backend Vercel dinonaktifkan secara fail-closed') &&
    api.includes('Tidak ada fallback atau inisialisasi Firebase Legacy')
);
check(
  'Vercel API no longer initializes Firebase Admin on implicit Legacy path',
  !api.includes('initFirebaseAdmin({\n      projectId: targetProject,')
);

// Local server may use the emulator explicitly; all cloud targets require explicit Production WIF.
check(
  'Server defaults to UNVERIFIED rather than Legacy',
  server.includes("      : 'UNVERIFIED';")
);
check(
  'Server initializes emulator only after explicit emulator selection',
  server.includes('} else if (isExplicitEmulator) {\n      initFirebaseAdmin({ projectId: EMULATOR_PROJECT_ID });')
);
check(
  'Server blocks implicit Legacy fallback with explicit diagnostic',
  server.includes('Server backend dinonaktifkan secara fail-closed') &&
    server.includes('Tidak ada fallback ke Firebase Legacy')
);
check(
  'Production target remains gated by explicit WIF opt-in',
  server.includes("process.env.BFA_ALLOW_PRODUCTION_TARGET === 'true'") &&
    server.includes('assertValidDestinationWifTarget({')
);

console.log('Runtime target lock regression tests passed.');
