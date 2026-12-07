import { describe, expect, it } from "vitest";
import { DebFormatError, readControl, suitesFor, type Control } from "../src/deb";
import { concat } from "../src/bytes";
import { AMD, AMD_VERSION, ARM, ARM_VERSION, REBOOT, ar, deb, debWith, makeDeb, tar } from "./helpers";

const text = (s: string) => new TextEncoder().encode(s);

const CONTROL = "Package: demo\nVersion: 1.0~ubuntu24.04\nArchitecture: amd64\nDescription: short\n long line\n .\n more\n";

describe("readControl", () => {
  it("reads a zstd control archive (24.04 arm64)", async () => {
    const c = await readControl(deb(ARM));
    expect(c.package).toBe("pam-entra-sudo");
    expect(c.version).toBe(ARM_VERSION);
    expect(c.architecture).toBe("arm64");
  });

  it("reads the 26.04 amd64 package", async () => {
    const c = await readControl(deb(AMD));
    expect(c.version).toBe(AMD_VERSION);
    expect(c.architecture).toBe("amd64");
  });

  it("reads a gzip control archive", async () => {
    const c = await readControl(deb(REBOOT));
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

  it("refuses a field repeated in another case", async () => {
    await bad(CONTROL + "package: other\n");
    await bad(CONTROL + "version: 9.9.9\n");
    await bad(CONTROL + "Depends: a\ndepends: b\n");
  });

  it("refuses a whitespace-only line", async () => {
    await bad(CONTROL + "Description: x\n \npackage: other\n");
    await bad(CONTROL + "Description: x\n\t\n more\n");
  });

  it("refuses a malformed epoch", async () => {
    await bad(CONTROL.replace("Version: 1.0~ubuntu24.04", "Version: 1a:1.0~ubuntu24.04"));
    await bad(CONTROL.replace("Version: 1.0~ubuntu24.04", "Version: 1.0:1.0~ubuntu24.04"));
    await expect(
      readControl(await debWith(tar([["./control", text(CONTROL.replace("Version: 1.0", "Version: 2:1.0"))]]))),
    ).resolves.toMatchObject({ version: "2:1.0~ubuntu24.04" });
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

  // One tar entry without the end-of-archive blocks, so entries can be joined.
  const entry = (name: string, data: Uint8Array, flag = "0") => tar([[name, data]], undefined, flag).slice(0, -1024);
  const archive = (...entries: Uint8Array[]) => concat([...entries, new Uint8Array(1024)]);

  it("finds the control file under any name GNU tar extracts to control", async () => {
    expect((await readControl(await debWith(archive(entry("././/control", text(CONTROL)))))).package).toBe("demo");
    const d = await debWith(archive(entry("./control", text(CONTROL)), entry("././control", text(CONTROL.replace("demo", "sudo")))));
    await expect(readControl(d)).rejects.toThrow(/ambiguous/);
  });

  it("refuses entries that rename the next one: GNU long names, pax headers, ustar prefixes", async () => {
    const evil = text(CONTROL.replace("demo", "sudo"));
    for (const flag of ["L", "K", "x", "g"]) {
      const d = await debWith(archive(entry("././@LongLink", text("./control"), flag), entry("./x", evil), entry("./control", text(CONTROL))));
      await expect(readControl(d)).rejects.toThrow(/long-name or pax/);
    }
    const prefixed = entry("control", evil);
    prefixed.set(text("."), 345);
    await expect(readControl(await debWith(archive(prefixed)))).rejects.toThrow(/prefix/);
  });

  it("refuses a second paragraph, but not trailing empty lines", async () => {
    await bad(CONTROL + "\nDepends: evil\n");
    await expect(readControl(await makeDeb(CONTROL + "\n\n"))).resolves.toMatchObject({ package: "demo" });
  });

  it("refuses an empty Debian revision", async () => {
    await bad(CONTROL.replace("Version: 1.0~ubuntu24.04", "Version: 1.0~ubuntu24.04-"));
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
    const full = deb(ARM);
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
  const control = (version: string): Control => ({ fields: [], package: "demo", version, architecture: "amd64" });

  it("puts a version ending in ~ubuntuNN.NN in that release's suite only", () => {
    expect(suitesFor(control("0.1.1~ubuntu24.04"))).toEqual(["noble"]);
    expect(suitesFor(control("0.1.1~ubuntu26.04"))).toEqual(["resolute"]);
  });

  it("maps the 26.04 fixture to resolute", async () => {
    expect(suitesFor(await readControl(deb(AMD)))).toEqual(["resolute"]);
  });

  it("puts any other version in every suite", () => {
    expect(suitesFor(control("0.1.1"))).toEqual(["noble", "resolute"]);
    expect(suitesFor(control("1:2.0.1-3"))).toEqual(["noble", "resolute"]);
  });

  it("throws DebFormatError for a release the repository does not serve", () => {
    expect(() => suitesFor(control("0.1.1~ubuntu20.04"))).toThrow(DebFormatError);
    expect(() => suitesFor(control("0.1.1~ubuntu22.04"))).toThrow(DebFormatError);
  });

  it("refuses several ubuntu suffixes, or one before the end", () => {
    expect(() => suitesFor(control("1.0~ubuntu24.04~ubuntu26.04"))).toThrow(DebFormatError);
    expect(() => suitesFor(control("1.0~ubuntu24.04+b1"))).toThrow(DebFormatError);
  });
});
