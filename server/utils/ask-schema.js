/**
 * Ask a site's zod schema about a value. The one way the server runs a site's
 * schemas: its refinements are the site's code, so one may be async, may
 * reject, and may never answer. A save must not wait for ever on one, and the
 * file's write queue with it.
 */

const ANSWER_TIME_MS = 3000;

/**
 * safeParseAsync, given up on after ANSWER_TIME_MS. (Never safeParse: with an
 * async refinement that rejects it throws at once and leaves the rejection
 * unhandled, which ends the process.)
 * @param {Object} zodSchema - zod 3 or 4
 * @param {*} value
 * @param {Object} [options] - safeParseAsync's own
 * @returns {Promise<Object>} zod's result; rejects when a refinement does, or
 *   when time runs out
 */
export async function askSchema(zodSchema, value, options = undefined) {
  let timer;
  const outOfTime = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`The site's schema did not answer in ${ANSWER_TIME_MS / 1000} s`)), ANSWER_TIME_MS);
  });
  try {
    return await Promise.race([zodSchema.safeParseAsync(value, options), outOfTime]);
  } finally {
    clearTimeout(timer);
  }
}
