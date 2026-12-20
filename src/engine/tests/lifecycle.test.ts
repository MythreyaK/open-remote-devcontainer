import path from "node:path";
import { spawnSync } from "node:child_process";
import { describe, expect, test } from "vitest";

import * as schema from "../../parser/schema";
import { ContainerConfig, ContainerLabelNames } from "../container";
import { getWorkspaceId } from "../../extension/workspace";

import { generateEnvfile, getProcInjectedEnv } from "../lifecycle";
import { sanityCheck, withDefaults } from "./common";
import { mergePaths } from "../mergePaths";
import { CONTAINER_CONFIG_VERSION } from "../../common/constants";
import { getEnvFilePath } from "../../remote/runtime";
import { ConfigError } from "../../extension/error";

import { initMocks } from "../../tests/common";

initMocks();

const localEnv = {
    APP_PORT: "5040",
    HOME: "/foo/bar",
} as NodeJS.ProcessEnv;

const common = {
    name: "foobar",
    containerUser: "foo",
    appPort: [100, "123:456", "${localEnv:APP_PORT:4040}:${localEnv:FOO_PORT:5012}"],
    mounts: [
        {
            type: "bind",
            source: "${localWorkspaceFolder}",
            target: "${localEnv:HOME:/home/root}/projects/${localWorkspaceFolderBasename}",
        },
        {
            type: "bind",
            source: "/a",
            target: "/b",
        },
        "source=/c,target=/d,type=bind",
    ],
    workspaceMount: "source=${localWorkspaceFolder}/sub-folder,target=/workspace/dir,type=bind,consistency=cached",
    containerEnv: { MY_ENV1: "MY_VAL1=${localEnv:HOME}", HOME: "${localEnv:HOME}" },
    runArgs: ["--device", "/dev/kfd", "--pid", "host"],
    capAdd: ["CAP_BPF", "CAP_CHOWN"],
    securityOpt: ["seccomp=unconfined", "no-new-privileges=true"],
};

const hostUserInfo = {
    uid: 1000,
    gid: 1000,
    name: "username",
};

describe("lifecycle: image", () => {
    const localWsf = "/tmp/dir";
    const localWsfBase = path.parse(localWsf).base;
    const cfgPath = "/tmp/dir/.devcontainer/devcontainer.json";

    const imgCfg = withDefaults({
        ...common,
        image: "ubuntu:24.04",
    });

    test("create cmd: create container cmd", () => {
        const cc = ContainerConfig.create(localWsf, cfgPath, imgCfg, localEnv);
        expect(cc.isImageBased()).toBe(true);
        expect(cc.isDockerfileBased()).toBe(false);

        const createArgs = cc.getRunCreateCmd(imgCfg.image, "foobar").join(" ");
        expect(createArgs)
            .includes("run -d ")
            .includes(" -u foo ")
            .includes(" -p 100 -p 123:456 -p 5040:5012 ")
            .includes(` --mount type=bind,source=${localWsf},target=${localEnv.HOME}/projects/${localWsfBase} `)
            .includes(" --mount type=bind,source=/a,target=/b ")
            .includes(" --mount source=/c,target=/d,type=bind ")
            .includes(" --mount source=/tmp/dir/sub-folder,target=/workspace/dir,type=bind,consistency=cached ")
            .includes(" --env MY_ENV1=MY_VAL1=/foo/bar --env HOME=/foo/bar ")
            .includes(" --device /dev/kfd --pid host ")
            .includes(" --cap-add CAP_BPF --cap-add CAP_CHOWN ")
            .includes(" --security-opt seccomp=unconfined --security-opt no-new-privileges=true ");
    });

    test("create cmd: all mounts, in order, nothing extra", () => {
        // 3 from `mounts` (2 objects, 1 string), then workspaceMount
        const cc = ContainerConfig.create(localWsf, cfgPath, imgCfg, localEnv);
        const args = cc.getRunCreateCmd(imgCfg.image, "foobar");
        const mounts = args.flatMap((a, i) => (
            (a === "--mount" || a === "-v") ? [`${a} ${args[i + 1]}`] : []
        ));

        expect(mounts).toStrictEqual([
            `--mount type=bind,source=${localWsf},target=${localEnv.HOME}/projects/${localWsfBase}`,
            "--mount type=bind,source=/a,target=/b",
            "--mount source=/c,target=/d,type=bind",
            "--mount source=/tmp/dir/sub-folder,target=/workspace/dir,type=bind,consistency=cached",
        ]);
    });

    test("create cmd: single (non-array) appPort", () => {
        const cfgStr = withDefaults({ image: "ubuntu", appPort: "8080" });
        const ccStr = ContainerConfig.create(localWsf, cfgPath, cfgStr, {});
        expect(ccStr.getRunCreateCmd("ubuntu", "test").join(" ")).includes("-p 8080");

        const cfgNum = withDefaults({ image: "ubuntu", appPort: 3000 });
        const ccNum = ContainerConfig.create(localWsf, cfgPath, cfgNum, {});
        expect(ccNum.getRunCreateCmd("ubuntu", "test").join(" ")).includes("-p 3000");
    });

    test("create cmd: --privileged and --init flags", () => {
        const cfg = withDefaults({ image: "ubuntu", privileged: true, init: true });
        const cc = ContainerConfig.create(localWsf, cfgPath, cfg, {});
        const args = cc.getRunCreateCmd("ubuntu", "test").join(" ");
        expect(args).includes("--privileged");
        expect(args).includes("--init");
    });

    test("run cmd: all object mounts use '--mount' by default", () => {
        const cc = ContainerConfig.create(localWsf, cfgPath, imgCfg, localEnv);
        const runArgs = cc.getRunCreateCmd(imgCfg.image, "foobar").join(" ");
        expect(runArgs)
            .includes("run ")
            .includes(` --mount type=bind,source=${localWsf},target=${localEnv.HOME}/projects/${localWsfBase} `)
            .includes(" --mount type=bind,source=/a,target=/b ");
    });

    test("run cmd: string mounts passed as-is", () => {
        const cc = ContainerConfig.create(localWsf, cfgPath, imgCfg, localEnv);
        const runArgs = cc.getRunCreateCmd(imgCfg.image, "foobar").join(" ");
        expect(runArgs)
            .includes("run ")
            .includes(" --mount source=/c,target=/d,type=bind ");
    });
});

describe("lifecycle: dockerfile", () => {
    const localWsf = "/tmp/dir";
    const localWsfBase = path.parse(localWsf).base;
    const cfgPath = "/tmp/dir/.devcontainer/devcontainer.json";

    const dockerfileCfg = withDefaults({
        ...common,
        build: {
            dockerfile: "dockerfile",
            args: { ARG1: "VAL1", ARG2: "${localWorkspaceFolderBasename}", HOMEDIR: "${localWorkspaceFolder}" },
        },
    });

    test("build image cmd", () => {
        const cc = ContainerConfig.create(localWsf, cfgPath, dockerfileCfg, localEnv);
        expect(cc.isImageBased()).toBe(false);
        expect(cc.isDockerfileBased()).toBe(true);

        const buildArgs = cc.getBuildCmd().join(" ");
        expect(buildArgs)
            .includes("build ")
            .includes(`--build-arg ARG1=VAL1 --build-arg ARG2=${localWsfBase} --build-arg HOMEDIR=${localWsf}`)
            .includes(" -f /tmp/dir/.devcontainer/dockerfile ");

        expect(buildArgs.endsWith(" /tmp/dir/.devcontainer")).toBe(true);

        expect(buildArgs).not.includes("--pull");
        expect(buildArgs).not.includes("--no-cache");
    });

    test("build image cmd (noCache)", () => {
        const localWsf = __dirname;
        const localWsfBase = path.parse(localWsf).base;
        const cfgPath = path.join(localWsf, ".devcontainer.json");
        sanityCheck(localWsf, cfgPath);

        const cc = ContainerConfig.create(localWsf, cfgPath, dockerfileCfg, localEnv);
        expect(cc.isImageBased()).toBe(false);
        expect(cc.isDockerfileBased()).toBe(true);

        const stage1 = cc.getBuildCmd({ noCache: true }).join(" ");
        expect(stage1)
            .includes("build ")
            .includes(`--build-arg ARG1=VAL1 --build-arg ARG2=${localWsfBase} --build-arg HOMEDIR=${localWsf}`)
            .includes(" --pull ")
            .includes(" --no-cache ")
            .includes(`-f ${localWsf}/dockerfile`);

        expect(stage1.endsWith(` ${__dirname}`)).toBe(true);

        const stage2 = cc.getStage2BuildCmd(hostUserInfo, "root", { noCache: true }).join(" ");
        expect(stage2)
            .includes("build ")
            .includes(" --no-cache ");

        // stage2 source is always local
        expect(stage2)
            .not.includes(" --pull ");

        expect(stage2.endsWith(` ${__dirname}`)).toBe(true);
    });

    test("build cmd: empty opts defaults noCache to false", () => {
        const cc = ContainerConfig.create(localWsf, cfgPath, dockerfileCfg, localEnv);

        const stage1 = cc.getBuildCmd({}).join(" ");
        const _stage1 = cc.getBuildCmd().join(" ");
        expect(stage1).eq(_stage1);
        expect(stage1).not.includes("--no-cache");
        expect(stage1).not.includes("--pull");

        const stage2 = cc.getStage2BuildCmd(hostUserInfo, "root", {}).join(" ");
        expect(stage2).not.includes("--no-cache");
    });

    test("build cmd: --target flag", () => {
        const cfg = withDefaults({
            build: { dockerfile: "Dockerfile", target: "builder" },
        });
        const cc = ContainerConfig.create(localWsf, cfgPath, cfg, {});
        const args = cc.getBuildCmd().join(" ");
        expect(args).includes(" --target builder ");
    });

    test("build cmd: --cache-from single string", () => {
        const cfg = withDefaults({
            build: { dockerfile: "Dockerfile", cacheFrom: "myregistry/myimage:latest" },
        });
        const cc = ContainerConfig.create(localWsf, cfgPath, cfg, {});
        const args = cc.getBuildCmd().join(" ");
        expect(args).includes(" --cache-from myregistry/myimage:latest ");
        expect(args).not.includes("--no-cache");
    });

    test("build cmd: --cache-from array", () => {
        const cfg = withDefaults({
            build: { dockerfile: "Dockerfile", cacheFrom: ["img1:latest", "img2:v1"] },
        });
        const cc = ContainerConfig.create(localWsf, cfgPath, cfg, {});
        const args = cc.getBuildCmd().join(" ");
        expect(args).includes(" --cache-from img1:latest --cache-from img2:v1 ");
    });

    test("build cmd: --cache-from skipped when noCache", () => {
        const cfg = withDefaults({
            build: { dockerfile: "Dockerfile", cacheFrom: "myregistry/myimage:latest" },
        });
        const cc = ContainerConfig.create(localWsf, cfgPath, cfg, {});
        const args = cc.getBuildCmd({ noCache: true }).join(" ");
        expect(args).includes(" --no-cache ");
        expect(args).includes(" --pull ");
        expect(args).not.includes("--cache-from");
    });

    test("build cmd: no --cache-from when not specified", () => {
        const cfg = withDefaults({
            build: { dockerfile: "Dockerfile" },
        });
        const cc = ContainerConfig.create(localWsf, cfgPath, cfg, {});
        const args = cc.getBuildCmd().join(" ");
        expect(args).not.includes("--cache-from");
    });

    describe("context", () => {
        test("build: implicit context dir", () => {
            const cc = ContainerConfig.create(localWsf, cfgPath, dockerfileCfg, localEnv);
            expect(cc.getResolvedBuildcontextDir()).toBe("/tmp/dir/.devcontainer");
            expect(cc.getResolvedDockerfilePath()).toBe("/tmp/dir/.devcontainer/dockerfile");
        });

        test("build: explicit context dir", () => {
            const newCfg: schema.DockerfileDevcontainer = {
                ...dockerfileCfg,
                build: {
                    ...dockerfileCfg.build,
                    context: "..",
                },
            };

            const cc = ContainerConfig.create(localWsf, cfgPath, newCfg, localEnv);
            expect(cc.getResolvedBuildcontextDir()).toBe("/tmp/dir");
            expect(cc.getResolvedDockerfilePath()).toBe("/tmp/dir/.devcontainer/dockerfile");
        });

        test("build: explicit context and dockerfile dir", () => {
            const newCfg = withDefaults({
                ...dockerfileCfg,
                build: {
                    dockerfile: "../Dockerfile",
                    context: "..",
                },
                remoteEnv: {
                    Local1Env: "null",
                    LOCALENV2: "HELLO",
                    LOCALENV3: "undefined",
                    Local2Env: null,
                    LOCALENV4: "HELLO",
                    LOCALENV5: null,
                },
            });

            const cc = ContainerConfig.create(localWsf, cfgPath, newCfg, localEnv);
            // unsets moved from `exec <cid> env -u ...` into the env file wrapper
            // unset has its own tests now, with the new wrapper
            expect(cc.getUnsetRemoteEnvs()).toStrictEqual(["Local2Env", "LOCALENV5"]);
            expect(cc.getExecArgs(cc.getConfigId(), {}).join(" ")).not.includes("env -u");
        });
    });
});

describe("lifecycle", () => {
    const localWsf = "/tmp/dir";
    const cfgPath = "/tmp/dir/.devcontainer/devcontainer.json";

    const labelsFromArgs = (args: string[]) =>
        args.flatMap((v, i) => (v === "--label" ? [args[i + 1]] : [])).sort();

    test("getRunCreateCmd includes all labels", () => {
        const cfg = withDefaults({ image: "ubuntu" });
        const cc = ContainerConfig.create(localWsf, cfgPath, cfg, {});
        const args = cc.getRunCreateCmd("ubuntu", "test-container");

        const labelArgs = labelsFromArgs(args);
        expect(labelArgs).toEqual([
            `${ContainerLabelNames.ConfigId}=${cc.getConfigId()}`,
            `${ContainerLabelNames.ConfigVersion}=${CONTAINER_CONFIG_VERSION.version}`,
            `${ContainerLabelNames.WorkspaceId}=${getWorkspaceId(localWsf)}`,
        ].sort());
    });

    test("getStage2BuildCmd includes all labels", () => {
        const cfgPath = path.join(localWsf, ".devcontainer.json");
        const cfg = withDefaults({
            build: { dockerfile: "Dockerfile" },
        });
        const cc = ContainerConfig.create(localWsf, cfgPath, cfg, {});
        const args = cc.getStage2BuildCmd(hostUserInfo, "root");

        const labelArgs = labelsFromArgs(args);
        expect(labelArgs).toEqual([
            `${ContainerLabelNames.ConfigId}=${cc.getConfigId()}`,
            `${ContainerLabelNames.ConfigVersion}=${CONTAINER_CONFIG_VERSION.version}`,
            `${ContainerLabelNames.WorkspaceId}=${getWorkspaceId(localWsf)}`,
        ].sort());
    });

    test("getStage2BuildCmd uses stage1 image as BASE_IMAGE for dockerfile configs", () => {
        const cfgPath = path.join(localWsf, ".devcontainer.json");
        const cfg = withDefaults({
            build: { dockerfile: "Dockerfile" },
        });
        const cc = ContainerConfig.create(localWsf, cfgPath, cfg, {});
        const args = cc.getStage2BuildCmd(hostUserInfo, "root");

        const baseImageArg = args.find(a => a.startsWith("BASE_IMAGE="));
        expect(baseImageArg).toBeDefined();

        const stage1Name = ContainerConfig._getStage1ImageName(localWsf);
        const stage2Name = ContainerConfig._getStage2ImageName(localWsf);
        expect(baseImageArg).toBe(`BASE_IMAGE=${stage1Name}`);
        expect(baseImageArg).not.toBe(`BASE_IMAGE=${stage2Name}`);
    });

    test("getInitializeCmd: string wraps in /bin/sh -c", () => {
        const cfg = withDefaults({ image: "ubuntu", initializeCommand: "echo hi" });
        const cc = ContainerConfig.create(localWsf, cfgPath, cfg, {});
        expect(cc.getInitializeCmd()).toStrictEqual(["/bin/sh", "-c", "echo hi"]);
    });

    test("getInitializeCmd: array passes through", () => {
        const cfg = withDefaults({ image: "ubuntu", initializeCommand: ["echo", "hi"] });
        const cc = ContainerConfig.create(localWsf, cfgPath, cfg, {});
        expect(cc.getInitializeCmd()).toStrictEqual(["echo", "hi"]);
    });

    test("getInitializeCmd: undefined returns undefined", () => {
        const cfg = withDefaults({ image: "ubuntu" });
        const cc = ContainerConfig.create(localWsf, cfgPath, cfg, {});
        expect(cc.getInitializeCmd()).toBeUndefined();
    });
});

describe("exec args", () => {
    const localWsf = "/tmp/dir";
    const cfgPath = "/tmp/dir/.devcontainer/devcontainer.json";

    const envWrapper = `sh -c exec sh "${getEnvFilePath()}" "$@" sh`;

    test("withRemoteEnv=true uses env wrapper script (no values in args)", () => {
        const cfg = withDefaults({
            image: "ubuntu",
            remoteEnv: { EDITOR: "vim", UNSET_ME: null, KEEP: "yes" },
            remoteUser: "dev",
        });
        const cc = ContainerConfig.create(localWsf, cfgPath, cfg, {});
        const args = cc.getExecArgs("cid123", { PATH: "/usr/bin" });

        expect(args.join(" "))
            .includes(`cid123 ${envWrapper}`)
            .includes("-u dev");

        // the wrapper must be last, so the command lands in "$@"
        expect(args.at(-1)).eq("sh");

        expect(args.join(" ")).not.includes("vim");
        expect(args.join(" ")).not.includes("--env");
        expect(args.join(" ")).not.includes("env -u");
    });

    test("partial opts keep the other defaults (withRemoteEnv stays on)", () => {
        // this is the regression test for the destructuring / losing defaults bug
        const cfg = withDefaults({ image: "ubuntu", remoteUser: "dev" });
        const cc = ContainerConfig.create(localWsf, cfgPath, cfg, {});
        const args = cc.getExecArgs("cid123", {}, { interactive: true });

        // docker flags go before the container id, the env wrapper after it
        const cidInx = args.indexOf("cid123");
        expect(args.slice(0, cidInx)).contains("-i");
        expect(args.slice(cidInx + 1).join(" ")).eq(envWrapper);
    });

    test("withRemoteEnv=false skips all remoteEnv injection", () => {
        const cfg = withDefaults({
            image: "ubuntu",
            remoteEnv: { EDITOR: "vim", UNSET_ME: null },
            remoteUser: "dev",
        });
        const cc = ContainerConfig.create(localWsf, cfgPath, cfg, {});
        const args = cc.getExecArgs("cid123", {}, { tty: false, withRemoteEnv: false }).join(" ");

        expect(args)
            .includes("-u dev")
            .includes("cid123");

        expect(args).not.includes("--env");
        expect(args).not.includes("env -u");
        expect(args).not.includes(".env.sh");
    });

    test("remoteEnv.HOME: --env HOME on every exec, also without remoteEnv (env probe)", () => {
        const cfg = withDefaults({ image: "ubuntu", remoteEnv: { HOME: "/home/dev" }, remoteUser: "dev" });
        const cc = ContainerConfig.create(localWsf, cfgPath, cfg, {});
        for (const withRemoteEnv of [true, false]) {
            const args = cc.getExecArgs("cid123", {}, { withRemoteEnv });
            // an exec flag, so before the container id
            const flags = args.slice(0, args.indexOf("cid123")).join(" ");
            expect(flags, `withRemoteEnv=${withRemoteEnv}`).includes("--env HOME=/home/dev");
        }
    });

    test("remoteEnv.HOME: variables resolved once", () => {
        const cfg = withDefaults({ image: "ubuntu", remoteEnv: { HOME: "${containerWorkspaceFolder}/.home" } });
        const cc = ContainerConfig.create(localWsf, cfgPath, cfg, {});
        // note: I dunno which idiot thought it was a good idea to use `getContainerWorkspaceFolder()` here
        // previously because that is a test that tests nothing lol ... well, of course I know him, he's me
        expect(cc.getExecArgs("cid123", {})).contains("HOME=/workspaces/dir/.home");
    });

    test("remoteEnv.HOME: ${containerWorkspaceFolder} resolves through a workspaceFolder with variables", () => {
        // `workspaceFolder` and `workspaceMount` may only use localEnv, so this resolves on the host
        // before the first exec
        const cfg = withDefaults({
            image: "ubuntu",
            workspaceMount: "source=${localWorkspaceFolder},target=/work/${localEnv:PROJ}/${localWorkspaceFolderBasename},type=bind",
            workspaceFolder: "/work/${localEnv:PROJ}/${localWorkspaceFolderBasename}",
            remoteEnv: { HOME: "${containerWorkspaceFolder}/.home" },
        });
        const cc = ContainerConfig.create(localWsf, cfgPath, cfg, { PROJ: "p1" });
        expect(cc.getExecArgs("cid123", {})).contains("HOME=/work/p1/dir/.home");
    });

    test("remoteEnv.HOME: not set works (no override)", () => {
        const cc = ContainerConfig.create(localWsf, cfgPath, withDefaults({ image: "ubuntu", remoteEnv: {} }), {});
        expect(cc.getExecArgs("cid123", {}).join(" ")).not.includes("--env");
    });

    test("remoteEnv.HOME: null fails at create, without the parser check", () => {
        const cfg = withDefaults({ image: "ubuntu", remoteEnv: { HOME: null } });
        expect(() => ContainerConfig.create(localWsf, cfgPath, cfg, {})).toThrow(ConfigError);
    });

    test("remoteEnv.HOME: no single-quote or newline after interpolation", () => {
        // the server dir under HOME lands in the install script inside '...'
        for (const home of ["/home/o'brien", "/home/a\nb", "/home/a\rb"]) {
            const cfg = withDefaults({ image: "ubuntu", remoteEnv: { HOME: home } });
            expect(() => ContainerConfig.create(localWsf, cfgPath, cfg, {}), JSON.stringify(home)).toThrow(ConfigError);
        }
        const viaVar = withDefaults({ image: "ubuntu", remoteEnv: { HOME: "${localEnv:H}" } });
        expect(() => ContainerConfig.create(localWsf, cfgPath, viaVar, { H: "/home/o'brien" })).toThrow(ConfigError);
        // other unusual but harmless characters are fine
        expect(() => ContainerConfig.create(localWsf, cfgPath, viaVar, { H: "/home/with space/and-dash" })).not.toThrow();
    });

    test("remoteEnv.HOME: must resolve to an absolute path, fails at create", () => {
        const cfg = withDefaults({ image: "ubuntu", remoteEnv: { HOME: "${localEnv:MAHOME}" } });
        expect(() => ContainerConfig.create(localWsf, cfgPath, cfg, { MAHOME: "relative/dir" })).toThrow(ConfigError);
        expect(() => ContainerConfig.create(localWsf, cfgPath, cfg, { MAHOME: "/abs/dir" })).not.toThrow();
    });

    test("remoteEnv.HOME: unresolved variables fail at create (without the parser's check too)", () => {
        // custom `HOME` can't use `containerEnv`, bcoz `HOME` must be resolved for the first exec
        // call, which does the env probe
        for (const home of [
            "/foo/${containerEnv:USER}",
            "${containerEnv:HOME:/fallback}",
            "${containerWorkspaceFoldr}/.home", // note to self: intentional typo
            // "${containerWorkspaceFolder}/.home", note to self: this works (as it should)
            "${containerWorkspaceFolderBasename}/.home", // fails because not an absolute path
        ]) {
            const cfg = withDefaults({ image: "ubuntu", remoteEnv: { HOME: home } });
            expect(() => ContainerConfig.create(localWsf, cfgPath, cfg, {}), home).toThrow(ConfigError);
        }
    });

    test("unset null remoteEnv envs from devcontainer.json", () => {
        const newCfg = withDefaults({
            ...common,
            image: "ubuntu:24.04",
            remoteEnv: {
                Local1Env: "null",
                LOCALENV2: "HELLO",
                LOCALENV3: "undefined",
                Local2Env: null,
                LOCALENV4: "HELLO",
                LOCALENV5: null,
            },
        });

        const cc = ContainerConfig.create(localWsf, cfgPath, newCfg, {});

        expect(cc.getUnsetRemoteEnvArgs()).toStrictEqual([
            "env",
            "-u", "Local2Env",
            "-u", "LOCALENV5",
        ]);
    });
});

describe("normalizeLifecycleCmd", () => {
    test("undefined returns empty record", () => {
        expect(ContainerConfig.normalizeLifecycleCmd(undefined)).toStrictEqual({});
    });

    test("string wraps in /bin/sh -c", () => {
        expect(ContainerConfig.normalizeLifecycleCmd("echo hello")).toStrictEqual({
            string: ["/bin/sh", "-c", "echo hello"],
        });
    });

    test("array passes through", () => {
        expect(ContainerConfig.normalizeLifecycleCmd(["echo", "hello"])).toStrictEqual({
            array: ["echo", "hello"],
        });
    });

    test("record with string values wraps each in /bin/sh -c", () => {
        const result = ContainerConfig.normalizeLifecycleCmd({
            install: "npm install",
            build: "npm run build",
        });
        expect(result).toStrictEqual({
            install: ["/bin/sh", "-c", "npm install"],
            build: ["/bin/sh", "-c", "npm run build"],
        });
    });

    test("record with array values passes through", () => {
        const result = ContainerConfig.normalizeLifecycleCmd({
            install: ["npm", "install"],
            migrate: ["pg_migrate", "--up"],
        });
        expect(result).toStrictEqual({
            install: ["npm", "install"],
            migrate: ["pg_migrate", "--up"],
        });
    });

    test("record with mixed string and array values", () => {
        const result = ContainerConfig.normalizeLifecycleCmd({
            install: "npm install",
            migrate: ["pg_migrate", "--up"],
        });
        expect(result).toStrictEqual({
            install: ["/bin/sh", "-c", "npm install"],
            migrate: ["pg_migrate", "--up"],
        });
    });

    test("empty string returns empty record", () => {
        expect(ContainerConfig.normalizeLifecycleCmd("")).toStrictEqual({});
    });

    test("empty array returns empty record", () => {
        expect(ContainerConfig.normalizeLifecycleCmd([])).toStrictEqual({});
    });

    test("single-entry record", () => {
        const result = ContainerConfig.normalizeLifecycleCmd({
            only: "echo done",
        });
        expect(result).toStrictEqual({
            only: ["/bin/sh", "-c", "echo done"],
        });
    });

    test("record with string, array, and multi-word string values", () => {
        const result = ContainerConfig.normalizeLifecycleCmd({
            install: "npm install && npm run build",
            migrate: ["pg_migrate", "--up", "--verbose"],
            lint: "eslint .",
            test: ["vitest", "run"],
        });
        expect(result).toStrictEqual({
            install: ["/bin/sh", "-c", "npm install && npm run build"],
            migrate: ["pg_migrate", "--up", "--verbose"],
            lint: ["/bin/sh", "-c", "eslint ."],
            test: ["vitest", "run"],
        });
    });

    test("record filters out empty string values", () => {
        const result = ContainerConfig.normalizeLifecycleCmd({
            real: "echo foobar",
            empty: "",
        });
        expect(result).toStrictEqual({
            real: ["/bin/sh", "-c", "echo foobar"],
        });
    });

    test("record filters out empty array values", () => {
        const result = ContainerConfig.normalizeLifecycleCmd({
            real: ["echo", "foobar"],
            empty: [],
        });
        expect(result).toStrictEqual({
            real: ["echo", "foobar"],
        });
    });

    test("record with all empty values returns empty", () => {
        const result = ContainerConfig.normalizeLifecycleCmd({
            a: "",
            c: [],
        });
        expect(result).toStrictEqual({});
    });
});

describe("env file wrapper", () => {
    // run the generated wrapper with host sh, like `docker exec <cid> sh <file> <cmd...>`
    // this just runs the same script text without a file where $0 is sh and "$@" is cmd,
    // for "simplicity" (we don't wanna create tmpfiles, but yea the cmd/args looks gnarly)
    function runWrapper(script: string, cmd: string[], env: NodeJS.ProcessEnv = {}) {
        return spawnSync("sh", ["-c", script, "sh", ...cmd], { env: { PATH: process.env.PATH, ...env }, encoding: "utf-8" });
    }

    test("exports, unsets, then execs the command", () => {
        const script = generateEnvfile({ EDITOR: "vim" }, ["UNSET_ME"]);
        const lines = script.split("\n");

        expect(lines).contains("export EDITOR='vim'");
        expect(lines).contains("unset UNSET_ME");
        expect(lines.at(-2)).eq("exec \"$@\"");
        expect(script.endsWith("\n")).toBe(true);
    });

    test("values round-trip through sh", () => {
        // should hanle quotes, newlines, $, backslashes correctly
        const values = {
            QUOTE: "it's",
            MULTI: "line one\nline two",
            DOLLAR: "$HOME ${PATH} $(echo no) `echo no`",
            BACKSLASH: "a\\b\\nc",
            EMPTY: "",
        };
        const res = runWrapper(generateEnvfile(values, []), ["env", "-0"]);
        expect(res.status).eq(0);

        const env = Object.fromEntries(res.stdout.split("\0").filter(Boolean).map((l) => {
            const i = l.indexOf("=");
            return [l.slice(0, i), l.slice(i + 1)];
        }));
        for (const [k, v] of Object.entries(values)) {
            expect(env[k]).eq(v);
        }
    });

    test("unset removes inherited envs", () => {
        const res = runWrapper(generateEnvfile({}, ["UNSET_ME"]), ["sh", "-c", "echo \"${UNSET_ME-unset}\""], { UNSET_ME: "x" });
        expect(res.stdout.trim()).eq("unset");
    });

    test("exit code and args pass through exec", () => {
        const res = runWrapper(generateEnvfile({}, []), ["sh", "-c", "echo \"$1\"; exit 7", "sh", "a b"]);
        expect(res.stdout.trim()).eq("a b");
        expect(res.status).eq(7);
    });
});

describe("probed env for processes", () => {
    // mergePaths is a verbatim copy of devcontainers/cli, so just sanity-check its integration

    test("mergePaths: login PATH kept, dropped container entries after their preceding shared entry", () => {
        expect(mergePaths("/home/u/bin:/usr/bin:/bin", "/usr/local/go/bin:/usr/bin:/bin", false))
            .eq("/usr/local/go/bin:/home/u/bin:/usr/bin:/bin");

        expect(mergePaths("/a:/c", "/a:/b:/c", false)).eq("/a:/b:/c");

        // nothing dropped and no duplicates
        expect(mergePaths("/x:/usr/bin", "/usr/bin", false)).eq("/x:/usr/bin");
    });

    test("mergePaths: dropped sbin dirs only re-added for root", () => {
        const shell = "/home/u/bin:/usr/bin:/bin";
        const container = "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin";
        expect(mergePaths(shell, container, false)).eq("/usr/local/bin:/home/u/bin:/usr/bin:/bin");
        expect(mergePaths(shell, container, true))
            .eq("/usr/local/sbin:/usr/local/bin:/usr/sbin:/home/u/bin:/usr/bin:/sbin:/bin");
    });

    test("getProcInjectedEnv: drops PWD, merges PATH, drops invalid env keys", () => {
        const filtered = getProcInjectedEnv({
            "PWD": "/root",
            "BASH_FUNC_foo%%": "() { :; }",
            "SHELLOPTS": "braceexpand",
            "HOME": "/root",
            "XDG_CONFIG_HOME": "/root/.xdg",
            "PATH": "/root/bin:/usr/bin",
        }, "/usr/local/go/bin:/usr/bin", true);

        expect(filtered).toStrictEqual({
            HOME: "/root",
            XDG_CONFIG_HOME: "/root/.xdg",
            PATH: "/usr/local/go/bin:/root/bin:/usr/bin",
        });
    });

    test("getProcInjectedEnv: no merge without a container PATH or with an empty login PATH", () => {
        expect(getProcInjectedEnv({ PATH: "/a:/b" }, undefined, false)).toStrictEqual({ PATH: "/a:/b" });
        expect(getProcInjectedEnv({ PATH: "" }, "/usr/bin", false)).toStrictEqual({ PATH: "" });
    });
});
