import * as vscode from "vscode";

import * as cmd from "../common/cmd";
import * as workspace from "./workspace";
import { ContainerConfig, LifecycleCmd } from "../engine/container";
import { parseDevcontainer } from "../parser/parser";
import { encodeRemoteAuthority } from "../remote/resolver";
import { BuildOpts, queryContainerLabels } from "../engine/lifecycle";
import { BuildOptIntent } from "../common/globalState";
import { getLogfilePath, getLogSink } from "./log";
import { CONTAINER_CONFIG_VERSION, EXTENSION_ID } from "../common/constants";
import { InternalError } from "./error";
import { fmtErr } from "../common/utils";
import { getExecCtx } from "../common/ctx/ctx";

enum RebuildPrompt {
    RebuildNoCache = "Yes (Rebuild without cache)",
    Rebuild = "Yes",
    No = "No (Reuse existing)",
}

export enum Staleness {
    Unknown = "Unknown", // idk, doesn't exist or bad state
    Fresh = "Fresh", // same as expected
    OlderConfigVer = "OlderConfigVer", // config ID is same, but older CONTAINER_CONFIG_VERSION
    Stale = "Stale", // config ID is not same
};

export function getCmd(suffix: string) {
    return `${EXTENSION_ID}.${suffix}`;
}

export async function setupConfigWatcher(ctx: vscode.ExtensionContext): Promise<vscode.Disposable> {
    try {
        return await workspace.createDevcontainerConfigWatcher(ctx);
    }
    catch (e: unknown) {
        getLogSink().error(`createDevcontainerConfigWatcher failed: ${fmtErr(e)}`);
        return new vscode.Disposable(() => { });
    }
}

export async function getContainerEngineVersion() {
    const engine = (await getExecCtx().getSettings()).dockerPath;
    const { stdout } = await cmd.run([engine, "--version"], {});
    vscode.window.showInformationMessage(`${engine} version: ${stdout}`);
}

export async function openRemote(ctx: vscode.ExtensionContext, opts: BuildOpts = BuildOpts.Default) {
    const localWsf = workspace.getLocalWorkspaceFolder();
    const devcontainerJson = await workspace.findDevcontainerJson(localWsf);
    const parsedConfig = await parseDevcontainer(devcontainerJson);
    const cc = ContainerConfig.create(localWsf.fsPath, devcontainerJson.fsPath, parsedConfig);
    // TODO: prompt for version check force-rebuild
    const stale = await isConfigStale(cc);

    if (opts === BuildOpts.Default && (stale === Staleness.Stale || stale === Staleness.OlderConfigVer)) {
        const userOpt = await promptBuildOpt();
        if (userOpt === undefined) {
            vscode.window.showInformationMessage("Cancelled (no option selected).");
            return;
        }
        else {
            await _openRemote(ctx, localWsf, cc, toBuildOpts(userOpt)); // noreturn
            return;
        }
    }
    else {
        await _openRemote(ctx, localWsf, cc, opts); // noreturn
        return;
    }
}

export async function openLocal() {
    await vscode.commands.executeCommand(
        "vscode.openFolder",
        workspace.getLocalWorkspaceFolder(),
    );
}

export async function showDevcontainerFile() {
    // TODO: optimize this, since we're having to read the file
    const localWsf = workspace.getLocalWorkspaceFolder();
    const file = await workspace.findDevcontainerJson(localWsf);
    const parsedConfig = await parseDevcontainer(file);
    const cc = ContainerConfig.create(localWsf.fsPath, file.fsPath, parsedConfig);
    const mountTarget = cc.getWorkspaceMountTarget();
    if (mountTarget === undefined && workspace.isRemoteDevcontainerSession()) {
        // the local file isn't in the container when the workspace isn't mounted
        vscode.window.showWarningMessage('`devcontainer.json` not found: Workspace not mounted (`workspaceMount: ""`)');
        return;
    }
    vscode.commands.executeCommand("vscode.open", workspace.remapToCurrentAuthority(localWsf, file, mountTarget ?? ""));
}

export function showLogFile() {
    const path = getLogfilePath();
    vscode.commands.executeCommand("vscode.open", vscode.Uri.file(path));
}

export async function onRemoteReady(ctx: vscode.ExtensionContext): Promise<void> {
    getLogSink().info("onRemoteReady");
    const localWsf = workspace.getLocalWorkspaceFolder();
    const devcontainerJson = await workspace.findDevcontainerJson(localWsf);
    const parsedConfig = await parseDevcontainer(devcontainerJson);
    const hostEnv = await getExecCtx().env();
    const cc = ContainerConfig.create(localWsf.fsPath, devcontainerJson.fsPath, parsedConfig, hostEnv.env);

    const cmds = cc.getLifecycleCmd(LifecycleCmd.postAttach);

    await remotePromptRebuildIfStale(ctx);

    for (const [name, cmdArgs] of Object.entries(cmds)) {
        const task = new vscode.Task(
            { type: "shell" },
            vscode.TaskScope.Workspace,
            `Post Attach: ${name}`,
            "devcontainer",
            new vscode.ProcessExecution(cmdArgs[0], cmdArgs.slice(1), {
                cwd: cc.getContainerWorkspaceFolder(),
            }),
        );
        task.presentationOptions = {
            reveal: vscode.TaskRevealKind.Always,
            close: false,
            group: "devcontainer-postAttach",
        };
        vscode.tasks.executeTask(task);
    }

    for (const p of parsedConfig.forwardPorts) {
        if (typeof p === "string") {
            getLogSink().warn(`Skipping forwardPorts entry '${p}' (host:port compose format not supported)`);
            continue;
        }
        else {
            const remotePort = p;
            getLogSink().info(`Forwarding remote port ${remotePort} -> to local http://localhost:${remotePort}`);
            vscode.env.asExternalUri(vscode.Uri.parse(`http://localhost:${remotePort}`));
        }
    }
}

async function _openRemote(ctx: vscode.ExtensionContext, localWsf: vscode.Uri, cc: ContainerConfig, opts: BuildOpts) {
    getLogSink().info(`_openRemote: localWsf: ${localWsf.toString(true)} cc.Id: ${cc.getConfigId()} opts: ${opts}`);
    BuildOptIntent.set(ctx, opts);

    if (workspace.isRemoteDevcontainerSession() && opts === BuildOpts.Default) {
        // nothing to do, already on remote
        return;
    }
    if (workspace.isRemoteDevcontainerSession() && opts !== BuildOpts.Default) {
        // this is when rebuild/nocache options are used from a remote session
        // force a window reload so that the intent is picked up on next load
        await vscode.commands.executeCommand("workbench.action.reloadWindow");
        // technically redundant, but perhaps makes it clear the above is "noreturn"
        return;
    }

    await vscode.commands.executeCommand(
        "vscode.openFolder",
        vscode.Uri.from({
            scheme: "vscode-remote",
            authority: encodeRemoteAuthority(localWsf.fsPath),
            path: cc.getContainerWorkspaceFolder(),
        }),
    );
}

// other utilities

function promptBuildOpt() {
    return vscode.window.showInformationMessage(
        "Devcontainer configuration has changed. Rebuild container?",
        // { modal: opts.blockingNotify },
        ...Object.values(RebuildPrompt),
    );
}

export async function isConfigStale(cc: ContainerConfig): Promise<Staleness> {
    const labels = await queryContainerLabels(cc);

    if (!labels) {
        return Staleness.Unknown;
    }

    if (labels.configId === cc.getConfigId() && labels.configVersion === CONTAINER_CONFIG_VERSION.version) {
        return Staleness.Fresh;
    }
    else if (labels.configId === cc.getConfigId() && labels.configVersion !== CONTAINER_CONFIG_VERSION.version) {
        return Staleness.OlderConfigVer;
    }
    else {
        return Staleness.Stale;
    }
}

export async function remotePromptRebuildIfStale(ctx: vscode.ExtensionContext) {
    if (!workspace.isRemoteDevcontainerSession()) {
        throw new InternalError("checkRemoteIsStale: Expected remote session.");
    }

    const localWsf = workspace.getLocalWorkspaceFolder();
    const devcontainerJson = await workspace.findDevcontainerJson(localWsf);
    const parsedConfig = await parseDevcontainer(devcontainerJson);
    const hostEnv = await getExecCtx().env();
    const cc = ContainerConfig.create(localWsf.fsPath, devcontainerJson.fsPath, parsedConfig, hostEnv.env);

    isConfigStale(cc).then((stale) => {
        // TODO: prompt for version check force-rebuild
        if (stale === Staleness.Stale || stale === Staleness.OlderConfigVer) {
            return promptBuildOpt().then(async (userOpt) => {
                if (userOpt === undefined) {
                    vscode.window.showInformationMessage("Cancelled (no option selected).");
                    return;
                }
                else if (userOpt !== RebuildPrompt.No) {
                    await _openRemote(ctx, localWsf, cc, toBuildOpts(userOpt)); // noreturn
                    return;
                }
                else {
                    // if user says "no", then don't do anything
                    return;
                }
            });
        }
        return;
    }).catch((e: unknown) => {
        workspace.showNotification(workspace.NotificationLevel.Error, `Could not reopen: ${fmtErr(e)}`);
    });
}

function toBuildOpts(userOpt: undefined): undefined;
function toBuildOpts(userOpt: RebuildPrompt): BuildOpts;
function toBuildOpts(userOpt: RebuildPrompt | undefined) {
    switch (userOpt) {
        case RebuildPrompt.No: return BuildOpts.Default;
        case RebuildPrompt.Rebuild: return BuildOpts.Rebuild;
        case RebuildPrompt.RebuildNoCache: return BuildOpts.RebuildNoCache;
        default: return undefined;
    };
}

export function clearGlobalState(ctx: vscode.ExtensionContext) {
    ctx.globalState.keys().forEach((k) => {
        getLogSink().info(`Clearing globalState '${k}'`);
        void ctx.globalState.update(k, undefined);
    });
}
