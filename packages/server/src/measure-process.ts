import { setPriority } from "node:os";
import { measure } from "./measure.js";

// Started by `Storage`. It takes what the server and its agents leave of the processor.
setPriority(10);
process.stdout.write(JSON.stringify(measure(process.argv[2]!)));
