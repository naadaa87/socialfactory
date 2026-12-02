const table = `CREATE TABLE IF NOT EXISTS spacecloud_admin_names (
  space TEXT NOT NULL, reservation_id TEXT NOT NULL, name TEXT NOT NULL, checked_at INTEGER NOT NULL,
  PRIMARY KEY (space,reservation_id))`;

const prepared = new WeakMap();
export async function ensureSpacecloudAdminNames(env) {
  if (!prepared.has(env.DB)) {
    const task = env.DB.prepare(table).run();
    prepared.set(env.DB, task);
    task.catch(() => prepared.delete(env.DB));
  }
  await prepared.get(env.DB);
}
