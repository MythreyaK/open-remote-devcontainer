import { describe, expect, test } from "vitest";

import { ContainerEngine, detectEngine } from "../container";
import { getMockSettings, getTestEngine } from "../../tests/common";

const SETTINGS = getMockSettings();

// shared by the resolver and the tests getTestEngine
describe("detectEngine", () => {
    test("executable name decides, path doesn't matter", () => {
        expect(detectEngine("podman")).eq(ContainerEngine.podman);
        expect(detectEngine("/usr/bin/podman")).eq(ContainerEngine.podman);
        expect(detectEngine("docker")).eq(ContainerEngine.docker);
        expect(detectEngine("/usr/local/bin/docker")).eq(ContainerEngine.docker);
    });

    test("anything else is none (uses docker rules)", () => {
        expect(detectEngine("distrobox-host-exec")).eq(ContainerEngine.none);
        expect(detectEngine("podman-remote")).eq(ContainerEngine.none);
        expect(detectEngine("C:/Program Files/Docker/docker.exe")).eq(ContainerEngine.docker);
    });
});

// can't throw in `getTestEngine()`, so sanity check here
// getTestEngine can't throw, and we don't want silent `ContainerEngine.none`
// in tests, so sanity check here
describe.skipIf(!SETTINGS.dockerPath)("getTestEngine sanity", () => {
    test("detects podman or docker", () => {
        const detected = getTestEngine();
        expect([ContainerEngine.podman, ContainerEngine.docker], `CONTAINER_ENGINE = '${SETTINGS.dockerPath}'`)
            .toContain(detected);
        expect(detected).not.eq(ContainerEngine.none);
    });
});
