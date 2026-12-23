import { setPriority } from "node:os";
import { packDbFile } from "./backup.js";

// Started by `packDbAside` and `packDbNow`. It takes what the server and its agents leave of the processor.
setPriority(10);
packDbFile(process.argv[2]!, process.argv[3]!).catch((err: Error) => {
  process.stderr.write(err.message);
  process.exitCode = 1;
});
