/** The public interface of ERI Shell. */
export { openDb, type Db } from "./db.js";
export { setup } from "./schema.js";
export { connect, onBehalfOf, readOnce, type EngineClient, type EngineTool } from "./engine.js";
export { readCommands, runCommands, type Step } from "./commands.js";
export { FieldError, StaleRevision } from "./log.js";
