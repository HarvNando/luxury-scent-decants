// Loads KEY=value lines from .migration.env (never committed) into an object.
import { readFileSync, existsSync } from 'node:fs';

export function loadEnv(file = '.migration.env') {
  const env = { ...process.env };
  if (existsSync(file)) {
    for (const line of readFileSync(file, 'utf8').split(/\r?\n/)) {
      const m = /^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/.exec(line);
      if (m) env[m[1]] = m[2].replace(/^["']|["']$/g, '');
    }
  }
  return env;
}

// Prints a connection string with the password hidden.
export function redact(url) {
  return String(url).replace(/(:\/\/[^:]+:)[^@]+@/, '$1****@');
}
