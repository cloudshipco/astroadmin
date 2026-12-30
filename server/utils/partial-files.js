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
 * Where PARTIAL_DIR cannot be used (a site root the admin may not write to, or
 * a link in its place), the file is written beside its destination under such a
 * name, unrecorded.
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
 * PARTIAL_DIR, made if need be; null when it cannot be, or leads elsewhere.
 * @returns {Promise<string|null>}
 */
async function usablePartialDir(projectRoot) {
  const directory = path.join(projectRoot, PARTIAL_DIR);
  try {
    if (await isLinked(projectRoot)) return null;
    await fs.mkdir(directory, { recursive: true });
    await fs.writeFile(path.join(directory, '.gitignore'), '*\n');
    return directory;
  } catch (error) {
    console.warn(`Cannot use ${PARTIAL_DIR}, so writing beside the destination:`, error.message);
    return null;
  }
}

/** Whether PARTIAL_DIR, or the folder it is in, is a link. */
async function isLinked(projectRoot) {
  for (const folder of [path.dirname(PARTIAL_DIR), PARTIAL_DIR]) {
    const stats = await fs.lstat(path.join(projectRoot, folder)).catch(() => null);
    if (stats?.isSymbolicLink()) return true;
  }
  return false;
}

/**
 * Put a file in place whole, replacing any there. Call inside a checkout hold.
 * @param {string} projectRoot
 * @param {string} filePath - absolute, inside the project
 * @param {(partialPath: string) => Promise<void>} write - makes the file, which does not exist yet
 */
export async function installFile(projectRoot, filePath, write) {
  const directory = await usablePartialDir(projectRoot);
  const id = crypto.randomUUID();
  const partial = directory ? path.join(directory, id) : besidePath(path.dirname(filePath), id);
  try {
    await write(partial);
    await fs.rename(partial, filePath).catch(async (error) => {
      if (error.code !== 'EXDEV' || !directory) throw error;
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
  if (!stats?.isDirectory() || await isLinked(projectRoot)) return;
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
