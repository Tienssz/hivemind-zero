// Offline only: print an original source location from a privately archived Vite map.
import { readFile } from 'node:fs/promises';
import { SourceMap } from 'node:module';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

export async function resolveFrame(archive, frame) {
  const match = /^((?:index|react|icons|AskView|MemoryView|SystemView)-[A-Za-z0-9_-]{4,24}\.js):([1-9]\d{0,6}):([1-9]\d{0,6})$/.exec(frame ?? '');
  if (!archive || !match) throw new Error('Provide the private build archive and a Director JavaScript filename:line:column.');
  const [, file, line, column] = match;
  const payload = JSON.parse(await readFile(resolve(archive, file + '.map'), 'utf8'));
  const entry = new SourceMap(payload).findEntry(+line - 1, +column - 1);
  if (!entry?.originalSource || entry.originalLine === undefined) throw new Error('This position is not in the map.');
  return entry.originalSource + ':' + (entry.originalLine + 1) + ':' + (entry.originalColumn + 1);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try { console.log(await resolveFrame(process.argv[2], process.argv[3])); }
  catch (error) {
    console.error(error?.code === 'ENOENT' ? 'No matching map in that private build archive.' : error.message);
    process.exitCode = 1;
  }
}
