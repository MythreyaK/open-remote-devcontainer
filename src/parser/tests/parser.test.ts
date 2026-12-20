import { describe, expect, test } from "vitest";
import * as assert from "assert";

import * as parser from "../schema";
import { checkRemoteEnvHome, filterRemoteEnv, isValidRemoteEnvName, parseDevcontainer } from "../parser";
import { ParseError } from "../../extension/error";
import { initMocks } from "../../tests/common";

initMocks();

describe("Parser tests", () => {
    test("Parse mounts", () => {
        {
            const jsondata = {
                type: "bind",
                source: "/home/username/dir",
                target: "/workspace/dir",
                options: "ro,z",
            };

            const p = parser.Mount_z.safeParse(jsondata);
            expect(p.success).toBe(true);

            if (!p.success) {
                throw new Error("Expected parse to work");
            }

            const o = p.data;
            expect(o.type).eq("bind");
            expect(o.source).eq("/home/username/dir");
            expect(o.target).eq("/workspace/dir");
            expect(o.options).eq("ro,z");
        }
        {
            const jsondata = {
                type: "volume",
                target: "/workspace/dir",
                options: "ro",
            };

            const p = parser.Mount_z.safeParse(jsondata);
            if (!p.success) {
                throw new Error("Expected parse to work");
            }

            const o = p.data;
            expect(o.type).eq("volume");
            expect(o.source).eq(undefined);
            expect(o.target).eq("/workspace/dir");
            expect(o.options).eq("ro");
        }
        {
            const jsondata = {
                type: "somethingelse",
                target: "/workspace/dir",
                options: "ro",
            };

            const p = parser.Mount_z.safeParse(jsondata);
            expect(p.success).toBe(false);
        }
    });

    test("Parse both build syntax", () => {
        {
            const jsondata = {
                name: "devc",
                build: {
                    dockerfile: "ubuntu",
                    context: "dir",
                    args: {
                        ARG1: "VAL1",
                    },
                },
            };

            const o = parser.ConfigSchema.parse(jsondata);

            expect(o).toHaveProperty("name", "devc");
            expect(o).toHaveProperty("build.dockerfile", "ubuntu");
            expect(o).toHaveProperty("build.context", "dir");
            expect(o).toHaveProperty("build.args.ARG1", "VAL1");
        }
        {
            const jsondata = {
                name: "devc",
                dockerFile: "ubuntu",
                context: "dir",
                build: {
                    args: {
                        ARG1: "VAL1",
                    },
                },
            };

            const o = parser.ConfigSchema.parse(jsondata);

            // we transform in the parser to this "new" format
            expect(o).toHaveProperty("name", "devc");
            expect(o).toHaveProperty("build.dockerfile", "ubuntu");
            expect(o).toHaveProperty("build.context", "dir");
            expect(o).toHaveProperty("build.args.ARG1", "VAL1");
        }
    });

    test("Extract remote workspace mount dest from workspaceMount", () => {
        {
            // restricting it to just one is handled in the parser
            const mounts = [
                { test: "source=/foo,target=/bar", result: "/bar" },
                { test: "source=/dir1/foo,target=/dir2/bar,type=bind", result: "/dir2/bar" },
                { test: "source=/dir1/foo,target=/dir3/bar/baz,consistency=cached,foo=bar", result: "/dir3/bar/baz" },
                // "target" inside the path value is not a second target
                { test: "source=/dir1/foo,target=/dir3/bar/target,consistency=cached,foo=bar", result: "/dir3/bar/target" },
                { test: "source=/dir1/foo,target=/target,consistency=cached,foo=bar", result: "/target" },
                { test: "source=/dir1/foo,target=/target/bar,consistency=cached,foo=bar", result: "/target/bar" },
                { test: "source=target,target=/target/bar,consistency=cached,foo=bar", result: "/target/bar" },
                { test: "source=/home/用户/项目,target=/workspace/проект,type=bind", result: "/workspace/проект" },
                { test: "source=/home/用户/项目,target=/workspace/проект/target,type=bind", result: "/workspace/проект/target" },
                // docker/podman key aliases, keys are case-insensitive
                { test: "src=/foo,dst=/bar,type=bind", result: "/bar" },
                { test: "src=/foo,destination=/bar,type=bind", result: "/bar" },
                { test: "src=/foo,dest=/bar,type=bind", result: "/bar" }, // podman only
                { test: "Source=/foo,Target=/bar,Type=bind", result: "/bar" },
            ];

            for (const mount of mounts) {
                expect(parser.extractWorkspaceMountTarget(mount.test)).eq(mount.result);
            }
        }
    });

    test("workspaceMount source: aliases, type=bind is case-insensitive, volumes have no host source", () => {
        expect(parser.extractWorkspaceMountSource("src=/foo,dst=/bar,type=bind")).eq("/foo");
        expect(parser.extractWorkspaceMountSource("SOURCE=/foo,target=/bar,TYPE=BIND")).eq("/foo");
        expect(parser.extractWorkspaceMountSource("source=myvol,target=/bar")).toBeUndefined();
        expect(parser.extractWorkspaceMountSource("source=myvol,target=/bar,type=volume")).toBeUndefined();
        // no type: a volume named "target" (not a target), and volumes have no host source
        expect(parser.extractWorkspaceMountSource("source=target,target=/target/bar")).toBeUndefined();
        expect(parser.extractWorkspaceMountTarget("source=target,target=/target/bar")).eq("/target/bar");
        // TODO: as a bind mount, "target" is the source as written. docker rejects relative bind paths,
        // podman resolves them against its cwd. So ideally the local workspace folder for the engine's create cmd
        expect(parser.extractWorkspaceMountSource("source=target,target=/target/bar,type=bind")).eq("target");

        const res = parser.ConfigSchema.safeParse({
            image: "ubuntu",
            workspaceFolder: "/bar",
            workspaceMount: "src=/foo,dst=/bar,type=bind",
        });
        expect(res.success).toBe(true);
    });

    test("Reject missing target in workspaceMount", () => {
        const data = {
            name: "foo",
            image: "ubuntu",
            workspaceMount: "source=/dir1/foo,tgt=bar",
        };

        const res = parser.ConfigSchema.safeParse(data);
        expect(res.success).toBe(false);
        expect(res.error?.message.search("not detect a 'target=...' mount")).greaterThan(0);
    });

    test("Reject ${containerWorkspaceFolder[Basename]} in workspaceFolder and workspaceMount", () => {
        const data = [
            {
                name: "foo",
                image: "ubuntu",
                workspaceFolder: "/workdir/${containerWorkspaceFolderBasename}",
            },
            {
                name: "foo",
                image: "ubuntu",
                workspaceFolder: "/workdir/${containerWorkspaceFolder}/subdir",
            },
            {
                name: "foo",
                image: "ubuntu",
                workspaceMount: "source=/home/username/workdir,target=/workdirs/${containerWorkspaceFolder}/subdir",
            },
            {
                name: "foo",
                image: "ubuntu",
                workspaceMount: "source=/home/username/workdir,target=/workdirs/${containerWorkspaceFolderBasename}/subdir",
            },
        ];

        for (const spec of data) {
            const res = parser.ConfigSchema.safeParse(spec);
            expect(res.success).toBe(false);
            expect(res.error?.message.search("Circular reference")).greaterThan(0);
        }
    });

    test("Reject zero source or target matches in workspaceMount", () => {
        {
            const jsonbase = { name: "foo", image: "ubuntu", workspaceFolder: "/foo" };
            const jsondatas = [
                { ...jsonbase, workspaceMount: "source=/foo,type=bind" },
                { ...jsonbase, workspaceMount: "target=/dir2/bar" },
                { ...jsonbase, workspaceMount: "target=/dir2/bar,type=bind" },
            ];

            for (const data of jsondatas) {
                const res = parser.ConfigSchema.safeParse(data);
                expect(res.success).toBe(false);
                expect(res.error?.message.search("not detect a")).greaterThan(0);
            }
        }
    });

    test("Reject multiple source matches in workspaceMount", () => {
        {
            const jsonbase = { name: "foo", image: "ubuntu", workspaceFolder: "/foo" };
            const jsondatas = [
                { ...jsonbase, workspaceMount: "source=/foo,target=/bar,source=/fooo" },
                { ...jsonbase, workspaceMount: "source=/home/用户/target=项目,target=/workspace,source=проект,type=bind" },
            ];

            for (const data of jsondatas) {
                const res = parser.ConfigSchema.safeParse(data);
                expect(res.success).toBe(false);
                expect(res.error?.message.search("multiple mount source")).greaterThan(0);
            }
        }
    });

    test("extractWorkspaceMount*: options without '=' are skipped", () => {
        // options without "=" in them (like readonly) are not key=value
        // they should be skipped when looking for source or target
        expect(parser.extractWorkspaceMountTarget("source=/a,target=/b,readonly")).eq("/b");
        expect(parser.extractWorkspaceMountSource("source=/a,target=/b,type=bind,readonly")).eq("/a");
    });

    test("extractWorkspaceMount*: other key=value options are skipped by key name", () => {
        expect(parser.extractWorkspaceMountTarget("source=/a,target=/b,consistency=cached,foo=bar")).eq("/b");
    });

    test("extractWorkspaceMount*: values may contain '='", () => {
        expect(parser.extractWorkspaceMountTarget("source=/a,target=/b=c")).eq("/b=c");
        expect(parser.extractWorkspaceMountSource("source=/a=b,target=/c,type=bind")).eq("/a=b");
    });

    test("extractWorkspaceMount*: a value containing 'target=' is not a second target", () => {
        expect(parser.extractWorkspaceMountSource("source=/a/target=x,target=/b,type=bind")).eq("/a/target=x");
        expect(parser.extractWorkspaceMountTarget("source=/a/target=x,target=/b,type=bind")).eq("/b");
    });

    test("extractWorkspaceMount*: zero or multiple source/target matches throw", () => {
        // postparseCheck rejects these first, the functions should throw on their own too
        expect(() => parser.extractWorkspaceMountTarget("source=/a")).toThrow("expected one `target=`");
        expect(() => parser.extractWorkspaceMountTarget("target=/a,dst=/b")).toThrow("more than one `target=`");
        expect(() => parser.extractWorkspaceMountSource("target=/a,type=bind")).toThrow("expected one `source=`");
        expect(() => parser.extractWorkspaceMountSource("source=/a,src=/b,target=/c,type=bind")).toThrow("more than one `source=`");
    });

    test("splitMountOpts: quoting like docker / podman", () => {
        expect(parser.splitMountOpts("type=bind,source=/a,target=/b"))
            .toStrictEqual(["type=bind", "source=/a", "target=/b"]);

        // whole option quoted: commas and "=" inside, a "" is a literal quote (so idk the
        // first " kinda escapes and literal-izes the second ")
        expect(parser.splitMountOpts('type=bind,"source=/a,b=c",target=/b'))
            .toStrictEqual(["type=bind", "source=/a,b=c", "target=/b"]);

        expect(parser.splitMountOpts('"source=/q""x",target=/b'))
            .toStrictEqual(['source=/q"x', "target=/b"]);

        expect(parser.splitMountOpts("source=/a,"))
            .toStrictEqual(["source=/a", ""]);

        // a bare " is rejected by both engines in a non-quoted field
        expect(() => parser.splitMountOpts('source="/a,b",target=/b')).toThrow("quote the whole option");
        expect(() => parser.splitMountOpts('"source=/a,target=/b')).toThrow("unterminated quote");
        expect(() => parser.splitMountOpts('"source=/a"x,target=/b')).toThrow("after a closing quote");
    });

    test("mountOpt: quotes only when needed, round-trips through splitMountOpts", () => {
        expect(parser.safeMount("source", "/home/u/proj")).eq("source=/home/u/proj");
        expect(parser.safeMount("source", "/home/u/a,b")).eq('"source=/home/u/a,b"');
        expect(parser.safeMount("source", '/home/u/say "hi"')).eq('"source=/home/u/say ""hi"""');

        const paths = ["/a,b", '/q"x', '/a,"b"', '/""', "/,", '/x,y"z,"', '/ünïcode,ɐ"üwü'];
        for (const p of paths) {
            expect(parser.splitMountOpts(`${parser.safeMount("source", p)},target=/t`)).toStrictEqual([`source=${p}`, "target=/t"]);
        }
    });

    test("workspaceMount: quoted option with commas, quoted value only is rejected", () => {
        const baseJson = {
            name: "foo",
            image: "ubuntu",
            workspaceFolder: "/foo",
        };

        {
            const data = {
                ...baseJson,
                workspaceMount: '"source=/dir1/foo,source=bar",target=/dir2/bar,type=bind',
            };
            expect(parser.ConfigSchema.safeParse(data).success).toBe(true);
            expect(parser.extractWorkspaceMountSource(data.workspaceMount)).eq("/dir1/foo,source=bar");
            expect(parser.extractWorkspaceMountTarget(data.workspaceMount)).eq("/dir2/bar");
        }
        {
            const data = {
                ...baseJson,
                workspaceMount: 'source="/dir1/foo,source=bar",target=/dir2/bar,type=bind',
            };
            const res = parser.ConfigSchema.safeParse(data);
            expect(res.success).toBe(false);
            expect(res.error?.message).contains("quote the whole option");
        }
    });

    test("Reject multiple target matches in workspaceMount", () => {
        {
            const jsonbase = { name: "foo", image: "ubuntu", workspaceFolder: "/foo" };
            const jsondatas = [
                { ...jsonbase, workspaceMount: "source=/foo,target=/bar,target=/fooo" },
                { ...jsonbase, workspaceMount: "source=/home/用户/target=项目,target=/workspace,target=проект,type=bind" },
            ];

            for (const data of jsondatas) {
                const res = parser.ConfigSchema.safeParse(data);
                expect(res.success).toBe(false);
                expect(res.error?.message.search("multiple mount targets")).greaterThan(0);
            }
        }
    });

    test("Image or dockerfile must be present", () => {
        {
            const jsondata = {
                name: "devc",
            };

            const o = parser.ConfigSchema.safeParse(jsondata);
            expect(o.success).toBe(false);
        }
    });

    test("both image and build/dockerFile must not be present", () => {
        const jsondata1 = {
            name: "devc",
            image: "ubuntu:24.04",
            build: {
                dockerfile: "dockerfile",
            },
        };

        const jsondata2 = {
            name: "devc",
            image: "ubuntu:24.04",
            dockerFile: "dockerfile",
        };

        const o1 = parser.ConfigSchema.safeParse(jsondata1);
        expect(o1.success).toBe(false);

        const o2 = parser.ConfigSchema.safeParse(jsondata2);
        expect(o2.success).toBe(false);
    });

    test("unknown fields are silently ignored", () => {
        const cfg = {
            image: "ubuntu",
            features: { "ghcr.io/devcontainers/features/node:1": {} },
            customizations: { vscode: { extensions: ["ms-python.python"] } },
        };
        const result = parser.ConfigSchema.safeParse(cfg);
        expect(result.success).toBe(true);
    });

    test("remoteEnv accepts null values for unsetting", () => {
        const cfg = {
            image: "ubuntu",
            remoteEnv: { SET_THIS: "value", UNSET_THIS: null },
        };
        const result = parser.ConfigSchema.safeParse(cfg);
        expect(result.success).toBe(true);
        if (result.success) {
            expect(result.data.remoteEnv).toStrictEqual({ SET_THIS: "value", UNSET_THIS: null });
        }
    });

    test("remoteEnv rejects non-string non-null values", () => {
        const cfg = {
            image: "ubuntu",
            remoteEnv: { BAD: 123 },
        };
        const result = parser.ConfigSchema.safeParse(cfg);
        expect(result.success).toBe(false);
    });

    test("lifecycle command forms", () => {
        const lifecycleFields = [
            "initializeCommand",
            "onCreateCommand",
            "updateContentCommand",
            "postCreateCommand",
            "postStartCommand",
            "postAttachCommand",
        ] as const;

        for (const field of lifecycleFields) {
            const asString = { image: "ubuntu", [field]: "echo hello" };
            const asArray = { image: "ubuntu", [field]: ["echo", "hello"] };
            const asRecord = { image: "ubuntu", [field]: { cmd1: "echo hello", cmd2: ["a", "b"] } };

            if (field === "initializeCommand") {
                expect(parser.ConfigSchema.safeParse(asRecord).success, `${field} as record`).toBe(false);
                expect(parser.ConfigSchema.safeParse(asString).success, `${field} as string`).toBe(true);
                expect(parser.ConfigSchema.safeParse(asArray).success, `${field} as array`).toBe(true);
            }
            else {
                expect(parser.ConfigSchema.safeParse(asString).success, `${field} as string`).toBe(true);
                expect(parser.ConfigSchema.safeParse(asArray).success, `${field} as array`).toBe(true);
                expect(parser.ConfigSchema.safeParse(asRecord).success, `${field} as record`).toBe(true);
            }
        }
    });

    test("customizations.vscode.extensions is parsed", () => {
        const cfg = {
            image: "ubuntu",
            customizations: {
                vscode: {
                    extensions: ["llvm-vs-code-extensions.vscode-clangd", "jeanp413.open-remote-ssh"],
                },
            },
        };
        const result = parser.ConfigSchema.safeParse(cfg);
        expect(result.success).toBe(true);
        if (result.success) {
            expect(result.data.customizations?.vscode?.extensions).toStrictEqual([
                "llvm-vs-code-extensions.vscode-clangd",
                "jeanp413.open-remote-ssh",
            ]);
        }
    });

    test("customizations without extensions is valid", () => {
        const cfg = {
            image: "ubuntu",
            customizations: { vscode: {} },
        };
        const result = parser.ConfigSchema.safeParse(cfg);
        expect(result.success).toBe(true);
    });

    test("spec defaults: image config", () => {
        const result = parser.ConfigSchema.parse({ image: "ubuntu" });

        expect(result.overrideCommand).toBe(true);
        expect(result.shutdownAction).toBe("stopContainer");
        expect(result.updateRemoteUserUID).toBe(true);
        expect(result.userEnvProbe).toBe("loginInteractiveShell");
        expect(result.init).toBe(false);
        expect(result.privileged).toBe(false);
        expect(result.capAdd).toStrictEqual([]);
        expect(result.securityOpt).toStrictEqual([]);
        expect(result.runArgs).toStrictEqual([]);
        expect(result.forwardPorts).toStrictEqual([]);
    });

    test("spec defaults: dockerfile config", () => {
        const result = parser.ConfigSchema.parse({
            build: { dockerfile: "Dockerfile" },
        });

        expect(result.overrideCommand).toBe(true);
        expect(result.shutdownAction).toBe("stopContainer");
        expect(result.updateRemoteUserUID).toBe(true);
        expect(result.userEnvProbe).toBe("loginInteractiveShell");
        expect(result.init).toBe(false);
        expect(result.privileged).toBe(false);
        expect(result.capAdd).toStrictEqual([]);
        expect(result.securityOpt).toStrictEqual([]);
        expect(result.runArgs).toStrictEqual([]);
        expect(result.forwardPorts).toStrictEqual([]);

        assert.ok(parser.isDockerfileBased(result));
        expect(result.build.context).toBe(".");
        expect(result.build.options).toStrictEqual([]);
    });
});

describe("remoteEnv filters invalid keys", () => {
    test("isValidRemoteEnvName: shell variable names only, no readonly vars", () => {
        for (const ok of ["FOO", "foo", "_FOO", "FOO_1", "_", "PATH", "HOME"]) {
            expect(isValidRemoteEnvName(ok), ok).toBe(true);
        }
        for (const bad of [
            "", "1FOO", "MY-VAR", "MY VAR", "A=B", "FOO;rm",
            "$FOO", "ÜwÜ", "UID", "EUID", "PPID", "SHELLOPTS",
        ]) {
            expect(isValidRemoteEnvName(bad), bad).toBe(false);
        }
    });

    test("filterRemoteEnv: keeps valid keys (including null)", () => {
        const { remoteEnv, filtered } = filterRemoteEnv({
            "KEEP": "x",
            "UNSET_ME": null,
            "MY-VAR": "y",
            "UID": "1234",
        });
        expect(remoteEnv).toStrictEqual({ KEEP: "x", UNSET_ME: null });
        expect(filtered).toStrictEqual(["MY-VAR", "UID"]);
    });

    test("filterRemoteEnv: nothing filtered", () => {
        expect(filterRemoteEnv({ A: "1" })).toStrictEqual({ remoteEnv: { A: "1" }, filtered: [] });
        expect(filterRemoteEnv({})).toStrictEqual({ remoteEnv: {}, filtered: [] });
    });
});

describe("remoteEnv.HOME", () => {
    test("accepted: absolute, variables, not set", () => {
        for (const home of ["/home/vscode", "${containerWorkspaceFolder}/.home", "${localEnv:HOME}/devhome"]) {
            expect(() => { checkRemoteEnvHome({ HOME: home }); }, home).not.toThrow();
        }
        expect(() => { checkRemoteEnvHome({ OTHER: "x" }); }).not.toThrow();
    });

    test("rejected: empty, relative paths, ${containerEnv:...}, single-quotes, or newline", () => {
        for (const home of ["", "  ", "relative/home", "~/home", "${containerEnv:HOME}/x", "/x/${containerEnv:USER}",
            "/home/o'brien", "/home/a\nb", "/home/a\rb"]) {
            expect(() => { checkRemoteEnvHome({ HOME: home }); }, home).toThrow(ParseError);
        }
    });

    test("rejected: null, the `.env.sh` would unset HOME for the server install", () => {
        expect(() => { checkRemoteEnvHome({ HOME: null }); }).toThrow(ParseError);
    });

    test("parseDevcontainer checks it", async () => {
        const json = (home: string) => JSON.stringify({ image: "ubuntu", remoteEnv: { HOME: home } });
        await expect(parseDevcontainer(json(""))).rejects.toThrow(ParseError);
        await expect(parseDevcontainer(json("/home/dev"))).resolves.toBeDefined();
    });
});
