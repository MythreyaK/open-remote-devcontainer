import { describe, expect, test } from "vitest";

import { ContainerConfig, ContainerEngine } from "../container";
import { ConfigError } from "../../extension/error";

import { withDefaults } from "./common";
import { initMocks } from "../../tests/common";
import { weirdWsfs, wsfMounts } from "../../tests/mountCases";

initMocks();

describe("mounts", () => {
    const localWsf = "/tmp/dir";
    const cfgPath = "/tmp/dir/.devcontainer/devcontainer.json";

    // grab --mount <opt> or -v <opt> from the generated run cmd
    function mountArgs(engine: ContainerEngine, mounts: unknown[], wsf?: string) {
        // no workspace mount, only the mounts under test
        const cfg = withDefaults({ image: "ubuntu", workspaceMount: "", mounts });
        const cc = ContainerConfig.create(wsf ?? localWsf, cfgPath, cfg, {}, { engine });
        const args = cc.getRunCreateCmd("ubuntu", "test");
        return args.flatMap((a, i) => (a === "--mount" || a === "-v" ? [`${a} ${args[i + 1]}`] : []));
    };

    test("bind with options appends options suffix", () => {
        const cfg = withDefaults({
            image: "ubuntu",
            mounts: [{ type: "bind" as const, source: "/a", target: "/b", options: "ro,z" }],
        });
        const cc = ContainerConfig.create(localWsf, cfgPath, cfg, {});
        const args = cc.getRunCreateCmd("ubuntu", "test").join(" ");
        expect(args).includes("-v /a:/b:ro,z");
    });

    test("volume with source and options", () => {
        const cfg = withDefaults({
            image: "ubuntu",
            mounts: [{ type: "volume" as const, source: "mydata", target: "/data", options: "nocopy" }],
        });
        const cc = ContainerConfig.create(localWsf, cfgPath, cfg, {});
        const args = cc.getRunCreateCmd("ubuntu", "test").join(" ");
        expect(args).includes("--mount type=volume,source=mydata,target=/data,volume-nocopy");
    });

    test("volume without source omits source prefix", () => {
        const cfg = withDefaults({
            image: "ubuntu",
            mounts: [{ type: "volume" as const, target: "/data" }],
        });
        const cc = ContainerConfig.create(localWsf, cfgPath, cfg, {});
        const args = cc.getRunCreateCmd("ubuntu", "test").join(" ");
        expect(args).includes("--mount type=volume,target=/data");
        expect(args).not.includes("type=volume,source=");
        expect(args).not.includes("-v /data");
        expect(args).not.includes("-v :/data");
    });

    test("volume mount without source produces no undefined in args", () => {
        const cfg = withDefaults({
            image: "ubuntu",
            mounts: [{ type: "volume" as const, target: "/data" }],
        });
        const cc = ContainerConfig.create(localWsf, cfgPath, cfg, {});
        const args = cc.getRunCreateCmd("ubuntu", "test").join(" ");
        expect(args).includes("--mount type=volume,target=/data");
        expect(args).not.includes("-v /data");
        expect(args).not.includes("-v :/data");
        expect(args).not.includes("undefined");
    });

    test("podman: --mount, options in --mount spelling, -v only for nocopy", () => {
        expect(mountArgs(ContainerEngine.podman, [
            { type: "bind", source: "/a", target: "/b", options: "ro,z" },
            { type: "bind", source: "/foo:bar", target: "/b", options: "ro,Z" },
            { type: "bind", source: "/foo:bar=z", target: "/b", options: "ro,Z" },
            { type: "bind", source: "/foo:bar=z,a", target: "/b", options: "ro,z" },
            // mixed options specification in, --mount specification out
            { type: "bind", source: "/a", target: "/c", options: "readonly,relabel=shared,rslave" },
            { type: "bind", source: "/a", target: "/d", options: "bind-propagation=rshared" },
            // unknown options are passed through as written
            { type: "bind", source: "/a", target: "/e", options: "U,foo=bar" },
            // consistency and rw in either option specification
            { type: "bind", source: "/a", target: "/g", options: "cached,rw" },
            { type: "bind", source: "/a", target: "/h", options: "consistency=delegated,readonly=false" },

            // overlay works with -v only
            { type: "bind", source: "/a", target: "/o", options: "O" },
            // podman --mount has no `nocopy`, needs -v
            { type: "volume", source: "vol", target: "/v", options: "nocopy" },
            { type: "volume", source: "vol", target: "/w", options: "volume-nocopy" },
            { type: "volume", target: "/anon" },
        ])).toStrictEqual([
            "--mount type=bind,source=/a,target=/b,ro,z",
            "--mount type=bind,source=/foo:bar,target=/b,ro,Z",
            "--mount type=bind,source=/foo:bar=z,target=/b,ro,Z",
            '--mount type=bind,"source=/foo:bar=z,a",target=/b,ro,z',
            "--mount type=bind,source=/a,target=/c,ro,z,bind-propagation=rslave",
            "--mount type=bind,source=/a,target=/d,bind-propagation=rshared",
            "--mount type=bind,source=/a,target=/e,U,foo=bar",
            "--mount type=bind,source=/a,target=/g,consistency=cached,readonly=false",
            "--mount type=bind,source=/a,target=/h,consistency=delegated,readonly=false",
            "-v /a:/o:O",
            "-v vol:/v:nocopy",
            "-v vol:/w:nocopy",
            "--mount type=volume,target=/anon",
        ]);
    });

    test("podman: ConfigError for nocopy (must use -v) with `:` in the source, volume without a source", () => {
        expect(() => mountArgs(ContainerEngine.podman, [
            { type: "volume", source: "foo:bar", target: "/v", options: "nocopy" },
        ])).toThrow(ConfigError);

        expect(() => mountArgs(ContainerEngine.podman, [
            { type: "volume", target: "/v", options: "nocopy" },
        ])).toThrow(ConfigError);
    });

    test("podman: comma or quote in an object mount path is quoted in --mount with interpolation", () => {
        expect(mountArgs(ContainerEngine.podman, [
            { type: "bind", source: '${localWorkspaceFolder}/d = "a"', target: "/b", options: "ro" },
        ], '/home/user/my "work" files, a="b", c:"d"')).toStrictEqual([
            '--mount type=bind,"source=/home/user/my ""work"" files, a=""b"", c:""d""/d = ""a""",target=/b,ro',
        ]);
    });

    test("podman: comma or quote in an object mount path is quoted in --mount", () => {
        expect(mountArgs(ContainerEngine.podman, [
            { type: "bind", source: '/my,"x"', target: "/b" },
        ])).toStrictEqual([
            '--mount type=bind,"source=/my,""x""",target=/b',
        ]);
    });

    test("docker: --mount, options in --mount form, -v used only for z/Z (in -v form)", () => {
        expect(mountArgs(ContainerEngine.docker, [
            { type: "bind", source: "/a", target: "/b" },
            { type: "bind", source: "/a", target: "/c", options: "ro" },
            { type: "bind", source: "/a", target: "/c2", options: "readonly" },

            // docker --mount has no SELinux relabel, in -v, "readonly" is spelled "ro"
            { type: "bind", source: "/a", target: "/d", options: "readonly,z" },
            { type: "bind", source: "/a", target: "/d2", options: "relabel=private,bind-propagation=rslave" },

            { type: "bind", source: "/a", target: "/e", options: "rslave" },
            { type: "volume", source: "vol", target: "/v", options: "nocopy" },
            // unknown options are passed through as written
            { type: "bind", source: "/a", target: "/f", options: "foo=bar" },
            // consistency and rw in either spelling; in -v spelling when z forces -v
            { type: "bind", source: "/a", target: "/g", options: "cached,rw" },
            { type: "bind", source: "/a", target: "/h", options: "consistency=delegated,readonly=false,z" },
        ])).toStrictEqual([
            "--mount type=bind,source=/a,target=/b",
            "--mount type=bind,source=/a,target=/c,ro",
            "--mount type=bind,source=/a,target=/c2,ro",

            "-v /a:/d:ro,z",
            "-v /a:/d2:Z,rslave",

            "--mount type=bind,source=/a,target=/e,bind-propagation=rslave",
            "--mount type=volume,source=vol,target=/v,volume-nocopy",
            "--mount type=bind,source=/a,target=/f,foo=bar",
            "--mount type=bind,source=/a,target=/g,consistency=cached,readonly=false",
            "-v /a:/h:delegated,rw,z",
        ]);
    });

    test("docker: `:` in a path works with --mount, but not with -v options", () => {
        expect(mountArgs(ContainerEngine.docker, [
            { type: "bind", source: "/x/a:b", target: "/b", options: "ro" },
        ])).toStrictEqual([
            "--mount type=bind,source=/x/a:b,target=/b,ro",
        ]);

        expect(() => mountArgs(ContainerEngine.docker, [
            { type: "bind", source: "/x/a:b", target: "/b", options: "z" },
        ])).toThrow(ConfigError);

        expect(() => mountArgs(ContainerEngine.docker, [
            { type: "bind", source: "${localWorkspaceFolder}/foo", target: "/b", options: "ro,z" },
            { type: "bind", source: "${localWorkspaceFolder}/foo", target: "/b", options: "ro,z" },
        ], '/home/user/my "work" files, a="b", c:d'),
        ).toThrow(ConfigError);

        // a  drive letter is fine in -v
        expect(mountArgs(ContainerEngine.docker, [
            { type: "bind", source: "C:/x", target: "/b", options: "z" },
        ])).toStrictEqual([
            "-v C:/x:/b:z",
        ]);
    });

    // `weirdWsfs` and `wsfMounts` shared with the engine fixtures in `src/tests/fixtures/mounts`
    const root = "/groot";

    test("podman: workspace folder with space, comma, quote, colon", () => {
        for (const { wsf, srcFn } of weirdWsfs) {
            expect(mountArgs(ContainerEngine.podman, wsfMounts, `${root}/${wsf}`), wsf).toStrictEqual([
                `--mount type=bind,${srcFn(root, "")},target=/data`,
                `--mount type=bind,${srcFn(root, "")},target=/sel,z`,
                `--mount ${srcFn(root, "")},target=/str,type=bind`,
            ]);
        }
    });

    test("docker: workspace folder with space, comma, quote: z falls back to -v as is", () => {
        for (const { wsf, srcFn } of weirdWsfs.filter(w => !w.wsf.includes(":"))) {
            expect(mountArgs(ContainerEngine.docker, wsfMounts, `${root}/${wsf}`), wsf).toStrictEqual([
                `--mount type=bind,${srcFn(root, "")},target=/data`,
                // -v has no quoting/escaping, commas and quotes are plain characters there
                `-v ${root}/${wsf}:/sel:z`,
                `--mount ${srcFn(root, "")},target=/str,type=bind`,
            ]);
        }
    });

    test("docker: workspace folder with a colon: --mount works, z (-v) is a config error", () => {
        for (const { wsf, srcFn } of weirdWsfs.filter(w => w.wsf.includes(":"))) {
            // the `:` only appears after interpolation, the check must see it
            expect(() => mountArgs(ContainerEngine.docker, wsfMounts, `${root}/${wsf}`))
                .toThrow(ConfigError);

            expect(mountArgs(ContainerEngine.docker, [wsfMounts[0], wsfMounts[2]], `${root}/${wsf}`)).toStrictEqual([
                `--mount type=bind,${srcFn(root, "")},target=/data`,
                `--mount ${srcFn(root, "")},target=/str,type=bind`,
            ]);
        }

        // the target is checked for `:`
        expect(() => mountArgs(ContainerEngine.docker, [
            { type: "bind", source: "/a", target: "/x:y", options: "z" },
        ])).toThrow(ConfigError);

        // an anonymous volume with nocopy: docker's --mount works (-v doesn't)
        expect(mountArgs(ContainerEngine.docker, [
            { type: "volume", target: "/tgt", options: "nocopy" },
        ])).toStrictEqual(["--mount type=volume,target=/tgt,volume-nocopy"]);
    });

    test("none: none engine tweaks uses docker rules", () => {
        expect(mountArgs(ContainerEngine.none, [
            { type: "bind", source: "/a", target: "/b", options: "z" },
        ])).toStrictEqual([
            "-v /a:/b:z",
        ]);
    });
});
