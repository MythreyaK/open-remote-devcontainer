import path from "node:path";
import { afterAll, describe, expect, test } from "vitest";

import { run } from "../../../common/cmd";
import { ConfigError } from "../../../extension/error";
import { ContainerConfig, ContainerEngine } from "../../../engine/container";
import { withDefaults } from "../../../engine/tests/common";

import { initMocks, getMockSettings, getTestTimeout } from "../../common";
import { weirdWsfs, wsfMounts } from "../../mountCases";

const SETTINGS = getMockSettings();
initMocks();

// wsf and mounts are from `src/engine/tests/mount.test.ts`
// those are the unit tests, this is the same but with an engine
describe.skipIf(!SETTINGS.dockerPath)("integration: mounts", () => {
    const engineCmd = SETTINGS.dockerPath;
    const engine = path.parse(engineCmd).name === "podman" ? ContainerEngine.podman : ContainerEngine.docker;
    const wsfsDir = path.join(__dirname, "wsfs");
    const image = "ubuntu:24.04";
    const namedVolume = "ord-mounts-fixture-vol";

    afterAll(async () => {
        await run([engineCmd, "volume", "rm", "-f", namedVolume], { cwd: __dirname });
    });

    // --mount / -v args for `mounts`, with the real engine's rules
    function mountArgs(mounts: unknown[], wsf: string): string[] {
        const cfg = withDefaults({ image, workspaceMount: "", mounts });
        const cc = ContainerConfig.create(wsf, path.join(wsf, ".devcontainer.json"), cfg, {}, { engine });
        const args = cc.getRunCreateCmd(image, "unused");
        return args.flatMap((a, i) => (a === "--mount" || a === "-v" ? [a, args[i + 1]] : []));
    }

    // exit code of `<engine> run --rm <args> <image> sh -c <check>`
    async function runWith(args: string[], check: string) {
        const res = await run([engineCmd, "run", "--rm", ...args, image, "sh", "-c", check], { cwd: __dirname });
        return res.exit;
    }

    test("pull image", async () => {
        const res = await run([engineCmd, "pull", image], { cwd: __dirname });
        expect(res.exit).eq(0);
    }, getTestTimeout(120));

    test.each(weirdWsfs.map(w => w.wsf))("workspace folder {%j}: generated mounts are accepted", async (name) => {
        const wsf = path.join(wsfsDir, name);

        if (engine === ContainerEngine.docker && name.includes(":")) {
            // ConfigError, not a broken -v (see below why neither flag works)
            expect(() => mountArgs(wsfMounts, wsf)).toThrow(ConfigError);
            // the mounts without z still work with `--mount` spec
            expect(await runWith(mountArgs([wsfMounts[0], wsfMounts[2]], wsf), "test -d /data && test -d /str")).eq(0);
            return;
        }

        // /sel is relabeled (z), so its files are readable even with SELinux
        expect(await runWith(mountArgs(wsfMounts, wsf), "test -d /data && test -f /sel/marker && test -d /str")).eq(0);
    }, getTestTimeout(60));

    // with docker, a `:` in a path and `z` relabel can't be expressed together = `addMounts` throws a `ConfigError`
    // If this starts passing, docker gained z in --mount (or `:` in `-v`), and the check can be relaxed
    test.runIf(engine === ContainerEngine.docker)("docker: neither --mount nor -v can do z with `:` in the path", async () => {
        const wsf = path.join(wsfsDir, "my:proj");
        expect(await runWith(["--mount", `type=bind,source=${wsf},target=/sel,z`], "true")).not.eq(0);
        expect(await runWith(["-v", `${wsf}:/sel:z`], "true")).not.eq(0);
    }, getTestTimeout(60));

    // mount options, in either (`--mount`/`-v`) option specification
    // the generated args must be accepted by the engine
    // `inexpressible`: engines where neither `--mount` nor `-v` can express it, `addMounts` throws a `ConfigError`
    // `only`: engines that have the option at all (e.g., docker has no overlay "O")
    const optionCases: { name: string, mount: object, inexpressible?: ContainerEngine[], only?: ContainerEngine[] }[] = [
        { name: "bind, no options", mount: { type: "bind", source: "${localWorkspaceFolder}", target: "/m" } },
        { name: "bind, ro", mount: { type: "bind", source: "${localWorkspaceFolder}", target: "/m", options: "ro" } },
        { name: "bind, readonly", mount: { type: "bind", source: "${localWorkspaceFolder}", target: "/m", options: "readonly" } },
        { name: "bind, z", mount: { type: "bind", source: "${localWorkspaceFolder}", target: "/m", options: "z" } },
        { name: "bind, ro,z", mount: { type: "bind", source: "${localWorkspaceFolder}", target: "/m", options: "ro,z" } },
        { name: "bind, readonly,z", mount: { type: "bind", source: "${localWorkspaceFolder}", target: "/m", options: "readonly,z" } },
        { name: "bind, relabel=shared", mount: { type: "bind", source: "${localWorkspaceFolder}", target: "/m", options: "relabel=shared" } },
        { name: "bind, rslave", mount: { type: "bind", source: "${localWorkspaceFolder}", target: "/m", options: "rslave" } },
        { name: "bind, bind-propagation=rslave", mount: { type: "bind", source: "${localWorkspaceFolder}", target: "/m", options: "bind-propagation=rslave" } },
        { name: "bind, cached", mount: { type: "bind", source: "${localWorkspaceFolder}", target: "/m", options: "cached" } },
        { name: "bind, consistency=consistent", mount: { type: "bind", source: "${localWorkspaceFolder}", target: "/m", options: "consistency=consistent" } },
        { name: "bind, rw", mount: { type: "bind", source: "${localWorkspaceFolder}", target: "/m", options: "rw" } },
        { name: "bind, delegated,rw,z", mount: { type: "bind", source: "${localWorkspaceFolder}", target: "/m", options: "delegated,rw,z" } },
        { name: "bind, O", mount: { type: "bind", source: "${localWorkspaceFolder}", target: "/m", options: "O" }, only: [ContainerEngine.podman] },
        { name: "named volume, nocopy", mount: { type: "volume", source: namedVolume, target: "/m", options: "nocopy" } },
        { name: "named volume, volume-nocopy", mount: { type: "volume", source: namedVolume, target: "/m", options: "volume-nocopy" } },
        { name: "anonymous volume", mount: { type: "volume", target: "/m" } },
        // podman --mount has no nocopy, and -v needs a source
        { name: "anonymous volume, nocopy", mount: { type: "volume", target: "/m", options: "nocopy" }, inexpressible: [ContainerEngine.podman] },
    ];

    // cases for options this engine doesn't have are not run at all (not reported as passed)
    const engineCases = optionCases.filter(c => c.only === undefined || c.only.includes(engine));

    test.each(engineCases)("options: $name", async ({ mount, inexpressible }) => {
        const wsf = path.join(wsfsDir, "plain");
        if (inexpressible?.includes(engine)) {
            expect(() => mountArgs([mount], wsf)).toThrow(ConfigError);
            return;
        }
        expect(await runWith(mountArgs([mount], wsf), "test -d /m")).eq(0);
    }, getTestTimeout(60));
});
