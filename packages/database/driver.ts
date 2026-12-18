type DriverClient = {
  unsafe?: (...args: unknown[]) => unknown;
  typed?: (value: unknown, type: number) => unknown;
  begin?: (...args: unknown[]) => unknown;
  savepoint?: (...args: unknown[]) => unknown;
};

const prepared = new WeakSet<object>();

function wrapCallbackArgs(args: unknown[]) {
  const index = args.findIndex(arg => typeof arg === 'function');
  if (index < 0) return args;
  const next = [...args];
  const run = next[index] as (client: unknown) => unknown;
  next[index] = (scoped: unknown) => {
    prepareWorkerDriver(scoped);
    return run(scoped);
  };
  return next;
}

/**
 * On Workers every request opens a fresh connection, so postgres.js cannot rely on
 * prepared statements or wait for ParameterDescription before binding values.
 * Binding parameters as PostgreSQL's unknown type (OID 705) lets the server infer
 * each type from the statement and completes Parse/Bind/Execute in one round trip.
 * Transactions and savepoints use driver-scoped clients, so wrap those too.
 */
export function prepareWorkerDriver(client: unknown) {
  const driver = client as DriverClient;
  if (!driver || (typeof driver !== 'object' && typeof driver !== 'function')) return;
  const key = driver as object;
  if (prepared.has(key)) return;
  prepared.add(key);
  if (typeof driver.unsafe === 'function' && typeof driver.typed === 'function') {
    const originalUnsafe = driver.unsafe.bind(driver);
    const typed = driver.typed;
    driver.unsafe = (...args: unknown[]) => {
      if (args.length >= 2 && Array.isArray(args[1])) {
        const params = args[1].map(value => {
          if (value && typeof value === 'object' && 'type' in value && 'value' in value) return value;
          return typed(value, 705);
        });
        args = [args[0], params, ...args.slice(2)];
      }
      return originalUnsafe(...args);
    };
  }
  if (typeof driver.begin === 'function') {
    const originalBegin = driver.begin.bind(driver);
    driver.begin = (...args: unknown[]) => originalBegin(...wrapCallbackArgs(args));
  }
  if (typeof driver.savepoint === 'function') {
    const originalSavepoint = driver.savepoint.bind(driver);
    driver.savepoint = (...args: unknown[]) => originalSavepoint(...wrapCallbackArgs(args));
  }
}
