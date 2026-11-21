// Loads node:sqlite *after* the experimental-warning filter is installed. A plain `import` would be hoisted
// above the filter once the server is bundled into one file, and the warning would leak into the logs.
import './silence.ts';
import type * as Types from 'node:sqlite';

const mod: typeof Types = await import('node:sqlite');

export const DatabaseSync = mod.DatabaseSync;
export type DatabaseSync = Types.DatabaseSync;
export type StatementSync = Types.StatementSync;
