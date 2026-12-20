import path from "node:path";
import { describe, expect, test } from "vitest";

import { run } from "../../../common/cmd";
import { ContainerState } from "../../../engine/lifecycle";
import { ContainerConfig } from "../../../engine/container";
import { getProductJson } from "../../../common/utils";
import { getConnectionTokenPath } from "../../../remote/runtime";
import * as schema from "../../../parser/schema";

import { initMocks, setupFixture, jsonFormat, getMockSettings, getTestTimeout, getTestEngine } from "../../common";

const SETTINGS = getMockSettings();
initMocks();

describe.skipIf(!SETTINGS.dockerPath)("integration: lifecycle: img-pull", async () => {
    const engine = SETTINGS.dockerPath;

    let cc: ContainerConfig;
    let container: ContainerState;

    const { localWsf, config } = await setupFixture({ name: "image-pull", testDir: __dirname });
    const devcPath = path.join(localWsf, ".devcontainer/devcontainer.json");

    // fake HOME/XDG only for ContainerConfig/getGitConfig
    // don't pass localEnv to run commands as that ends up in proc spawn
    const localEnv = {
        ...process.env,
        CUSTOM_LOCAL_ENV: "CUSTOM_LOCAL_VAR",
        LOCAL_ENV1: "LOCAL_VAL1",
    };

    let imageName: string;

    test("create config", () => {
        if (!schema.isImageBased(config)) {
            expect(schema.isImageBased(config)).toBe(true);
            throw new Error("Expected image-based config");
        }
        imageName = config.image;

        expect(imageName).toBe("ubuntu:22.04");
    });

    test("pull image and create container with missing local image", async () => {
        // remove image first, if exists
        await run([engine, "image", "rm", imageName], { cwd: localWsf });

        const inspectResult = await run([engine, "inspect", imageName, ...jsonFormat], { cwd: localWsf });
        expect(inspectResult.exit).not.eq(0);
        expect(inspectResult.stdout.trim()).toBe("");

        cc = ContainerConfig.create(localWsf, devcPath, config, localEnv, { engine: getTestEngine() });
        container = await ContainerState.create(localWsf, cc, SETTINGS);
        const cId = await container.getContainerId();

        expect(cId.length).toBeGreaterThan(16);
    }, getTestTimeout(60));

    test("getConnectionToken returns correct token over multiple install (without force)", async () => {
        const productJson = getProductJson();
        const tokenPath = getConnectionTokenPath(productJson.commit);
        const firstInstall = await container.installServer();
        expect(firstInstall.result.exit).eq(0);
        const token = await container.getConnectionToken();

        for (let i = 0; i < 3; ++i) {
            const installServer = await container.installServer();
            expect(installServer.result.exit).eq(0);

            const catResult = await run([
                engine,
                "exec",
                await container.getContainerId(),
                "bash",
                "-c",
                `cat ${tokenPath}`,
            ], { cwd: localWsf });

            expect(catResult.exit).eq(0);
            expect(catResult.stdout.trim()).eq(token);

            const iterTok = await container.getConnectionToken();
            expect(iterTok).eq(token);
        }

        const stopResult = await container.stopContainer();
        expect(stopResult).eq(container.getContainerName());

        for (let i = 0; i < 3; ++i) {
            const installServer = await container.installServer();
            expect(installServer.result.exit).eq(0);

            const catResult = await run([
                engine,
                "exec",
                await container.getContainerId(),
                "bash",
                "-c",
                `cat ${tokenPath}`,
            ], { cwd: localWsf });

            expect(catResult.exit).eq(0);
            expect(catResult.stdout.trim()).eq(token);

            const iterTok = await container.getConnectionToken();
            expect(iterTok).eq(token);
        }
    }, getTestTimeout(60));

    test("getConnectionToken dies on stopped container", async () => {
        const installServer = await container.installServer();
        expect(installServer.result.exit).eq(0);

        await container.stopContainer();
        await expect(container.getConnectionToken()).rejects.toThrow(Error);
    }, getTestTimeout(60));
});
