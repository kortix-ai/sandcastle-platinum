import { describe, expect, it } from "vitest";
import { platinum, resolveConfig } from "../src/index.js";
import { runtime } from "./handle.js";

describe("resolveConfig()", () => {
  it("reads PLATINUM_* from the environment, with defaults", () => {
    expect(resolveConfig({}, { PLATINUM_API_KEY: "k" })).toStrictEqual({
      apiKey: "k",
      baseUrl: "https://api.platinum.dev",
      template: "pt-base",
      image: undefined,
      ttlSeconds: 3600,
    });
    expect(
      resolveConfig(
        {},
        {
          PLATINUM_API_KEY: "k",
          PLATINUM_BASE_URL: "https://example.test/",
          PLATINUM_TEMPLATE: "my-tpl",
          PLATINUM_TTL_SECONDS: "900",
        },
      ),
    ).toMatchObject({ baseUrl: "https://example.test", template: "my-tpl", ttlSeconds: 900 });
  });

  it("lets options win over the environment", () => {
    const config = resolveConfig(
      { apiKey: "opt", baseUrl: "https://opt.test", template: "t2", ttlSeconds: 120 },
      { PLATINUM_API_KEY: "env", PLATINUM_TEMPLATE: "t1", PLATINUM_TTL_SECONDS: "900" },
    );
    expect(config).toMatchObject({ apiKey: "opt", baseUrl: "https://opt.test", template: "t2", ttlSeconds: 120 });
  });

  it("fails without a key, naming the variable and never a value", () => {
    expect(() => resolveConfig({}, {})).toThrow("PLATINUM_API_KEY");
    expect(() => resolveConfig({ apiKey: " " }, { PLATINUM_API_KEY: "" })).toThrow("no API key");
  });

  it("rejects a TTL Platinum would refuse", () => {
    expect(() => resolveConfig({}, { PLATINUM_API_KEY: "k", PLATINUM_TTL_SECONDS: "10" })).toThrow(
      "PLATINUM_TTL_SECONDS must be a whole number of seconds from 60 to 86400",
    );
    expect(() => platinum({ ttlSeconds: 90_000 })).toThrow("ttlSeconds");
    expect(() => platinum({ ttlSeconds: 1.5 })).toThrow("ttlSeconds");
  });

  it("takes an image instead of a template, not both", () => {
    const image = { base_image: "debian:13-slim" };
    expect(resolveConfig({ image }, { PLATINUM_API_KEY: "k", PLATINUM_TEMPLATE: "t" })).toMatchObject({
      template: undefined,
      image,
    });
    expect(() => platinum({ template: "t", image })).toThrow("not both");
  });

  it("makes an isolated provider named platinum without reading the environment", () => {
    const provider = platinum({ env: { A: "1" } });
    expect(runtime(provider).tag).toBe("isolated");
    expect(provider.name).toBe("platinum");
    expect(provider.env).toStrictEqual({ A: "1" });
  });
});
