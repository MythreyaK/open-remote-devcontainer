import { Uri } from "vscode";
import path from "node:path";
import * as fs from "node:fs/promises";
import { describe, expect, test } from "vitest";

import * as install from "../installServer";
import * as resolver from "../resolver";

import { initMocks } from "../../tests/common";
import { SERVER_DIR } from "../../common/constants";
import { ServerLaunchConfig, getPaths as getDaemonPaths } from "../open-remote-devcontainerd";
import { LINUX_CONTAINER_RUNTIME_DIR, getConnectionTokenPath, getEnvFilePath } from "../runtime";

initMocks();

function countSubstring(from: string, item: string) {
    return from.split(item).length - 1;
}

function mangleCasing(str: string) {
    // this operates on hex-strings, so spread is fine
    // eslint-disable-next-line @typescript-eslint/no-misused-spread
    return [...str].map(c => Math.random() > 0.5 ? c.toUpperCase() : c.toLowerCase()).join("");
}

function filterNumbers(str: string) {
    // this operates on hex-strings, so spread is fine
    // eslint-disable-next-line @typescript-eslint/no-misused-spread
    return [...str].filter(c => (c < "0" || c > "9")).join("");
}

// drop bash commented lines
function dropComments(script: string) {
    return script
        .split("\n")
        .filter(l => !l.trimStart().startsWith("#"))
        .join("\n");
}

function toAuthority(str: string) {
    return `${resolver.AUTHORITY_BASE}+${str}`;
}

function uriEql(a: Uri | string, b: Uri | string) {
    const toStr = (u: Uri | string) => typeof u === "string" ? Uri.file(u).toString(true) : u.toString(true);
    expect(toStr(a)).eq(toStr(b));
}

const testString = "6e6556455220674f4e6e61206749566520596f552055702c204e4576655220676f4e4e61206c657420794f7520646f776e2c204e4556457220474f6e6e612072754e2041524f556e6420614e642064457365727420796f75";
const MaxIter = 100;

describe("fixtures", () => {
    test("filterNumbers", () => {
        expect(filterNumbers("03fO0oBaR993472")).eq("fOoBaR");
    });

    test("toAuthority", () => {
        expect(toAuthority("abc")).eq(resolver.AUTHORITY_BASE + "+" + "abc");
    });

    test("mangleCasing", () => {
        let counter = 0;
        for (let z = 0; z < MaxIter && counter < 10; ++z) {
            const mangled = mangleCasing(testString);
            counter += filterNumbers(mangled) !== filterNumbers(testString) ? 1 : 0;

            uriEql(
                resolver.decodeRemoteAuthority(toAuthority(mangled)),
                resolver.decodeRemoteAuthority(toAuthority(testString)),
            );
        }

        expect(counter).eq(10);
    });
});

describe("remote authority", () => {
    const localWsf = "/home/user/workdir";

    test("encode generates all lower-case", () => {
        const encoded = resolver.encodeRemoteAuthority(localWsf);
        expect(encoded.toLowerCase()).eq(encoded);
    });

    test("encode starts with remote authority", () => {
        const encoded = resolver.encodeRemoteAuthority(localWsf);
        expect(encoded.startsWith(resolver.AUTHORITY_BASE)).eq(true);
    });

    test("encode/decode roundtrip", () => {
        const encoded = resolver.encodeRemoteAuthority(localWsf);
        const decoded = resolver.decodeRemoteAuthority(encoded);
        uriEql(decoded, localWsf);
    });

    test("encode/decode roundtrip (unicode)", () => {
        const localWsf = "/home/君の名は";
        const encoded = resolver.encodeRemoteAuthority(localWsf);
        uriEql(
            resolver.decodeRemoteAuthority(encoded),
            localWsf,
        );
    });

    test("encode/decode preserves encode's input casing", () => {
        const encodedA = resolver.encodeRemoteAuthority("aaAaa");
        const encodedB = resolver.encodeRemoteAuthority("aaaaa");
        const a = resolver.decodeRemoteAuthority(encodedA).toString(true);
        const b = resolver.decodeRemoteAuthority(encodedB).toString(true);
        expect(a).not.eq(b);
    });

    test("encode/decode roundtrip with mangled casing", () => {
        const workspaces = [
            localWsf,
            "/home/君の名は",
        ];

        for (const wsf of workspaces) {
            const encoded = resolver.encodeRemoteAuthority(wsf);
            const authorityPrefix = `${resolver.AUTHORITY_BASE}+`;

            const encodedWsf = encoded.slice(authorityPrefix.length, encoded.length);

            const items = [
                toAuthority(encodedWsf.toUpperCase()),
                toAuthority(encodedWsf.toLowerCase()),
            ];

            let counter = 0;
            for (let z = 0; z < MaxIter && counter < 10; ++z) {
                const mangled = mangleCasing(encodedWsf);
                items.push(toAuthority(mangled));
                counter += (filterNumbers(mangled) !== filterNumbers(encodedWsf)) ? 1 : 0;
            }

            expect(counter).eq(10);

            for (const item of items) {
                const decoded = resolver.decodeRemoteAuthority(item);
                uriEql(decoded, wsf);
            }
        }
    });
});

describe("Install script", () => {
    test("string replacement tests / no env + no ext", async () => {
        const info: install.ScriptInstallInfo = {
            port: 6543,
            extensions: [],
            connectionToken: "0xf00ba4",
            downloadTemplateUrl: "https://localhost/${CODIUM_OS_PLATFORM}-${CODIUM_ARCH}.tar.gz",
            serverVersion: "1.2.345",
            serverCommit: "deadbeeffood",
            serverDir: `/home/user/${SERVER_DIR}`,
            forceReinstall: false,
            shutdownAction: "none",
            runtimeDir: LINUX_CONTAINER_RUNTIME_DIR,
        };
        const config: ServerLaunchConfig = {
            host: "0.0.0.0",
            port: `${info.port}`,
            serverDir: info.serverDir,
            serverCommit: info.serverCommit,
            extensions: info.extensions,
            connectionToken: info.connectionToken,
            shutdownAction: info.shutdownAction,
            runtimeDir: LINUX_CONTAINER_RUNTIME_DIR,
        };

        const script = await fs.readFile(install.INSTALL_SCRIPT_LOCATION, { encoding: "utf-8" });
        const updatedScript = install.updateScript(script, info, true);
        const configHex = Buffer.from(JSON.stringify(config), "utf-8").toString("hex");

        expect(countSubstring(updatedScript, "export")).eq(0);
        expect(updatedScript).toContain("localhost/${CODIUM_OS_PLATFORM}-${CODIUM_ARCH}");
        expect(updatedScript).toContain("CODIUM_SERVER_COMMIT='deadbeeffood'");
        expect(updatedScript).toContain("CODIUM_SERVER_VERSION='1.2.345'");
        expect(updatedScript).toContain("CODIUM_SERVER_ROOT_DIR='/home/user/.vscodium-devcontainer'");
        expect(updatedScript).toContain(`CODIUM_SERVER_LAUNCH_CONFIG='${configHex}'`);
        expect(updatedScript).toContain("CODIUM_SERVER_LISTEN_PORT='6543'");
        expect(updatedScript).toContain("CODIUM_FORCE_REINSTALL_SERVER='false'");
        expect(updatedScript).toContain("CODIUM_SHUTDOWN_ACTION='none'");
        expect(updatedScript).toContain(`CODIUM_SERVER_RUNTIME_DIR='${LINUX_CONTAINER_RUNTIME_DIR}'`);
        expect(updatedScript).not.toContain("--install-extension");

        // a misspelled placeholder (script vs updateScript) would stay in as-is
        expect(dropComments(updatedScript)).not.toContain("CODIUM_INJECT_");

        // await fs.writeFile("out.sh", updatedScript, { encoding: 'utf-8', mode: 0o700 });
    });

    test("string replacement tests / with extensions", async () => {
        const info: install.ScriptInstallInfo = {
            port: 6543,
            extensions: ["pub1.ext1", "pub2.ext1"],
            connectionToken: "0xf00ba4",
            downloadTemplateUrl: "https://localhost/${CODIUM_OS_PLATFORM}-${CODIUM_ARCH}.tar.gz",
            serverVersion: "1.2.345",
            serverCommit: "deadbeeffood",
            serverDir: `/home/user/${SERVER_DIR}`,
            forceReinstall: false,
            shutdownAction: "stopContainer",
            runtimeDir: LINUX_CONTAINER_RUNTIME_DIR,
        };
        const config: ServerLaunchConfig = {
            host: "0.0.0.0",
            port: `${info.port}`,
            serverDir: info.serverDir,
            serverCommit: info.serverCommit,
            extensions: info.extensions,
            connectionToken: info.connectionToken,
            shutdownAction: info.shutdownAction,
            runtimeDir: LINUX_CONTAINER_RUNTIME_DIR,
        };

        const script = await fs.readFile(install.INSTALL_SCRIPT_LOCATION, { encoding: "utf-8" });
        const updatedScript = install.updateScript(script, info, true);
        const configHex = Buffer.from(JSON.stringify(config), "utf-8").toString("hex");

        expect(updatedScript).toContain("localhost/${CODIUM_OS_PLATFORM}-${CODIUM_ARCH}");
        expect(updatedScript).toContain("CODIUM_SERVER_COMMIT='deadbeeffood'");
        expect(updatedScript).toContain("CODIUM_SERVER_VERSION='1.2.345'");
        expect(updatedScript).toContain("CODIUM_SERVER_ROOT_DIR='/home/user/.vscodium-devcontainer'");
        expect(updatedScript).toContain(`CODIUM_SERVER_LAUNCH_CONFIG='${configHex}'`);
        expect(updatedScript).toContain("CODIUM_SERVER_LISTEN_PORT='6543'");
        expect(updatedScript).toContain("CODIUM_FORCE_REINSTALL_SERVER='false'");
        expect(updatedScript).toContain("CODIUM_SHUTDOWN_ACTION='stopContainer'");
        expect(updatedScript).toContain(`CODIUM_SERVER_RUNTIME_DIR='${LINUX_CONTAINER_RUNTIME_DIR}'`);
        expect(updatedScript).not.toContain("--install-extension");

        expect(dropComments(updatedScript)).not.toContain("CODIUM_INJECT_");

        // await fs.writeFile("out.sh", updatedScript, { encoding: 'utf-8', mode: 0o700 });
    });
});

// 3 places use the paths, because daemon can't import runtime.ts as it's standalone, and
// `installServer.sh` can't use it either because it's a shell script
// so this fancypants test makes sure they're in sync
describe("runtime paths in {extension, daemon, install script} are in sync", () => {
    const commit = "idkmansomehex";
    const daemonPaths = getDaemonPaths({
        host: "0.0.0.0",
        port: "6543",
        serverDir: `/home/rick/${SERVER_DIR}`,
        serverCommit: commit,
        extensions: [],
        connectionToken: "0x6451773477395767586351",
        shutdownAction: "none",
        runtimeDir: LINUX_CONTAINER_RUNTIME_DIR,
    });

    const resolveScriptPath = (strn: string) => strn
        .replace("${CODIUM_SERVER_RUNTIME_DIR}", LINUX_CONTAINER_RUNTIME_DIR)
        .replace("${CODIUM_SERVER_COMMIT}", commit);

    test("token path: extension === daemon", () => {
        expect(daemonPaths.tokenFile).eq(getConnectionTokenPath(commit));
    });

    test("token and log paths: install script === daemon", async () => {
        const script = await fs.readFile(install.INSTALL_SCRIPT_LOCATION, { encoding: "utf-8" });

        const tokenExpr = "${CODIUM_SERVER_RUNTIME_DIR}/${CODIUM_SERVER_COMMIT}.token";
        const logExpr = "${CODIUM_SERVER_RUNTIME_DIR}/${CODIUM_SERVER_COMMIT}.log";
        expect(script).toContain(`"${tokenExpr}"`);
        expect(script).toContain(`"${logExpr}"`);

        expect(resolveScriptPath(tokenExpr)).eq(daemonPaths.tokenFile);
        expect(resolveScriptPath(logExpr)).eq(daemonPaths.logFile);
    });

    test("all daemon's files are in the runtime dir", () => {
        // daemon's files = token, log, daemon.lock
        for (const p of [daemonPaths.tokenFile, daemonPaths.logFile, daemonPaths.daemonLock]) {
            expect(path.posix.dirname(p), p).eq(LINUX_CONTAINER_RUNTIME_DIR);
        }
    });

    test("env file is in the runtime dir", () => {
        expect(path.posix.dirname(getEnvFilePath())).eq(LINUX_CONTAINER_RUNTIME_DIR);
    });

    // eh, dumbahh test, but lets keep it
    test("install script: no files in the shared server dir", async () => {
        const script = await fs.readFile(install.INSTALL_SCRIPT_LOCATION, { encoding: "utf-8" });
        expect(script).not.toContain("${CODIUM_SERVER_ROOT_DIR}/${CODIUM_SERVER_COMMIT}.token");
        expect(script).not.toContain("${CODIUM_SERVER_ROOT_DIR}/${CODIUM_SERVER_COMMIT}.log");
        expect(script).not.toContain("${CODIUM_SERVER_ROOT_DIR}/daemon.lock");
    });
});

describe("install script: literal placeholders are unquoted (updateScript shell-escapes them)", () => {
    // in the clanker I trust, for these tests
    // seems to be correct
    // the round trip through a real shell in a container is in `installServer.engine.test.ts`

    const names = ["SERVER_COMMIT", "SERVER_VERSION", "SERVER_ROOT_DIR", "SERVER_LAUNCH_CONFIG",
        "SERVER_LISTEN_PORT", "SERVER_RUNTIME_DIR", "FORCE_REINSTALL_SERVER", "SHUTDOWN_ACTION"];

    test("the template leaves the literal placeholders unquoted (updateScript shell-escapes them)", async () => {
        const script = await fs.readFile(install.INSTALL_SCRIPT_LOCATION, { encoding: "utf-8" });
        for (const name of names) {
            expect(script, name).toMatch(new RegExp(`^CODIUM_${name}=CODIUM_INJECT_${name}$`, "m"));
        }
        // the download URL stays as quoted `"`: the shell expands ${CODIUM_OS_PLATFORM} and ${CODIUM_ARCH} in it
        expect(script).toContain('CODIUM_DOWNLOAD_URL="CODIUM_INJECT_DOWNLOAD_URL"');
    });
});
