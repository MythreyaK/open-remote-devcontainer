# Open Remote - Devcontainer: Changelog

## v0.7.6

#### Breaking changes: 
* Changed container naming scheme and metadata version, so all workspaces get new images and containers with this update. Existing containers and images are _not_ removed (containers are stopped; images left as-is). 
  * New containers and images are named `vscodium-devcontainer-*`
  * To list all containers and images created with pre-`v0.7.6` (by this extension, obviously), run
    ```sh
    $ docker ps -a --filter 'name=^codium-devcontainer-'               # or podman
    $ docker image ls --format '{{.ID}} {{.Repository}}:{{.Tag}}' \
        | awk '$2 ~ /^(localhost\/)?codium-devcontainer-/'             
    ```
* **Server install**: server install directory is now at `~/.vscodium-devcontainer`, with a subdirectory per commit. Fixes issue [#7: --install-extensions during server install makes them "built-in" and uninstallable](https://github.com/MythreyaK/open-remote-devcontainer/issues/7)
* **Container requirements**: the container needs `curl`, `tar`, `pgrep` (usually from `procps` package), `xargs`, `flock`, `timeout`. The stage-2 image build installs `curl` and `procps` on alpine, debian/ubuntu (if missing), and fedora. Anything else needs them preinstalled, including rhel-likes (Rocky, Alma, UBI). Add `procps-ng` to your image

#### Improvements:
- **Server daemon:** `codium-server` now runs under a monitor process `open-remote-devcontainerd` in the container, to support `shutdownAction` in the future, and prevent concurrent installs from clobbering each other
- **Security:**
  - Server port is published on `127.0.0.1`, instead of `0.0.0.0`
  - Connection token, launch config, and `remoteEnv` are no longer exposed in the cmdline
- **Env:** container processes get the login shell env, and `PATH` merge is based on `devcontainers/cli`. Bad `remoteEnv` names (`MY-VAR`, `UID`, etc...) are dropped
- **Mounts:** `mounts: [{...}...]` now uses `--mount` under the hood. `options` are passed in as `--mount` form, and falls back to `-v` for options docker's `--mount` doesn't support (`z`/`Z`). Paths with `,` `"` `=` are quoted properly. Relative or missing bind sources now fail on docker, where they previously silently became a volume or got created
- **`workspaceFolder`:** It can now be different from the mount target. Lifecycle commands run there, and the window opens there (spec compliance)
- **Git config:** copied into the container if it doesn't have one. For devcontainers over SSH, it is copied from the SSH host, instead of the local machine
- **Settings:** `dockerPath` and `extraArgs` set in the devcontainer's own "Remote" settings no longer pick the host's engine (and no longer break reconnecting via VS Code's settings cache)
  * **Note**: If you are stuck with a broken devcontainer because of a bad value set in a container's "Remote" scoped settings, delete vscode's local settings cache `~/.config/VSCodium/CachedConfigurations/user/devcontainer-remote+*`, and try reconnecting. To find the cache, 
    ```sh
    $ grep -irl dev.containers.dockerPath "$HOME/.config" | grep -i devcontainer-remote
    .config/VSCodium/CachedConfigurations/user/devcontainer-remote+2f68..6f6/configuration.json
    # delete this file, attempt reconnect
    ```
- Fix: detect `podman.exe` and `docker.exe` correctly (even though no windows support yet)
- Fix: stalled server downloads time out instead of hanging

#### Misc:
- Server daemon shows up in `ps` as 
- SSH socket dir moved from `/tmp/codium-open-remote-devcontainer-ipc` to `/tmp/open-remote-devcontainer-ipc`

#### Dev:
- npm audit bump: cross-spawn, minimatch, @azure/msal-node, eslint, typescript-eslint, vsce, vitest; drop ovsx
- proposed API typings vendored; MIT (CI got `429`'d)
- add new tests

#### Known issues:
- **Please report issues [here](https://github.com/MythreyaK/open-remote-devcontainer/issues)**
- **Git config copy for devcontainer over SSH**: if the SSH host has none, the fallback to your local one works only when both machines have the same `$HOME` path
- **Containers cannot share a `$HOME` directory**: Installs in other container after the first timeout because they see the same daemon lock
- **docker + SELinux**: the default workspace mount isn't relabeled, so permission denied (podman is fine)
- **`remoteEnv.HOME`** only applies to your processes (terminals, lifecycle commands). The server still installs into the container user's real home, so it fails if that home isn't writable (e.g. podman setting `HOME=/root` for a non-root user)

## v0.7.5

#### Misc: 
- CI: OVSX trusted publishing
- npm audit bump 
- bump dev dependencies

## v0.7.4

- **SSH Agent forwarding:** Automatically forward local `SSH_AUTH_SOCK` into devcontainers. 
  Each window gets its own forwarded socket under `/tmp/codium-open-remote-devcontainer-ipc` 
  and `SSH_AUTH_SOCK` is set accordingly. With "Reload window", existing terminals may 
  need to be re-created. *This is experimental*. Please report issues [here](https://github.com/MythreyaK/open-remote-devcontainer/issues).
- Fix "Show configuration": Now opens the `devcontainer.json` file in the current workspace context. 
- Fix config-file watcher not triggering rebuild prompt in a remote session. 

#### Misc / Dev: 
- `ExecCtx` code refactor. Expose `spawn` alongside `run` (used for socket stream)
- Misc test improvements

## v0.7.3

- Fix regression with `remoteEnv`: `remoteEnv` in v0.7.1 and v0.7.2 was 
  silently ignored and was not applied to containers

#### Dev:
- Bump node to 24, CI actions/checkout to v7.0.1
- npm audit: bump dev deps @types/node, @vscode/vsce, @vitest/coverage-v8, vitest

## v0.7.2

- npm audit: bump fast-uri, qs
- update changelog

#### Misc:
- CI: update build script to publish changelog b/w tag releases

## v0.7.1

- forwardPort, onPostAttach, and config watcher activate after remote window fully loads. Fixes race conditions where ports don't correctly forward connections
- Better error messages for some actions

#### Dev: misc code refactor
Stability:
  - npm audit: bump js-yaml, nanoid
  - Harden environment variable parsing: filter invalid keys, shell noise. Improves stability
  - Misc code refactor (check github for full changes)

Prep for Remote-SSH:
  - Correctly chain remote authorities: enables devcontainer-on-SSH workflows
  - Filesystem operations now work transparently over remote connections (vscode.workspace.fs)
  - Simplified engine configuration: single unified settings query instead of scattered calls
  - Note: devcontainer over remote-ssh is **not** enabled/supported yet, wip

## v0.7.0

### Breaking changes

- **Settings keys renamed**: If you customized the container engine or extra args, update your settings:
  - `remote.devcontainer.engine` -> `dev.containers.dockerPath`
  - `remote.devcontainer.extraArgs` -> `dev.containers.extraArgs`

### New

- Add `forwardPorts` support: ports in `devcontainer.json` are forwarded automatically when container is ready
- Auto-detect listening ports in containers (`showCandidatePort` / `candidatePortSource`)
- Internal server port (65432) hidden from the 'Ports' panel
- Status bar remote indicator commands (open, rebuild, reopen locally)
- Command palette filtering: remote-only commands hidden in local sessions and vice versa
- Add `dev.containers.defaultExtensions` setting: extensions installed in every devcontainer

### Fixes

- `workspaceMount` is now optional (inferred from workspace path)
- Empty lifecycle command records no longer cause errors
