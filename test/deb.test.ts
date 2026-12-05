import { describe, expect, it } from "vitest";
import { DebFormatError, readControl, suitesFor, type Control } from "../src/deb";

const binaries = import.meta.glob("./fixtures/*.deb", {
  import: "default",
  eager: true,
}) as Record<string, Uint8Array>;

const deb = (name: string) => binaries[`./fixtures/${name}`];
const enc = new TextEncoder();

function ar(members: [string, Uint8Array][]): Uint8Array {
  const parts: Uint8Array[] = [enc.encode("!<arch>\n")];
  for (const [name, data] of members) {
    const header = `${name.padEnd(16)}0           0     0     100644  ${String(data.length).padEnd(10)}\`\n`;
    parts.push(enc.encode(header), data);
    if (data.length % 2) parts.push(enc.encode("\n"));
  }
  return concat(parts);
}

function concat(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.length;
  }
  return out;
}

function tar(entries: [string, Uint8Array][], claimedSize?: number, typeflag = "0"): Uint8Array {
  const parts: Uint8Array[] = [];
  for (const [name, data] of entries) {
    const header = new Uint8Array(512);
    header.set(enc.encode(name));
    header.set(enc.encode(`${(claimedSize ?? data.length).toString(8).padStart(11, "0")}\0`), 124);
    header[156] = typeflag.charCodeAt(0);
    parts.push(header, data, new Uint8Array((512 - (data.length % 512)) % 512));
  }
  parts.push(new Uint8Array(1024));
  return concat(parts);
}

async function gzip(data: Uint8Array): Promise<Uint8Array> {
  const stream = new Blob([data]).stream().pipeThrough(new CompressionStream("gzip"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

const text = (s: string) => enc.encode(s);
const debWith = async (controlTar: Uint8Array) =>
  ar([
    ["debian-binary", text("2.0\n")],
    ["control.tar.gz", await gzip(controlTar)],
    ["data.tar.gz", text("x")],
  ]);

const CONTROL = "Package: demo\nVersion: 1.0~ubuntu24.04\nArchitecture: amd64\nDescription: short\n long line\n .\n more\n";

describe("readControl", () => {
  it("reads a zstd control archive (24.04 arm64)", async () => {
    const c = await readControl(deb("pam-entra-sudo_0.1.1.ubuntu24.04_arm64.deb"));
    expect(c.package).toBe("pam-entra-sudo");
    expect(c.version).toBe("0.1.1~ubuntu24.04");
    expect(c.architecture).toBe("arm64");
  });

  it("reads the 26.04 amd64 package", async () => {
    const c = await readControl(deb("pam-entra-sudo_0.1.1.ubuntu26.04_amd64.deb"));
    expect(c.version).toBe("0.1.1~ubuntu26.04");
    expect(c.architecture).toBe("amd64");
  });

  it("reads a gzip control archive", async () => {
    const c = await readControl(deb("reboot-orchestrator-dpkg_0.1.1_amd64.deb"));
    expect(c.package).toBe("reboot-orchestrator-dpkg");
    expect(c.architecture).toBe("amd64");
  });

  it("keeps field order and continuation lines", async () => {
    const c = await readControl(await debWith(tar([["./control", text(CONTROL)]])));
    expect(c.fields.map(([k]) => k)).toEqual(["Package", "Version", "Architecture", "Description"]);
    expect(c.fields[3][1]).toBe("short\n long line\n .\n more");
  });

  it("accepts a control entry named without ./", async () => {
    const c = await readControl(await debWith(tar([["control", text(CONTROL)]])));
    expect(c.package).toBe("demo");
  });

  it("accepts an uncompressed control.tar", async () => {
    const d = ar([
      ["debian-binary", text("2.0\n")],
      ["control.tar", tar([["./control", text(CONTROL)]])],
    ]);
    expect((await readControl(d)).package).toBe("demo");
  });

  it("refuses xz", async () => {
    const d = ar([
      ["debian-binary", text("2.0\n")],
      ["control.tar.xz", text("not xz")],
      ["data.tar.xz", text("x")],
    ]);
    await expect(readControl(d)).rejects.toThrow(DebFormatError);
    await expect(readControl(d)).rejects.toThrow(/xz/);
  });

  it("refuses an architecture other than amd64 and arm64", async () => {
    for (const arch of ["all", "i386"]) {
      const body = CONTROL.replace("amd64", arch);
      await expect(readControl(await debWith(tar([["./control", text(body)]])))).rejects.toThrow(DebFormatError);
    }
  });

  it("refuses a missing control file or missing required fields", async () => {
    await expect(readControl(await debWith(tar([["./other", text(CONTROL)]])))).rejects.toThrow(DebFormatError);
    await expect(readControl(await debWith(tar([["./control", text("Package: x\n")]])))).rejects.toThrow(DebFormatError);
  });

  const bad = async (body: string) =>
    expect(readControl(await debWith(tar([["./control", text(body)]])))).rejects.toThrow(DebFormatError);

  it("refuses malformed Package and Version values", async () => {
    await bad(CONTROL.replace("Package: demo", "Package: a/b"));
    await bad(CONTROL.replace("Package: demo", "Package: ../x"));
    await bad(CONTROL.replace("Package: demo", "Package: Demo"));
    await bad(CONTROL.replace("Package: demo", "Package: a"));
    await bad(CONTROL.replace("Version: 1.0~ubuntu24.04", "Version: 1.0\n continued"));
    await bad(CONTROL.replace("Version: 1.0~ubuntu24.04", "Version: 1 0"));
    await bad(CONTROL.replace("Version: 1.0~ubuntu24.04", "Version: v1.0"));
  });

  it("refuses duplicate required fields", async () => {
    await bad(CONTROL + "Package: other\n");
    await bad(CONTROL + "Version: 2.0\n");
    await bad(CONTROL + "Architecture: arm64\n");
  });

  it("matches field names case-sensitively", async () => {
    await bad(CONTROL.replace("Package:", "package:"));
  });

  it("refuses a BOM", async () => {
    await bad("\uFEFF" + CONTROL);
  });

  it("accepts only regular files as the control entry", async () => {
    const d = await debWith(tar([["./control", text(CONTROL)]], undefined, "2"));
    await expect(readControl(d)).rejects.toThrow(DebFormatError);
  });

  it("refuses two entries named control", async () => {
    const d = await debWith(tar([["./control", text(CONTROL)], ["control", text(CONTROL)]]));
    await expect(readControl(d)).rejects.toThrow(/ambiguous/);
  });

  it("refuses a tar header claiming more bytes than exist", async () => {
    const d = await debWith(tar([["./control", text(CONTROL)]], 100000));
    await expect(readControl(d)).rejects.toThrow(DebFormatError);
  });

  it("refuses a decompressed control member over 1 MiB", async () => {
    const big = tar([["./control", text(CONTROL + "X-Pad: " + "a".repeat(1024 * 1024) + "\n")]]);
    await expect(readControl(await debWith(big))).rejects.toThrow(/1 MiB|large/);
  });

  it("refuses a truncated archive", async () => {
    const full = deb("pam-entra-sudo_0.1.1.ubuntu24.04_arm64.deb");
    await expect(readControl(full.subarray(0, 100))).rejects.toThrow(DebFormatError);
    await expect(readControl(full.subarray(0, 200))).rejects.toThrow(DebFormatError);
  });

  it("refuses an ar member size beyond the buffer", async () => {
    const d = ar([["debian-binary", text("2.0\n")], ["control.tar.gz", text("abcd")]]);
    await expect(readControl(d.subarray(0, d.length - 3))).rejects.toThrow(DebFormatError);
  });

  it("refuses a file that is not an ar archive", async () => {
    await expect(readControl(text("this is not a deb file at all, just text".repeat(5)))).rejects.toThrow(DebFormatError);
  });
});

describe("suitesFor", () => {
  const control = (version: string): Control => ({ fields: [], package: "p", version, architecture: "amd64" });

  it("maps per-release versions to their suite", () => {
    expect(suitesFor(control("0.1.1~ubuntu22.04"), "per-release")).toEqual(["jammy"]);
    expect(suitesFor(control("0.1.1~ubuntu24.04"), "per-release")).toEqual(["noble"]);
    expect(suitesFor(control("0.1.1~ubuntu26.04"), "per-release")).toEqual(["resolute"]);
  });

  it("maps the 26.04 fixture to resolute", async () => {
    const c = await readControl(deb("pam-entra-sudo_0.1.1.ubuntu26.04_amd64.deb"));
    expect(suitesFor(c, "per-release")).toEqual(["resolute"]);
  });

  it("throws for per-release without a suffix or with an unknown release", () => {
    expect(() => suitesFor(control("0.1.1"), "per-release")).toThrow();
    expect(() => suitesFor(control("0.1.1~ubuntu20.04"), "per-release")).toThrow();
  });

  it("throws DebFormatError for bad per-release versions", () => {
    expect(() => suitesFor(control("0.1.1"), "per-release")).toThrow(DebFormatError);
    expect(() => suitesFor(control("0.1.1~ubuntu20.04"), "per-release")).toThrow(DebFormatError);
  });

  it("refuses several ubuntu suffixes", () => {
    expect(() => suitesFor(control("1.0~ubuntu24.04~ubuntu26.04"), "per-release")).toThrow(DebFormatError);
  });

  it("puts any-release packages in all suites", () => {
    expect(suitesFor(control("0.1.1"), "any-release")).toEqual(["jammy", "noble", "resolute"]);
  });
});
