import { Uri } from "vscode";
import path from "node:path";
import * as fs from "node:fs/promises";

import { run } from "../common/cmd";
import { CmdResult } from "../common/opts";
import { getExecCtx } from "../common/ctx/ctx";
import { getLogSink } from "../extension/log";
import { formatCmdErr } from "../common/spawn";
import { ExecCtxKind } from "../common/ctx/execCtx";
import { isValidRemoteEnvName } from "../parser/parser";
import { NotificationLevel, showNotification } from "../extension/workspace";
import { EngineError, InstallError, InternalError } from "../extension/error";
import { parseEnv, getHostUserInfo, getProductJson, getEngineCmd, fmtErr } from "../common/utils";
import { LINUX_CONTAINER_RUNTIME_DIR, getConnectionTokenPath, getEnvFilePath } from "../remote/runtime";
import { ContainerConfig, ContainerLabelNames, ContainerLabels, LifecycleCmd } from "./container";
import { mergePaths } from "./mergePaths";

import * as utils from "../common/utils";
import * as settings from "../common/settings";
import * as server from "../remote/installServer";
import * as sshAgent from "../remote/exec-pipe/local";
import * as consts from "../common/constants";

export const STAGE2_DOCKERFILE_LOCATION: string = path.join(__dirname, "Dockerfile");
export const SSH_RELAY_SCRIPT_LOCATION: string = path.join(__dirname, "remote.ts");

const UUID_TOKEN_LEN = 36;
const jsonFormat = ["--format", "{{json .}}"];

export const STAGE2_INFO_MSG_REGEX = /{{DEVCONTAINER_STAGE2 INFO: (.*?)}}/g;
export const STAGE2_WARN_MSG_REGEX = /{{DEVCONTAINER_STAGE2 WARNING: (.*?)}}/g;
export const STAGE2_ERR_MSG_REGEX = /{{DEVCONTAINER_STAGE2 ERROR: (.*?)}}/g;

export interface ContainerInspectResult {
    Id: string,
    Name: string,
    State: {
        Status: "created" | "running" | "paused" | "stopped" | "exited",
        Running: boolean,
    },
    Mounts: {
        Type: string,
        Source: string,
        Destination: string,
        Driver: string,
        Mode: string,
        Options: string[],
        RW: boolean,
        Propagation: "shared" | "slave" | "private" | "unbindable" | "rshared" | "rslave" | "runbindable" | "rprivate",
    }[],
    Config: {
        Labels: Record<string, string>,
    },
};

export interface ImageInspectResult {
    Id: string,
    Name: string,
    User: string | undefined,
};

export enum BuildOpts {
    Default = "default",
    Rebuild = "rebuild",
    RebuildNoCache = "rebuildNoCache",
};

export class ContainerState {
    private readonly workspaceFolder: string;
    private readonly cc: ContainerConfig;
    private readonly cmd: string[];
    private readonly buildOpts: BuildOpts;
    private readonly productJson: utils.ProductJson;

    private remoteEnvProbe: Record<string, string> = {};

    // un-mutated $PATH of a plain exec (image ENV + containerEnv) straight out of the
    // container before we mess with it
    private containerBasePATHEnv: string | undefined;

    /** whether the the exec user (-u remoteUser, or the image's user) is root. If so,
     * PATH merge keeps dropped sbin dirs (see {@link mergePaths})
    */
    private execUserIsRoot = false;

    private constructor(workspaceFolder: string, cc: ContainerConfig, cmd: string[], opts: BuildOpts = BuildOpts.Default) {
        this.workspaceFolder = path.resolve(workspaceFolder);
        this.cc = cc;
        this.cmd = cmd;
        this.buildOpts = opts;
        this.productJson = (() => {
            const pj = getProductJson();
            pj.serverDownloadUrlTemplate = pj.serverDownloadUrlTemplate
                .replace("${os}", "${CODIUM_OS_PLATFORM}")
                .replace("${arch}", "${CODIUM_ARCH}");
            return pj;
        })();
    }

    public static async create(workspaceFolder: string, cc: ContainerConfig, stn: settings.Settings, opts: BuildOpts = BuildOpts.Default): Promise<ContainerState> {
        getLogSink().info(`Using compat/convenience options for '${cc.engine}'`);
        // mmm more spaghetti ... TODO: could use some cleanup
        const ret = new ContainerState(workspaceFolder, cc, getEngineCmd(stn), opts);
        await ret.runInitializeCmd();

        if (opts !== BuildOpts.Default) {
            getLogSink().info(`'${opts}' requested ...`);
            await ret.tryStopContainer();
            await ret.removeContainer();
        }

        const containerExists = await ret.tryContainerInspect(ret.getContainerName());
        let containerId: string | undefined;

        if (opts !== BuildOpts.Default && containerExists !== undefined) {
            throw new EngineError(`Failed to stop and remove container: ${containerExists.Id}`);
        }

        // env file must exist before the first exec that uses withRemoteEnv (lifecycle cmds), so
        // probe and write it as soon as the container runs. if `undefined`, container is already running
        let envfile: string | undefined;

        // before we start, check for existing running containers from older versions
        // we can query for them using labels, as they're stable, instead of the name which changes
        // after a configVersion bump
        if (containerExists === undefined || !containerExists.State.Running) {
            await ret.stopOtherVersionContainers();
        }

        let lifecycleCmds = true;
        if (containerExists === undefined) {
            containerId = await ret.createContainer();

            if (!await ret.isRunning()) {
                throw new Error(`Could not start container ${ret.getContainerName()}`);
            }

            envfile = await ret.probeAndWriteEnvfile();
            lifecycleCmds &&= await ret.runLifecycleCmd(LifecycleCmd.onCreate)
              && await ret.runLifecycleCmd(LifecycleCmd.updateContent)
              && await ret.runLifecycleCmd(LifecycleCmd.postCreate)
              && await ret.runLifecycleCmd(LifecycleCmd.postStart);
        }
        else if (!containerExists.State.Running) {
            containerId = await ret.startContainer();
            // a stopped container keeps its old env file, which may be stale: rewrite before postStart
            envfile = await ret.probeAndWriteEnvfile();
            lifecycleCmds &&= await ret.runLifecycleCmd(LifecycleCmd.postStart);
        }
        else {
            containerId = containerExists.Id;
        }

        if (!containerId) {
            throw new Error("Could not start container. Check logs");
        }

        if (envfile === undefined) {
            await ret.probeAndWriteEnvfile();
        }
        else {
            // required in case lifecycle cmds updated envs: the probe also provides HOME and
            // XDG_CONFIG_HOME (gitconfig copy, server dir), so always re-probe. The env file only
            // changes if remoteEnv interpolates ${containerEnv:...}, so rewrite only if it differs
            await ret.probeEnv();
            const updated = ret.generateEnvfile();
            if (updated !== envfile) { await ret.writeEnvfile(updated); }
        }
        return ret;
    }

    /** @returns the written env file */
    private async probeAndWriteEnvfile(): Promise<string> {
        await this.probeEnv();
        const envfile = this.generateEnvfile();
        await this.writeEnvfile(envfile);
        return envfile;
    }

    private async probeEnv() {
        this.remoteEnvProbe = await this.getContainerEnv();
        ({ path: this.containerBasePATHEnv, isRoot: this.execUserIsRoot } = await this.getContainerBasePath());
    }

    /** PATH of a plain exec, and whether the exec user is root (one exec for both) */
    private async getContainerBasePath(): Promise<{ path: string, isRoot: boolean }> {
        const probePATHRes = await run([
            ...this.cmd,
            ...this.cc.getExecArgs(this.getContainerName(), {}, { withRemoteEnv: false }),
            "sh",
            "-c",
            "id -u && printenv PATH",
        ], { cwd: this.workspaceFolder });

        const [uid, containerPath] = probePATHRes.stdout
            .trim()
            .split("\n")
            .map(e => e.trim());

        if (probePATHRes.exit !== 0 || !uid || !containerPath) {
            throw new EngineError(`getContainerBasePath: could not query the container's PATH: ${formatCmdErr(probePATHRes)}`);
        }

        return { path: containerPath, isRoot: uid === "0" };
    }

    private generateEnvfile(): string {
        // per spec 'userEnvProbe', the probed env should reach the tools' processes
        // with remoteEnv added on top

        // if remoteEnv.PATH exists, the user explicitly set the PATH for exec commands, so don't
        // merge in that case (e.g., "${containerEnv:PATH}:/some:/path/s"). In that case,
        // just return what the user asked for
        const userSetRemotePATH = (this.cc.cfg.remoteEnv !== undefined) && ("PATH" in this.cc.cfg.remoteEnv);

        // setting undefined here effectively means no merge and just interpolates what the user asked for
        const containerEnv = userSetRemotePATH ? undefined : this.containerBasePATHEnv;
        const env = {
            ...getProcInjectedEnv(this.remoteEnvProbe, containerEnv, this.execUserIsRoot),
            ...this.cc.getResolvedRemoteEnv(this.remoteEnvProbe),
        };

        return generateEnvfile(env, this.cc.getUnsetRemoteEnvs());
    }

    private async writeEnvfile(envWrapperScript: string) {
        const envFile = getEnvFilePath();
        const ret = await run([
            ...this.cmd,
            ...this.cc.getExecArgs(this.getContainerName(), this.remoteEnvProbe, {
                workdir: "/",
                interactive: true,
                withRemoteEnv: false,
            }),
            "sh",
            "-c",
            // umask first: new dir and file are private from the start
            // tmp + mv: concurrent execs never source a partial file
            // first writer on a fresh container (before the install script),
            // so create the dir here
            `umask 077                                      \
            && mkdir -p "${LINUX_CONTAINER_RUNTIME_DIR}"    \
            && cat > ${envFile}-$$                          \
            && mv ${envFile}-$$ ${envFile}`,
        ], {
            cwd: this.workspaceFolder,
            stdin: envWrapperScript,
        });

        if (ret.exit !== 0) {
            // every exec withRemoteEnv would fail with "cannot open .env.sh" otherwise
            throw new InstallError(`writeEnvfile: Failed to write envfile wrapper: ${formatCmdErr(ret)}`);
        }
    }

    private async runInitializeCmd() {
        const cmd = this.cc.getInitializeCmd();
        if (!cmd) { return; }

        getLogSink().info(`InitializeCmd[host]: Executing cmd [${cmd.join(", ")}]`);
        const res = await run([
            ...cmd,
        ], { cwd: this.workspaceFolder });

        if (res.exit === 0) {
            getLogSink().info(`InitializeCmd[host]: OK :: ${formatCmdErr(res)}`);
        }
        else {
            getLogSink().info(`InitializeCmd[host]: ERROR :: ${formatCmdErr(res)}`);
        }
    }

    private async runLifecycleCmd(cmdType: LifecycleCmd) {
        const cname = this.getContainerName();
        const cmds = Object.entries(this.cc.getLifecycleCmd(cmdType));

        const results = await Promise.allSettled(
            cmds
                .map(([name, cmd]) => {
                    getLogSink().info(`LifecycleCmd: ${cmdType}[${cname}]: Executing '${name}' cmd [${cmd.join(", ")}]`);

                    // TODO: run in bash as a single exec instead? Might lose per-pid error reporting
                    return run([
                        ...this.cmd,
                        ...this.cc.getExecArgs(cname, this.remoteEnvProbe, { workdir: this.cc.getContainerWorkspaceFolder() }),
                        ...cmd,
                    ], { cwd: this.workspaceFolder });
                }));

        let allOk = true;
        for (let i = 0; i < results.length; ++i) {
            const cmdName = cmds[i][0];
            const res = results[i];

            if (res.status === "fulfilled") {
                const val = res.value;
                allOk &&= (val.exit === 0);
                getLogSink().info(`LifecycleCmd: ${cmdType}[${cname}]: OK: '${cmdName}' returned ${val.exit}`);
            }
            else {
                allOk &&= false;
                getLogSink().error(`LifecycleCmd: ${cmdType}[${cname}]: ERROR: '${cmdName}' failed to execute: ${res.reason}`);
            }
        }
        getLogSink().info(`LifecycleCmd: ${cmdType}[${cname}] status: allOk=${allOk}`);
        return allOk;
    }

    public getConfig(): ContainerConfig {
        return this.cc;
    }

    public async getContainerId(): Promise<string> {
        const ret = await this.inspectContainer(this.getContainerName());
        return ret.Id;
    }

    public getContainerName(): string {
        return this.cc.getContainerName();
    }

    private async createContainer() {
        const { image, remoteUser } = await this.buildFinalImage();
        return await this.runCreate(image, remoteUser);
    }

    private async buildFinalImage(): Promise<{ image: string, remoteUser: string }> {
        let stage1Image: string | undefined;

        if (this.cc.isDockerfileBased()) {
            const name = await this.buildUserImage();
            stage1Image = name;
        }
        else if (this.cc.isImageBased()) {
            stage1Image = this.cc.cfg.image;

            // ensure image exists
            const img = await this.tryInspectImage(stage1Image);

            if (!img || this.buildOpts !== BuildOpts.Default) {
                // attempt to pull image
                const imageHash = await (async () => {
                    getLogSink().warn(`Image '${stage1Image}' does not exist or noCache specified, attempting to pull ...`);
                    const pullRes = await run([
                        ...this.cmd,
                        "pull",
                        stage1Image,
                    ], { cwd: this.workspaceFolder });

                    if (pullRes.exit !== 0) {
                        throw new EngineError(`Failed to pull image ${stage1Image}. Image '${stage1Image}' does not exist on host :: ${formatCmdErr(pullRes)}`);
                    }
                    // pull was successful, image hash is whatever pull has
                    return pullRes.stdout.trim();
                })();
                getLogSink().info(`Pulled image '${stage1Image}' (${imageHash})`);
            }
        }
        else {
            throw new InternalError("ContainerConfig isn't dockerfile or image based");
        }

        getLogSink().info(`Building stage2 image from ${stage1Image}`);

        return await this.buildStage2(stage1Image);
    }

    private async getEffectiveUser(stage1Image: string): Promise<{ imageUser: string | undefined, remoteUser: string }> {
        const imgUser = await run([
            ...this.cmd,
            "image",
            "inspect",
            stage1Image,
            ...jsonFormat,
        ], { cwd: this.workspaceFolder });

        if (imgUser.exit !== 0) {
            throw new EngineError(`Could not query ${stage1Image} User field. ${formatCmdErr(imgUser)}`);
        }

        const imageUser = (() => {
            const parsed = normalizeImageInspect(imgUser.stdout.trim());
            if (!parsed.User) { return undefined; }
            else { return parsed.User; }
        })();

        const remoteUser = this.cc.getResolvedRemoteUser(imageUser);
        return { imageUser, remoteUser };
    }

    private async buildStage2(stage1Image: string): Promise<{ image: string, remoteUser: string }> {
        const { imageUser, remoteUser } = await this.getEffectiveUser(stage1Image);

        if (remoteUser === "root") {
            const msg = "Warning: remote user not specified, using 'root'. This may cause permission issues.";
            getLogSink().warn(msg);
            showNotification(NotificationLevel.Warning, msg);
        }

        // ah lol, debugging this was fun
        // https://github.com/nodejs/node/issues/21941
        // bad summary: node uses sockets for fd 0 (so /dev/stdin isn't a thing), podman/buildah uses open(/dev/stdin)
        // cool workaround from https://github.com/wolfgang42 at https://github.com/nodejs/node/issues/21941#issuecomment-2873658998
        // 🤞 no bugs here
        const stage2Dockerfile = await readStage2Dockerfile();
        const hostUserInfo = await getHostUserInfo();

        const catWorkaround = [
            ...consts.CAT_PIPE_STDIN_WORKAROUND,
            ...this.cmd,
            ...this.cc.getStage2BuildCmd(hostUserInfo, imageUser, { noCache: this.buildOpts === BuildOpts.RebuildNoCache }),
        ];

        const ret = await run([...catWorkaround], {
            cwd: this.workspaceFolder,
            stdin: stage2Dockerfile,
        });

        if (ret.exit !== 0) {
            // docker and podman output differs, some to stdout, some to stderr
            const output = ret.stdout.trim() + ret.stderr.trim();
            const errMsg = Array.from(output.matchAll(STAGE2_ERR_MSG_REGEX));
            getLogSink().error(JSON.stringify(errMsg));
            if (errMsg.length !== 1 || errMsg[0].length < 2) {
                throw new Error(`Could not build stage2 image with unknown error :: ${formatCmdErr(ret)}`);
            }
            else {
                throw new EngineError(`Could not build stage2 image: ${errMsg[0][1]}`);
            }
        }
        else {
            return { image: this.cc.getStage2ImageName(), remoteUser };
        }
    }

    public async isRunning(): Promise<boolean> {
        const ret = await this.inspectContainer(this.getContainerName());
        return ret.State.Running;
    }

    private async startContainer(): Promise<string> {
        const ret = await run([
            ...this.cmd,
            "start",
            this.getContainerName(),
        ], { cwd: this.workspaceFolder });

        if (ret.exit !== 0) {
            throw new EngineError(`Failed to start container :: ${formatCmdErr(ret)}`);
        }
        else {
            return ret.stdout.trim();
        }
    }

    /**
     * Stops containers created with different `configVersion`s from what the current one supports. Instead
     * of using the container name (which change with `configVersion`), use the label instead. It's stable.
     * Query by label and stop them. _Without removing them_. Keeping them lets user recover data if they
     * need to. Leave removal up to them.
     *
     * Why stop? Allows for ports to be reclaimed. If stopping fails, container create fails, no big deal since
     * we report creation errors. Only warn.
     *
     * TODO: Notify user? `* smaks forehead * sambady tocuch-a your spa-ghett`
     */
    private async stopOtherVersionContainers() {
        const res = await run([
            ...this.cmd,
            "ps",
            "--filter", `label=${ContainerConfig.getWorkspaceIdLabel(this.cc.workspaceFolder)}`,
            "--format", "{{.Names}}",
        ], { cwd: this.workspaceFolder });

        if (res.exit !== 0) {
            getLogSink().warn("stopOtherVersionContainers: could not list containers. Will not attempt to"
              + ` detect/stop other configVersion containers ${formatCmdErr(res)}`);
            return;
        }

        const others = res.stdout
            .split("\n")
            .map(n => n.trim())
            .filter(n => n && n !== this.getContainerName());

        for (const name of others) {
            getLogSink().info(`stopOtherVersionContainers: stopping ${name}: container for this workspace from another extension version (NOT removing it)`);
            const stop = await run([...this.cmd, "stop", name], { cwd: this.workspaceFolder });
            if (stop.exit !== 0) {
                getLogSink().warn(`stopOtherVersionContainers: could not stop ${name}: ${formatCmdErr(stop)}`);
            }
        }
    }

    public async tryStopContainer({ force = false }: { force?: boolean } = {}) {
        const ret = await run([
            ...this.cmd,
            "stop",
            ...(force ? ["-t", "1"] : []),
            this.getContainerName(),
        ], { cwd: this.workspaceFolder });
        return ret;
    }

    public async stopContainer({ force = false }: { force?: boolean } = {}) {
        const ret = await this.tryStopContainer({ force });

        if (ret.exit !== 0) {
            throw new EngineError(`Could not stop container :: ${formatCmdErr(ret)}`);
        }

        return ret.stdout.trim();
    }

    public async removeContainer() {
        const ret = await this.tryRemoveContainer();
        if (ret.exit !== 0) {
            getLogSink().error(`Could not remove container ${ret.exit}: ${ret.stderr.trim()}, forcing ...`);
            const fRet = await this.tryRemoveContainer({ force: true });
            return fRet.stdout.trim();
        }
        else {
            return ret.stdout.trim();
        }
    }

    public async tryRemoveContainer({ force = false }: { force?: boolean } = {}) {
        const ret = await run([
            ...this.cmd,
            "rm",
            ...(force ? ["--force"] : []),
            this.getContainerName(),
        ], { cwd: this.workspaceFolder });
        return ret;
    }

    private async inspectContainer(identifier: string): Promise<ContainerInspectResult> {
        const res = await run(
            [
                ...this.cmd,
                "container",
                "inspect",
                identifier,
                ...jsonFormat,
            ],
            { cwd: this.workspaceFolder },
        );

        if (res.exit !== 0) {
            throw new EngineError(`Could not inspect container '${identifier}' :: ${formatCmdErr(res)}`);
        }
        else {
            return JSON.parse(res.stdout.trim()) as ContainerInspectResult;
        }
    }

    private async tryInspectImage(identifier: string): Promise<ImageInspectResult | undefined> {
        const res = await run(
            [
                ...this.cmd,
                "image",
                "inspect",
                identifier,
                ...jsonFormat,
            ],
            { cwd: this.workspaceFolder },
        );

        if (res.exit !== 0) {
            return undefined;
        }
        else {
            return normalizeImageInspect(res.stdout.trim());
        }
    }

    public async tryContainerInspect(identifier: string): Promise<ContainerInspectResult | undefined> {
        const res = await run(
            [
                ...this.cmd,
                "container",
                "inspect",
                identifier,
                ...jsonFormat,
            ],
            { cwd: this.workspaceFolder },
        );

        if (res.exit !== 0) {
            return undefined;
        }
        else {
            return JSON.parse(res.stdout.trim()) as ContainerInspectResult;
        }
    }

    /**
     * Container must be running before calling this. Throws otherwise.
     *
     * @returns Connection token that is used for authenticating with server.
     */
    public async getConnectionToken(): Promise<string> {
        const checkExists = await this.tryContainerInspect(this.getContainerName());
        if (checkExists !== undefined && checkExists.State.Running) {
            /**
             * prev comment for context:
             *
             *   > TODO: honor remoteEnv.HOME everywhere \
             *   > using $HOME here is problematic right now because it can get overridden in
             *   > getExecArgs, which sources from the envfile. this HOME here is the OG home,
             *   > not the updated one from the envfile (which has what user set in `remoteEnv`)
             *
             * token is now in the per-container runtime dir (see `runtime.ts`), independent of `HOME`. A
             * `remoteEnv.HOME` goes to _every_ exec as `--env HOME` via {@link ContainerConfig.getExecArgs}, so the
             * probed HOME, the server dir, and `$HOME` in execs all agree. Also see {@link ContainerConfig.resolveHOMEEnv}
             * custom `HOME` from `remoteEnv.HOME` should work consistently everywhere now!
             */
            const tokenPath = getConnectionTokenPath(this.productJson.commit);
            const token = await run([
                ...this.cmd,
                ...this.cc.getExecArgs(this.getContainerName(), this.remoteEnvProbe),
                "bash",
                "-c",
                `cat ${utils.shellEscape(tokenPath)}`,
            ], { cwd: this.workspaceFolder });

            if (token.exit !== 0 || token.stdout.trim().length !== UUID_TOKEN_LEN) {
                // TODO: reinstall server? force-restart with new token?
                throw new InstallError(`Could not query token in container [stdout:${token.stdout.trim()}] [stderr:${token.stderr.trim()}]`);
            }
            return token.stdout.trim();
        }
        else {
            throw new Error(`Container ${this.getContainerName()} does not exist or is not running: (state: ${JSON.stringify(checkExists?.State)})`);
        }
    }

    private async runCreate(imageName: string, remoteUser: string): Promise<string> {
        const createRes = await run(
            [
                ...this.cmd,
                ...this.cc.getRunCreateCmd(imageName, this.getContainerName(), {
                    extraArgs: [
                        "-p", `127.0.0.1::${consts.DEVCONTAINER_SERVER_LISTEN_PORT}`,
                    ],
                    remoteUser: remoteUser,
                }),
            ],
            { cwd: this.workspaceFolder },
        );

        if (createRes.exit !== 0) {
            throw new EngineError(
                `Failed to start ${this.getContainerName()}:\n`
                + `stdout: ${createRes.stdout.trim()}\n`
                + `stderr: ${createRes.stderr.trim()}\n`,
            );
        }
        else {
            getLogSink().info(`Started container ${this.getContainerName()} from image ${imageName}`);
        }

        return createRes.stdout.trim();
    }

    public async getContainerEnv(): Promise<Record<string, string>> {
        const out = await run(
            [
                ...this.cmd,
                ...this.cc.getExecArgs(this.getContainerName(), {}, { tty: true, withRemoteEnv: false }),
                ...this.cc.getUserEnvProbeArgs(),
                "-c",
                "env -0",
            ],
            { cwd: this.workspaceFolder },
        );

        if (out.exit === 0) {
            const containerEnvs: Record<string, string> = parseEnv(out.stdout);
            return containerEnvs;
        }
        else { throw new EngineError(`Could not run exec to probe container environment :: ${formatCmdErr(out)}`); }
    }

    public getImageHash(name: string) {
        return run(
            [
                ...this.cmd,
                "image",
                "inspect",
                name,
                ...jsonFormat,
            ],
            { cwd: this.workspaceFolder },
        );
    }

    private async buildUserImage(): Promise<string> {
        if (!this.cc.isDockerfileBased()) { throw new Error("Expected dockerfile-based config"); }

        const ret = await run([
            ...this.cmd,
            ...this.cc.getBuildCmd({ noCache: this.buildOpts === BuildOpts.RebuildNoCache }),
        ], { cwd: this.workspaceFolder });

        if (ret.exit !== 0) {
            throw new EngineError(`Could not build stage1 image :: ${formatCmdErr(ret)}`);
        }
        else {
            // docker and podman output differs, some to stdout, some to stderr
            const output = ret.stdout.trim() + ret.stderr.trim();

            // expect image name to be in the generated name output
            if (!output.includes(this.cc.getStage1ImageName())) {
                throw new InternalError(`Expected image name to be in build tag output. Tag: '${output}' vs ${this.cc.getStage1ImageName()}`);
            }
            return this.cc.getStage1ImageName();
        }
    }

    public engineExec(cmdArgs: string[]) {
        return run(
            [
                ...this.cmd,
                ...this.cc.getExecArgs(this.getContainerName(), this.remoteEnvProbe),
                ...cmdArgs,
            ],
            { cwd: this.workspaceFolder },
        );
    }

    public async installServer(extensionList: string[] = [], forceReinstall: boolean = false): Promise<{ host: string, port: number, result: CmdResult }> {
        if (!await this.isRunning()) {
            await this.startContainer();
            if (!await this.isRunning()) {
                throw new Error("Failed to start container. Check logs");
            }
        }

        // TODO: let users customize the URL
        let token: string | undefined;

        try {
            token = await this.getConnectionToken();
        }
        catch {
            getLogSink().warn("Could not query existing token. Perhaps a fresh install? Using a new token");
            // TODO: force needed here? probably only useful when explicitly requested because
            // missing token now restarts the entire process tree
            // forceReinstall = true;
            token = crypto.randomUUID();
        }

        const remoteHomeDir = this.getRemoteHomeDir();
        const serverDir = utils.shellEscape(path.posix.join(remoteHomeDir, consts.SERVER_DIR));
        const info: server.ScriptInstallInfo = {
            port: consts.DEVCONTAINER_SERVER_LISTEN_PORT,
            extensions: extensionList,
            downloadTemplateUrl: this.productJson.serverDownloadUrlTemplate,
            serverVersion: this.productJson.version,
            serverCommit: this.productJson.commit,
            serverDir: path.posix.join(remoteHomeDir, consts.SERVER_DIR),
            connectionToken: token,
            forceReinstall: forceReinstall,
            shutdownAction: this.cc.cfg.shutdownAction,
            runtimeDir: LINUX_CONTAINER_RUNTIME_DIR,
        };

        const scriptData = await server.generateInstallScript(info, true);
        const monitorScript = await server.getMonitorScript();
        const copyResult = await run(
            [
                ...this.cmd,
                ...this.cc.getExecArgs(this.getContainerName(), this.remoteEnvProbe, { interactive: true }),
                "bash",
                "-c",
                `mkdir -p ${serverDir}`
                + ` && cat > ${serverDir}/open-remote-devcontainerd.ts-$$` // cash money $$
                + ` && mv ${serverDir}/open-remote-devcontainerd.ts-$$ ${serverDir}/open-remote-devcontainerd.ts`,
            ],
            {
                cwd: this.workspaceFolder,
                stdin: monitorScript,
            },
        );
        if (copyResult.exit !== 0) {
            throw new InstallError(`Could not copy monitor script: ${formatCmdErr(copyResult)}`);
        }

        const installExecResult = await run(
            [
                ...this.cmd,
                ...this.cc.getExecArgs(this.getContainerName(), this.remoteEnvProbe, {
                    workdir: `${remoteHomeDir}/${consts.SERVER_DIR}`,
                    interactive: true,
                }),
                "bash",
            ],
            {
                cwd: this.workspaceFolder,
                stdin: scriptData,
            },
        );

        if (installExecResult.exit !== 0) {
            const err = getInstallError(installExecResult);
            throw new InstallError(`Install script to container ${this.getContainerName()} failed. Error: ${err}`);
        }

        const hostPort = await this.getHostmappedPort();

        // post-install actions, before anything else starts
        // things like git config copy, so that it's present
        await this.runPostInstall();

        return { host: "127.0.0.1", port: Number(hostPort), result: installExecResult };
    }

    private async getHostmappedPort() {
        const portCmdRes = await run([
            ...this.cmd,
            "port",
            this.getContainerName(),
            `${consts.DEVCONTAINER_SERVER_LISTEN_PORT}`,
        ], { cwd: this.workspaceFolder });

        if (portCmdRes.exit !== 0) {
            throw new EngineError(`Failed to query host port :: ${formatCmdErr(portCmdRes)}`);
        }
        else {
            const allParts = portCmdRes.stdout.trim().split(":");
            const port = allParts.at(-1);
            if (port === undefined) {
                throw new InternalError(`Could not extract port from '${portCmdRes.stdout}'.`);
            }
            else {
                return port;
            }
        }
    }

    private async runPostInstall() {
        // TODO: should we move socket forward here?
        await this.copyGitConfig({});
    }

    public async copyGitConfig({ force = false }: { force?: boolean }): Promise<boolean> {
        // TODO: Windows support

        // check if gitconfig exists in remote already
        // if yes, don't touch it!
        const files = getGitConfig(this.remoteEnvProbe);

        // (stat <file> || ...)
        // mmmm code injection
        const statCmd = files.map((v, _) => `stat ${utils.shellEscape(v)}`).join(" || ");

        getLogSink().info(`runPostInstall: getGitConfig: force copy: ${force}`);
        const execArgs = this.cc.getExecArgs(this.getContainerName(), this.remoteEnvProbe);
        const stat = await run([
            ...this.cmd,
            ...execArgs,
            "sh",
            "-c",
            statCmd,
        ], {});

        if (stat.exit === 0 && !force) {
            getLogSink().info("runPostInstall: getGitConfig: remote container git config file detected, skipping copy");
            return false;
        }
        else if (stat.exit === 0 && force) {
            getLogSink().info("runPostInstall: getGitConfig: force is true, will overwrite git config");
        }
        else if (stat.exit === 1) {
            getLogSink().warn(`copyGitConfig: 'stat' file does not exist: ${formatCmdErr(stat)}`);
        }
        else {
            getLogSink().error(`copyGitConfig: 'stat' error: ${formatCmdErr(stat)}`);
        }

        const remoteContent = await (async () => {
            // If on execServer session, attempt to read remote files and prioritize them.
            // Config injection on remote is only meaningful on an execServer-backed
            // session. Otherwise, it's a local devcontainer session.
            if (getExecCtx().kind === ExecCtxKind.ExecServer) {
                const sshRemoteEnv = await getExecCtx().env();
                const remotePaths = getGitConfig(sshRemoteEnv.env);

                for (const fpath of remotePaths) {
                    try {
                        const content = await getExecCtx().fs.read(Uri.file(fpath));
                        getLogSink().info(`copyGitConfig: read remote file ${fpath}`);
                        return content;
                    }
                    catch (e: unknown) {
                        getLogSink().debug(`copyGitConfig: remote read ${fpath} failed: ${fmtErr(e)}`);
                    }
                }
            }
            return undefined;
        })();

        const configContent = remoteContent ?? await (async () => {
            const paths = getGitConfig(this.cc.getLocalEnv());
            for (const fpath of paths) {
                try {
                    const content = await fs.readFile(fpath, { encoding: "utf-8" });
                    getLogSink().info(`copyGitConfig: read local file ${fpath}`);
                    return content;
                }
                catch (e: unknown) {
                    getLogSink().debug(`copyGitConfig: local read ${fpath} failed: ${fmtErr(e)}`);
                }
            }
            return undefined;
        })();

        if (configContent) {
            const cfgDir = xdgConfigHome(this.remoteEnvProbe);
            const execArgs = this.cc.getExecArgs(this.getContainerName(), this.remoteEnvProbe, { interactive: true });

            const gitDir = utils.shellEscape(`${cfgDir}/git`);
            const gitCfgPath = utils.shellEscape(`${cfgDir}/git/config`);

            const status = await run([
                ...this.cmd,
                ...execArgs,
                "sh",
                "-c",
                `mkdir -p ${gitDir} && cat > ${gitCfgPath}`,
            ], { stdin: configContent });

            if (status.exit !== 0) {
                getLogSink().error(`copyGitConfig: failed to write ${gitCfgPath}: ${formatCmdErr(status)}`);
                return false;
            }

            return true;
        }
        else {
            getLogSink().info("copyGitConfig: no git config detected, ignoring");
            return false;
        }
    }

    public async startSshAgentRelay({ sshAuthSock, remoteScript }: { sshAuthSock?: string, remoteScript?: string } = {}): Promise<sshAgent.SshAgentRelay | undefined> {
        // not this.cc.getLocalEnv().SSH_AUTH_SOCK, as on a remote ssh workspace, that's the SSH_AUTH_SOCK
        // on the remote ssh host.
        // TODO: We could forward that, but the mix of local/remote SSH sock / gitconfig is not configurable
        // maybe could be an option in the devcontainer config? To say which source to use for each?
        const sock = sshAuthSock ?? process.env.SSH_AUTH_SOCK;
        if (!sock) {
            getLogSink().info("ssh-agent-relay: SSH_AUTH_SOCK env not set, skipping");
            return undefined;
        }
        // dobby is a free elf!

        const nodeBin = path.posix.join(this.getRemoteHomeDir(), consts.SERVER_DIR, "bin", this.productJson.commit, "node");
        const containerName = this.getContainerName();

        try {
            const sockPath = sshAgent.sshAgentSockPath();
            const bridgeScript = remoteScript
              ?? await fs.readFile(SSH_RELAY_SCRIPT_LOCATION, { encoding: "utf-8" }) + "\nmain();";

            getLogSink().debug(`ssh-agent-relay: bridge script contents:\n${bridgeScript}\n`);

            const execArgs = this.cc.getExecArgs(containerName, this.remoteEnvProbe, { interactive: true });
            const proc = await getExecCtx().spawn([
                ...this.cmd,
                ...execArgs,
                nodeBin,
                "--input-type=module-typescript",
                "-e", bridgeScript,
                "--",
                `--sock-path=${sockPath}`,
            ], { cwd: this.workspaceFolder });

            const relay = new sshAgent.SshAgentRelay(proc, sock, sockPath);

            let timer: ReturnType<typeof setTimeout>;
            await Promise.race([
                relay.ready.then(() => { clearTimeout(timer); }),
                new Promise<never>((_, reject) => {
                    timer = setTimeout(() => { reject(new Error("bridge startup timeout")); }, 10_000);
                }),
            ]);

            getLogSink().info("ssh-agent-relay: started");
            return relay;
        }
        catch (e: unknown) {
            getLogSink().error(`ssh-agent-relay: ${fmtErr(e)}`);
            return undefined;
        }
    }

    public getRemoteHomeDir() {
        const homeDir = this.remoteEnvProbe.HOME;
        if (!homeDir) {
            throw new InternalError("HOME env var unset on remote! HOME must be set");
        }
        return homeDir;
    }

    public async dispose() {
        // TODO: handle shutdown in installServer.sh
    }
}

function getInstallError(res: { exit: number | string, stdout: string, stderr: string }) {
    getLogSink().debug(`installServer: full install script output:\n${res.stdout}\nstderr:\n${res.stderr}`);
    return server.formatInstallError(res);
}

/**
 * docker and podman have slightly different schemas, so normalize it
 * into podman's version
 * @param json from <engine> inspect
 * @returns ImageInspectResult which is a subset of podman's form
 */
function normalizeImageInspect(json: string): ImageInspectResult {
    interface DockerImageInspectResult {
        Config: {
            User: string,
        },
    }

    // podman has the image user at the top level and in Config.User
    // docker only in Config.User, last checked verified podman 5.8.9 and docker 29.9.3
    const data = JSON.parse(json.trim()) as unknown;
    const parsed = data as ImageInspectResult;

    parsed.User = parsed.User || (data as Partial<DockerImageInspectResult>).Config?.User;
    return parsed;
}

/**
 *
 * @param workspaceFolder
 * @returns `undefined` if container doesn't exist. Otherwise supported labels {@link ContainerLabels}
 */
export async function queryContainerLabels(cc: ContainerConfig): Promise<ContainerLabels | undefined> {
    const cmd = getEngineCmd(await getExecCtx().getSettings());
    const containerName = ContainerConfig.getContainerName(cc.workspaceFolder);

    const res = await run([
        ...cmd,
        "container", "inspect", containerName,
        "--format", "{{json .Config.Labels}}",
    ], { cwd: cc.workspaceFolder });

    if (res.exit !== 0) { return undefined; }

    const labels = (JSON.parse(res.stdout.trim()) ?? {}) as Record<string, string>;

    if (ContainerLabelNames.ConfigId in labels) {
        return {
            configId: labels[ContainerLabelNames.ConfigId],
            configVersion: parseInt(labels[ContainerLabelNames.ConfigVersion] ?? "0"),
            workspaceId: labels[ContainerLabelNames.WorkspaceId],
        };
    }
    else {
        return undefined;
    }
}

export async function readStage2Dockerfile() {
    return await fs.readFile(STAGE2_DOCKERFILE_LOCATION, { encoding: "utf-8" });
}

/**
 * The env (without `remoteEnv` from devcontainer.json) to inject into the process
 * Adds PATH from the login shell too, so non-login exec-ed procs get these envs too.
 *
 * returned vals are validated: removes `PWD` and invalid env keys with {@link isValidRemoteEnvName}
 */
export function getProcInjectedEnv(probe: Record<string, string>, containerBasePATHEnv: string | undefined, rootUser: boolean): Record<string, string> {
    const ret: Record<string, string> = {};
    for (const [k, v] of Object.entries(probe)) {
        if (k === "PWD" || !isValidRemoteEnvName(k)) { continue; }
        ret[k] = v;
    }

    if (ret.PATH && containerBasePATHEnv) {
        ret.PATH = mergePaths(ret.PATH, containerBasePATHEnv, rootUser);
    }
    return ret;
}

/**
 * Env file wrapper run as `sh <file> <cmd...>`: sets and unsets remoteEnv, then `exec`s the command
 */
export function generateEnvfile(envsToInject: Record<string, string>, envsToRemove: string[]): string {
    const envSetLines = Object.entries(envsToInject)
        .map(([k, v]) => `export ${k}=${utils.shellEscape(v)}`);
    const envUnsetLines = envsToRemove
        .map(e => `unset ${e}`);

    return [
        "#!/bin/sh",
        "# This file serves as a wrapper to inject new envs that a user",
        "# specifies, as a way to prevent docker exec --env <val>... from",
        "# showing up in cmdline (/proc/*/cmdline) and ps",
        "",
        ...envSetLines,
        ...envUnsetLines,
        "",
        "exec \"$@\"",
        "", // final newline
    ].join("\n");
}

export function xdgConfigHome(env: Record<string, string | undefined>) {
    if (!env.HOME) {
        throw new InternalError("HOME env var not present");
    }

    return env.XDG_CONFIG_HOME || `${env.HOME}/.config`;
}

export function getGitConfig(env: Record<string, string | undefined>) {
    if (!env.HOME) {
        throw new InternalError("HOME env var not present");
    }

    return [
        `${env.HOME}/.gitconfig`,
        `${xdgConfigHome(env)}/git/config`,
    ];
}
