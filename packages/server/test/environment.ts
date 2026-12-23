const saved = { ...process.env };

/** Undoes what a test has changed in the environment. It is changed in place: programs started afterwards do not see an object that takes the place of `process.env`. */
export function restoreEnvironment(): void {
  for (const name of Object.keys(process.env)) if (!(name in saved)) delete process.env[name];
  Object.assign(process.env, saved);
}
