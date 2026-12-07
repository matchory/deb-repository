import { Decompress } from "fzstd";
import { concat } from "./bytes";

// The Ubuntu releases the repository serves, by version: a per-release package names one in its Version.
const SUITE_FOR_RELEASE = { "24.04": "noble", "26.04": "resolute" } as const;
export type Suite = (typeof SUITE_FOR_RELEASE)[keyof typeof SUITE_FOR_RELEASE];
export const SUITES: readonly Suite[] = Object.values(SUITE_FOR_RELEASE);
export const RELEASE_FOR_SUITE = Object.fromEntries(
  Object.entries(SUITE_FOR_RELEASE).map(([release, suite]) => [suite, release]),
) as Record<Suite, string>;

export const ARCHS = ["amd64", "arm64"] as const;
export type Arch = (typeof ARCHS)[number];
export const isArch = (v: unknown): v is Arch => (ARCHS as readonly unknown[]).includes(v);

// Debian policy: lower case, at least two characters. Neither can contain "/", so both are safe in object keys.
export const PACKAGE_NAME = /^[a-z0-9][a-z0-9+.-]+$/;
// The upstream part may hold ":" only after an epoch, and an epoch is digits only.
// A "-" starts a Debian revision, which dpkg refuses when empty, so the version cannot end in "-".
export const VERSION = /^(?!.*-$)(?:[0-9]+:[0-9][A-Za-z0-9.+~:-]*|[0-9][A-Za-z0-9.+~-]*)$/;

export type Control = {
  fields: [string, string][];
  package: string;
  version: string;
  architecture: Arch;
};

export class DebFormatError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DebFormatError";
  }
}

// Control archives are a few KB; anything larger is not a control archive.
const MAX_CONTROL_BYTES = 1024 * 1024;
const AR_MAGIC = "!<arch>\n";
const AR_HEADER = 60;
const TAR_BLOCK = 512;

const latin1 = new TextDecoder("latin1");

function field(buf: Uint8Array, start: number, end: number): string {
  return latin1.decode(buf.subarray(start, end));
}

function arControlMember(deb: Uint8Array): { name: string; data: Uint8Array } {
  if (deb.length < AR_MAGIC.length || field(deb, 0, AR_MAGIC.length) !== AR_MAGIC) {
    throw new DebFormatError("not an ar archive");
  }
  let off = AR_MAGIC.length;
  while (off < deb.length) {
    if (off + AR_HEADER > deb.length) throw new DebFormatError("truncated ar header");
    if (field(deb, off + 58, off + 60) !== "`\n") throw new DebFormatError("bad ar header");
    const name = field(deb, off, off + 16).trim().replace(/\/$/, "");
    const sizeText = field(deb, off + 48, off + 58).trim();
    if (!/^\d+$/.test(sizeText)) throw new DebFormatError("bad ar member size");
    const size = Number(sizeText);
    const start = off + AR_HEADER;
    if (size > deb.length - start) throw new DebFormatError(`ar member ${name} exceeds the archive`);
    if (name.startsWith("control.tar")) return { name, data: deb.subarray(start, start + size) };
    off = start + size + (size % 2);
  }
  throw new DebFormatError("no control.tar member");
}

async function gunzipBounded(data: Uint8Array): Promise<Uint8Array> {
  const reader = new Blob([data]).stream().pipeThrough(new DecompressionStream("gzip")).getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.length;
      if (total > MAX_CONTROL_BYTES) throw new DebFormatError("control archive larger than 1 MiB");
      chunks.push(value);
    }
  } catch (e) {
    await reader.cancel().catch(() => {});
    if (e instanceof DebFormatError) throw e;
    throw new DebFormatError("corrupt gzip control archive");
  }
  return concat(chunks);
}

function unzstdBounded(data: Uint8Array): Uint8Array {
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    const stream = new Decompress((chunk) => {
      total += chunk.length;
      if (total > MAX_CONTROL_BYTES) throw new DebFormatError("control archive larger than 1 MiB");
      chunks.push(chunk);
    });
    stream.push(data, true);
  } catch (e) {
    if (e instanceof DebFormatError) throw e;
    throw new DebFormatError("corrupt zstd control archive");
  }
  return concat(chunks);
}

async function controlTar(name: string, data: Uint8Array): Promise<Uint8Array> {
  switch (name) {
    case "control.tar.zst":
      return unzstdBounded(data);
    case "control.tar.gz":
      return gunzipBounded(data);
    case "control.tar":
      if (data.length > MAX_CONTROL_BYTES) throw new DebFormatError("control archive larger than 1 MiB");
      return data;
    case "control.tar.xz":
      throw new DebFormatError("xz-compressed control archives are unsupported");
    default:
      throw new DebFormatError(`unsupported control member ${name}`);
  }
}

// Typeflags that rename or resize the next entry (GNU long name/link, pax headers). GNU tar, which dpkg-deb
// extracts with, honours them; refusing them keeps the name read here the name dpkg sees.
const TAR_META = new Set(["L", "K", "x", "g"].map((c) => c.charCodeAt(0)));
const TAR_REGULAR = new Set([0, 0x30, 0x37]);

// The file dpkg reads from the control archive, found by the name GNU tar would extract it to.
function tarControl(tar: Uint8Array): Uint8Array {
  let found: Uint8Array | undefined;
  let off = 0;
  while (off + TAR_BLOCK <= tar.length) {
    const header = tar.subarray(off, off + TAR_BLOCK);
    if (header.every((b) => b === 0)) break;
    const typeflag = header[156];
    if (TAR_META.has(typeflag)) throw new DebFormatError("long-name or pax entries in control archive");
    // The ustar prefix would be prepended to the name.
    if (header.subarray(345, 500).some((b) => b !== 0)) throw new DebFormatError("tar name prefix in control archive");
    const name = field(header, 0, 100).split("\0")[0];
    const sizeText = field(header, 124, 136).replace(/[\0 ]+$/, "").trim();
    if (!/^[0-7]+$/.test(sizeText)) throw new DebFormatError("bad tar entry size");
    const size = parseInt(sizeText, 8);
    const start = off + TAR_BLOCK;
    if (size > tar.length - start) throw new DebFormatError(`tar entry ${name} exceeds the archive`);
    // "control", "./control" and "././/control" all extract to the same file.
    if (name.split("/").filter((s) => s !== "" && s !== ".").join("/") === "control") {
      if (!TAR_REGULAR.has(typeflag)) throw new DebFormatError("control is not a regular file");
      if (found) throw new DebFormatError("ambiguous control file in control archive");
      found = tar.subarray(start, start + size);
    }
    off = start + Math.ceil(size / TAR_BLOCK) * TAR_BLOCK;
  }
  if (!found) throw new DebFormatError("no control file in control archive");
  return found;
}

function parseFields(text: string): [string, string][] {
  const fields: [string, string][] = [];
  // One paragraph: dpkg ends it at the first empty line, so only trailing ones are allowed.
  const lines = text.replace(/\n+$/, "").split("\n");
  for (const line of lines) {
    if (line === "") throw new DebFormatError("several paragraphs in control file");
    // apt may read a whitespace-only line as the end of the paragraph, splitting this one into two.
    if (/^[ \t]+$/.test(line)) throw new DebFormatError("whitespace-only line in control file");
    if (line.startsWith(" ") || line.startsWith("\t")) {
      if (fields.length === 0) throw new DebFormatError("continuation line before first field");
      fields[fields.length - 1][1] += `\n${line}`;
      continue;
    }
    const colon = line.indexOf(":");
    if (colon <= 0) throw new DebFormatError(`malformed control line: ${line.slice(0, 40)}`);
    const name = line.slice(0, colon);
    // apt reads field names case-insensitively, so "package" would duplicate "Package" in the index.
    if (fields.some(([k]) => k.toLowerCase() === name.toLowerCase())) {
      throw new DebFormatError(`duplicate ${name.slice(0, 40)} field`);
    }
    fields.push([name, line.slice(colon + 1).trim()]);
  }
  return fields;
}

export async function readControl(deb: Uint8Array): Promise<Control> {
  const member = arControlMember(deb);
  const tar = await controlTar(member.name, member.data);
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(tarControl(tar));
  } catch (e) {
    if (e instanceof DebFormatError) throw e;
    throw new DebFormatError("control file is not valid UTF-8");
  }
  const fields = parseFields(text);
  // Field names match case-sensitively: a differently-cased name counts as missing (fails closed).
  const get = (key: string) => fields.find(([k]) => k === key)?.[1];
  const pkg = get("Package");
  const version = get("Version");
  const architecture = get("Architecture");
  if (!pkg || !version || !architecture) throw new DebFormatError("control lacks Package, Version or Architecture");
  if (!PACKAGE_NAME.test(pkg)) throw new DebFormatError(`invalid package name ${pkg.slice(0, 40)}`);
  if (!VERSION.test(version)) throw new DebFormatError(`invalid version ${version.slice(0, 40)}`);
  if (!isArch(architecture)) throw new DebFormatError(`unsupported architecture ${architecture.slice(0, 40)}`);
  return { fields, package: pkg, version, architecture };
}

// A version ending in ~ubuntuNN.NN was built for that release and goes to its suite only; any other goes to every suite.
export function suitesFor(control: Control): Suite[] {
  const suffixes = control.version.match(/~ubuntu\d+\.\d+/g) ?? [];
  if (suffixes.length > 1) throw new DebFormatError(`version ${control.version} has several ~ubuntuNN.NN suffixes`);
  if (suffixes.length === 0) return [...SUITES];
  const release = /~ubuntu(\d+\.\d+)$/.exec(control.version)?.[1];
  if (!release) throw new DebFormatError(`version ${control.version} has ~ubuntuNN.NN before its end`);
  const suite = Object.hasOwn(SUITE_FOR_RELEASE, release)
    ? SUITE_FOR_RELEASE[release as keyof typeof SUITE_FOR_RELEASE]
    : undefined;
  if (!suite) throw new DebFormatError(`no suite for Ubuntu ${release}`);
  return [suite];
}
