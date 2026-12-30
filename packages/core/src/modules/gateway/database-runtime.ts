/** A logical target used only for in-process dispatch. Never resolve it on the network. */
export const DIRECT_DATABASE_URL = 'https://managed-database.invalid/mcp';

export interface DatabaseSource {
  engine: 'postgres' | 'supabase' | 'mysql' | 'mongodb' | 'd1' | 'sqlite';
  url: string;
  token?: string;
}

export interface DatabaseObject {
  name: string;
  fields: Record<string, 'string' | 'number' | 'boolean'>;
}

/** Optional host capability. Core has no driver dependencies or access to the host filesystem. */
export interface DatabaseRuntime {
  engines: readonly DatabaseSource['engine'][];
  inspect(source: DatabaseSource, signal: AbortSignal, owner: string): Promise<DatabaseObject[]>;
  create(config: unknown, owner: string): (request: Request) => Promise<Response>;
}
