import { managedDatabaseRuntime } from '../../node/src/databases/managed.js';

// Workers' outbound sockets reject private networks at connect time. Local
// snapshots remain available through an isolated Node runner.
export const databaseRuntime = managedDatabaseRuntime(() => ({}));
