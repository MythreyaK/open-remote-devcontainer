import path from "node:path";
import { describe, expect, test } from "vitest";

import { BuildOpts, ContainerState } from "../../../engine/lifecycle";
import { ContainerConfig } from "../../../engine/container";
import { parseEnv } from "../../../common/utils";

import { initMocks, setupFixture, getMockSettings, getTestTimeout, getTestEngine } from "../../common";

const SETTINGS = getMockSettings();
initMocks();

// `postCreateCommand` sets `XDG_CONFIG_HOME` in the remote user's `~/.profile`. Env changes
// made by lifecycle commands must be picked up by the env probe after them, per the spec. The
// probe provides `HOME`, `XDG_CONFIG_HOME`, and `containerEnv` for `remoteEnv` interpolation

describe.skipIf(!SETTINGS.dockerPath)("integration: lifecycle: img-xdg", async () => {
    // tests run in order and share one container (and cc): later tests depend on earlier ones

    let cc: ContainerConfig;
    let container: ContainerState;
    let remoteHome: string;

    const { localWsf, config } = await setupFixture({ name: "img-xdg", testDir: __dirname });
    const devcPath = path.join(localWsf, ".devcontainer.json");

    // fake local HOME for the gitconfig copy source, NOT passed to engine env itself
    const localEnv = {
        ...process.env,
        HOME: path.join(__dirname, "homedir"),
        XDG_CONFIG_HOME: undefined,
    };

    const remoteEnv = async () => {
        const res = await container.engineExec(["sh", "-c", "env -0"]);
        expect(res.exit).eq(0);
        return parseEnv(res.stdout);
    };

    test("create container", async () => {
        cc = ContainerConfig.create(localWsf, devcPath, config, localEnv, { engine: getTestEngine() });
        container = await ContainerState.create(localWsf, cc, SETTINGS);
        remoteHome = container.getRemoteHomeDir();
        expect(remoteHome.length).greaterThan(1);
    }, getTestTimeout(120));

    test("postStart in the same create() still sees the env file from before postCreate", async () => {
        // envfile is updated after all lifecycle commands (not in b/w each), so postStart
        // should see the same env just after create
        const res = await container.engineExec(["cat", "/tmp/ord-xdg-poststart"]);
        expect(res.exit).eq(0);
        expect(res.stdout.trim()).eq("unset");
    });

    test("re-probe after lifecycle cmds: env file has XDG_CONFIG_HOME from ~/.profile", async () => {
        const probe = await remoteEnv();
        expect(probe.XDG_SET_PROBE).eq(`${remoteHome}/.xdg-config`);
    });

    test("copyGitConfig writes to the re-probed XDG_CONFIG_HOME", async () => {
        expect(await container.copyGitConfig({})).toBe(true);

        const res = await container.engineExec(["cat", `${remoteHome}/.xdg-config/git/config`]);
        expect(res.exit).eq(0);
        expect(res.stdout).contains("ex-dee-gee");
    });

    test("git in a login shell sees the copied config", async () => {
        const res = await container.engineExec(["bash", "-lc", "git config --global --get user.name"]);
        expect(res.exit).eq(0);
        expect(res.stdout.trim()).eq("ex-dee-gee");
    });

    test("git without a login shell sees the copied config", async () => {
        // the probed (login shell) env is in the env file, so XDG_CONFIG_HOME reaches every exec
        const res = await container.engineExec(["git", "config", "--global", "--get", "user.name"]);
        expect(res.exit).eq(0);
        expect(res.stdout.trim()).eq("ex-dee-gee");
    });

    test("PATH: container PATH entries dropped by the login shell are merged back (devcontainers/cli order)", async () => {
        // login shell: ~/.xdg-bin:/usr/bin:/bin (after ~/.profile reset from devcontainer.json).
        // container (ubuntu, docker default): /usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin.
        // root: sbin dirs re-added too
        expect((await remoteEnv()).PATH)
            .eq(`/usr/local/sbin:/usr/local/bin:/usr/sbin:${remoteHome}/.xdg-bin:/usr/bin:/sbin:/bin`);
    });

    test("reconnect (container running): probe + env file rewrite keep the new XDG_CONFIG_HOME", async () => {
        container = await ContainerState.create(localWsf, cc, SETTINGS);
        expect((await remoteEnv()).XDG_SET_PROBE).eq(`${remoteHome}/.xdg-config`);
    }, getTestTimeout(30));

    test("restart (container stopped): probe before postStart, which sees postCreate's ~/.profile", async () => {
        // a stopped container keeps its fs (~/.profile from postCreate, the old env file). On start,
        // only postStart should run
        await container.stopContainer();
        expect(await container.isRunning()).toBe(false);

        container = await ContainerState.create(localWsf, cc, SETTINGS);

        const res = await container.engineExec(["cat", "/tmp/ord-xdg-poststart"]);
        expect(res.exit).eq(0);
        expect(res.stdout.trim()).eq(`${remoteHome}/.xdg-config`);
        expect((await remoteEnv()).XDG_SET_PROBE).eq(`${remoteHome}/.xdg-config`);

        // postCreate appends to ~/.profile: once per container, not again on reconnect / restart
        const count = await container.engineExec(["grep", "-c", "XDG_CONFIG_HOME", `${remoteHome}/.profile`]);
        expect(count.stdout.trim()).eq("1");
    }, getTestTimeout(60));

    // the tests below change cc (remoteEnv) or rebuild the container: keep them last
    test("reconnect: remoteEnv sets PATH: used as given, no merge with the container PATH", async () => {
        // reconnect with remoteEnv.PATH = probed PATH + /extra: the user decides PATH
        const withPATH = {
            ...config,
            remoteEnv: {
                ...config.remoteEnv,
                PATH: "${containerEnv:PATH}:/opt/fancy:${localEnv:HOME}/.local",
            },
        };

        cc = ContainerConfig.create(localWsf, devcPath, withPATH, localEnv, { engine: getTestEngine() });
        container = await ContainerState.create(localWsf, cc, SETTINGS);

        // ~/.profile resets PATH to ~/.xdg-bin:/usr/bin:/bin, dropping /usr/local/bin
        // also throw in localEnv coz whynot
        expect((await remoteEnv()).PATH).eq(`${remoteHome}/.xdg-bin:/usr/bin:/bin:/opt/fancy:${localEnv.HOME}/.local`);
    }, getTestTimeout(30));

    test("rebuild: no ${containerEnv:} in remoteEnv: env is still re-probed after lifecycle cmds", async () => {
        // with a ${containerEnv:} ref in remoteEnv, the env file rewrite needs the re-probe anyway.
        // Without one, the re-probe is still needed for HOME / XDG_CONFIG_HOME (gitconfig)
        cc = ContainerConfig.create(localWsf, devcPath, { ...config, remoteEnv: undefined }, localEnv, { engine: getTestEngine() });
        container = await ContainerState.create(localWsf, cc, SETTINGS, BuildOpts.Rebuild);

        expect(await container.copyGitConfig({})).toBe(true);
        const res = await container.engineExec(["cat", `${remoteHome}/.xdg-config/git/config`]);
        expect(res.exit).eq(0);
        expect(res.stdout).contains("ex-dee-gee");
    }, getTestTimeout(60));
});
