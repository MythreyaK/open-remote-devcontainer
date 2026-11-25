import * as vscode from "vscode";
import * as jc from "jsonc-parser";

import * as schema from "./schema";
import { ParseError } from "../extension/error";
import { getExecCtx } from "../common/ctx/ctx";
import { getLogSink } from "../extension/log";
import { fmtErr } from "../common/utils";

/* eslint-disable @typescript-eslint/unified-signatures */
export async function parseDevcontainer(fpath: vscode.Uri): Promise<schema.Config>;
export async function parseDevcontainer(contents: string): Promise<schema.Config>;
export async function parseDevcontainer(arg: string | vscode.Uri): Promise<schema.Config> {
    if (typeof arg === "string") {
        getLogSink().debug(`parseDevcontainer(${arg.length}: string):`);
        const parseInfo = schema.ConfigSchema.safeParse(jc.parse(arg));
        if (parseInfo.success) {
            if (parseInfo.data.remoteEnv === undefined) {
                return parseInfo.data;
            }

            const { remoteEnv, filtered } = filterRemoteEnv(parseInfo.data.remoteEnv);
            if (filtered.length > 0) {
                getLogSink().warn(
                    `parseDevcontainer: ignoring invalid/readonly remoteEnv keys:
                        [${filtered.map(e => `'${e}'`).join(", ")}]`,
                );
            }
            return { ...parseInfo.data, remoteEnv };
        }
        else {
            throw new ParseError(`Parse error: ${parseInfo.error}`);
        }
    }
    else {
        getLogSink().debug(`parseDevcontainer(${arg.toString(true)}: vscode.Uri):`);
        const contents: string = await (async () => {
            try {
                return await getExecCtx().fs.read(arg);
            }
            catch (e) {
                throw new ParseError(`Could not read devcontainer.json file at ${arg.toString(true)}: ${fmtErr(e)}`);
            };
        })();

        return parseDevcontainer(contents);
    }
}
/* eslint-enable @typescript-eslint/unified-signatures */

export function isValidRemoteEnvName(name: string): boolean {
    const SHELL_READONLY_VARS = ["UID", "EUID", "PPID", "BASHOPTS", "SHELLOPTS", "BASH_VERSINFO"];
    const GOOD_ENVNAME_REGEX = /^[A-Za-z_][A-Za-z0-9_]*$/;
    return GOOD_ENVNAME_REGEX.test(name) && !SHELL_READONLY_VARS.includes(name);
}

/**
 * @returns `remoteEnv` without the keys that fail `isValidRemoteEnvName`, and the removed keys
 */
export function filterRemoteEnv(remoteEnv: schema.RemoteEnv): { remoteEnv: schema.RemoteEnv, filtered: string[] } {
    const kept: schema.RemoteEnv = {};
    const filtered: string[] = [];
    for (const [k, v] of Object.entries(remoteEnv)) {
        if (isValidRemoteEnvName(k)) { kept[k] = v; }
        else { filtered.push(k); }
    }
    return { remoteEnv: kept, filtered };
}
