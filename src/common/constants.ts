export const EXTENSION_ID: string = "open-remote-devcontainer";
export const CONTAINER_NAME_PREFIX: string = "vscodium-devcontainer";
export const EXTENSION_PRETTY_NAME: string = "Remote - DevContainers";
export const DEVCONTAINER_SERVER_LISTEN_PORT = 65432;
export const CAT_PIPE_STDIN_WORKAROUND = ["sh", "-c", 'cat | "$@"', "--"];
export const SERVER_DIR: string = ".vscodium-devcontainer";
export const CONTAINER_CONFIG_VERSION = {
    version: 1,
    reason: "- `codium-server` is now managed by a monitor process to support `shutdownAction` in the future\n"
      + "- `procps` is a required dependency\n",
};
