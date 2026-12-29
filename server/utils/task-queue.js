/**
 * Tasks that name the same key run one after another, in the order they came;
 * tasks with different keys run at once. In-process only: one admin server
 * per checkout.
 */

/** @returns {(key: string, task: () => *) => Promise<*>} settles as the task does */
export function createTaskQueue() {
  const lastByKey = new Map();
  return (key, task) => {
    const previous = lastByKey.get(key) || Promise.resolve();
    const run = previous.catch(() => {}).then(task);
    lastByKey.set(key, run);
    const cleanup = () => {
      if (lastByKey.get(key) === run) lastByKey.delete(key);
    };
    run.then(cleanup, cleanup);
    return run;
  };
}
