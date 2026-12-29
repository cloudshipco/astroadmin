/**
 * Writing a photo or video into the site so that a server that stops half
 * way leaves nothing for a build, a deploy or a commit to pick up.
 *
 * The bytes go into PARTIAL_DIR, in the site's root (outside public/ and
 * outside any git path, and ignoring itself), and are renamed into place.
 * Where the destination is on another filesystem (a mounted public/images)
 * a rename cannot reach it: the last copy is then made beside it, under a name
 * nobody else has, which is first recorded in PARTIAL_DIR.
 *
 * What is cleaned up afterwards is only what is in PARTIAL_DIR under such a
 * name, or recorded there: never a file beside a photo for what it is called.
 */

import crypto from 'crypto';
import fs from 'fs/promises';
import path from 'path';

export const PARTIAL_DIR = '.astroadmin/partial';

/** A copy being written, or (with `.beside`) the record of one beside its destination. */
const PARTIAL_NAME = /^([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})(\.beside)?$/;
const besidePath = (directory, id) => path.join(directory, `.${id}.partial`);

/**
 * Put a file in place whole, replacing any there. Call inside a checkout hold.
 * @param {string} projectRoot
 * @param {string} filePath - absolute, inside the project
 * @param {(partialPath: string) => Promise<void>} write - makes the file, which does not exist yet
 */
export async function installFile(projectRoot, filePath, write) {
  const directory = path.join(projectRoot, PARTIAL_DIR);
  await fs.mkdir(directory, { recursive: true });
  await fs.writeFile(path.join(directory, '.gitignore'), '*\n');
  const id = crypto.randomUUID();
  const partial = path.join(directory, id);
  try {
    await write(partial);
    await fs.rename(partial, filePath).catch(async (error) => {
      if (error.code !== 'EXDEV') throw error;
      const destination = path.dirname(filePath);
      const beside = besidePath(destination, id);
      await fs.writeFile(`${partial}.beside`, path.relative(projectRoot, destination));
      try {
        await fs.copyFile(partial, beside);
        await fs.rename(beside, filePath);
      } finally {
        await fs.rm(beside, { force: true });
        await fs.rm(`${partial}.beside`, { force: true });
      }
    });
  } finally {
    await fs.rm(partial, { force: true });
  }
}

/**
 * Delete what a server that stopped while in installFile left. Call inside
 * the exclusive checkout hold, when nothing is being written.
 * @param {string} projectRoot
 */
export async function removePartialFiles(projectRoot) {
  const directory = path.join(projectRoot, PARTIAL_DIR);
  const stats = await fs.lstat(directory).catch(() => null);
  if (!stats?.isDirectory()) return;
  for (const name of await fs.readdir(directory)) {
    const match = PARTIAL_NAME.exec(name);
    if (!match) continue;
    const [, id, isRecord] = match;
    if (isRecord) {
      const destination = await fs.readFile(path.join(directory, name), 'utf-8');
      await fs.rm(besidePath(path.resolve(projectRoot, destination), id), { force: true });
    }
    await fs.rm(path.join(directory, name), { force: true });
    console.log(`Removed a half-written file left by a server that stopped: ${id}`);
  }
}
