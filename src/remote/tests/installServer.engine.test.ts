import { describe, expect, test } from "vitest";

import * as install from "../installServer";

import { run } from "../../common/cmd";
import { SERVER_DIR } from "../../common/constants";
import { LINUX_CONTAINER_RUNTIME_DIR } from "../runtime";
import { getMockSettings, getTestTimeout, initMocks } from "../../tests/common";

initMocks();

const SETTINGS = getMockSettings();

describe.skipIf(!SETTINGS.dockerPath)("install script: injected values reach the shell unchanged", () => {
    // in the clanker I trust, for these tests
    // counterpart for the 'install script: literal placeholders' test, here because
    // uses a trowaway alpine container for a bash session, to not touch the host

    const engine = SETTINGS.dockerPath;

    // busybox sh: '...' quoting works the same as in bash
    const IMAGE = "alpine:3.25";

    const baseInfo: install.ScriptInstallInfo = {
        port: 6543,
        extensions: [],
        connectionToken: "b0013ac3797",
        downloadTemplateUrl: "https://localhost/${CODIUM_OS_PLATFORM}-${CODIUM_ARCH}.tar.gz",
        serverVersion: "1.2.345",
        serverCommit: "8e9b872e68",
        serverDir: `/home/user/${SERVER_DIR}`,
        forceReinstall: false,
        shutdownAction: "none",
        runtimeDir: LINUX_CONTAINER_RUNTIME_DIR,
    };

    test("', newline, $$, $&, $`, $', spaces and $(...) survive (e.g. a custom `HOME` in the server dir)", async () => {
        // same list as the replaceAll and interpolation tests
        const fancyHomes = [
            "/home/pay$$day", "/home/a$&b", "/home/x$`y", "/home/x$'y", "/home/plain$dollar",
            "/home/o'brien", "/home/a\"b", "/home/a\\b", "/home/a\nb", "/home/with space",
            "/home/$(id)", "/home/`id`",
        ];

        // the real updateScript on a tiny template that only prints the variable back
        const template = "CODIUM_SERVER_ROOT_DIR=CODIUM_INJECT_SERVER_ROOT_DIR\nprintf %s \"$CODIUM_SERVER_ROOT_DIR\"";
        for (const serverDir of fancyHomes) {
            const script = install.updateScript(template, { ...baseInfo, serverDir });

            const out = await run([engine, "run", "--rm", IMAGE, "sh", "-c", script], { cwd: __dirname });

            expect(out.exit, `${JSON.stringify(serverDir)}: ${out.stderr}`).eq(0);
            expect(out.stdout, JSON.stringify(serverDir)).eq(serverDir);
        }
    }, getTestTimeout(120));
});
