import * as fs from "fs";
import * as net from "net";
import path from "node:path";
import { readFile, rename } from "node:fs/promises";
import { setTimeout } from "node:timers/promises";
import { afterAll, beforeAll, describe, expect, test } from "vitest";

import * as lfcl from "../../../engine/lifecycle";
import * as consts from "../../../common/constants";

import { run } from "../../../common/cmd";
import { SshAgentRelay } from "../../../remote/exec-pipe/local";
import { LINUX_CONTAINER_RUNTIME_DIR, getConnectionTokenPath, getEnvFilePath } from "../../../remote/runtime";
import { getWorkspaceId } from "../../../extension/workspace";
import { ContainerConfig } from "../../../engine/container";
import { consume, parseEnv } from "../../../common/utils";

import { initMocks, setupFixture, jsonFormat, getMockSettings, TEST_CODIUM_INFO, getTestTimeout, getTestEngine } from "../../common";

const SETTINGS = getMockSettings();
initMocks();

const SERVER_DIR = consts.SERVER_DIR;
const EXTENSION_ID = consts.EXTENSION_ID;
const CONTAINER_CONFIG_VERSION = consts.CONTAINER_CONFIG_VERSION;
const DEVCONTAINER_SERVER_LISTEN_PORT = consts.DEVCONTAINER_SERVER_LISTEN_PORT;
const AGENT_SOCK_PATH = `/tmp/relay-engine-agent-${process.pid}.sock`;

function createFakeAgent(): Promise<net.Server> {
    return new Promise((resolve) => {
        try { fs.unlinkSync(AGENT_SOCK_PATH); }
        catch { }
        const server = net.createServer((sock) => {
            sock.on("data", (d) => {
                sock.write(Buffer.concat([Buffer.from("AGENT:"), d]));
            });
        });
        server.listen(AGENT_SOCK_PATH, () => { resolve(server); });
    });
}

describe.skipIf(!SETTINGS.dockerPath)("integration: lifecycle: img-basic", async () => {
    const engine = SETTINGS.dockerPath;

    let cc: ContainerConfig;
    let container: lfcl.ContainerState;

    const { localWsf, config } = await setupFixture({ name: "image-basic", testDir: __dirname });
    const devcPath = path.join(localWsf, ".devcontainer/devcontainer.json");

    // fake HOME/XDG only for ContainerConfig/getGitConfig
    // don't pass localEnv to run commands as that ends up in proc spawn
    const localEnv = {
        ...process.env,
        CUSTOM_LOCAL_ENV: "CUSTOM_LOCAL_VAR",
        LOCAL_ENV1: "LOCAL_VAL1",
        HOME: path.join(__dirname, "homedir"),
        XDG_CONFIG_HOME: path.join(__dirname, "homedir", ".config"),
        SSH_AUTH_SOCK: AGENT_SOCK_PATH,
    };

    test("create container", async () => {
        // TODO: use auto-detection
        cc = ContainerConfig.create(localWsf, devcPath, config, localEnv, { engine: getTestEngine() });

        container = await lfcl.ContainerState.create(localWsf, cc, SETTINGS);
    }, getTestTimeout(60));

    test("crate container: creates env inject wrapper", async () => {
        // env tests below should still check for correct env injection
        // once we moved from exec [--env <...>, ...] to file wrapper,
        // but still check for this file for early-fail and sanity
        const res = await run(
            [
                engine,
                "container",
                "exec",
                container.getContainerName(),
                "sh",
                "-c",
                `stat ${getEnvFilePath()}`,
            ],
            { cwd: localWsf },
        );

        expect(res.exit).toBe(0);
    }, getTestTimeout(60));

    test("workspace mounts exists", async () => {
        const inspectResult = await run([engine, "inspect", container.getContainerName(), ...jsonFormat], { cwd: localWsf });
        expect(inspectResult.exit).eq(0);

        const mounts = (JSON.parse(inspectResult.stdout.trim()) as lfcl.ContainerInspectResult)["Mounts"];

        const mountsFound: number = (() => {
            let found = 0;
            for (const mount of mounts) {
                const [source, dest, rw] = [mount.Source, mount.Destination, mount.RW];
                found += (source === localWsf && dest === "/workdir1") ? 1 : 0;
                found += (source === localWsf && dest === "/workdir2" && !rw) ? 1 : 0;
            }
            return found;
        })();

        expect(mountsFound).eq(2);
    });

    test("env probe / interpolation", async () => {
        const remoteWsp = cc.getContainerWorkspaceFolder();

        const containerEnvs = await container.getContainerEnv();
        expect("PATH" in containerEnvs).toBe(true);

        expect(containerEnvs.LOCAL_WSF).eq(localWsf);
        expect(containerEnvs.REMOTE_WSF).eq(remoteWsp);
        expect(containerEnvs.CONTAINER_ENV1).eq("CONTAINER_VAL1");
        expect(containerEnvs.CONTAINER_ENV2).eq("CONTAINER_VAL2");

        // remoteEnv is injected with exec per-call
        const remoteEnvsOut = await container.engineExec(["bash", "-c", "env -0"]);
        expect(remoteEnvsOut.exit).eq(0);

        const remoteEnvs = parseEnv(remoteEnvsOut.stdout);

        expect(localEnv.LOCAL_ENV1).eq("LOCAL_VAL1");

        expect(remoteEnvs.LOCAL_WSF).eq(localWsf);
        expect(remoteEnvs.REMOTE_WSF).eq(remoteWsp);
        expect(remoteEnvs.CONTAINER_ENV1).eq("CONTAINER_VAL1");
        expect(remoteEnvs.CONTAINER_ENV2).eq("CONTAINER_VAL2");
        expect(remoteEnvs.INTERPOLATE_ALL).eq(`${remoteEnvs.CONTAINER_ENV1}:${localEnv.LOCAL_ENV1}`);

        expect(remoteEnvs.WITH_DEFAULT).eq("fallback");
        expect(remoteEnvs.LOCAL_DEFAULT).eq("/usr/bin:/opt");
        expect(remoteEnvs.APPEND_PATH).eq(`${containerEnvs.PATH}:/extra/bin`);
        expect(remoteEnvs.EMPTY_DEFAULT).eq("");
        expect(remoteEnvs.WORKSPACE_MIX).eq(`${localWsf}:${containerEnvs.CONTAINER_ENV2}`);
    });

    test("remoteEnv: invalid / readonly keys are filtered, wrapped execs still work", async () => {
        // the fixture has bad remoteEnv keys "INVALID-KEY" and "UID" in remoteEnv. If they
        // make it to envfile, then exitcode should be non-zero since they should cause an
        // error
        expect(cc.cfg.remoteEnv).not.toHaveProperty("INVALID-KEY");
        expect(cc.cfg.remoteEnv).not.toHaveProperty("UID");

        const res = await container.engineExec(["sh", "-c", "env -0"]);
        expect(res.exit).eq(0);

        const remoteEnvs = parseEnv(res.stdout);
        expect(remoteEnvs.WITH_DEFAULT).eq("fallback");
        expect(remoteEnvs).not.toHaveProperty("INVALID-KEY");
        expect(remoteEnvs.UID).not.eq("1234");
    });

    test("getResolvedRemoteEnv uses injected custom local env at create time", async () => {
        const containerEnvs = await container.getContainerEnv();
        expect("CUSTOM_LOCAL_ENV" in containerEnvs).toBe(false);
        expect("CUSTOM_LOCAL_ENV_CHECK" in containerEnvs).toBe(false);

        const remoteEnvs = container.getConfig().getResolvedRemoteEnv(containerEnvs);
        expect(remoteEnvs.CUSTOM_LOCAL_ENV_CHECK).toBe("CUSTOM_LOCAL_VAR");
    });

    test("queryContainerLabels returns all 3 labels", async () => {
        const labels = await lfcl.queryContainerLabels(cc);
        expect(labels).toStrictEqual({
            configId: cc.getConfigId(),
            configVersion: CONTAINER_CONFIG_VERSION.version,
            workspaceId: getWorkspaceId(cc.workspaceFolder),
        });

        // double-check from the horse's mouth
        const res = await run(
            [
                engine,
                "container",
                "inspect",
                container.getContainerName(),
                "--format", "{{json .Config.Labels}}",
            ],
            { cwd: localWsf },
        );
        expect(res.exit).eq(0);

        const raw = JSON.parse(res.stdout.trim()) as Record<string, string>;
        // "open-remote-devcontainer.configId" -> "configId"
        const ours = Object.fromEntries(
            Object.entries(raw)
                .filter(([k]) => k.startsWith(`${EXTENSION_ID}.`))
                .map(([k, v]) => [k.slice(EXTENSION_ID.length + 1), v]),
        );
        expect(ours).toStrictEqual({
            configId: cc.getConfigId(),
            configVersion: `${CONTAINER_CONFIG_VERSION.version}`,
            workspaceId: getWorkspaceId(cc.workspaceFolder),
        });
    });

    test("server install: install script and health-check", async () => {
        const { port, result } = await container.installServer();
        expect(result.exit).eq(0);

        const token = await container.getConnectionToken();

        // UUID4
        expect(token.length).eq(36);
        expect(token.split("-").length).eq(5); // 5 items from 4 '-'

        let healthVersion: string | undefined;

        await (async () => {
            for (let retry = 0; retry < 5; ++retry) {
                try {
                    const res = await fetch(`http://127.0.0.1:${port}/version`);
                    if (res.ok) {
                        healthVersion = await res.text();
                        break;
                    }
                    else {
                        console.log(`res.ok: ${res.ok}: ${JSON.stringify(res)}`);
                    }
                }
                catch (e) {
                    console.log(`caught: ${JSON.stringify(e)}`);
                }

                await setTimeout(1000);
            }
        })();

        expect(healthVersion).eq(TEST_CODIUM_INFO.commit);
    }, getTestTimeout(60));

    test("server install: reconnect after missing token file", async () => {
        // if token is missing, just clean up and restart the server
        // ensuring no wasteful re-download
        // TODO: add force-reinstall to commands now that it's not triggered
        // in-code anymore

        const commit = TEST_CODIUM_INFO.commit;
        const tokenPath = getConnectionTokenPath(commit);
        const prevToken = await container.getConnectionToken();

        const oldProcs = await container.engineExec(["bash", "-c", `pgrep -f -- '--port ${DEVCONTAINER_SERVER_LISTEN_PORT}' || true`]);
        const oldPids = oldProcs.stdout.trim().split("\n").filter(Boolean);
        // console.log(oldPids);

        // server removal and redownload = inode changes
        const nodeInode = async () => (await container.engineExec(["bash", "-c",
            `stat -c %i \${HOME}/${SERVER_DIR}/bin/${commit}/node`])).stdout.trim();
        const inodeBefore = await nodeInode();
        expect(inodeBefore.length).toBeGreaterThan(0);

        await container.engineExec(["bash", "-c", `rm -f ${tokenPath}`]);

        const { port, result } = await container.installServer();
        expect(result.exit).eq(0);

        expect(result.stdout).toContain("already installed, skipping download");
        expect(result.stdout).not.toContain("Downloading server");
        expect(await nodeInode()).eq(inodeBefore);

        const token = await container.getConnectionToken();
        expect(token.length).eq(36);
        expect(token).not.eq(prevToken);

        const res = await fetch(`http://127.0.0.1:${port}/version`);
        expect(res.ok).toBe(true);
        expect(await res.text()).eq(commit);

        for (const oldPid of oldPids) {
            const check = await container.engineExec(["kill", "-0", oldPid]);
            expect(check.exit).not.eq(0);
        }

        // daemon holds daemon.lock for its lifetime, so a non-blocking flock must fail
        const lockCheck = await container.engineExec(["bash", "-c", `flock -n ${LINUX_CONTAINER_RUNTIME_DIR}/daemon.lock -c true`]);
        expect(lockCheck.exit).not.eq(0);

        const tokenFile = await container.engineExec(["bash", "-c", `cat ${tokenPath}`]);
        expect(tokenFile.exit).eq(0);
        expect(tokenFile.stdout.trim()).eq(token);
    }, getTestTimeout(15));

    test("server install: recover from orphaned server and dead daemon", async () => {
        const commit = TEST_CODIUM_INFO.commit;

        const oldProcs = await container.engineExec(["bash", "-c", `pgrep -f -- '--port ${DEVCONTAINER_SERVER_LISTEN_PORT}' || true`]);
        const oldPids = oldProcs.stdout.trim().split("\n").filter(Boolean);
        expect(oldPids.length).toBeGreaterThan(0);

        // SIGKILL only the daemon (not its group) so that the server keeps running and daemon.lock is released
        await container.engineExec(["bash", "-c", "pkill -9 -f -- 'open-remote-devcontainerd.*--d[a]emon'"]);

        const { port, result } = await container.installServer();
        expect(result.exit).eq(0);

        const res = await fetch(`http://127.0.0.1:${port}/version`);
        expect(res.ok).toBe(true);
        expect(await res.text()).eq(commit);

        // check that orphaned server was cleaned up, not reused
        for (const oldPid of oldPids) {
            const check = await container.engineExec(["kill", "-0", oldPid]);
            expect(check.exit).not.eq(0);
        }

        // new daemon holds the lock
        const lockCheck = await container.engineExec(["bash", "-c", `flock -n ${LINUX_CONTAINER_RUNTIME_DIR}/daemon.lock -c true`]);
        expect(lockCheck.exit).not.eq(0);
    }, getTestTimeout(30));

    test("server install: parallel installs start exactly one daemon", async () => {
        const commit = TEST_CODIUM_INFO.commit;
        const tokenPath = getConnectionTokenPath(commit);

        // tear down the running tree so both installs race to start a fresh one
        await container.engineExec(["bash", "-c", "pgrep -f -- 'open-remote-devcontainerd.*--d[a]emon' | xargs -I{} kill -9 -- -{} 2>/dev/null || true"]);
        await container.engineExec(["bash", "-c", `pgrep -f -- '--[h]ost 0.0.0.0 --port ${DEVCONTAINER_SERVER_LISTEN_PORT}' | xargs -I{} kill -9 {} 2>/dev/null || true`]);
        await container.engineExec(["bash", "-c", `rm -f ${tokenPath}`]);

        // all procs we start have .vscodium-server in the cmdline
        // '[s]earch' square-bracket trick to prevent pgrep seppuku
        const procSearchHammer = `[${SERVER_DIR[0]}]${SERVER_DIR.slice(1)}`;

        const foundProcs = await (async () => {
            for (let i = 0; i < 5; ++i) {
                const left = (await container.engineExec(["bash", "-c", `pgrep -a -f -- '${procSearchHammer}' || true`])).stdout.trim();
                if (left.length === 0) { return false; }
                await setTimeout(1000);
            }
            return true;
        })();

        expect(foundProcs).eq(false);

        // simulates multiple windows reconnecting to the same container at once
        const results = await Promise.all([
            container.installServer(),
            container.installServer(),
        ]);
        for (const { result } of results) {
            expect(result.exit).eq(0);
        }

        const daemons = await container.engineExec(["bash", "-c", "pgrep -c -f -- 'open-remote-devcontainerd.*--d[a]emon' || true"]);
        expect(daemons.stdout.trim()).eq("1");

        // install lock should serialize the install, meaning only one wins and the other should
        // reuse the installed server (wait for the lock, health-check, and exit)
        const spawned = results.filter(r => r.result.stdout.includes("Spawned daemon-child")).length;
        const reused = results.filter(r => r.result.stdout.includes("Server already running with [[token:")).length;
        expect(spawned).eq(1);
        expect(reused).eq(1);

        const res = await fetch(`http://127.0.0.1:${results[0].port}/version`);
        expect(res.ok).toBe(true);
        expect(await res.text()).eq(commit);
    }, getTestTimeout(60));

    test("server install: post-install copies gitconfig", async () => {
        const containerEnvs = await container.getContainerEnv();
        const cfgDir = lfcl.xdgConfigHome(containerEnvs);
        const remotePath = `${cfgDir}/git/config`;

        const result = await container.engineExec(["cat", remotePath]);
        expect(result.exit).eq(0);

        const paths = lfcl.getGitConfig(localEnv);
        const expected = await readFile(paths[0], "utf-8");
        expect(result.stdout).eq(expected);

        await container.engineExec(["rm", remotePath]);
    });

    describe("copyGitConfig", () => {
        const paths = lfcl.getGitConfig(localEnv);

        const restore = async () => {
            try {
                await rename(`${paths[0]}.bk`, paths[0]);
            }
            catch (e) {
                consume(e);
                // fine, rename not required
            }
        };

        beforeAll(restore); // if previous run failed
        afterAll(restore); // restore after each run

        for (const [inx, gitpath] of paths.entries()) {
            const title = gitpath.replace(localEnv.HOME, "~");

            test(`${title} copy config`, async () => {
                const result = await container.copyGitConfig({});
                expect(result).toBe(true);
            });

            test(`${title} config not overwritten on second install`, async () => {
                const containerEnvs = await container.getContainerEnv();
                const cfgDir = lfcl.xdgConfigHome(containerEnvs);
                const remotePath = `${cfgDir}/git/config`;

                const marker = "do-not-overwrite";
                await container.engineExec(["sh", "-c", `printf '%s' '${marker}' > '${remotePath}'`]);

                const copied = await container.copyGitConfig({});
                expect(copied).toBe(false);

                const result = await container.engineExec(["cat", remotePath]);
                expect(result.exit).eq(0);
                expect(result.stdout).eq("do-not-overwrite");
            });

            test(`${title} config overwritten with force`, async () => {
                const containerEnvs = await container.getContainerEnv();
                const cfgDir = lfcl.xdgConfigHome(containerEnvs);
                const remotePath = `${cfgDir}/git/config`;

                const existing = await container.engineExec(["cat", remotePath]);
                expect(existing.exit).eq(0);
                expect(existing.stdout).eq("do-not-overwrite");

                const copied = await container.copyGitConfig({ force: true });
                expect(copied).toBe(true);

                const expected = await readFile(gitpath, "utf-8");

                const result = await container.engineExec(["cat", remotePath]);
                expect(result.exit).eq(0);
                expect(result.stdout).eq(expected);
            });

            test(`${title}: rename/restore`, async () => {
                const containerEnvs = await container.getContainerEnv();
                const cfgDir = lfcl.xdgConfigHome(containerEnvs);
                const remotePath = `${cfgDir}/git/config`;

                await container.engineExec(["rm", remotePath]);

                // TODO: ah hacky, it iz wat it iz for now
                // after the first pass, rename .gitconfig so that in
                // the next pass, copyGitConfig reads the xdg-spec config
                if (inx === 0) { await rename(paths[0], `${paths[0]}.bk`); }

                // restore it after the second pass
                if (inx === 1) { await rename(`${paths[0]}.bk`, paths[0]); }
            });
        }
    });

    describe("ssh agent forwarding", () => {
        let agent: net.Server | undefined;
        let relay: SshAgentRelay | undefined;

        afterAll(() => {
            relay?.dispose();
            agent?.close();
            try { fs.unlinkSync(AGENT_SOCK_PATH); }
            catch { }
        });

        test("container bridge starts", async () => {
            agent = await createFakeAgent();

            // TODO: ugh man these paths .... need to fix this
            const remotePath = path.join(__dirname, "../../../", "remote/exec-pipe/remote.ts");
            const script = fs.readFileSync(remotePath, { encoding: "utf-8" }) + "\nmain();";

            relay = await container.startSshAgentRelay({ remoteScript: script, sshAuthSock: AGENT_SOCK_PATH });
            expect(relay).toBeDefined();
            if (!relay) { throw new Error("Expected result to be defined"); }

            expect(relay.containerSockPath.startsWith("/tmp/")).toBe(true);
        });

        test("roundtrip echo", async () => {
            expect(relay).toBeDefined();
            if (!relay) { throw new Error("relay not started"); }

            const nodeBin = `\${HOME}/${SERVER_DIR}/bin/${TEST_CODIUM_INFO.commit}/node`;

            const result = await container.engineExec([
                "bash", "-c",
                `${nodeBin} -e`
                + ` 'const s = require("net").createConnection("${relay.containerSockPath}", () => { s.write("ping"); }); `
                + " s.once(\"data\", d => { process.stdout.write(d); s.destroy(); })' ",
            ]);

            expect(result.exit).eq(0);
            expect(result.stdout).eq("AGENT:ping");
        });
    });

    test("connection token is stable across calls", async () => {
        const token1 = await container.getConnectionToken();
        const token2 = await container.getConnectionToken();
        expect(token1).eq(token2);
        expect(token1.length).eq(36);
    });

    test("containerExists finds running container", async () => {
        const info = await container.tryContainerInspect(container.getContainerName());
        expect(info).toBeDefined();
        expect(info!.Id).eq(await container.getContainerId()); /* eslint-disable-line @typescript-eslint/no-non-null-assertion */
    });

    test("containerExists returns undefined for nonexistent", async () => {
        const info = await container.tryContainerInspect("does-not-exist-xyz-12345");
        expect(info).not.toBeDefined();
    });

    test("container name is deterministic", () => {
        expect(container.getContainerName()).eq(container.getContainerName());
    });

    test("getContainerEnv is stable across calls", async () => {
        const env1 = await container.getContainerEnv();
        const env2 = await container.getContainerEnv();
        expect(env1.PATH).eq(env2.PATH);
        expect(env1.CONTAINER_ENV1).eq(env2.CONTAINER_ENV1);
    });
});
