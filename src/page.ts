import * as openpgp from "openpgp";
import { ARCHS, RELEASE_FOR_SUITE, SUITES } from "./deb";
import type { PackageRecord } from "./store";
import { compareVersions } from "./version";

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

const STYLE = `
:root {
  color-scheme: light dark;
  --paper: #eef1f4; --ink: #1b2430; --muted: #5a6675; --rule: #c9d1da; --well: #e2e7ec; --accent: #0e6e6e;
  --sans: Ubuntu, "Segoe UI", "Helvetica Neue", Arial, sans-serif;
  --mono: "Ubuntu Mono", ui-monospace, "SF Mono", Menlo, Consolas, monospace;
}
@media (prefers-color-scheme: dark) {
  :root { --paper: #151b22; --ink: #dce3ea; --muted: #93a0ae; --rule: #2c3640; --well: #1d252e; --accent: #5cc2c2; }
}
* { box-sizing: border-box; }
body { margin: 0; background: var(--paper); color: var(--ink); font: 1rem/1.55 var(--sans); }
main { max-width: 46rem; margin: 0 auto; padding: 3.5rem 1.25rem 4rem; }
h1 { font-size: 2.25rem; line-height: 1.15; font-weight: 500; margin: 0 0 .5rem; letter-spacing: -.01em; }
h2 { font-size: 1.3rem; font-weight: 500; margin: 3rem 0 .75rem; }
p { margin: 0 0 1rem; max-width: 38rem; }
.lede { color: var(--muted); font-size: 1.1rem; }
a { color: var(--accent); text-underline-offset: .15em; }
a:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
code, pre { font-family: var(--mono); font-size: .95rem; }
pre { background: var(--well); padding: 1rem 1.1rem; overflow-x: auto; margin: .5rem 0 0; border-left: 3px solid var(--accent); }
ol.steps { padding: 0; margin: 0; list-style: none; counter-reset: step; }
ol.steps > li { counter-increment: step; margin: 0 0 1.5rem; padding-left: 2.25rem; position: relative; }
ol.steps > li::before { content: counter(step); position: absolute; left: 0; top: -.1rem; font-size: 1.35rem; color: var(--accent); }
.manifest { width: 100%; border-collapse: collapse; margin-top: 1rem; }
.manifest th { text-align: left; font-weight: 500; color: var(--muted); padding: 0 .75rem .5rem 0; border-bottom: 2px solid var(--ink); }
.manifest th small { display: block; font-weight: 400; }
.manifest td { padding: .85rem .75rem .85rem 0; border-bottom: 1px solid var(--rule); vertical-align: top; }
.manifest .pkg { font-family: var(--mono); font-size: 1.05rem; }
.manifest .what { display: block; font-family: var(--sans); font-size: .9rem; color: var(--muted); margin-top: .15rem; }
.version { font-family: var(--mono); }
.arch { display: block; font-size: .85rem; color: var(--muted); }
.none { color: var(--muted); font-style: italic; }
dl.keys { margin: .5rem 0 0; }
dl.keys dt { color: var(--muted); font-size: .9rem; margin-top: .75rem; }
dl.keys dd { margin: .1rem 0 0; font-family: var(--mono); word-spacing: .2em; }
footer { margin-top: 3.5rem; padding-top: 1rem; border-top: 1px solid var(--rule); color: var(--muted); font-size: .9rem; }
@media (max-width: 34rem) {
  .manifest thead { display: none; }
  .manifest tr { display: block; border-bottom: 1px solid var(--rule); padding: .75rem 0; }
  .manifest td { display: block; border: 0; padding: .2rem 0; }
  .manifest td[data-suite]::before { content: attr(data-suite) ": "; color: var(--muted); }
}
`;

export function buildIndexPage(records: PackageRecord[], key: KeyInfo, now: Date): string {
  const suites = SUITES.map((s) => `Ubuntu ${RELEASE_FOR_SUITE[s]} (${s})`);
  const served = `${suites.slice(0, -1).join(", ")} and ${suites[suites.length - 1]}`;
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

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Matchory apt repository</title>
<meta name="description" content="Signed Debian packages built by Matchory's own projects, for ${escape(served)}.">
<style>${STYLE}</style>
</head>
<body>
<main>
<h1>Matchory apt repository</h1>
<p class="lede">Debian packages built by our own open source projects, for ${escape(served)}, on amd64 and arm64. Every package carries a build provenance attestation from its project's release workflow, checked before it is signed into the index.</p>

<h2>Add the repository</h2>
<ol class="steps">
  <li>Download the signing key.
<pre><code>sudo curl -fsSLo /etc/apt/keyrings/matchory.asc \\
  https://deb.matchory.net/matchory.asc</code></pre></li>
  <li>Add the source for your Ubuntu release.
<pre><code>sudo tee /etc/apt/sources.list.d/matchory.sources &lt;&lt;EOF
Types: deb
URIs: https://deb.matchory.net
Suites: $(. /etc/os-release &amp;&amp; echo "$VERSION_CODENAME")
Components: main
Signed-By: /etc/apt/keyrings/matchory.asc
EOF</code></pre></li>
  <li>Update and install.
<pre><code>sudo apt update
sudo apt install &lt;package&gt;</code></pre></li>
</ol>

<h2>Packages</h2>
<p>The newest version in each release. Yanked versions are not listed.</p>
${packages}

<h2>Signing key</h2>
<p>The primary key is kept offline; it certifies the subkey that signs the index. Compare its fingerprint with the key you downloaded:</p>
<pre><code>gpg --show-keys /etc/apt/keyrings/matchory.asc</code></pre>
<dl class="keys">
  <dt>Primary key</dt>
  <dd>${grouped(key.primary)}</dd>
${subkeys}
</dl>

<footer>
<p>Published by <a href="https://github.com/matchory/deb-repository">matchory/deb-repository</a>. Updated ${now.toISOString().slice(0, 16).replace("T", " ")} UTC.</p>
</footer>
</main>
</body>
</html>
`;
}
