import { setPriority } from "node:os";
import { json } from "node:stream/consumers";
import { measure, type There } from "./measure.js";

// Started by `Storage`. It takes what the server and its agents leave of the processor.
setPriority(10);
// What is on the other machines comes in while it looks at its own.
process.stdout.write(JSON.stringify(await measure(process.argv[2]!, json(process.stdin) as Promise<There[]>)));
