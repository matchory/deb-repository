import { beforeEach, describe, expect, inject, it } from "vitest";
import { SUITES } from "../src/deb";
import { rebuild } from "../src/indexes";
import { buildIndexPage, keyInfo, render, type KeyInfo } from "../src/page";
import { putPackage, type PackageRecord } from "../src/store";
import { clearBucket, record, testEnv, text } from "./helpers";

const e = testEnv();
const enc = new TextEncoder();
const KEY: KeyInfo = {
  primary: "66D739800A0CCBEB13794E328CC95FC53745028A",
  subkeys: [{ fingerprint: "EDA46200C7DDB1EB9422870B90B857B42F55B814", expires: new Date("2028-12-07T00:00:00Z") }],
};
const NOW = new Date("2026-12-07T15:00:00Z");

async function rec(pkg: string, version: string, over: Partial<PackageRecord> = {}): Promise<PackageRecord> {
  const r = await record(pkg, version, enc.encode(`${pkg}_${version}_${over.architecture ?? "amd64"}`), over);
  return { ...r, control: over.control ?? [["Package", pkg], ["Version", version], ["Description", `${pkg} does things\n more`]] };
}

describe("buildIndexPage", () => {
  it("shows each suite's newest version of a package, with the architectures that have it", async () => {
    const page = buildIndexPage(
      [
        await rec("tool", "1.0", { suites: ["noble", "resolute"] }),
        await rec("tool", "1.2", { suites: ["noble", "resolute"] }),
        await rec("tool", "1.2", { suites: ["noble", "resolute"], architecture: "arm64" }),
        await rec("tool", "1.10", { suites: ["resolute"] }),
      ],
      KEY,
      NOW,
    );
    const row = /<tr id="tool">[\s\S]*?<\/tr>/.exec(page)![0];
    expect(row).toMatch(/1\.2<\/span>\s*<span class="arch">amd64, arm64<\/span>[\s\S]*1\.10<\/span>\s*<span class="arch">amd64<\/span>/);
    expect(row).toContain("tool does things");
    expect(row).not.toContain("more");
  });

  it("leaves out yanked versions and marks a suite without the package", async () => {
    const page = buildIndexPage(
      [await rec("tool", "1.0", { suites: ["noble"] }), await rec("tool", "2.0", { suites: ["noble"], yanked: true })],
      KEY,
      NOW,
    );
    const row = /<tr id="tool">[\s\S]*?<\/tr>/.exec(page)![0];
    expect(row).toContain("1.0");
    expect(row).not.toContain("2.0");
    expect(row).toContain('<td class="none">not built</td>');
  });

  it("escapes what producers control", async () => {
    const page = buildIndexPage(
      [await rec("tool", "1.0", { control: [["Description", '<script>alert("x")</script> & co']] })],
      KEY,
      NOW,
    );
    expect(page).not.toContain("<script>");
    expect(page).toContain("&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt; &amp; co");
  });

  it("shows the key's fingerprints in groups of four, with each subkey's expiry", () => {
    const page = buildIndexPage([], KEY, NOW);
    expect(page).toContain("66D7 3980 0A0C CBEB 1379 4E32 8CC9 5FC5 3745 028A");
    expect(page).toContain("EDA4 6200 C7DD B1EB 9422 870B 90B8 57B4 2F55 B814");
    expect(page).toContain("2028-12-07");
  });

  it("says so when nothing is published yet", () => {
    expect(buildIndexPage([], KEY, NOW)).toContain("No packages are published yet.");
  });

  it("names every suite the repository serves in its setup", () => {
    const page = buildIndexPage([], KEY, NOW);
    for (const s of SUITES) expect(page).toContain(s);
  });
});

describe("keyInfo", () => {
  it("reads the primary and signing subkey fingerprints from the Worker's key", async () => {
    const info = await keyInfo(inject("testKeySecretSubkey"));
    expect(info.primary).toMatch(/^[0-9A-F]{40}$/);
    expect(info.subkeys.length).toBeGreaterThan(0);
    for (const s of info.subkeys) expect(s.fingerprint).toMatch(/^[0-9A-F]{40}$/);
  });
});

describe("rebuild", () => {
  beforeEach(clearBucket);

  it("writes index.html as an uncached HTML page listing the published packages", async () => {
    const r = await rec("tool", "1.0");
    await putPackage(e, r, enc.encode("tool_1.0_amd64"));
    await rebuild(e, SUITES);
    const page = await e.BUCKET.get("index.html");
    expect(page?.httpMetadata?.contentType).toBe("text/html; charset=utf-8");
    expect(page?.httpMetadata?.cacheControl).toBe("no-cache");
    expect(await text("index.html")).toContain('<tr id="tool">');
  });
});

describe("render", () => {
  it("escapes {{text}} and inserts {{{html}}} as it is", () => {
    expect(render("<p>{{a}}</p>{{{b}}}", { a: "<x> & \"y\"" }, { b: "<em>ok</em>" })).toBe(
      "<p>&lt;x&gt; &amp; &quot;y&quot;</p><em>ok</em>",
    );
  });

  it("does not expand placeholders inside a value", () => {
    expect(render("{{a}}|{{{b}}}", { a: "{{b}}" }, { b: "{{a}}" })).toBe("{{b}}|{{a}}");
  });

  it("refuses a placeholder nothing fills, and a value nothing uses", () => {
    expect(() => render("{{a}} {{missing}}", { a: "x" }, {})).toThrow(/nothing fills \{\{missing\}\}/);
    expect(() => render("{{{a}}}", { a: "x" }, {})).toThrow(/nothing fills \{\{\{a\}\}\}/);
    expect(() => render("{{a}}", { a: "x", extra: "y" }, {})).toThrow(/extra is filled but never used/);
  });
});
