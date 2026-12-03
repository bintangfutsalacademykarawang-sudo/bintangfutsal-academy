/**
 * BFA HUB — VERCEL ESM MODULE RESOLUTION REGRESSION TEST
 * Validates that api/_bfa-handler.js builds successfully and can be loaded
 * in Node.js ESM mode without any ERR_MODULE_NOT_FOUND or unresolved imports.
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

async function runVercelEsmResolutionTest() {
  console.log('=== BFA HUB VERCEL ESM RESOLUTION REGRESSION TEST ===');

  // 1. Verify bundle exists
  const bundlePath = path.resolve(process.cwd(), 'api/_bfa-handler.js');
  assert.equal(fs.existsSync(bundlePath), true, 'api/_bfa-handler.js must exist after build');

  const wrapperPath = path.resolve(process.cwd(), 'api/[[...path]].js');
  assert.equal(fs.existsSync(wrapperPath), true, 'api/[[...path]].js must exist');

  // 2. Load bundle via Node.js dynamic import (ESM mode)
  const bundleUrl = pathToFileURL(bundlePath).href;
  console.log(`Loading bundle via dynamic import: ${bundleUrl}`);

  const mod = await import(bundleUrl);
  const handler = mod.default;

  assert.equal(typeof handler, 'function', 'Vercel handler default export must be a function (Express app)');
  console.log('✅ [PASS] Vercel handler loaded successfully in ESM mode and default export is a function.');

  // 3. Load public wrapper via dynamic import
  const wrapperUrl = pathToFileURL(wrapperPath).href;
  const wrapperMod = await import(wrapperUrl);
  const wrapperHandler = wrapperMod.default;

  assert.equal(typeof wrapperHandler, 'function', 'Public wrapper default export must be a function');
  console.log('✅ [PASS] Public wrapper loaded successfully in ESM mode.');

  console.log('🎉 VERCEL ESM RESOLUTION REGRESSION TEST PASSED SUCCESSFULLY.');
}

runVercelEsmResolutionTest().catch((err) => {
  console.error('❌ VERCEL ESM RESOLUTION REGRESSION TEST FAILED:', err);
  process.exit(1);
});
