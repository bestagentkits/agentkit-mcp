import * as z from 'zod/v4';

const engine = z.enum(['postgres', 'supabase', 'mysql', 'mongodb', 'd1', 'sqlite']);
const identifier = z.string().regex(/^[a-zA-Z_][a-zA-Z0-9_]{0,62}$/);
const source = z.strictObject({
  engine,
  url: z.string().min(1).max(8192).describe('Private connection URL or registered snapshot file. Write only.'),
  token: z.string().min(1).max(4096).optional().describe('Private D1 API credential. Write only.'),
});
const fieldMap = z.record(identifier, z.enum(['string', 'boolean', 'number']));
const object = z.strictObject({ name: identifier, fields: fieldMap });
const selected = object.extend({ filters: fieldMap });
const operation = z.strictObject({
  name: identifier,
  object: identifier,
  version: z.number().int().positive(),
  fields: z.array(identifier).min(1).max(32),
  parameters: z.array(identifier).max(32),
  limit: z.number().int().min(1).max(200),
});
/** One connection may hold every table discovery can return. */
export const MAX_DATABASE_OBJECTS = 256;
/** A definition of that many tables, as a request body or a sealed binding. */
export const MAX_DATABASE_DEFINITION_BYTES = 1024 * 1024;
const definitions = {
  /** Empty only with `allTables`; the runner enforces it. */
  objects: z.array(selected).max(MAX_DATABASE_OBJECTS),
  allTables: z
    .literal(true)
    .optional()
    .describe('Read any table the login can read, including ones added later. No object list or saved lookup.'),
  operations: z.array(operation).max(64),
  tools: z.array(identifier).min(1).max(64),
  tenantField: identifier.optional(),
};
const revision = z.string().uuid();
export const InspectDatabase = z.strictObject({ source });
export const CreateDatabase = z.strictObject({
  ...definitions,
  name: z.string().regex(/^[a-z][a-z0-9_-]{0,31}$/),
  source,
  operations: definitions.operations.optional(),
  tenant: z.string().min(1).max(256).optional(),
  roleOnly: z.literal(true).optional().describe('Explicitly use the database role as the entire row boundary.'),
});
export const AddDatabaseOperation = z.strictObject({ revision, operation });
export const RotateDatabase = z.strictObject({ revision, source });
export const SetDatabaseAccess = z.strictObject({
  revision,
  access: z
    .enum(['read', 'write', 'full'])
    .describe(
      'read: fixed reads. write: also insert, update and delete rows of the selected tables. full: every table and row, with custom queries and statements.',
    ),
});
const statement = z.record(z.string(), z.unknown()).nullable();
export const DatabaseCallList = z.strictObject({
  items: z.array(
    z.strictObject({
      id: z.string(),
      at: z.string(),
      tool: z.string(),
      client: z.string(),
      outcome: z.string(),
      rows: z.number().int().nullable(),
      durationMs: z.number().int().nullable(),
      statement,
    }),
  ),
  nextOffset: z.number().int().nullable(),
});
export const DatabaseSavedList = z.strictObject({
  items: z.array(z.strictObject({ name: z.string(), tool: z.string(), updatedAt: z.string(), statement })),
});
export const DatabaseCapabilities = z.strictObject({ engines: z.array(engine) });
export const DatabaseSchema = z.strictObject({ objects: z.array(object).max(256) });
export const DatabaseDetails = z.union([
  z.strictObject({ managed: z.literal(false) }),
  z.strictObject({ managed: z.literal(true), engine, revision, ...definitions }),
]);

// This shape is private to the encrypted credential row. Never accept it on a credentials API.
export const ManagedDatabase = CreateDatabase.omit({ name: true }).extend({
  operations: definitions.operations,
  revision,
  revisionKey: z.string().min(32).max(256),
});
export type ManagedDatabase = z.infer<typeof ManagedDatabase>;
