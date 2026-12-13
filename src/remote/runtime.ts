import * as path from "node:path";

import * as consts from "../common/constants";

/**
 * Per-container runtime files inside the container
 *
 * connection token, logs, daemon.lock, `.env.sh` file, ssh-agent sockets
 *
 * The daemon (`open-remote-devcontainerd.ts`'s `getPaths`) and `installScript.sh`
 * run standalone in the container and can't import this, so they get the dir via
 * config and str replacement. Keep em in sync
 */
export const LINUX_CONTAINER_RUNTIME_DIR = `/tmp/${consts.EXTENSION_ID}-ipc`;

export function getConnectionTokenPath(commit: string): string {
    return path.posix.join(LINUX_CONTAINER_RUNTIME_DIR, `${commit}.token`);
}

export function getEnvFilePath(): string {
    return path.posix.join(LINUX_CONTAINER_RUNTIME_DIR, ".env.sh");
}
