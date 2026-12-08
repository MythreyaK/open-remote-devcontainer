import path from "node:path";
import { describe, expect, test } from "vitest";

import { ContainerConfig } from "../container";

import { withDefaults } from "./common";
import { initMocks } from "../../tests/common";

initMocks();

describe("workspace mounts", () => {
    const localWsf = "/home/localuser/workspaces/someproject";
    const cfgPath = "/home/localuser/workspaces/someproject/.devcontainer/devcontainer.json";
    const localWsfBasename = path.parse(localWsf).base;

    const commonCfg = withDefaults({
        name: "test",
        image: "ubuntu:24.04",
    });

    test("sanity", () => {
        expect(localWsfBasename).eq("someproject");
    });

    test("default mount: comma or quote in the local path is quoted, values stay unquoted", () => {
        const weird = '/home/shrek/my so-called "proj", "work"';
        const cc = ContainerConfig.create(weird, `${weird}/.devcontainer/devcontainer.json`, commonCfg, {});

        expect(cc.getWorkspaceMountSource()).eq(weird);
        expect(cc.getWorkspaceMountTarget()).eq('/workspaces/my so-called "proj", "work"');
        expect(cc.getContainerWorkspaceFolder()).eq('/workspaces/my so-called "proj", "work"');

        const args = cc.getRunCreateCmd("ubuntu:24.04", "foo");
        const mount = args[args.indexOf("--mount") + 1];
        expect(mount).eq('"source=/home/shrek/my so-called ""proj"", ""work""","target=/workspaces/my so-called ""proj"", ""work""",type=bind');
    });

    test("user mounts: ${localWorkspaceFolder} with a comma or quote is interpolated per option and quoted", () => {
        const weird = '/home/shrek/my so-called "proj", "work"';
        const quotedSrc = '"source=/home/shrek/my so-called ""proj"", ""work"""';

        // quoting for `mount: [{...}, ...]` is handled in mount.test.ts

        const cfg = withDefaults({
            ...commonCfg,
            workspaceFolder: "/workspaces/x",
            workspaceMount: "source=${localWorkspaceFolder},target=/workspaces/x,type=bind",
            mounts: [
                "source=${localWorkspaceFolder}/data,target=/data,type=bind",
                // already quoted by the user = same result, quoted only where needed
                '"source=${localWorkspaceFolder}",target=/w2,type=bind,readonly',
            ],
        });
        const cc = ContainerConfig.create(weird, `${weird}/devcontainer.json`, cfg, {});
        expect(cc.getWorkspaceMountSource()).eq(weird);

        const args = cc.getRunCreateCmd("ubuntu:24.04", "foo");
        const mounts = args.flatMap((a, i) => (a === "--mount" ? [args[i + 1]] : []));
        expect(mounts).toStrictEqual([
            '"source=/home/shrek/my so-called ""proj"", ""work""/data",target=/data,type=bind',
            `${quotedSrc},target=/w2,type=bind,readonly`,
            `${quotedSrc},target=/workspaces/x,type=bind`,
        ]);
    });

    test("neither set: defaults", () => {
        const cfg = commonCfg;
        const cc = ContainerConfig.create(localWsf, cfgPath, cfg, {});

        expect(cc.isImageBased()).toBe(true);
        const createArgs = cc.getRunCreateCmd(cfg.image, "foobar");

        expect(cc.getContainerWorkspaceFolder()).eq(`/workspaces/${localWsfBasename}`);
        expect(cc.getWorkspaceMountSource()).eq(localWsf);
        expect(cc.getWorkspaceMountTarget()).eq(`/workspaces/${localWsfBasename}`);
        expect(cc.cfg.workspaceFolder).toBeUndefined();
        expect(cc.cfg.workspaceMount).toBeUndefined();
        expect(createArgs.join(" ")).includes(`--mount source=${localWsf},target=/workspaces/${localWsfBasename},type=bind`);
    });

    test("both set: passthrough", () => {
        for (const dir of ["/custom/dir", "/custom/dir/subdir"]) {
            const cfg = withDefaults({
                ...commonCfg,
                workspaceFolder: dir,
                workspaceMount: "source=${localWorkspaceFolder}/sub-folder,target=/custom/dir,type=bind,consistency=cached",
            });

            const cc = ContainerConfig.create(localWsf, cfgPath, cfg, {});

            expect(cc.cfg.workspaceFolder).eq(dir);
            expect(cc.getContainerWorkspaceFolder()).eq(dir);
            expect(cc.getWorkspaceMountSource()).eq(`${localWsf}/sub-folder`);
            expect(cc.getWorkspaceMountTarget()).eq("/custom/dir");

            expect(cc.isImageBased()).toBe(true);
            const createArgs = cc.getRunCreateCmd(cfg.image, "foobar");

            expect(cfg.workspaceMount).toBeDefined();
            if (!cfg.workspaceMount) { throw new Error("Expected cfg.workspaceMount to be defined!"); }

            expect(createArgs.join(" "))
                .contains(` --mount ${cfg.workspaceMount.replace("${localWorkspaceFolder}", localWsf)} `)
                .not.contains("${localWorkspaceFolder}")
                .not.contains("/custom/dir/subdir");
        }
    });

    test("only workspaceFolder: infer mount", () => {
        const cfg = withDefaults({
            ...commonCfg,
            workspaceFolder: "/workspaces/myproject/src",
        });

        const cc = ContainerConfig.create(localWsf, cfgPath, cfg, {});
        const createArgs = cc.getRunCreateCmd(cfg.image, "foobar");

        expect(cc.isImageBased()).toBe(true);
        expect(cc.cfg.workspaceFolder).eq("/workspaces/myproject/src");
        expect(cc.cfg.workspaceMount).toBeUndefined();
        expect(cc.getContainerWorkspaceFolder()).eq("/workspaces/myproject/src");
        expect(cc.getWorkspaceMountSource()).eq(localWsf);
        expect(cc.getWorkspaceMountTarget()).eq(`/workspaces/${localWsfBasename}`);
        expect(createArgs.join(" "))
            .contains(` --mount source=${localWsf},target=/workspaces/${localWsfBasename},type=bind `);
    });

    test("only workspaceFolder: monorepo subfolder", () => {
        const cfg = withDefaults({
            ...commonCfg,
            workspaceFolder: "/workspaces/dir/frontend",
        });

        const cc = ContainerConfig.create(localWsf, cfgPath, cfg, {});

        expect(cc.isImageBased()).toBe(true);
        expect(cc.cfg.workspaceFolder).eq("/workspaces/dir/frontend");
        expect(cc.cfg.workspaceMount).toBeUndefined();
        expect(cc.getContainerWorkspaceFolder()).eq("/workspaces/dir/frontend");
        expect(cc.getWorkspaceMountSource()).eq(localWsf);
        expect(cc.getWorkspaceMountTarget()).eq(`/workspaces/${localWsfBasename}`);
        expect(cc.getRunCreateCmd(cfg.image, "foobar").join(" "))
            .contains(` --mount source=${localWsf},target=/workspaces/${localWsfBasename},type=bind `)
            .not.contains(cfg.workspaceFolder);
    });

    test("only workspaceMount: infer folder", () => {
        const cfg = withDefaults({
            ...commonCfg,
            workspaceMount: "source=${localWorkspaceFolder}/sub-folder,target=/workspaces/dir,type=bind,consistency=cached",
        });

        const cc = ContainerConfig.create(localWsf, cfgPath, cfg, {});

        expect(cc.cfg.workspaceFolder).toBeUndefined();
        expect(cc.getContainerWorkspaceFolder()).eq("/workspaces/dir");
        expect(cc.getWorkspaceMountSource()).eq(`${localWsf}/sub-folder`);
        expect(cc.getWorkspaceMountTarget()).eq("/workspaces/dir");

        expect(cc.isImageBased()).toBe(true);
        const createArgs = cc.getRunCreateCmd(cfg.image, "foobar");
        expect(createArgs)
            .contains(`${cfg.workspaceMount?.replace("${localWorkspaceFolder}", localWsf)}`)
            .not.contains("${localWorkspaceFolder}");
    });

    test("empty workspaceMount: schema parse works", () => {
        const cfg = withDefaults({ image: "ubuntu:24.04", workspaceMount: "" });
        expect(cfg.workspaceMount).toBe("");
    });

    test("empty workspaceMount: skips mount in getRunCreateCmd()", () => {
        const cfg = withDefaults({ image: "ubuntu:24.04", workspaceMount: "" });
        const cc = ContainerConfig.create(localWsf, cfgPath, cfg, {});
        const cmd = cc.getRunCreateCmd(cfg.image, "tmp");

        expect(cc.getContainerWorkspaceFolder()).toBe(`/workspaces/${localWsfBasename}`);
        expect(cc.getWorkspaceMountSource()).toBeUndefined();
        expect(cc.getWorkspaceMountTarget()).toBeUndefined();
        expect(cmd).not.toContain("--mount");
    });

    test("empty workspaceMount: default workspaceFolder", () => {
        const cfg = withDefaults({ image: "ubuntu:24.04", workspaceMount: "" });
        const cc = ContainerConfig.create(localWsf, cfgPath, cfg, {});
        const cmd = cc.getRunCreateCmd(cfg.image, "tmp");

        expect(cc.getContainerWorkspaceFolder()).toBe(`/workspaces/${localWsfBasename}`);
        expect(cc.getWorkspaceMountSource()).toBeUndefined();
        expect(cc.getWorkspaceMountTarget()).toBeUndefined();
        expect(cmd).not.toContain("--mount");
    });

    test("empty workspaceMount: explicit workspaceFolder", () => {
        const cfg = withDefaults({
            image: "ubuntu:24.04",
            workspaceMount: "",
            workspaceFolder: "/home/user/workspace",
        });

        const cc = ContainerConfig.create(localWsf, cfgPath, cfg, {});
        const cmd = cc.getRunCreateCmd(cfg.image, "tmp");

        expect(cc.getContainerWorkspaceFolder()).toBe("/home/user/workspace");
        expect(cc.getWorkspaceMountSource()).toBeUndefined();
        expect(cc.getWorkspaceMountTarget()).toBeUndefined();
        expect(cmd).not.toContain("--mount");
    });

    test("empty workspaceMount: configId is not same as unspecified", () => {
        const cfg_a = withDefaults({ image: "ubuntu:24.04", workspaceMount: "" });
        const cc_a = ContainerConfig.create(localWsf, cfgPath, cfg_a);

        const cfg_b = withDefaults({ image: "ubuntu:24.04" });
        const cc_b = ContainerConfig.create(localWsf, cfgPath, cfg_b);

        expect(cc_a.getConfigId()).not.eq(cc_b.getConfigId());
    });

    test("volume workspaceMount: getWorkspaceMountSource is undefined", () => {
        const cfg = withDefaults({ image: "ubuntu:24.04", workspaceMount: "source=myvol,target=/workspaces/vol" });
        const cc = ContainerConfig.create(localWsf, cfgPath, cfg);

        expect(cc.getWorkspaceMountSource()).toBeUndefined();
        expect(cc.getWorkspaceMountTarget()).eq("/workspaces/vol");
    });

    test("workspaceFolder: local variables are interpolated", () => {
        const cfg = withDefaults({
            ...commonCfg,
            workspaceFolder: "/workspaces/${localWorkspaceFolderBasename}/src",
        });
        const cc = ContainerConfig.create(localWsf, cfgPath, cfg, {});

        expect(cc.getContainerWorkspaceFolder()).eq(`/workspaces/${localWsfBasename}/src`);
        expect(cc.getWorkspaceMountSource()).eq(localWsf);
        expect(cc.getWorkspaceMountTarget()).eq(`/workspaces/${localWsfBasename}`);
    });

    test("workspaceMount: local variables in the target are interpolated", () => {
        const cfg = withDefaults({
            ...commonCfg,
            workspaceMount: "source=${localWorkspaceFolder}/tgt,target=/workspaces/${localWorkspaceFolderBasename},type=bind",
        });
        const cc = ContainerConfig.create(localWsf, cfgPath, cfg, {});

        expect(cc.getContainerWorkspaceFolder()).eq(`/workspaces/${localWsfBasename}`);
        expect(cc.getWorkspaceMountSource()).eq(`${localWsf}/tgt`);
        expect(cc.getWorkspaceMountTarget()).eq(`/workspaces/${localWsfBasename}`);
    });

    test("workspaceFolder: ${containerWorkspaceFolder} in containerEnv uses the folder, not the mount target", () => {
        const cfg = withDefaults({
            ...commonCfg,
            workspaceFolder: "/workspaces/dir/frontend",
            containerEnv: { REMOTE_WSF: "${containerWorkspaceFolder}" },
        });
        const cc = ContainerConfig.create(localWsf, cfgPath, cfg, {});

        expect(cc.getResolvedContainerEnv().REMOTE_WSF).eq("/workspaces/dir/frontend");
    });
});
