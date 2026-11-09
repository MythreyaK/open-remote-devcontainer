import { describe, expect, test } from "vitest";

import { getGitConfig, xdgConfigHome } from "../lifecycle";
import { InternalError } from "../../extension/error";

import { initMocks } from "../../tests/common";

initMocks();

describe("sanity", () => {
    test("HOME undefined throws", () => {
        expect(() => xdgConfigHome({})).toThrow(InternalError);
        expect(() => getGitConfig({})).toThrow(InternalError);
    });

    test("HOME empty throws", () => {
        const env = {
            HOME: "",
        };
        expect(() => xdgConfigHome(env)).toThrow(InternalError);
        expect(() => getGitConfig(env)).toThrow(InternalError);
    });
});

describe("getGitConfig", () => {
    test("returns ~/.gitconfig and XDG path", () => {
        const env = { HOME: "/home/user" };

        expect(getGitConfig(env)).toEqual([
            "/home/user/.gitconfig",
            "/home/user/.config/git/config",
        ]);
    });

    test("XDG_CONFIG_HOME undefined falls back `~/.config`", () => {
        const env = {
            HOME: "/home/user",
        };

        expect(xdgConfigHome(env)).eq("/home/user/.config");
        expect(getGitConfig(env)).toStrictEqual([
            "/home/user/.gitconfig",
            "/home/user/.config/git/config",
        ]);
    });

    test("XDG_CONFIG_HOME empty falls back `~/.config`", () => {
        const env = {
            HOME: "/home/user",
            XDG_CONFIG_HOME: "",
        };

        expect(xdgConfigHome(env)).eq("/home/user/.config");
        expect(getGitConfig(env)).toStrictEqual([
            "/home/user/.gitconfig",
            "/home/user/.config/git/config",
        ]);
    });

    test("uses XDG_CONFIG_HOME when set", () => {
        const env = {
            HOME: "/home/user",
            XDG_CONFIG_HOME: "/custom",
        };

        expect(getGitConfig(env)).toEqual([
            "/home/user/.gitconfig",
            "/custom/git/config",
        ]);
    });
});
