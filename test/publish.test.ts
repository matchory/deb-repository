import { beforeEach, describe, expect, it, vi } from "vitest";
import { upstreamVersion } from "../src/publish";
import { poolKey, putPackage, recordKey } from "../src/store";
import { handle } from "../src/worker";
import {
  AMD,
  AMD_SHA,
  ARM,
  ARM_SHA,
  REBOOT,
  REPO,
  bucketKeys,
  bundles,
  call,
  clearBucket,
  deb,
  deps,
  mint,
  producerClaims,
  sha256,
  stubFetch,
  testEnv,
} from "./helpers";

const url = (tag: string, name: string) => `https://github.com/${REPO}/releases/download/${tag}/${name}`;
const asset = (name: string, bundle: unknown = bundles[name] ?? bundles[ARM]) => ({ name, bundle });
const fixtures = { [ARM]: deb(ARM), [AMD]: deb(AMD) };

async function publish(body: unknown, opts: { tag?: string; files?: Record<string, Uint8Array>; claims?: Record<string, unknown> } = {}) {
  const tag = opts.tag ?? "v0.1.1";
  const stub = stubFetch(tag, opts.files ?? fixtures);
  const token = await mint(opts.claims ?? producerClaims(tag));
  const res = await call("/v1/publish", body, { token, fetch: stub.fetch });
  return { res, calls: stub.calls, json: (await res.json()) as any };
}

async function packagesFor(suite: string, arch: string): Promise<string> {
  const bucket = testEnv().BUCKET;
  const inRelease = await (await bucket.get(`dists/${suite}/InRelease`))!.text();
  const m = new RegExp(`^ ([0-9a-f]{64}) \\d+ main/binary-${arch}/Packages$`, "m").exec(inRelease);
  expect(m).not.toBeNull();
  return (await bucket.get(`dists/${suite}/main/binary-${arch}/by-hash/SHA256/${m![1]}`))!.text();
}

beforeEach(clearBucket);

describe("upstreamVersion", () => {
  it("drops epoch, Debian revision and everything from the first ~", () => {
    expect(upstreamVersion("0.1.1~ubuntu24.04")).toBe("0.1.1");
    expect(upstreamVersion("2:0.1.1-3~ubuntu24.04")).toBe("0.1.1");
    expect(upstreamVersion("0.1.1-1")).toBe("0.1.1");
    expect(upstreamVersion("1.2-rc-4")).toBe("1.2-rc");
    expect(upstreamVersion("0.1.10")).toBe("0.1.10");
  });
});

describe("POST /v1/publish", () => {
  it("publishes the fixtures as created, then unchanged on repeat", async () => {
    const body = { tag: "v0.1.1", assets: [asset(ARM), asset(AMD)] };
    const first = await publish(body);
    expect(first.res.status).toBe(200);
    expect(first.json).toEqual({
      results: [
        { name: ARM, status: "created" },
        { name: AMD, status: "created" },
      ],
    });
    const second = await publish(body);
    expect(second.res.status).toBe(200);
    expect(second.json).toEqual({
      results: [
        { name: ARM, status: "unchanged" },
        { name: AMD, status: "unchanged" },
      ],
    });
  });

  it("downloads each asset from the tag's release download URL only", async () => {
    const { res, calls } = await publish({ tag: "v0.1.1", assets: [asset(ARM), asset(AMD)] });
    expect(res.status).toBe(200);
    expect(calls).toEqual([url("v0.1.1", ARM), url("v0.1.1", AMD)]);
  });

  it("URL-encodes the asset name", async () => {
    const { calls } = await publish({ tag: "v0.1.1", assets: [asset("pam-entra-sudo_0.1.1+x.deb")] });
    expect(calls).toEqual([url("v0.1.1", "pam-entra-sudo_0.1.1%2Bx.deb")]);
  });

  it("writes records the indexes serve: noble arm64 Packages carries the fixture's digest", async () => {
    const { res } = await publish({ tag: "v0.1.1", assets: [asset(ARM), asset(AMD)] });
    expect(res.status).toBe(200);
    const noble = await packagesFor("noble", "arm64");
    expect(noble).toContain("Package: pam-entra-sudo\n");
    expect(noble).toContain("Architecture: arm64\n");
    expect(noble).toContain(`SHA256: ${ARM_SHA}\n`);
    expect(noble).toContain(`Filename: ${poolKey("pam-entra-sudo", "0.1.1~ubuntu24.04", "arm64", ARM_SHA)}\n`);
    expect(await packagesFor("noble", "amd64")).not.toContain(AMD_SHA);
    expect(await packagesFor("resolute", "amd64")).toContain(`SHA256: ${AMD_SHA}\n`);

    const record = await (await testEnv().BUCKET.get(recordKey("pam-entra-sudo", "0.1.1~ubuntu24.04", "arm64")))!.json();
    expect(record).toMatchObject({
      publishedBy: `${REPO}@v0.1.1`,
      publishedAt: "2026-12-05T12:00:00.000Z",
      suites: ["noble"],
      yanked: false,
    });
  });

  it("rebuilds the affected suites even when every asset is unchanged", async () => {
    const body = { tag: "v0.1.1", assets: [asset(ARM)] };
    expect((await publish(body)).res.status).toBe(200);
    await testEnv().BUCKET.delete("dists/noble/InRelease");
    const again = await publish(body);
    expect(again.json.results).toEqual([{ name: ARM, status: "unchanged" }]);
    expect(await testEnv().BUCKET.head("dists/noble/InRelease")).not.toBeNull();
  });

  it("refuses a tag whose version differs from the .deb's: 422, nothing written", async () => {
    const { res } = await publish({ tag: "v0.1.2", assets: [asset(ARM), asset(AMD)] }, { tag: "v0.1.2" });
    expect(res.status).toBe(422);
    expect(await bucketKeys()).toEqual([]);
  });

  it("refuses an asset for a package outside the grant: 403, nothing fetched or written", async () => {
    const { res, calls } = await publish(
      { tag: "v0.1.1", assets: [asset(ARM), asset(REBOOT)] },
      { files: { ...fixtures, [REBOOT]: deb(REBOOT) } },
    );
    expect(res.status).toBe(403);
    expect(calls).toEqual([]);
    expect(await bucketKeys()).toEqual([]);
  });

  it("does not grant inherited object properties as packages: 403", async () => {
    const { res, calls } = await publish({ tag: "v0.1.1", assets: [asset("constructor_0.1.1_amd64.deb")] });
    expect(res.status).toBe(403);
    expect(calls).toEqual([]);
  });

  it("refuses bytes whose digest the bundle does not cover: 422", async () => {
    const altered = deb(ARM).slice();
    altered[altered.length - 1] ^= 0xff;
    const { res, json } = await publish({ tag: "v0.1.1", assets: [asset(ARM)] }, { files: { [ARM]: altered } });
    expect(res.status).toBe(422);
    expect(json.error).toMatch(/digest/);
    expect(await bucketKeys()).toEqual([]);
  });

  it("writes nothing when one asset among good ones fails", async () => {
    const bad = "pam-entra-sudo_0.1.1.ubuntu22.04_amd64.deb";
    const { res } = await publish(
      { tag: "v0.1.1", assets: [asset(ARM), asset(AMD), asset(bad, bundles[ARM])] },
      { files: { ...fixtures, [bad]: deb(REBOOT) } },
    );
    expect(res.status).toBe(422);
    expect(await bucketKeys()).toEqual([]);
  });

  it("refuses a missing release asset: 422", async () => {
    const { res } = await publish({ tag: "v0.1.1", assets: [asset(ARM)] }, { files: {} });
    expect(res.status).toBe(422);
  });

  it("refuses a download whose Content-Length exceeds 64 MiB: 422", async () => {
    const fetch = (async () =>
      new Response("x", { headers: { "content-length": String(64 * 1024 * 1024 + 1) } })) as typeof globalThis.fetch;
    const token = await mint(producerClaims());
    const res = await call("/v1/publish", { tag: "v0.1.1", assets: [asset(ARM)] }, { token, fetch });
    expect(res.status).toBe(422);
  });

  it("refuses a download that streams more than 64 MiB: 422", async () => {
    const chunk = new Uint8Array(1024 * 1024);
    let sent = 0;
    const fetch = (async () =>
      new Response(
        new ReadableStream({
          pull(c) {
            if (sent++ > 70) c.close();
            else c.enqueue(chunk);
          },
        }),
      )) as typeof globalThis.fetch;
    const token = await mint(producerClaims());
    const res = await call("/v1/publish", { tag: "v0.1.1", assets: [asset(ARM)] }, { token, fetch });
    expect(res.status).toBe(422);
    expect(sent).toBeLessThan(70);
  });

  it("refuses a different digest under a recorded version, before writing anything: 409", async () => {
    const other = new TextEncoder().encode("other bytes");
    const sha = await sha256(other);
    await putPackage(
      testEnv(),
      {
        package: "pam-entra-sudo",
        version: "0.1.1~ubuntu24.04",
        architecture: "arm64",
        sha256: sha,
        size: other.length,
        filename: poolKey("pam-entra-sudo", "0.1.1~ubuntu24.04", "arm64", sha),
        suites: ["noble"],
        control: [],
        yanked: false,
        publishedAt: "2026-12-01T00:00:00Z",
        publishedBy: "seed",
      },
      other,
    );
    const before = await bucketKeys();
    const { res } = await publish({ tag: "v0.1.1", assets: [asset(AMD), asset(ARM)] });
    expect(res.status).toBe(409);
    expect(await bucketKeys()).toEqual(before);
  });

  it("rejects bad requests with 400", async () => {
    const many = Array.from({ length: 33 }, (_, i) => asset(`pam-entra-sudo_${i}.deb`));
    const cases: unknown[] = [
      null,
      [],
      { assets: [asset(ARM)] },
      { tag: "v0.1.1" },
      { tag: "v0.1.1", assets: [] },
      { tag: "v0.1.1", assets: many },
      { tag: "v0.1.1", assets: [asset(`../${ARM}`)] },
      { tag: "v0.1.1", assets: [asset(`a/${ARM}`)] },
      { tag: "v0.1.1", assets: [asset("pam-entra-sudo_0.1.1.tar.gz")] },
      { tag: "v0.1.1", assets: [{ name: ARM }] },
      { tag: "v0.1.1", assets: [asset(ARM), asset(ARM)] },
    ];
    const token = await mint(producerClaims());
    for (const body of cases) {
      const res = await call("/v1/publish", body, { token });
      expect(res.status, JSON.stringify(body)?.slice(0, 80)).toBe(400);
      expect(await res.json()).toHaveProperty("error");
    }
  });

  it("rejects a body over 4 MiB with 400", async () => {
    const token = await mint(producerClaims());
    const res = await call("/v1/publish", { tag: "v0.1.1", assets: [asset(ARM)], pad: "x".repeat(4 * 1024 * 1024) }, { token });
    expect(res.status).toBe(400);
  });

  it("refuses a body tag other than the token's: 403", async () => {
    const { res } = await publish({ tag: "v0.1.2", assets: [asset(ARM)] });
    expect(res.status).toBe(403);
  });

  it("returns 401 without a valid token", async () => {
    const body = { tag: "v0.1.1", assets: [asset(ARM)] };
    expect((await call("/v1/publish", body)).status).toBe(401);
    expect((await call("/v1/publish", body, { token: "not-a-jwt" })).status).toBe(401);
  });

  it("returns 403 for a token of a repository not on the allowlist", async () => {
    const { res } = await publish(
      { tag: "v0.1.1", assets: [asset(ARM)] },
      { claims: producerClaims("v0.1.1", "someone/else", "42") },
    );
    expect(res.status).toBe(403);
  });

  it("logs one JSON line with caller, tag, names and digests, never the token", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      const token = await mint(producerClaims());
      const stub = stubFetch("v0.1.1", fixtures);
      await call("/v1/publish", { tag: "v0.1.1", assets: [asset(ARM)] }, { token, fetch: stub.fetch });
      expect(log).toHaveBeenCalledTimes(1);
      const line = String(log.mock.calls[0][0]);
      expect(JSON.parse(line)).toMatchObject({
        path: "/v1/publish",
        repository: REPO,
        tag: "v0.1.1",
        assets: [{ name: ARM, sha256: ARM_SHA }],
        status: 200,
      });
      expect(line).not.toContain(token);
      expect(line).not.toContain("dsseEnvelope");
    } finally {
      log.mockRestore();
    }
  });
});

describe("routing", () => {
  it("404 for unknown paths, 405 for other methods", async () => {
    expect((await call("/v1/other", {})).status).toBe(404);
    expect((await call("/v1/publish", undefined, { method: "GET" })).status).toBe(405);
  });

  it("500 with a generic message on unexpected errors", async () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      const stub = stubFetch("v0.1.1", fixtures);
      const req = new Request("https://publish.example/v1/publish", {
        method: "POST",
        headers: { authorization: `Bearer ${await mint(producerClaims())}` },
        body: JSON.stringify({ tag: "v0.1.1", assets: [asset(ARM)] }),
      });
      const res = await handle(req, { ...testEnv(), SIGNING_KEY: "not a key" }, deps(stub.fetch));
      expect(res.status).toBe(500);
      expect(await res.json()).toEqual({ error: "internal error" });
    } finally {
      err.mockRestore();
      log.mockRestore();
    }
  });
});
