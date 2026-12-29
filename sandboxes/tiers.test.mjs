import assert from "node:assert/strict";
import { describe, test } from "node:test";

import { createBoatSandboxDriver } from "./boat.mjs";
import { SandboxDriverError } from "./common.mjs";
import { createDaytonaSandboxDriver } from "./daytona.mjs";
import { createDockerSandboxDriver } from "./docker.mjs";
import { createE2BSandboxDriver } from "./e2b.mjs";
import { createFlySandboxDriver } from "./fly.mjs";
import { createModalSandboxDriver } from "./modal.mjs";
import { createVercelSandboxDriver } from "./vercel.mjs";
import {
  DEFAULT_SANDBOX_TIER,
  SANDBOX_TIERS,
  SANDBOX_TIER_PROVIDERS,
  getSandboxCatalog,
  parseSandboxShorthand,
  resolveSandboxSpec,
  selectSandboxProvider,
} from "./tiers.mjs";

function rejects(fn, match = {}) {
  let caught;
  assert.throws(fn, (err) => {
    caught = err;
    return true;
  });
  assert.ok(caught instanceof SandboxDriverError, String(caught));
  assert.equal(caught.code, "UNSUPPORTED_TIER_SPEC");
  for (const [key, value] of Object.entries(match)) assert.deepEqual(caught.details[key], value, key);
  return caught;
}

const EXPECTED = {
  micro: {
    vercel: { resources: { vcpus: 1 } },
    e2b: { cpuCount: 1, memoryMB: 512 },
    docker: { cpus: "1", memory: "512m" },
    boat: { size: "small" },
    daytona: { cpu: 1, memoryGB: 1 },
    fly: { cpuKind: "shared", cpus: 1, memoryMB: 512 },
    modal: { cpu: 1, memoryMB: 512 },
  },
  small: {
    vercel: { resources: { vcpus: 1 } },
    e2b: { cpuCount: 1, memoryMB: 2048 },
    docker: { cpus: "1", memory: "2048m" },
    boat: { size: "small" },
    daytona: { cpu: 1, memoryGB: 2 },
    fly: { cpuKind: "shared", cpus: 1, memoryMB: 2048 },
    modal: { cpu: 1, memoryMB: 2048 },
  },
  medium: {
    vercel: { resources: { vcpus: 2 } },
    e2b: { cpuCount: 2, memoryMB: 4096 },
    docker: { cpus: "2", memory: "4096m" },
    boat: { size: "small" },
    daytona: { cpu: 2, memoryGB: 4 },
    fly: { cpuKind: "shared", cpus: 2, memoryMB: 4096 },
    modal: { cpu: 2, memoryMB: 4096 },
  },
  large: {
    vercel: { resources: { vcpus: 4 } },
    e2b: { cpuCount: 4, memoryMB: 8192 },
    docker: { cpus: "4", memory: "8192m" },
    boat: { size: "default" },
    daytona: { cpu: 4, memoryGB: 8 },
    fly: { cpuKind: "shared", cpus: 4, memoryMB: 8192 },
    modal: { cpu: 4, memoryMB: 8192 },
  },
  xlarge: {
    vercel: { resources: { vcpus: 8 } },
    e2b: { cpuCount: 8, memoryMB: 16384 },
    docker: { cpus: "8", memory: "16384m" },
    boat: { size: "large" },
    daytona: { cpu: 8, memoryGB: 16 },
    fly: { cpuKind: "shared", cpus: 8, memoryMB: 16384 },
    modal: { cpu: 8, memoryMB: 16384 },
  },
};

/** Constructing a driver validates its options without loading any SDK. */
const DRIVERS = {
  vercel: (o) => createVercelSandboxDriver({ ...o, credentials: { token: "t", teamId: "t", projectId: "p" } }),
  e2b: (o) => createE2BSandboxDriver({ ...o, credentials: { apiKey: "k" } }),
  docker: (o) => createDockerSandboxDriver({ ...o }),
  boat: (o) => createBoatSandboxDriver({ ...o, credentials: { apiKey: "k" } }),
  daytona: (o) => createDaytonaSandboxDriver({ ...o, credentials: { apiKey: "k" } }),
  fly: (o) => createFlySandboxDriver({ ...o, credentials: { apiToken: "t", appName: "app" } }),
  modal: (o) =>
    createModalSandboxDriver({ ...o, credentials: { tokenId: "i", tokenSecret: "s", baseUrl: "https://gw.test" } }),
};

describe("tiers", () => {
  test("tier table", () => {
    assert.deepEqual(structuredClone(SANDBOX_TIERS), {
      micro: { vcpus: 1, memoryMB: 512, diskGB: 4 },
      small: { vcpus: 1, memoryMB: 2048, diskGB: 10 },
      medium: { vcpus: 2, memoryMB: 4096, diskGB: 20 },
      large: { vcpus: 4, memoryMB: 8192, diskGB: 40 },
      xlarge: { vcpus: 8, memoryMB: 16384, diskGB: 80 },
    });
    assert.ok(Object.isFrozen(SANDBOX_TIERS.micro));
    assert.equal(DEFAULT_SANDBOX_TIER, "small");
  });

  for (const [tier, providers] of Object.entries(EXPECTED)) {
    for (const [provider, driverOptions] of Object.entries(providers)) {
      test(`${tier} on ${provider}`, () => {
        const result = resolveSandboxSpec(provider, tier);
        assert.deepEqual(structuredClone(result.driverOptions), driverOptions);
        assert.equal(result.provider, provider);
        assert.equal(result.tier, tier);
        assert.deepEqual(structuredClone(result.requested), { tier });
        assert.equal(result.effective.diskGB, null);
        const roundsUp = (tier === "micro" && ["vercel", "boat", "daytona"].includes(provider)) || (tier === "small" && provider === "boat");
        assert.equal(result.warnings.length > 0, roundsUp);
        if (roundsUp) {
          assert.equal(result.effective.memoryMB, { daytona: 1024, vercel: 2048, boat: 4096 }[provider]);
          rejects(() => resolveSandboxSpec(provider, tier, { strict: true }), { field: provider === "boat" ? "vcpus" : "memoryMB" });
        } else {
          resolveSandboxSpec(provider, tier, { strict: true });
        }
        DRIVERS[provider](result.driverOptions);
      });
    }
  }

  test("result is deeply frozen and the input is not touched", () => {
    const input = { tier: "medium", timeoutMs: 60_000 };
    const result = resolveSandboxSpec("vercel", input);
    for (const part of [result, result.requested, result.effective, result.driverOptions, result.driverOptions.resources, result.driverOptions.limits, result.warnings]) {
      assert.ok(Object.isFrozen(part));
    }
    assert.ok(!Object.isFrozen(input));
  });
});

describe("custom specs", () => {
  test("overrides apply on top of a tier", () => {
    const result = resolveSandboxSpec("vercel", { tier: "medium", vcpus: 4, region: "iad1", image: "node:22" });
    assert.equal(result.tier, "custom");
    assert.deepEqual(structuredClone(result.driverOptions), { resources: { vcpus: 4 }, image: "node:22", region: "iad1" });
    assert.equal(result.effective.memoryMB, 8192);
    assert.deepEqual(result.warnings, []);
    resolveSandboxSpec("vercel", { tier: "medium", vcpus: 4 }, { strict: true });
  });

  test("no spec means the small tier", () => {
    assert.equal(resolveSandboxSpec("e2b").tier, "small");
    assert.equal(resolveSandboxSpec("e2b", {}).tier, "small");
    assert.equal(resolveSandboxSpec("e2b", { vcpus: undefined }).tier, "small");
  });

  test("missing compute comes from the smallest tier that fits", () => {
    assert.equal(resolveSandboxSpec("e2b", { vcpus: 4 }).effective.memoryMB, 8192);
    assert.equal(resolveSandboxSpec("e2b", { memoryMB: 16_000 }).effective.vcpus, 8);
    assert.equal(resolveSandboxSpec("e2b", { vcpus: 16 }).effective.memoryMB, 32_768);
    // Disk comes from the default tier, so this matches no named tier.
    assert.equal(resolveSandboxSpec("e2b", { memoryMB: 512 }).tier, "custom");
    assert.equal(resolveSandboxSpec("e2b", { vcpus: 2, memoryMB: 4096 }).tier, "medium");
  });

  test("vercel rounds odd vCPUs up, or rejects under strict", () => {
    const result = resolveSandboxSpec("vercel", { vcpus: 3 });
    assert.equal(result.driverOptions.resources.vcpus, 4);
    assert.match(result.warnings.join(), /vcpus 3 becomes 4/);
    rejects(() => resolveSandboxSpec("vercel", { vcpus: 3 }, { strict: true }), { field: "vcpus", value: 3, nearest: 4 });
  });

  test("vercel never drops requested memory", () => {
    const result = resolveSandboxSpec("vercel", { vcpus: 2, memoryMB: 16_384 });
    assert.equal(result.driverOptions.resources.vcpus, 8);
    assert.equal(result.effective.memoryMB, 16_384);
    assert.match(result.warnings.join(), /vcpus 2 becomes 8/);
    assert.ok(!("memoryMB" in result.driverOptions));

    const less = resolveSandboxSpec("vercel", { vcpus: 4, memoryMB: 4096 });
    assert.match(less.warnings.join(), /memoryMB 4096 becomes 8192/);
  });

  test("lowering vCPUs below a coupled tier keeps the tier memory", () => {
    for (const provider of ["vercel", "boat"]) {
      const result = resolveSandboxSpec(provider, { tier: "large", vcpus: 2 });
      assert.equal(result.effective.vcpus, 4);
      assert.equal(result.warnings.length, 1);
      rejects(() => resolveSandboxSpec(provider, { tier: "large", vcpus: 2 }, { strict: true }));
    }
  });

  test("boat picks the smallest size that covers both dimensions", () => {
    assert.equal(resolveSandboxSpec("boat", { vcpus: 1, memoryMB: 5000 }).driverOptions.size, "default");
    assert.equal(resolveSandboxSpec("boat", { vcpus: 5 }).driverOptions.size, "large");
    assert.equal(resolveSandboxSpec("boat", { memoryMB: 17_000 }).driverOptions.size, "xlarge");
  });

  test("docker takes fractional CPUs and a pids limit", () => {
    const result = resolveSandboxSpec("docker", { vcpus: 0.5, pidsLimit: 256, image: "node:22-alpine" });
    assert.deepEqual(structuredClone(result.driverOptions), {
      cpus: "0.5",
      memory: "2048m",
      pidsLimit: 256,
      image: "node:22-alpine",
    });
    DRIVERS.docker(result.driverOptions);
    rejects(() => resolveSandboxSpec("docker", { pidsLimit: 8 }), { nearest: 16 });
  });

  test("e2b maps image to template and refuses a conflict", () => {
    assert.equal(resolveSandboxSpec("e2b", { image: "base" }).driverOptions.template, "base");
    assert.equal(resolveSandboxSpec("e2b", { template: "base", image: "base" }).driverOptions.template, "base");
    rejects(() => resolveSandboxSpec("e2b", { template: "a", image: "b" }), { field: "image" });
  });

  test("daytona sizes RAM and disk in whole GB and maps region to target", () => {
    const result = resolveSandboxSpec("daytona", { vcpus: 2, memoryMB: 5000, diskGB: 20, region: "eu", image: "node:22" });
    assert.deepEqual(structuredClone(result.driverOptions), {
      cpu: 2,
      memoryGB: 5,
      diskGB: 20,
      image: "node:22",
      target: "eu",
    });
    assert.deepEqual([result.effective.memoryMB, result.effective.diskGB], [5120, 20]);
    assert.match(result.warnings.join(), /memoryMB 5000 becomes 5120/);
    DRIVERS.daytona(result.driverOptions);

    resolveSandboxSpec("daytona", { tier: "medium", diskGB: 50 }, { strict: true });
    assert.match(resolveSandboxSpec("daytona", { diskGB: 9.5 }).warnings.join(), /diskGB 9.5 becomes 10/);
    rejects(() => resolveSandboxSpec("daytona", { diskGB: 9.5 }, { strict: true }), { field: "diskGB", nearest: 10 });
  });

  test("fly picks the smallest valid guest, on shared CPUs when they fit", () => {
    const guest = (spec) => {
      const { driverOptions } = resolveSandboxSpec("fly", spec);
      DRIVERS.fly(driverOptions);
      return [driverOptions.cpuKind, driverOptions.cpus, driverOptions.memoryMB];
    };
    assert.deepEqual(guest({ vcpus: 1, memoryMB: 300 }), ["shared", 1, 512]);
    assert.deepEqual(guest({ vcpus: 1, memoryMB: 4096 }), ["shared", 2, 4096]);
    assert.deepEqual(guest({ vcpus: 3 }), ["shared", 4, 8192]);
    assert.deepEqual(guest({ vcpus: 8, memoryMB: 512 }), ["shared", 8, 2048]);
    assert.deepEqual(guest({ vcpus: 2, memoryMB: 20_000 }), ["performance", 4, 20_480]);
    assert.deepEqual(guest({ vcpus: 10 }), ["performance", 10, 20_480]);
    assert.deepEqual(guest({ vcpus: 16, memoryMB: 131_072 }), ["performance", 16, 131_072]);

    const placed = resolveSandboxSpec("fly", { tier: "small", region: "iad", image: "node:22" }, { strict: true });
    assert.deepEqual(structuredClone(placed.driverOptions), {
      cpuKind: "shared",
      cpus: 1,
      memoryMB: 2048,
      region: "iad",
      image: "node:22",
    });
    rejects(() => resolveSandboxSpec("fly", { vcpus: 3 }, { strict: true }), { field: "vcpus", nearest: 4 });
    rejects(() => resolveSandboxSpec("fly", { vcpus: 32 }), { nearest: 16 });
  });

  test("modal takes fractional CPUs", () => {
    const result = resolveSandboxSpec("modal", { vcpus: 0.25, memoryMB: 777, image: "node:22" }, { strict: true });
    assert.deepEqual(structuredClone(result.driverOptions), { cpu: 0.25, memoryMB: 777, image: "node:22" });
    DRIVERS.modal(result.driverOptions);
    rejects(() => resolveSandboxSpec("modal", { vcpus: 0.1 }), { nearest: 0.125 });
  });

  test("diskGB warns when explicit and fails under strict, except on daytona", () => {
    for (const provider of SANDBOX_TIER_PROVIDERS.filter((id) => id !== "daytona")) {
      const result = resolveSandboxSpec(provider, { tier: "medium", diskGB: 50 });
      assert.match(result.warnings.join(), /diskGB=50 is not applied/);
      assert.equal(result.tier, "custom");
      rejects(() => resolveSandboxSpec(provider, { tier: "medium", diskGB: 50 }, { strict: true }), { field: "diskGB" });
    }
  });

  test("timeoutMs becomes driver limits, raising the 1h cap when needed", () => {
    for (const provider of ["vercel", "e2b", "docker", "daytona", "fly", "modal"]) {
      const short = resolveSandboxSpec(provider, { timeoutMs: 60_000 });
      assert.deepEqual(structuredClone(short.driverOptions.limits), { defaultTimeoutMs: 60_000 });
      assert.equal(short.effective.timeoutMs, 60_000);
      DRIVERS[provider](short.driverOptions);

      const long = resolveSandboxSpec(provider, { timeoutMs: 7_200_000 });
      assert.deepEqual(structuredClone(long.driverOptions.limits), {
        defaultTimeoutMs: 7_200_000,
        maxTimeoutMs: 7_200_000,
      });
      DRIVERS[provider](long.driverOptions);

      assert.equal(resolveSandboxSpec(provider).effective.timeoutMs, 300_000);
      rejects(() => resolveSandboxSpec(provider, { timeoutMs: 500 }), { nearest: 1000 });
      rejects(() => resolveSandboxSpec(provider, { timeoutMs: 90_000_000 }), { nearest: 86_400_000 });
    }
  });

  test("boat ttlSeconds, ci and environment", () => {
    const result = resolveSandboxSpec("boat", { timeoutMs: 600_000, ci: true, environment: "node-ci" });
    assert.deepEqual(structuredClone(result.driverOptions), {
      size: "small",
      ci: true,
      environment: "node-ci",
      limits: { defaultTimeoutMs: 600_000 },
      ttlSeconds: 600,
    });
    DRIVERS.boat(result.driverOptions);
    assert.match(result.warnings.join(), /no deny-egress network policy; the driver refuses them/);
    rejects(() => resolveSandboxSpec("boat", { tier: "medium", ci: true }, { strict: true }), { field: "ci" });
    assert.equal(resolveSandboxSpec("boat").effective.timeoutMs, 300_000);

    const short = resolveSandboxSpec("boat", { tier: "medium", timeoutMs: 5000 });
    assert.equal(short.driverOptions.ttlSeconds, 60);
    assert.equal(short.warnings.length, 1);
    rejects(() => resolveSandboxSpec("boat", { tier: "medium", timeoutMs: 5000 }, { strict: true }), { field: "timeoutMs" });

    resolveSandboxSpec("boat", { timeoutMs: 86_400_000 });
    rejects(() => resolveSandboxSpec("boat", { timeoutMs: 21_601_000, ci: true }), { nearest: 21_600_000 });
  });
});

describe("rejections", () => {
  test("GPU is rejected everywhere; gpu:false is fine", () => {
    for (const provider of SANDBOX_TIER_PROVIDERS) {
      rejects(() => resolveSandboxSpec(provider, { gpu: true }), { field: "gpu", nearest: false });
      resolveSandboxSpec(provider, { gpu: false, ci: false });
    }
  });

  test("provider-specific keys are refused elsewhere", () => {
    const owners = {
      region: ["vercel", "daytona", "fly"],
      image: ["vercel", "e2b", "docker", "daytona", "fly", "modal"],
      template: ["e2b"],
      environment: ["boat"],
      ci: ["boat"],
      pidsLimit: ["docker"],
    };
    const values = { region: "iad1", image: "img", template: "tpl", environment: "env", ci: true, pidsLimit: 64 };
    for (const [key, supported] of Object.entries(owners)) {
      for (const provider of SANDBOX_TIER_PROVIDERS) {
        const run = () => resolveSandboxSpec(provider, { [key]: values[key] });
        if (supported.includes(provider)) run();
        else rejects(run, { field: key, supportedProviders: supported });
      }
    }
  });

  test("out-of-range compute reports the nearest value", () => {
    rejects(() => resolveSandboxSpec("boat", { vcpus: 32 }), { field: "vcpus", nearest: 16 });
    rejects(() => resolveSandboxSpec("boat", { memoryMB: 65_536, vcpus: 4 }), { nearest: 32_768 });
    rejects(() => resolveSandboxSpec("vercel", { vcpus: 64 }), { nearest: 32 });
    rejects(() => resolveSandboxSpec("e2b", { vcpus: 1.5 }), { nearest: 2 });
    rejects(() => resolveSandboxSpec("e2b", { memoryMB: 64 }), { nearest: 128 });
    rejects(() => resolveSandboxSpec("docker", { vcpus: 128 }), { nearest: 64 });
  });

  test("unknown keys, tiers and providers suggest the closest match", () => {
    rejects(() => resolveSandboxSpec("e2b", { vcpu: 2 }), { nearest: "vcpus" });
    rejects(() => resolveSandboxSpec("e2b", "medum"), { nearest: "medium" });
    rejects(() => resolveSandboxSpec("e2b", "toString"));
    rejects(() => resolveSandboxSpec("vercl", "small"), { nearest: "vercel" });
  });

  test("bad types and values", () => {
    const bad = [
      null,
      42,
      [],
      { vcpus: 0 },
      { vcpus: -1 },
      { vcpus: "2" },
      { vcpus: Number.NaN },
      { memoryMB: 1.5 },
      { memoryMB: null },
      { diskGB: 0 },
      { timeoutMs: -5 },
      { ci: "yes" },
      { gpu: 1 },
      { region: "" },
      { image: "-rm" },
      { environment: "a b" },
    ];
    for (const spec of bad) rejects(() => resolveSandboxSpec("boat", spec));
    rejects(() => resolveSandboxSpec("boat", "small", { strict: "yes" }));
    rejects(() => resolveSandboxSpec("boat", "small", { stict: true }));
  });
});

describe("selectSandboxProvider", () => {
  const all = ["boat", "vercel", "e2b", "docker"];

  test("keeps caller order when everything fits exactly", () => {
    const result = selectSandboxProvider("large", all);
    assert.equal(result.selected, "boat");
    assert.deepEqual(result.ranked.map((r) => r.provider), all);
    assert.deepEqual(result.excluded, []);
    assert.ok(Object.isFrozen(result.ranked));
  });

  test("explains exclusions", () => {
    const result = selectSandboxProvider({ tier: "large", region: "iad1" }, all);
    assert.deepEqual(result.ranked.map((r) => r.provider), ["vercel"]);
    assert.equal(result.ranked[0].driverOptions.region, "iad1");
    assert.deepEqual(result.excluded.map((e) => e.provider), ["boat", "e2b", "docker"]);
    for (const entry of result.excluded) assert.match(entry.reason, /does not support 'region'/);
  });

  test("ranks exact fits before rounded ones", () => {
    const result = selectSandboxProvider("micro", all);
    assert.deepEqual(result.ranked.map((r) => r.provider), ["e2b", "docker", "vercel", "boat"]);
  });

  test("strict excludes providers that would round", () => {
    const result = selectSandboxProvider("micro", all, { strict: true });
    assert.deepEqual(result.ranked.map((r) => r.provider), ["e2b", "docker"]);
    assert.equal(result.excluded.length, 2);
  });

  test("returns null when nothing fits, and reports unknown providers", () => {
    const gpu = selectSandboxProvider({ gpu: true }, all);
    assert.equal(gpu.selected, null);
    assert.equal(gpu.excluded.length, 4);
    assert.equal(selectSandboxProvider("small", ["nope"]).excluded[0].provider, "nope");
    assert.equal(selectSandboxProvider("small", []).selected, null);
    assert.equal(selectSandboxProvider("small", ["e2b", "e2b"]).ranked.length, 1);
  });

  test("a malformed spec or provider list throws", () => {
    rejects(() => selectSandboxProvider({ cpu: 1 }, all));
    rejects(() => selectSandboxProvider("small", "vercel"));
  });
});

describe("parseSandboxShorthand", () => {
  test("parses provider and provider:tier", () => {
    assert.deepEqual(parseSandboxShorthand("boat:small"), { id: "boat", tier: "small" });
    assert.deepEqual(parseSandboxShorthand(" fly:xlarge "), { id: "fly", tier: "xlarge" });
    assert.deepEqual(parseSandboxShorthand("docker"), { id: "docker" });
    for (const id of SANDBOX_TIER_PROVIDERS) assert.equal(parseSandboxShorthand(`${id}:micro`).id, id);
  });

  test("rejects malformed and unknown names with a suggestion", () => {
    for (const bad of ["", ":", ":small", "boat:", "boat:small:x", undefined, null, 4, {}]) {
      rejects(() => parseSandboxShorthand(bad), { field: "shorthand" });
    }
    rejects(() => parseSandboxShorthand("daytna:small"), { nearest: "daytona" });
    rejects(() => parseSandboxShorthand("boat:smal"), { nearest: "small" });
  });
});

describe("getSandboxCatalog", () => {
  test("describes every provider, frozen and JSON round-trippable", () => {
    const catalog = getSandboxCatalog();
    assert.equal(getSandboxCatalog(), catalog);
    assert.deepEqual(Object.keys(catalog.providers), [...SANDBOX_TIER_PROVIDERS]);
    assert.deepEqual(JSON.parse(JSON.stringify(catalog)), structuredClone(catalog));
    assert.ok(Object.isFrozen(catalog.providers.boat.tiers.small.driverOptions));
    assert.deepEqual(
      Object.values(catalog.providers).map((p) => p.isolation),
      ["firecracker", "firecracker", "container", "ubuntu-vm", "container", "firecracker", "gvisor"]
    );
    for (const provider of Object.values(catalog.providers)) {
      assert.deepEqual(provider.supportedTiers, Object.keys(SANDBOX_TIERS));
      for (const key of ["vcpus", "memoryMB", "networkPolicy", "snapshots", "driverOptions", "specKeys"]) {
        assert.ok(provider[key], key);
      }
    }
  });

  test("tier entries match resolveSandboxSpec", () => {
    for (const [id, provider] of Object.entries(getSandboxCatalog().providers)) {
      for (const [name, entry] of Object.entries(provider.tiers)) {
        const result = resolveSandboxSpec(id, name);
        assert.deepEqual(entry.driverOptions, result.driverOptions);
        assert.equal(entry.exact, result.warnings.length === 0);
      }
    }
  });
});
