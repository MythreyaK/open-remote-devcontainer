import path from "node:path";
import { tmpdir } from "node:os";
import { mkdirSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, test } from "vitest";

import { run } from "../../common/cmd";
import { ContainerConfig, ContainerLabelNames, detectEngine } from "../container";
import * as schema from "../../parser/schema";
import * as lf from "../lifecycle";

import { getMockSettings, getTestTimeout, initMocks } from "../../tests/common";
import { CONTAINER_CONFIG_VERSION } from "../../common/constants";

const SETTINGS = getMockSettings();
initMocks();

// Tests for ensuring CONTAINER_CONFIG_VERSION correctly works with container lifecycle. Mismatched
// versions should just be stopped (not removed), and the create should succeed.
describe.skipIf(!SETTINGS.dockerPath)("containers from other extension versions", () => {
    const IMAGE = "alpine:3.25";

    const engine = SETTINGS.dockerPath;
    const wsf = path.join(tmpdir(), "open-remote-devcontainer.version-switch-test");
    const cfgPath = path.join(wsf, ".devcontainer.json");

    const getTempName = (suffix: string) => `open-remote-devcontainer.version-switch-test-${suffix}`;

    const cc = ContainerConfig.create(wsf, cfgPath, schema.ConfigSchemaBase.parse({ image: IMAGE }) as schema.ImageDevcontainer, {},
        { engine: detectEngine(SETTINGS.dockerPath) });

    // containers from other runs
    // nuke em from orbit, it's only way to be sure
    const cleanup = async () => {
        const ids = await run([
            engine, "ps", "-a", "-q", "--filter", `label=${ContainerConfig.getWorkspaceIdLabel(wsf)}`,
        ], { cwd: __dirname });

        // I'm something of a map-reduce specialist myself
        const list = ids.stdout
            .split("\n")
            .map(id => id.trim())
            .filter(Boolean);

        if (list.length > 0) {
            await run([engine, "rm", "-f", ...list], { cwd: __dirname });
        }
    };

    // a leftover of ours from an interrupted run would be reused as-is (running)
    // the stop happens only before a create or start, so start clean
    beforeAll(async () => {
        // bind-mount source of the default workspace mount, and cwd of every engine command
        mkdirSync(wsf, { recursive: true });
        await cleanup();
    }, getTestTimeout(60));

    afterAll(async () => {
        await cleanup();
        await run([engine, "rmi", "-f", cc.getStage2ImageName()], { cwd: __dirname });
    }, getTestTimeout(60));

    test("containers of older and newer versions for the same workspace are stopped, never started or removed", async () => {
        const startOther = (suffix: string, version: number) => run([
            engine, "run", "-d", "--name", getTempName(suffix),
            "--label", ContainerConfig.getWorkspaceIdLabel(wsf),
            "--label", `${ContainerLabelNames.ConfigVersion}=${version}`,
            IMAGE,
            "sh",
            "-c",
            'trap "echo Got signal, exiting...; exit 0" SIGINT SIGTERM; while sleep 600 & wait $! ; do : ; done',
        ], { cwd: __dirname });

        const others = [
            { name: getTempName("lowerVer"), res: await startOther("lowerVer", CONTAINER_CONFIG_VERSION.version - 1) },
            { name: getTempName("higherVer"), res: await startOther("higherVer", CONTAINER_CONFIG_VERSION.version + 1) },
        ];
        for (const { name, res } of others) {
            expect(res.exit, name).eq(0);
        }

        const getContainerState = async (name: string) => (await run([
            engine, "container", "inspect", name, "--format", "{{.State.Running}}",
        ], { cwd: __dirname }));

        const expectStates = async (testMsg: string) => {
            // inspect works but State.Running should be false = exists and stopped
            for (const { name } of others) {
                const otherState = await getContainerState(name);
                expect(otherState.exit, `${testMsg}: ${name}`).eq(0);
                expect(otherState.stdout.trim(), `${testMsg}: ${name}`).eq("false");
            }

            // ours runs under the version-specific name
            const currentVer = await getContainerState(cc.getContainerName());
            expect(currentVer.exit, testMsg).eq(0);
            expect(currentVer.stdout.trim(), testMsg).eq("true");
        };

        // during the create path, stop runs before create
        // currentVer doesn't exist yet, should just stop the other containers
        await lf.ContainerState.create(wsf, cc, SETTINGS);
        await expectStates("currentVer create");

        // Start path: currentVer exists but is stopped. Others are also stopped containers
        // inside `create`. They must be left stopped: not started and not removed
        const stopOurs = await run([engine, "stop", cc.getContainerName()], { cwd: __dirname });
        expect(stopOurs.exit).eq(0);

        await lf.ContainerState.create(wsf, cc, SETTINGS);
        await expectStates("currentVer restart");
    }, getTestTimeout(180));
});
