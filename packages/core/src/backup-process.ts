import { copyDbFile } from "./backup.js";

// Started by `copyDbAside`.
try {
  copyDbFile(process.argv[2]!, process.argv[3]!);
} catch (err) {
  process.stderr.write((err as Error).message);
  process.exitCode = 1;
}
