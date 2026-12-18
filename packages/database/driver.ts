type DriverClient = {
  unsafe: (...args: unknown[]) => unknown;
  typed?: (value: unknown, type: number) => unknown;
};

/**
 * On Workers every request opens a fresh connection, so postgres.js cannot rely on
 * prepared statements or wait for ParameterDescription before binding values.
 * Binding parameters as PostgreSQL's unknown type (OID 705) lets the server infer
 * each type from the statement and completes Parse/Bind/Execute in one round trip.
 */
export function prepareWorkerDriver(client: unknown) {
  const driver = client as DriverClient;
  if (!driver || typeof driver.unsafe !== 'function' || typeof driver.typed !== 'function') return;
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
