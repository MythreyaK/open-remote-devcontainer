import { describe, expect, test } from "vitest";

import { ContainerConfig, ContainerEngine } from "../container";
import { ConfigError } from "../../extension/error";

import { withDefaults } from "./common";
import { initMocks } from "../../tests/common";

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
        expect(args).includes("-v mydata:/data:nocopy");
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

    test("podman: object mounts always use --mount, -v short options appended", () => {
        expect(mountArgs(ContainerEngine.podman, [
            { type: "bind", source: "/a", target: "/b", options: "ro,z" },
            { type: "bind", source: "/foo:bar", target: "/b", options: "ro,Z" },
            { type: "bind", source: "/foo:bar=z", target: "/b", options: "ro,Z" },
            { type: "bind", source: "/foo:bar=z,a", target: "/b", options: "ro,z" },
            { type: "volume", source: "vol", target: "/v", options: "nocopy" },
            { type: "volume", source: "foo:bar", target: "/v", options: "nocopy" },
            { type: "volume", source: "foo:bar", target: "/v", options: "nocopy" },
            { type: "volume", source: "foo:bar,z", target: "/v", options: "nocopy" },
            { type: "volume", target: "/anon" },
        ])).toStrictEqual([
            "--mount type=bind,source=/a,target=/b,ro,z",
            "--mount type=bind,source=/foo:bar,target=/b,ro,Z",
            "--mount type=bind,source=/foo:bar=z,target=/b,ro,Z",
            '--mount type=bind,"source=/foo:bar=z,a",target=/b,ro,z',
            "--mount type=volume,source=vol,target=/v,nocopy",
            "--mount type=volume,source=foo:bar,target=/v,nocopy",
            "--mount type=volume,source=foo:bar,target=/v,nocopy",
            '--mount type=volume,"source=foo:bar,z",target=/v,nocopy',
            "--mount type=volume,target=/anon",
        ]);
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

    test("docker: --mount without options or with ro/readonly, -v for z/Z/propagation", () => {
        expect(mountArgs(ContainerEngine.docker, [
            { type: "bind", source: "/a", target: "/b" },
            { type: "bind", source: "/a", target: "/c", options: "ro" },
            { type: "bind", source: "/a", target: "/d", options: "readonly,z" },
            { type: "bind", source: "/a", target: "/e", options: "rslave" },
        ])).toStrictEqual([
            "--mount type=bind,source=/a,target=/b",
            "--mount type=bind,source=/a,target=/c,ro",
            "-v /a:/d:readonly,z",
            "-v /a:/e:rslave",
        ]);
    });

    test("docker: ':' in a path works with --mount, but not with -v options", () => {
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

    /**
     * for cases where `${localWorkspaceFolder}` has special characters
     * it must be interpolated before the `:` check and the quoting
     * * Space: nothing special.
     * * Comma or quote: quoted in `--mount`.
     * * Colon: fine in `--mount`, impossible in `-v` (docker with `z`)
     */
    const weirdWsfs = [
        { wsf: "/groot/my proj", srcFn: (p: string) => `source=/groot/my proj${p}` },
        { wsf: "/groot/my,proj", srcFn: (p: string) => `"source=/groot/my,proj${p}"` },
        { wsf: '/groot/my "proj"', srcFn: (p: string) => `"source=/groot/my ""proj""${p}"` },
        { wsf: '/groot/my "proj" c=d', srcFn: (p: string) => `"source=/groot/my ""proj"" c=d${p}"` },
        { wsf: '/groot/my "proj" c:d', srcFn: (p: string) => `"source=/groot/my ""proj"" c:d${p}"` },
        { wsf: "/groot/my:proj", srcFn: (p: string) => `source=/groot/my:proj${p}` },
    ];
    const wsfMounts = [
        { type: "bind", source: "${localWorkspaceFolder}/data", target: "/data" },
        { type: "bind", source: "${localWorkspaceFolder}/sel", target: "/sel", options: "z" },
        "source=${localWorkspaceFolder}/str,target=/str,type=bind",
    ];

    test("podman: workspace folder with space, comma, quote, colon", () => {
        for (const { wsf, srcFn } of weirdWsfs) {
            expect(mountArgs(ContainerEngine.podman, wsfMounts, wsf), wsf).toStrictEqual([
                `--mount type=bind,${srcFn("/data")},target=/data`,
                `--mount type=bind,${srcFn("/sel")},target=/sel,z`,
                `--mount ${srcFn("/str")},target=/str,type=bind`,
            ]);
        }
    });

    test("docker: workspace folder with space, comma, quote: z falls back to -v as is", () => {
        for (const { wsf, srcFn } of weirdWsfs.filter(w => !w.wsf.includes(":"))) {
            expect(mountArgs(ContainerEngine.docker, wsfMounts, wsf), wsf).toStrictEqual([
                `--mount type=bind,${srcFn("/data")},target=/data`,
                // -v has no quoting/escaping, commas and quotes are plain characters there
                `-v ${wsf}/sel:/sel:z`,
                `--mount ${srcFn("/str")},target=/str,type=bind`,
            ]);
        }
    });

    test("docker: workspace folder with a colon: --mount works, z (-v) is a config error", () => {
        for (const { wsf, srcFn } of weirdWsfs.filter(w => w.wsf.includes(":"))) {
            // the ':' only appears after interpolation, the check must see it
            expect(() => mountArgs(ContainerEngine.docker, wsfMounts, wsf))
                .toThrow(ConfigError);

            // the target is checked for ':'
            expect(() => mountArgs(ContainerEngine.docker, [
                { type: "bind", source: "/a", target: "/x:y", options: "z" },
            ])).toThrow(ConfigError);

            // no source = volume, nothing to check there, -v is just target:options
            expect(mountArgs(ContainerEngine.docker, [
                { type: "volume", target: "/tgt", options: "nocopy" },
            ])).toStrictEqual(["-v /tgt:nocopy"]);

            expect(mountArgs(ContainerEngine.docker, [wsfMounts[0], wsfMounts[2]], wsf)).toStrictEqual([
                `--mount type=bind,${srcFn("/data")},target=/data`,
                `--mount ${srcFn("/str")},target=/str,type=bind`,
            ]);
        }
    });

    test("none: none engine tweaks uses docker rules", () => {
        expect(mountArgs(ContainerEngine.none, [
            { type: "bind", source: "/a", target: "/b", options: "z" },
        ])).toStrictEqual([
            "-v /a:/b:z",
        ]);
    });
});
