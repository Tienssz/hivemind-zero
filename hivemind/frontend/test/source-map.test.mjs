import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { resolveFrame } from '../scripts/resolve-frame.mjs';

test('private source maps resolve allowlisted lazy route frames offline', async () => {
  const archive = await mkdtemp(join(tmpdir(), 'director-map-test-'));
  try {
    await writeFile(join(archive, 'AskView-ABcd1.js.map'), JSON.stringify({
      version:3, sources:['../../../src/AskView.tsx'], names:[], mappings:'AAAA', sourcesContent:['private test content'],
    }));
    assert.equal(await resolveFrame(archive, 'AskView-ABcd1.js:1:1'), '../../../src/AskView.tsx:1:1');
    await assert.rejects(resolveFrame(archive, '../index-ABcd1.js:1:1'), /Director JavaScript/);
    await assert.rejects(resolveFrame(archive, 'AskView-ABcd1.js:1:0'), /Director JavaScript/);
  } finally { await rm(archive, {recursive:true, force:true}); }
});
