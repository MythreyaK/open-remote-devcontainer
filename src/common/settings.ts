import * as vscode from "vscode";

// only called inside getConfig (not at load time), so the existing import
// cycle is probably ok here
// TODO: fix import sphagetti
import { isRemoteDevcontainerSession } from "../extension/workspace";

export interface Settings {
    dockerPath: string,
    extraArgs: string[],
    defaultExtensions: string[],
}

function getDefaults(): Settings {
    return {
        dockerPath: "docker",
        extraArgs: [],
        defaultExtensions: [],
    };
}

export function withDefaults(queried: Partial<Settings>): Settings {
    const defaults = getDefaults();
    return {
        dockerPath: queried.dockerPath ?? defaults.dockerPath,
        extraArgs: queried.extraArgs ?? defaults.extraArgs,
        defaultExtensions: queried.defaultExtensions ?? defaults.defaultExtensions,
    };
}

/**
 * Get a `dev.containers.<key>` user setting.
 *
 * In a devcontainer window, VS Code's "remote" settings are the container's
 * (`~/.vscodium-devcontainer/data/Machine/settings.json`). Before the window connects they come
 * from a local cache (`CachedConfigurations/user/devcontainer-remote+<hex path>/`). Setting a wrong
 * engine value there (in the _devcontainer's_ "machine-wide" config) would break connecting because
 * vscode `get` API merges all these values (to allow for fallbacks). The cache only updates after a
 * successful connect, so it would stay broken.
 *
 * So in a devcontainer window, the container's settings are skipped. The user's own settings
 * (`inspect().globalLocalValue` from VS Code 1.97+, not in the typings) and the project's workspace
 * settings count, as before.
 *
 * In a plain SSH window, the merged value is fine ("remote" is the SSH host). It is only used for
 * the checks before reopening in the container (staleness, engine version). The devcontainer
 * window chained over SSH reads the SSH host's settings file directly (`getRemoteserverConfiguration`),
 * not through this.
 */
// eslint-disable-next-line @typescript-eslint/no-unnecessary-type-parameters
export function getConfig<T>(key: string): T | undefined {
    const config = vscode.workspace.getConfiguration("dev.containers");
    if (!isRemoteDevcontainerSession()) {
        return config.get<T>(key);
    }

    const inspected = config.inspect<T>(key) as {
        globalValue?: T,
        globalLocalValue?: T,
        workspaceValue?: T,
        workspaceFolderValue?: T,
    } | undefined;
    if (inspected === undefined) {
        return undefined;
    }

    // Stopgap for now: the project's workspace settings still count, like in v0.7.5 and same priority
    // as VS Code (folder > workspace > user). Before connecting they come from VS Code's cache too, so
    // a changed `.vscode/settings.json` takes effect one connect later.
    // TODO: read them from the host side ourselves to prevent all this drama, we do it for SSH by
    // necessity anyway
    const workspace = inspected.workspaceFolderValue ?? inspected.workspaceValue;

    // the key is always there (value may be undefined) on VS Code with the local/remote split
    if (!("globalLocalValue" in inspected)) {
        // no split available: the merged user value may include the container's, but it's all there is
        return workspace ?? inspected.globalValue;
    }
    // never `globalRemoteValue` in a devcontainer window, that's the container's settings
    return workspace ?? inspected.globalLocalValue;
}

export function getLocalSettings(): Partial<Settings> {
    return {
        dockerPath: getConfig<string>("dockerPath"),
        extraArgs: getConfig<string[]>("extraArgs"),
        defaultExtensions: getConfig<string[]>("defaultExtensions"),
    };
}
