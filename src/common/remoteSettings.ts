import * as vscode from "vscode";
import path from "node:path";

import * as jc from "jsonc-parser";

import { getLocalSettings, Settings } from "./settings";
import { getExecCtx } from "./ctx/ctx";
import { getLogSink } from "../extension/log";
import { InternalError } from "../extension/error";
import { getProductJson, getRemoteAuthorities, fmtErr } from "./utils";
import { findSSHServerInstallPath, SSHDestination } from "../extension/ssh";

/**
 *
 * `vscode.workspace.getConfiguration` during execServer chaining reads only the
 * user config, not remote machine's. User may have configured different extension
 * settings there, so we must read those ourselves.
 * By default, for vscodium, it's at `$HOME/.vscodium-server/data/Machine/settings.json`
 * This path can be configured with `remote.SSH.serverInstallPath`, a key-value pair
 * of regex keys (for server/hostnames) and values as paths.
 *
 * TODO: Windows support, and merge local settings
 *       merged = { ...local, ...machine, ...user }?
 *
 * @returns the remote machine's settings, or the user settings if there's no readable machine file
 */
export async function getRemoteserverConfiguration(): Promise<Partial<Settings>> {
    getLogSink().info(`Fetching remote settings '${vscode.env.remoteAuthority}'`);
    const productJson = getProductJson();

    // get hostname from ssh
    // and chained is always at inx 1, that we chain to
    const auths = getRemoteAuthorities();

    // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition
    if (auths === undefined || auths[1] === undefined) {
        // man i dunno
        throw new InternalError("getRemoteserverConfiguration: Expected SSH authority to exist");
    }

    const sshRemote = auths[1];
    const [sshAuthority, encodedSSH] = sshRemote.split("+");
    const hostname = SSHDestination.parseEncoded(encodedSSH).hostname;
    const remoteSysenv = await getExecCtx().env();

    getLogSink().info(`SSH authority is '${sshAuthority}'+'${hostname}' (encoded: '${encodedSSH}')`);

    if (!("HOME" in remoteSysenv.env)) {
        throw new InternalError("HOME was undefined on remote env");
    }
    const homedir = remoteSysenv.env.HOME;

    const DEFAULT_DIR = path.posix.join(homedir, productJson.serverDataFolderName);

    const readConfig = async (installPath: string): Promise<Partial<Settings>> => {
        getLogSink().info(`getRemoteserverConfiguration: remote SSH install at: ${installPath}`);
        const cfgPath = path.posix.join(installPath, "data/Machine/settings.json");
        const raw = (await getExecCtx().fs.read(vscode.Uri.file(cfgPath))).trim();
        getLogSink().debug(`getRemoteserverConfiguration: raw cfg: ${raw}`);

        /* eslint-disable @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-member-access */
        const remoteSettings = jc.parse(raw);
        return {
            dockerPath: remoteSettings["dev.containers.dockerPath"],
            extraArgs: remoteSettings["dev.containers.extraArgs"],
            defaultExtensions: remoteSettings["dev.containers.defaultExtensions"],
        };
        /* eslint-enable @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-member-access */
    };

    const serverInstallPathMap = vscode.workspace
        .getConfiguration("remote.SSH")
        .get<Record<string, string>>("serverInstallPath");

    // default is home if not configured
    const remoteInstallPath = findSSHServerInstallPath(hostname, serverInstallPathMap ?? {});

    const logmsg = remoteInstallPath
        ? `serverInstallPath for host ${hostname} = ${remoteInstallPath}`
        : `no serverInstallPath for host ${hostname}, using default ${DEFAULT_DIR}`;

    getLogSink().info(`getRemoteserverConfiguration: remote.SSH.serverInstallPath[${hostname}]: ${logmsg}`);

    // TODO:
    // For now, same as main v0.7.5:
    // * a readable remote-machine settings file is used as-is. keys it doesn't set get the defaults, not
    //   the user's values
    // * no machine file (the usual case) = use the user settings
    // TODO: settings merge (merge user, machine settings, per-project settings), array form dockerPath
    try {
        return await readConfig(remoteInstallPath ?? DEFAULT_DIR);
    }
    catch (e: unknown) {
        getLogSink().info(`getRemoteserverConfiguration: using user settings, reading remote machine settings failed ${fmtErr(e)}`);
        return getLocalSettings();
    }
}
