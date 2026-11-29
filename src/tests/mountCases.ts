/**
 * Mount cases shared by
 * * unit tests `src/engine/tests/mount.test.ts`: Just tests the generated
 *   `--mount`/`-v` strings from this set of mounts and wsf paths
 * * engine fixtures `src/tests/fixtures/mounts/test.ts`: the same args against
 *   a real docker and podman
 *
 * This can't be a test file itself since importing a *.test.ts would register its tests again
*/

/**
 * for cases where `workspaceFolder` has special characters, it must be interpolated
 * (with say `${localWorkspaceFolder}`) before the check for `:` and the quoting
 *
 * * Space: nothing special
 * * Comma or quote: quoted in `--mount`
 * * Colon: fine in `--mount`, impossible in `-v` (docker with `z`)
 *
 * `srcFn(root, suffix)`: the expected `--mount` source option for `<root>/<name><suffix>`.
 * `root` must not contain `,` or `"` itself since this isn't interpolating anything, just
 * a helper for the tests. Messy yeah but oh well, will TODO: clean this up
 */
export const weirdWsfs = [
    { wsf: "my proj", srcFn: (root: string, p: string) => `source=${root}/my proj${p}` },
    { wsf: "my,proj", srcFn: (root: string, p: string) => `"source=${root}/my,proj${p}"` },
    { wsf: 'my "proj"', srcFn: (root: string, p: string) => `"source=${root}/my ""proj""${p}"` },
    { wsf: 'my "proj" c=d', srcFn: (root: string, p: string) => `"source=${root}/my ""proj"" c=d${p}"` },
    { wsf: 'my "proj" c:d', srcFn: (root: string, p: string) => `"source=${root}/my ""proj"" c:d${p}"` },
    { wsf: "my:proj", srcFn: (root: string, p: string) => `source=${root}/my:proj${p}` },
];

// TODO: engine source fixtures are in wsfs/<name>with just a marker file to ensure selinux tests
// have a check. The unit tests test with a suffix, but the engine tests don't bcoz the folders/files
// don't exist on the host ...
export const wsfMounts = [
    { type: "bind", source: "${localWorkspaceFolder}", target: "/data" },
    { type: "bind", source: "${localWorkspaceFolder}", target: "/sel", options: "z" }, // forces `-v` on docker
    "source=${localWorkspaceFolder},target=/str,type=bind",
];
