import { existsSync } from "node:fs";
import { DAEMON_BIN } from "./daemon";

/** `make test-phone` builds both first. */
export default function setup(): void {
  if (!existsSync(DAEMON_BIN)) {
    throw new Error(`No daemon at ${DAEMON_BIN}. Run: make test-phone`);
  }
}
