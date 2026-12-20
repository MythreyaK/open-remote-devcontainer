import * as path from "node:path";
import * as crypto from "node:crypto";

import * as schema from "../parser/schema";
import { ConfigError, InternalError } from "../extension/error";
import { HostUserInfo } from "../common/utils";
import { getExtensionId, CONTAINER_CONFIG_VERSION, CONTAINER_NAME_PREFIX, EXTENSION_ID } from "../common/constants";
import { getWorkspaceId } from "../extension/workspace";
import { getEnvFilePath } from "../remote/runtime";

const USERNS_CONFLICT_FLAGS = ["--userns", "--uidmap", "--gidmap"];

export interface ExecOpts {
    tty?: boolean,
    workdir?: string,
    interactive?: boolean,
    withRemoteEnv?: boolean,
};

export enum LifecycleCmd {
    onCreate = "onCreate",
    updateContent = "updateContent",
    postCreate = "postCreate",
    postStart = "postStart",
    postAttach = "postAttachCommand",
}

export enum UserNsOpt {
    auto = "auto",
    host = "host",
    keepId = "keep-id",
    nomap = "nomap",
};

enum MountOptKind {
    NoCopy = "nocopy",
    Readonly = "readonly",
    ReadWrite = "readwrite",
    Overlay = "overlay",
    Relabel = "relabel",
    Consistency = "consistency",
    BindPropagation = "propagation",
    Other = "other", // unknown
}

interface ResolvedWorkspace {
    /** container path to open and `cwd` for lifecycle commands, same as `${containerWorkspaceFolder}` */
    workspaceFolder: string,

    /** `--mount` spec for the workspace specified in the config.
     * * `undefined`: Config `workspaceMount=""`; user explicitly declined a mount
     * * default: `"source=<localWsf>,target=/workspaces/<localWsf basename>,type=bind"`
     * * TODO: git worktree and git root support */
    workspaceMount: string | undefined,

    /** Source of the `workspaceMount`: The host path mounted in the container at `mountTarget`.
     *
     * Usually, it is the same as `localWsf` or local workspace folder, but if `workspaceMount` specifies
     * a different directory that isn't the same as localWsf (say user mounts `${localWorkspaceFolder}/..`
     * instead), then `mountSource` comes in handy because
     * ```ts
     * const localRelative = relative(mountSource, someLocalPath);
     * const localPathOnContainer = path.join(mountTarget, localRelative);
     * ```
     * gives where `someLocalPath` appears inside the container. If `localRelative` starts with `..`, then the
     * local path is not in the container with this mount specification (it might with user's other mount spec).
     *
     * `undefined`: when `workspaceMount=""` or when `workspaceMount` source is a volume
     */
    mountSource: string | undefined,

    /** Target of `--mount`, where the local workspace appears in the container */
    mountTarget: string | undefined,
};

export enum ContainerEngine {
    none = "none",
    podman = "podman",
    docker = "docker",
};

export const ContainerLabelNames = {
    ConfigId: `${EXTENSION_ID}.configId`,
    ConfigVersion: `${EXTENSION_ID}.configVersion`,
    WorkspaceId: `${EXTENSION_ID}.workspaceId`,
};

export interface ContainerLabels {
    configId: string,
    configVersion: number,
    workspaceId: string,
};

/**
 * Engine flavor from the `dockerPath` setting's executable name. `podman` or `docker` for
 * now. Anything else (wrappers etc) is `none` which falls back to docker's rules usually.
 * TODO: ask the engine who it claims to be with `--version` instead of relying on the name
 */
export function detectEngine(dockerPath: string): ContainerEngine {
    const e = path.parse(dockerPath).name;
    if (e === "podman") { return ContainerEngine.podman; }
    if (e === "docker") { return ContainerEngine.docker; }
    return ContainerEngine.none;
}

/**
 * Hash for container and image names
 *
 * Combines
 * * extension `publisher.name` from `package.json` to prevent collisions against
 *   forks or similar workspace hash scheme
 * * {@link CONTAINER_CONFIG_VERSION}: a bump gets a new container (and images). Containers from
 *   other versions are left as-is, and best-effort stop with `stopOtherVersionContainers`,
 *   so an upgrade or downgrade should never touch those (in case a user has unsaved data in the
 *   container's filesystem)
 * * local workspace path
 *
 * Not the package.json `version` coz dev builds change it per commit. Not {@link getWorkspaceId}
 * either, that one keys logs, global state and the workspaceId label and must stay stable
 *
 * Note: you probably shouldn't use this directly, except for {@link ContainerConfig._getNameId}
 */
export function _getNameHashId(wsf: string, _ver: number = CONTAINER_CONFIG_VERSION.version): string {
    return crypto
        .createHash("sha256")
        .update(`${getExtensionId()}\0${_ver}\0${wsf}`)
        .digest("hex")
        .slice(0, 16);
}

export class ContainerConfig<T extends schema.Config = schema.Config> {
    public readonly cfg: T;
    public readonly workspaceFolder: string;
    public readonly engine: ContainerEngine;
    private readonly cfgPath: string;
    private readonly localEnv: NodeJS.ProcessEnv;
    private readonly resolvedWorkspace: ResolvedWorkspace;
    private readonly customHOMEEnv: string | undefined;

    private constructor(workspaceFolder: string, cfgPath: string, cfg: T, localEnv: NodeJS.ProcessEnv, engine: ContainerEngine) {
        this.cfg = cfg;
        this.workspaceFolder = workspaceFolder;
        this.cfgPath = cfgPath;
        this.engine = engine;
        this.localEnv = localEnv;

        // TODO: normalize mount

        this.resolvedWorkspace = ContainerConfig.resolveWorkspace(this.cfg, this.workspaceFolder, this.localEnv);

        // after resolvedWorkspace, custom `HOME` may use `${containerWorkspaceFolder}`
        this.customHOMEEnv = this.resolveHOMEEnv();
    }

    /**
     * Check for valid custom `HOME` env before exec, so we can show a nice error message before the first
     * engin exec. The parser checks for `${containerEnv:..}` and rejects them. If a custom `HOME` is set
     * in `remoteEnv`, it is passed to all exec as `--env HOME=...` (including the initial env probe) to the
     * engine instead of through the `.env.sh` file, as creating _that_ needs an exec. Using `--env HOME`
     * prevents this bootstrap problem. Also makes deriving other env much easier and simpler
     *
     * `remoteEnv.HOME` not set: no override, so `--env HOME=...` is not passed to the engine. `null` to
     * the env file would unset `HOME` for every wrapped exec, but the daemon and server need a `HOME`.
     * So `null` is rejected by the parser, and here too, just in case
     *
     * Obviously, we don't (and can't) control user doing their own exec
     *
     * TODO: a custom server install dir so the server isn't homeless when HOME is set to null
     * but that would break more things perhaps
     */
    private resolveHOMEEnv(): string | undefined {
        const HOMEEnv = this.cfg.remoteEnv?.HOME;
        if (HOMEEnv === undefined) { return undefined; }
        if (HOMEEnv === null) {
            throw new ConfigError("`remoteEnv.HOME` cannot be null; the server would be `HOME`less");
        }

        const resolved = interpolateLocal(HOMEEnv, this.workspaceFolder, this.getContainerWorkspaceFolder(), this.localEnv);
        // yell at any leftover `${` ... bad substitution
        if (resolved.includes("${") || !path.posix.isAbsolute(resolved)) {
            throw new ConfigError("`remoteEnv.HOME` must resolve to an absolute path: " + `'${HOMEEnv}' -> '${resolved}'`);
        }
        // final sanity check, after resolving all substitutions
        if (/['\n\r]/.test(resolved)) {
            throw new ConfigError("`remoteEnv.HOME` can't contain a single quote or a newline: " + `'${HOMEEnv}' -> ${JSON.stringify(resolved)}`);
        }
        return resolved;
    }

    public static resolveWorkspace(cfg: schema.Config, localWsf: string, localEnv: NodeJS.ProcessEnv = {}): ResolvedWorkspace {
        // if one of workspaceFolder and workspaceMount or neither are set, use
        // defaults or infer the other, even though spec says both must be specified,
        // so do a best-guess of what's reasonable for a combo of options the user
        // might specify

        const localWsBasename = path.parse(localWsf).base;

        const defaultRemoteTarget = `/workspaces/${localWsBasename}`;
        // quoted if the path has a comma or quote
        const defaultWsMount = [
            schema.safeMount("source", localWsf),
            schema.safeMount("target", defaultRemoteTarget),
            "type=bind",
        ].join(",");

        // workspaceFolder and the mount target can use interpolation variables, e.g.
        // /workspaces/${localWorkspaceFolderBasename}. ${containerWorkspaceFolder} is defined
        // by these, so it can't be used in them
        if ((cfg.workspaceMount && cfg.workspaceMount.includes("${containerWorkspaceFolder"))
          || (cfg.workspaceFolder && cfg.workspaceFolder.includes("${containerWorkspaceFolder"))) {
            // This precondition should've been checked in schema parsing
            throw new InternalError("Circular reference: workspaceFolder and workspaceMount cannot use '${containerWorkspaceFolder[Basename]}'");
        }

        const withLocals = (val: string) => interpolateLocal(val, localWsf, "", localEnv);

        // if empty, don't mount workspace
        if (cfg.workspaceMount === "") {
            return {
                // workspaceFolder could be undefined in the config but it's the user's
                // responsibility to ensure this is specified or that the default exists
                // in the container
                workspaceFolder: withLocals(cfg.workspaceFolder ?? defaultRemoteTarget),
                workspaceMount: undefined,
                mountSource: undefined,
                mountTarget: undefined, // can or should we infer this?
            };
        }

        if (cfg.workspaceFolder && !cfg.workspaceMount) {
            // remote location could be a subfolder of the standard mount
            // so don't update workspaceMount or workspaceFolder
            return {
                workspaceFolder: withLocals(cfg.workspaceFolder),
                workspaceMount: defaultWsMount,
                mountSource: localWsf,
                mountTarget: defaultRemoteTarget,
            };
        }
        else if (cfg.workspaceMount && !cfg.workspaceFolder) {
            const remoteWsf = schema.extractWorkspaceMountTarget(cfg.workspaceMount);
            const mountSource = schema.extractWorkspaceMountSource(cfg.workspaceMount);
            return {
                workspaceFolder: withLocals(remoteWsf),
                workspaceMount: cfg.workspaceMount,
                mountSource: (mountSource !== undefined) ? withLocals(mountSource) : undefined,
                mountTarget: withLocals(remoteWsf),
            };
        }
        else if (cfg.workspaceMount && cfg.workspaceFolder) {
            const remoteWsf = schema.extractWorkspaceMountTarget(cfg.workspaceMount);
            const mountSource = schema.extractWorkspaceMountSource(cfg.workspaceMount);
            return {
                workspaceFolder: withLocals(cfg.workspaceFolder),
                workspaceMount: cfg.workspaceMount,
                mountSource: (mountSource !== undefined) ? withLocals(mountSource) : undefined,
                mountTarget: withLocals(remoteWsf),
            };
        }
        else {
            return {
                workspaceFolder: defaultRemoteTarget,
                workspaceMount: defaultWsMount,
                mountSource: localWsf,
                mountTarget: defaultRemoteTarget,
            };
        }
    }

    static create<T extends schema.Config>(workspacePath: string, cfgPath: string, cfg: T, localEnv: NodeJS.ProcessEnv = process.env, { engine = ContainerEngine.none }: { engine?: ContainerEngine } = {}): ContainerConfig<T> {
        return new ContainerConfig(workspacePath, cfgPath, cfg, localEnv, engine);
    }

    public isImageBased(): this is ContainerConfig<schema.ImageDevcontainer> {
        return schema.isImageBased(this.cfg);
    }

    public isDockerfileBased(): this is ContainerConfig<schema.DockerfileDevcontainer> {
        return schema.isDockerfileBased(this.cfg);
    }

    public getBuildCmd(this: ContainerConfig<schema.DockerfileDevcontainer>, { noCache = false }: { noCache?: boolean } = {}): string[] {
        return [
            "build",
            ...(noCache ? ["--pull", "--no-cache"] : this.getCacheFromArgs()),
            ...this.getBuildArgs(),
            "-t", this.getStage1ImageName(),
            "-f", this.getResolvedDockerfilePath(),
            ...(this.cfg.build.target ? ["--target", this.cfg.build.target] : []),
            ...this.cfg.build.options,
            this.getResolvedBuildcontextDir(),
        ].filter(Boolean)
            .map(e => this._interpol(e));
    }

    public getStage2BuildCmd(hostUserInfo: HostUserInfo, imgUser: string | undefined, { noCache = false }: { noCache?: boolean } = {}): string[] {
        return [
            "build",
            // stage2 source is always local, so no --pull here
            ...(noCache ? ["--no-cache"] : []),
            ...this.getStage2BuildArgs(hostUserInfo, imgUser),
            ...this.addLabels(),
            "-t", this.getStage2ImageName(),
            "-f", "-", // read from stdin
            this.workspaceFolder,
        ].filter(Boolean);
    }

    public getRunCreateCmd(imageName: string, containerName: string, opts: { extraArgs?: string[], remoteUser?: string } = {}): string[] {
        // TODO: handle overrideCmd
        return [
            "run",
            "-d",
            "--name",
            containerName,
            ...this.addRemoteUser(),
            ...this.addAppPorts(),
            ...this.addMounts(),
            ...this.addWorkspaceMount(this.engine === ContainerEngine.podman),
            ...this.addContainerEnv(),
            ...this.addCaps(),
            ...this.addSecurityOpts(),
            ...this.addLabels(),
            ...(this.cfg.privileged ? ["--privileged"] : []),
            ...(this.cfg.init ? ["--init"] : []),
            ...this.addUserNsOpts(this.engine === ContainerEngine.podman, opts.remoteUser),
            "--entrypoint",
            this.getShell(),
            ...this.addRunArgs(opts.extraArgs ?? []), // must come last, so user can apply overrides
            imageName,
            //
            "-c",
            'trap "echo Got signal, exiting...; exit 0" SIGINT SIGTERM; while sleep 600 & wait $! ; do : ; done',
        ].filter(Boolean)
            .map(e => this._interpol(e));
    }

    private addUserNsOpts(isPodman: boolean, remoteUser?: string) {
        const conflictFlags = (this.cfg.runArgs.some(a => USERNS_CONFLICT_FLAGS.some(f => a.startsWith(f))));
        return [isPodman && remoteUser !== "root" && !conflictFlags ? `--userns=${UserNsOpt.keepId}` : ""];
    }

    public getConfigLabel(): string {
        return `${ContainerLabelNames.ConfigId}=${this.getConfigId()}`;
    }

    static getWorkspaceIdLabel(workspace: string): string {
        return `${ContainerLabelNames.WorkspaceId}=${getWorkspaceId(workspace)}`;
    }

    // used to suggest a rebuild
    static getConfigVersionLabel(): string {
        return `${ContainerLabelNames.ConfigVersion}=${CONTAINER_CONFIG_VERSION.version}`;
    }

    public getContainerName(): string {
        return ContainerConfig.getContainerName(this.workspaceFolder);
    }

    public getStage1ImageName(this: ContainerConfig<schema.DockerfileDevcontainer>): string {
        // do not resolve symlinks
        // const safeImgName = this.workspacePath.replaceAll('/[^a-z0-9.-]', '-');
        return ContainerConfig._getStage1ImageName(this.workspaceFolder);
    }

    public getStage2ImageName(): string {
        return ContainerConfig._getStage2ImageName(this.workspaceFolder);
    }

    public getLocalEnv(): Record<string, string | undefined> {
        return this.localEnv;
    }

    public addLabels(): string[] {
        return [
            "--label", this.getConfigLabel(),
            "--label", ContainerConfig.getWorkspaceIdLabel(this.workspaceFolder),
            "--label", ContainerConfig.getConfigVersionLabel(),
        ];
    }

    public getExecArgs(containerId: string, _remoteEnvProbe: NodeJS.ProcessEnv, { workdir, tty = false, interactive = false, withRemoteEnv = true }: ExecOpts = {}): string[] {
        return [
            "exec",
            ...(workdir ? ["--workdir", workdir] : []),
            ...this.addRemoteUser(),
            // remoteEnv.HOME on every exec, also without remoteEnv (env probe, env file write):
            // one HOME for the probe, the server dir and the user's processes
            ...(this.customHOMEEnv !== undefined ? ["--env", `HOME=${this.customHOMEEnv}`] : []),
            // ...(withRemoteEnv ? this.addRemoteEnv(remoteEnvProbe) : []),
            (tty ? "-t" : ""),
            (interactive ? "-i" : ""),
            containerId,
            // "sh" fills $0, the command after it lands in "$@"
            ...(withRemoteEnv ? ["sh", "-c", `exec sh "${getEnvFilePath()}" "$@"`, "sh"] : []),
            // ...(withRemoteEnv ? this.getUnsetRemoteEnvArgs() : []),
        ].filter(Boolean);
    }

    public getUserEnvProbeArgs(): string[] {
        switch (this.cfg.userEnvProbe) {
            case "none": return [this.getShell()];
            case "loginShell": return [this.getShell(), "-l"];
            case "interactiveShell": return [this.getShell(), "-i"];
            case "loginInteractiveShell": return [this.getShell(), "-il"];
        }
        return [this.getShell(), "-il"];
    }

    public getResolvedRemoteUser(imageUser: string | undefined) {
        return this.cfg.remoteUser
          ?? this.cfg.containerUser
          ?? imageUser
          ?? "root";
    }

    public getResolvedBuildcontextDir(this: ContainerConfig<schema.DockerfileDevcontainer>): string {
        const cfgDir = path.dirname(this.cfgPath);
        const ret = this._interpol(this.cfg.build.context);
        return path.resolve(cfgDir, ret);
    }

    public getResolvedDockerfilePath(this: ContainerConfig<schema.DockerfileDevcontainer>): string {
        const cfgDir = path.dirname(this.cfgPath);
        const ret = this._interpol(this.cfg.build.dockerfile);
        return path.resolve(cfgDir, ret);
    }

    private getCacheFromArgs(this: ContainerConfig<schema.DockerfileDevcontainer>): string[] {
        const cf = this.cfg.build.cacheFrom;
        if (!cf) { return []; }
        const images = Array.isArray(cf) ? cf : [cf];
        return images.flatMap(img => ["--cache-from", img]);
    }

    private getBuildArgs(this: ContainerConfig<schema.DockerfileDevcontainer>): string[] {
        if (schema.isDockerfileBased(this.cfg)) {
            const args = this.cfg.build.args ?? {};
            return Object.entries(args).flatMap(([k, v]) => ["--build-arg", `${k}=${v}`]);
        }
        return [];
    }

    private getStage2BuildArgs(hostUserInfo: HostUserInfo, imageUser: string | undefined): string[] {
        const imageName = (() => {
            if (this.isImageBased()) { return this.cfg.image; }
            else if (this.isDockerfileBased()) { return this.getStage1ImageName(); }
            else {
                throw new InternalError("getStage2BuildArgs: Unhandled image-name branch");
            }
        })();

        // priority order
        const username = this.getResolvedRemoteUser(imageUser);

        return [
            "--build-arg", `UPDATE_REMOTE_UID=${this.cfg.updateRemoteUserUID}`,
            "--build-arg", `BASE_IMAGE=${imageName}`,
            "--build-arg", `HOST_UID=${hostUserInfo.uid}`,
            "--build-arg", `HOST_GID=${hostUserInfo.gid}`,
            "--build-arg", `HOST_USERNAME=${username}`,
        ];
    }

    private addAppPorts(): string[] {
        if (!this.cfg.appPort) {
            return [];
        }

        const ret: string[] = [];
        if (Array.isArray(this.cfg.appPort)) {
            for (const port of this.cfg.appPort) {
                ret.push("-p", `${port}`);
            }
        }
        else {
            ret.push("-p", `${this.cfg.appPort}`);
        }

        return ret;
    }

    private addContainerUser(): string[] {
        if (this.cfg.containerUser) { return ["-u", this.cfg.containerUser]; }
        else { return []; /* uses container's default USER, empty items are filtered */ }
    }

    private addRemoteUser(): string[] {
        if (this.cfg.remoteUser) { return ["-u", this.cfg.remoteUser]; }
        else { return this.addContainerUser(); }
    }

    private addSecurityOpts(): string[] {
        return this.cfg.securityOpt.flatMap(s => ["--security-opt", s]);
    }

    private addCaps(): string[] {
        return this.cfg.capAdd.flatMap(c => ["--cap-add", c]);
    }

    private addRunArgs(extraArgs: string[]): string[] {
        return [...extraArgs, ...this.cfg.runArgs];
    }

    /**
     * per spec, `workspaceFolder`: the container path to open the window to, and `cwd` for lifecycle commands
     */
    public getContainerWorkspaceFolder(): string {
        return this.resolvedWorkspace.workspaceFolder;
    }

    /**
     * where the local workspace is mounted in the container.
     *
     * @returns `undefined` if no target mount (user explicitly asked with `workspaceMount: ""`)
     */
    public getWorkspaceMountTarget(): string | undefined {
        return this.resolvedWorkspace.mountTarget;
    }

    /**
     * Source location that is mounted in the container.
     *
     * @returns `undefined`: if no source bind-mount (user explicitly asked with `workspaceMount: ""`),
     * or mount source is a volume
     */
    public getWorkspaceMountSource(): string | undefined {
        return this.resolvedWorkspace.mountSource;
    }

    private addWorkspaceMount(relabel: boolean): string[] {
        const mount = this.resolvedWorkspace.workspaceMount;
        if (mount === undefined) { return []; }

        // Relabel only the inferred default mount. A user-provided workspaceMount is passed as-is
        if (!this.cfg.workspaceMount) { return ["--mount", `${mount}${relabel ? ",relabel=shared" : ""}`]; }
        // interpolate here for mount specifically (when the main call already does interpolation),
        // because we need to handle mount escaping (which isn't the usual escaping) if the
        // interpolated paths contain comma or quotes
        // TODO: remove top-level interpolation and handle it per-option?
        else { return ["--mount", this.interpolateMountSpec(mount)]; }
    }

    private addMounts(): string[] {
        const ret: string[] = [];

        if (this.cfg.mounts) {
            for (const mount of this.cfg.mounts) {
                if (typeof mount === "string") {
                    // interpolate here for mount specifically (when the main call already does interpolation),
                    // because we need to handle mount escaping (which isn't the usual escaping) if the
                    // interpolated paths contain comma or quotes
                    // TODO: remove top-level interpolation and handle it per-option?
                    ret.push("--mount", this.interpolateMountSpec(mount));
                }
                else {
                    if (mount.type === "bind" && !mount.source) {
                        throw new ConfigError("Bind mount requires both source and target");
                    }

                    // Both the check for the ':' in the path (for -v) and quotes (for --mount)
                    // need the real paths, so interpolate first
                    const mnt = this.interpolateMount(mount);

                    const args = mountArgs(mnt, this.engine);
                    if (args === undefined) {
                        const mntInfo = [
                            mnt.source,
                            mnt.target,
                        ].filter(Boolean).join(" -> ");

                        throw new ConfigError(
                            `Cannot use ${mntInfo} with options '${mnt.options}' on ${this.engine}:`
                            + " `--mount` does not support these options and fallback `-v` does not support"
                            + " `:` in paths, or volumes without a source.",
                        );
                    }

                    ret.push(...args);
                }
            }
        }

        return ret;
    }

    public getResolvedRemoteEnv(remoteEnvsProbe: NodeJS.ProcessEnv): Record<string, string> {
        const ret: Record<string, string> = {};

        for (const [k, v] of Object.entries(this.cfg.remoteEnv ?? {})) {
            if (v === null) {
                // Note: can't unset env from here ... handled with env -u in exec
            }
            else {
                ret[k] = interpolateContainer(v, this.workspaceFolder, this.getContainerWorkspaceFolder(), this.localEnv, remoteEnvsProbe);
            }
        }
        return ret;
    }

    /**
     *
     * @returns all ENVs as a list that have undefined / null values
     */
    public getUnsetRemoteEnvs(): string[] {
        const unsetEnvs = Object.entries(this.cfg.remoteEnv ?? {})
            .filter(([_, v]) => v === null)
            .flatMap(([k, _]) => [k]);

        return unsetEnvs;
    }

    /**
     *
     * @returns env -u ENV1 -u ENV2 for all ENVs that have undefined / null values
     *          To be used with docker exec <container> env -u ENV ... <cmd>
     */
    public getUnsetRemoteEnvArgs(): string[] {
        const unsetEnvs = this.getUnsetRemoteEnvs();

        if (unsetEnvs.length > 0) { return ["env", ...unsetEnvs.flatMap(k => ["-u", k])]; }
        else { return []; }
    }

    // unused since remoteEnv moved to the env file wrapper (see ContainerState.writeEnvfile)
    // private addRemoteEnv(remoteEnvsProbe: NodeJS.ProcessEnv): string[] {
    //     const ret: string[] = [];
    //
    //     for (const [k, v] of Object.entries(this.getResolvedRemoteEnv(remoteEnvsProbe))) {
    //         ret.push("--env", `${k}=${v}`);
    //     }
    //     return ret;
    // }

    /**
     * @returns true if any remoteEnv value interpolates `${containerEnv:...}`, i.e. the resolved
     *          remoteEnv depends on the env probe
     */
    public remoteEnvUsesContainerEnv(): boolean {
        return Object.values(this.cfg.remoteEnv ?? {})
            .some(v => typeof v === "string" && v.includes("${containerEnv:"));
    }

    public getResolvedContainerEnv(): Record<string, string> {
        const ret: Record<string, string> = {};
        for (const [k, v] of Object.entries(this.cfg.containerEnv ?? {})) {
            ret[k] = this._interpol(v);
        }
        return ret;
    }

    private addContainerEnv(): string[] {
        return Object.entries(this.getResolvedContainerEnv())
            .flatMap(([k, v]) => ["--env", `${k}=${v}`]);
    }

    private getShell(): string {
        // TODO: supporrt other shells
        return "bash";
    }

    // private getRunInBash(args: string[]): string[] {
    //     return [this.getShell(), ...args];
    // }

    // reference: https://containers.dev/implementors/json_reference/
    public getConfigId(): string {
        const items = JSON.stringify([
            // image / build
            "image" in this.cfg ? this.cfg.image : "",
            "build" in this.cfg ? this.cfg.build : "",

            // container creation
            this.cfg.name ?? "",
            this.cfg.runArgs,
            this.cfg.workspaceFolder ?? "",
            this.cfg.workspaceMount,
            this.cfg.mounts ?? "",
            this.cfg.containerEnv ?? "",
            this.cfg.containerUser ?? "",
            this.cfg.updateRemoteUserUID,
            this.cfg.overrideCommand,
            this.cfg.init,
            this.cfg.privileged,
            this.cfg.capAdd,
            this.cfg.securityOpt,
            this.cfg.appPort ?? "",

            // lifecycle
            this.cfg.initializeCommand ?? "",
            this.cfg.onCreateCommand ?? "",
            this.cfg.updateContentCommand ?? "",
            this.cfg.postCreateCommand ?? "",
            this.cfg.postStartCommand ?? "",
            this.cfg.postAttachCommand ?? "",

            // session (reconnect-only, but still part of config identity)
            this.cfg.remoteEnv ?? "",
            this.cfg.remoteUser ?? "",

            // not yet supported
            // this.cfg.features ?? "",
            // this.cfg.overrideFeatureInstallOrder ?? "",
            // this.cfg.hostRequirements ?? "",
            // this.cfg.waitFor ?? "",
            // this.cfg.portsAttributes ?? "",
            // this.cfg.otherPortsAttributes ?? "",
        ]);

        return crypto
            .createHash("sha256")
            .update(items)
            .digest("hex")
            .slice(0, 16);
    }

    public getInitializeCmd(): string[] | undefined {
        const cmd = this.cfg.initializeCommand;
        if (!cmd || cmd.length === 0) { return undefined; }
        else {
            if (typeof cmd === "string") { return ["/bin/sh", "-c", cmd]; }
            else if (Array.isArray(cmd)) { return cmd; }
        }

        return undefined;
    }

    public getLifecycleCmd(cmdType: LifecycleCmd): Record<string, string[]> {
        const cmd = (() => {
            switch (cmdType) {
                case LifecycleCmd.onCreate: return this.cfg.onCreateCommand;
                case LifecycleCmd.updateContent: return this.cfg.updateContentCommand;
                case LifecycleCmd.postCreate: return this.cfg.postCreateCommand;
                case LifecycleCmd.postStart: return this.cfg.postStartCommand;
                case LifecycleCmd.postAttach: return this.cfg.postAttachCommand;
            }
        })();

        return ContainerConfig.normalizeLifecycleCmd(cmd);
    }

    static normalizeLifecycleCmd(args: schema.Cmd | undefined): Record<string, string[]> {
        if (!args || (Array.isArray(args) && args.length === 0)) { return {}; }

        if (typeof args === "string") {
            if (args === "") { return {}; }
            return { string: ["/bin/sh", "-c", args] };
        }
        else if (Array.isArray(args)) {
            return { array: args };
        }
        else {
            const entries = Object.entries(args);
            const mapped = entries
                .filter(([, v]) => v !== "" && !(Array.isArray(v) && v.length === 0))
                // get a [key, transformed(value)] so that we
                // can pair them back again in the end with fromEntries
                .map(([k, v]) => [
                    k,
                    Object.values(this.normalizeLifecycleCmd(v))[0],
                ]);
            return Object.fromEntries(mapped) as Record<string, string[]>;
        }
    }

    /**
     * You probably shouldn't use this directly, you probably need {@link getContainerName}
     * yes I know I wrote this for myself
     */
    public static _getNameId(wsf: string): string {
        return `${CONTAINER_NAME_PREFIX}-${_getNameHashId(wsf)}`;
    }

    public static getContainerName(wsf: string): string {
        return ContainerConfig._getNameId(wsf);
    }

    /**
     * Only for use in tests. Not to be used directly
     */
    public static _getStage1ImageName(wsf: string): string {
        return ContainerConfig._getNameId(wsf);
    }

    /**
     *
     * Only for use in tests. Not to be used directly
     */
    public static _getStage2ImageName(wsf: string): string {
        return `${ContainerConfig._getStage1ImageName(wsf)}-uid`;
    }

    // 🚓 wee-woo-wee-woo
    private _interpol(val: string) {
        return interpolateLocal(val, this.workspaceFolder, this.getContainerWorkspaceFolder(), this.localEnv);
    }

    /**
     * A user's `--mount` spec can't be interpolated and escaped correctly as a single string, as
     * mount options have different escaping rules. Un-escaped commas and quotes in the interpolated
     * values become bad options. So split the user-provided options first, interpolate the parts,
     * re-quote with {@link schema.safeMount}, and then `.join(",")` them.
     *
     * The top-level call {@link getRunCreateCmd} interpolates again, which should be fine, but
     * TODO: should perhaps keep interpolation to all the direct calls that getRunCreateCmd uses.
     */
    private interpolateMountSpec(mnt: string): string {
        return schema
            .splitMountOpts(mnt)
            .map((opt) => {
                const eq = opt.indexOf("=");
                if (eq === -1) {
                    return this._interpol(opt);
                }
                else {
                    const optName = opt.slice(0, eq);
                    const optValInterp = this._interpol(opt.slice(eq + 1));
                    return schema.safeMount(optName, optValInterp);
                }
            })
            .join(",");
    }

    /** source and target with `${localWorkspaceFolder}` etc. interpolated, before checks and quoting */
    private interpolateMount(mount: schema.Mount): schema.Mount {
        return {
            ...mount,
            ...(mount.source !== undefined ? { source: this._interpol(mount.source) } : {}),
            target: this._interpol(mount.target),
        };
    }
}

export function interpolateLocal(val: string, localWorkspace: string, remoteWorkspace: string, localEnv: NodeJS.ProcessEnv) {
    const varsRemoved = interpolateVars(val, localWorkspace, remoteWorkspace);
    return interpolateEnv(varsRemoved, localEnv, "localEnv");
}

export function interpolateContainer(val: string, localWorkspace: string, remoteWorkspace: string, localEnv: NodeJS.ProcessEnv, remoteEnv: NodeJS.ProcessEnv) {
    const varsRemoved = interpolateVars(val, localWorkspace, remoteWorkspace);
    const localEnvRemoved = interpolateEnv(varsRemoved, localEnv, "localEnv");
    const remoteEnvRemoved = interpolateEnv(localEnvRemoved, remoteEnv, "containerEnv");
    return remoteEnvRemoved;
}

export function interpolateVars(val: string, localWorkspace: string, remoteWorkspace: string) {
    const localWorkspaceBasename = path.parse(localWorkspace).base;
    const remoteWorkspaceBasename = path.parse(remoteWorkspace).base;

    // fun js footgun! check changes in commit `1ba17ed` and `utils.test.ts` for info
    return val
        .replaceAll("${localWorkspaceFolder}", () => localWorkspace)
        .replaceAll("${containerWorkspaceFolder}", () => remoteWorkspace)
        .replaceAll("${localWorkspaceFolderBasename}", () => localWorkspaceBasename)
        .replaceAll("${containerWorkspaceFolderBasename}", () => remoteWorkspaceBasename);
}

export function interpolateEnv(envStr: string, procEnv: NodeJS.ProcessEnv, envHook: "localEnv" | "containerEnv") {
    const regExp = new RegExp(`\\$\{${envHook}:([^}]+)}`, "g");
    const matches = Array.from(envStr.matchAll(regExp));

    let ret = envStr;
    for (const match of matches) {
        const [varName, defaultValue, ...rest] = match[1].split(":");

        if (varName in procEnv) {
            const envValue = procEnv[varName] ?? "";
            ret = ret.replaceAll(match[0], () => envValue);
        }
        else {
            const varValue = [defaultValue, ...rest].join(":");
            ret = ret.replaceAll(match[0], () => varValue);
        }
    }
    return ret;
}

/**
 * A mount option by meaning, independent of the way it specified via `--mount` or `-v`
 *
 * The way they are specified changes b/w --mount and -v, but consistent across docker
 * and podman. So the user can write either, and {@link mountArgs} specifies it based on
 * the chosen flag.
 *
 * Obviously, this is best effort and not a list of all supported options. Any unknown option
 * is passed through as-is and the engine reports what it doesn't know.
 *
 * TODO: but would be nice to support most common ones
 */
type MountOpt =
  | { kind: MountOptKind.NoCopy }
  | { kind: MountOptKind.Readonly }
  | { kind: MountOptKind.ReadWrite }
  | { kind: MountOptKind.Overlay }
  | { kind: MountOptKind.Relabel, value: "z" | "Z" }
  | { kind: MountOptKind.Consistency, value: string }
  | { kind: MountOptKind.BindPropagation, value: string }
  | { kind: MountOptKind.Other, value: string };

const PROPAGATION = ["shared", "rshared", "slave", "rslave", "private", "rprivate"];
const CONSISTENCY = ["consistent", "cached", "delegated"];

/** Parse user's `mounts: [ {... option: "opts" } ]` into {@link MountOpt}
 * @param schema.Mount.options
 * @returns MountOpt
 */
function parseUserMountOpt(opt: string): MountOpt {
    // TODO: handle other common opts

    const eq = opt.indexOf("=");
    const [key, value] = eq === -1 ? [opt, undefined] : [opt.slice(0, eq), opt.slice(eq + 1)];

    if (opt === "O") { return { kind: MountOptKind.Overlay }; }
    if (opt === "z" || opt === "relabel=shared") { return { kind: MountOptKind.Relabel, value: "z" }; }
    if (opt === "rw" || opt === "readonly=false") { return { kind: MountOptKind.ReadWrite }; }
    if (opt === "Z" || opt === "relabel=private") { return { kind: MountOptKind.Relabel, value: "Z" }; }
    if (opt === "nocopy" || opt === "volume-nocopy") { return { kind: MountOptKind.NoCopy }; }
    if (opt === "ro" || opt === "readonly" || opt === "readonly=true") { return { kind: MountOptKind.Readonly }; }

    if (PROPAGATION.includes(opt)) { return { kind: MountOptKind.BindPropagation, value: opt }; }
    if (key === "bind-propagation" && value !== undefined && PROPAGATION.includes(value)) {
        return { kind: MountOptKind.BindPropagation, value };
    }

    if (CONSISTENCY.includes(opt)) { return { kind: MountOptKind.Consistency, value: opt }; }
    if (key === "consistency" && value !== undefined && CONSISTENCY.includes(value)) {
        return { kind: MountOptKind.Consistency, value };
    }

    return { kind: MountOptKind.Other, value: opt };
}

/** option specification for `-v`, the same for docker and podman */
function asVolumeOpt(opt: MountOpt): string {
    switch (opt.kind) {
        case MountOptKind.NoCopy: return "nocopy";
        case MountOptKind.Readonly: return "ro";
        case MountOptKind.ReadWrite: return "rw";
        case MountOptKind.Overlay: return "O";
        case MountOptKind.Relabel: return opt.value;
        case MountOptKind.Consistency: return opt.value;
        case MountOptKind.BindPropagation: return opt.value;
        case MountOptKind.Other: return opt.value;
    }
}

/**
 * option specification for `--mount`
 *
 * `undefined` if the engine's --mount can't express it. e.g., docker has no SELinux
 * `relabel`; podman has no `nocopy`; neither have overlay `O`.
 *
 * Undetected engines (`none`) get docker's rules, the stricter ones
 */
function asMountOpt(opt: MountOpt, engine: ContainerEngine): string | undefined {
    const podman = engine === ContainerEngine.podman;
    switch (opt.kind) {
        case MountOptKind.NoCopy: return podman ? undefined : "volume-nocopy";
        case MountOptKind.Readonly: return "ro";
        case MountOptKind.ReadWrite: return "readonly=false"; // docker's --mount has no "rw"
        case MountOptKind.Overlay: return undefined;
        case MountOptKind.Relabel: return podman ? opt.value : undefined;
        case MountOptKind.Consistency: return `consistency=${opt.value}`;
        case MountOptKind.BindPropagation: return `bind-propagation=${opt.value}`;
        case MountOptKind.Other: return opt.value;
    }
}

/**
 * Which flag to use with docker for a given {@link schema.Mount}
 *
 * docker `--mount` can't relabel SELinux (`z`/`Z`) and uses other names for `-v`'s short
 * options (`rslave`, `nocopy`, `cached`, ...). So returns
 * * `--mount`: no options, or only `ro` / `readonly`, paths interpolated and escaped
 *   with {@link schema.safeMount}
 * * `-v`: any other option, if no path has a `:` (a leading Windows drive letter is fine)
 * * `undefined`: any other option AND a `:` in a path, so neither flag works, or volume has no souce
 */
export function mountArgs(mnt: schema.Mount, engine: ContainerEngine): ["--mount" | "-v", string] | undefined {
    const opts = mnt.options ? schema.splitMountOpts(mnt.options).map(parseUserMountOpt) : [];
    const mountOpts = opts.map(o => asMountOpt(o, engine));

    if (mountOpts.every(o => o !== undefined)) {
        return ["--mount", [
            `type=${mnt.type}`,
            mnt.source ? schema.safeMount("source", mnt.source) : undefined,
            schema.safeMount("target", mnt.target),
            ...mountOpts,
        ].filter(Boolean).join(",")];
    }

    const hasColon = (mnt.source?.replace(/^[A-Za-z]:/, "").includes(":") ?? false) || mnt.target.includes(":");
    if (hasColon || !mnt.source) { return undefined; }

    return ["-v", [mnt.source, mnt.target, opts.map(asVolumeOpt).join(",")].join(":")];
}
