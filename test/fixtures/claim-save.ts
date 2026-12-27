import { FileStore } from "../../src/storage.js";

const directory = process.argv[2];
if (!directory) throw new Error("Expected an isolated test directory");
await new FileStore(directory, "owner").acquire();
// Intentionally bypass clean shutdown to verify OS cleanup.
process.exit(0);
