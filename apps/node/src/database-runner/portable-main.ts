import { writePortable } from './portable.js';

try {
  writePortable(process.argv.slice(2));
} catch {
  // JSON parse and filesystem errors can include secrets or paths.
  console.error('Database operation failed. Check input files and choose a new output path.');
  console.error('Usage: database-portable.js export runner.json definitions.json');
  console.error('       database-portable.js bind definitions.json bindings.json candidate.json');
  process.exitCode = 1;
}
