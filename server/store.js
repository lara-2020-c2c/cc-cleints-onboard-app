import { mkdirSync, readFileSync } from 'node:fs';
import { rename, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';

/** Small JSON file store. A damaged file stops the app rather than silently forgetting reserved names. */
export function createStore(file) {
  mkdirSync(dirname(file), { recursive: true });
  let items = [];
  try {
    items = JSON.parse(readFileSync(file, 'utf8'));
  } catch (error) {
    if (error.code !== 'ENOENT') throw new Error(`Could not read ${file}: ${error.message}`);
  }

  async function save(next) {
    await writeFile(`${file}.tmp`, JSON.stringify(next, null, 2));
    await rename(`${file}.tmp`, file);
    items = next;
  }

  return { list: () => items, save };
}
