import * as openpgp from "openpgp";
import { ARCHS, RELEASE_FOR_SUITE, SUITES } from "./deb";
import type { PackageRecord } from "./store";
import { compareVersions } from "./version";
import template from "./index.html";

// The index page at https://deb.matchory.net/: how to add the repository, which key signs it, and what it holds.
// Rebuilt from the records with every index, so it never lists a version apt cannot find.

export type KeyInfo = { primary: string; subkeys: { fingerprint: string; expires: Date | null }[] };

// The Worker's key is the signing subkey with a stub primary; both fingerprints are public.
export async function keyInfo(armoredSubkey: string): Promise<KeyInfo> {
  const key = await openpgp.readPrivateKey({ armoredKey: armoredSubkey });
  const subkeys = await Promise.all(
    key.getSubkeys().map(async (s) => {
      const expires = await s.getExpirationTime();
      return { fingerprint: s.getFingerprint().toUpperCase(), expires: expires instanceof Date ? expires : null };
    }),
  );
  return { primary: key.getFingerprint().toUpperCase(), subkeys };
}

const escape = (s: string) =>
  s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

const grouped = (fpr: string) => fpr.replace(/(.{4})(?!$)/g, "$1 ");

const field = (r: PackageRecord, name: string) => r.control.find(([k]) => k.toLowerCase() === name)?.[1];

type Row = { name: string; synopsis: string; homepage?: string; cells: ({ version: string; archs: string[] } | null)[] };

function rows(records: PackageRecord[]): Row[] {
  const live = records.filter((r) => !r.yanked);
  const names = [...new Set(live.map((r) => r.package))].sort();
  return names.map((name) => {
    const mine = live.filter((r) => r.package === name);
    const cells = SUITES.map((suite) => {
      const inSuite = mine.filter((r) => r.suites.includes(suite));
      if (inSuite.length === 0) return null;
      const newest = inSuite.reduce((a, b) => (compareVersions(a.version, b.version) >= 0 ? a : b));
      const archs = ARCHS.filter((a) => inSuite.some((r) => r.architecture === a && compareVersions(r.version, newest.version) === 0));
      return { version: newest.version, archs };
    });
    const latest = mine.reduce((a, b) => (compareVersions(a.version, b.version) >= 0 ? a : b));
    const homepage = field(latest, "homepage");
    return {
      name,
      synopsis: (field(latest, "description") ?? "").split("\n")[0].trim(),
      homepage: homepage && /^https:\/\/[^\s"<>]+$/.test(homepage) ? homepage : undefined,
      cells,
    };
  });
}

// Fills `template`: {{name}} with escaped `text[name]`, {{{name}}} with `html[name]` as given. A placeholder without a
// value, or a value without a placeholder, is an error, so the template and the code cannot drift apart unnoticed.
export function render(template: string, text: Record<string, string>, html: Record<string, string>): string {
  const used = new Set<string>();
  const out = template.replace(/\{\{\{(\w+)\}\}\}|\{\{(\w+)\}\}/g, (_, raw: string | undefined, plain: string | undefined) => {
    const name = (raw ?? plain)!;
    const values = raw ? html : text;
    if (!Object.hasOwn(values, name)) throw new Error(`index.html: nothing fills ${raw ? `{{{${name}}}}` : `{{${name}}}`}`);
    used.add(`${raw ? "html" : "text"}:${name}`);
    return raw ? values[name] : escape(values[name]);
  });
  for (const [kind, values] of [["text", text], ["html", html]] as const) {
    for (const name of Object.keys(values)) {
      if (!used.has(`${kind}:${name}`)) throw new Error(`index.html: ${name} is filled but never used`);
    }
  }
  return out;
}

export function buildIndexPage(records: PackageRecord[], key: KeyInfo, now: Date): string {
  const suites = SUITES.map((s) => `Ubuntu ${RELEASE_FOR_SUITE[s]} (${s})`);
  const table = rows(records);

  const packages =
    table.length === 0
      ? `<p class="none">No packages are published yet.</p>`
      : `<table class="manifest">
  <thead><tr><th>Package</th>${SUITES.map((s) => `<th>${s}<small>Ubuntu ${RELEASE_FOR_SUITE[s]}</small></th>`).join("")}</tr></thead>
  <tbody>
${table
  .map(
    (r) => `  <tr id="${escape(r.name)}">
    <td><span class="pkg">${r.homepage ? `<a href="${escape(r.homepage)}">${escape(r.name)}</a>` : escape(r.name)}</span><span class="what">${escape(r.synopsis)}</span></td>
${r.cells
  .map((c, i) =>
    c
      ? `    <td data-suite="${SUITES[i]}"><span class="version">${escape(c.version)}</span>
      <span class="arch">${c.archs.join(", ")}</span></td>`
      : `    <td class="none">not built</td>`,
  )
  .join("\n")}
  </tr>`,
  )
  .join("\n")}
  </tbody>
</table>`;

  const subkeys = key.subkeys
    .map(
      (s) =>
        `  <dt>Signing subkey${s.expires ? `, expires ${s.expires.toISOString().slice(0, 10)}` : ""}</dt>\n  <dd>${grouped(s.fingerprint)}</dd>`,
    )
    .join("\n");

  return render(
    template,
    {
      served: `${suites.slice(0, -1).join(", ")} and ${suites[suites.length - 1]}`,
      primary: grouped(key.primary),
      updated: now.toISOString().slice(0, 16).replace("T", " "),
    },
    { packages, subkeys },
  );
}
