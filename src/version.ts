// dpkg's version ordering: [epoch:]upstream[-revision].
function order(c: string | undefined): number {
  if (c === undefined || c === "" || /\d/.test(c)) return 0;
  if (c === "~") return -1;
  if (/[A-Za-z]/.test(c)) return c.charCodeAt(0);
  return c.charCodeAt(0) + 256;
}

function compareFragment(a: string, b: string): number {
  let i = 0;
  let j = 0;
  while (i < a.length || j < b.length) {
    while ((i < a.length && !/\d/.test(a[i])) || (j < b.length && !/\d/.test(b[j]))) {
      const d = order(a[i]) - order(b[j]);
      if (d !== 0) return d < 0 ? -1 : 1;
      i++;
      j++;
    }
    let ni = i;
    while (ni < a.length && /\d/.test(a[ni])) ni++;
    let nj = j;
    while (nj < b.length && /\d/.test(b[nj])) nj++;
    const na = BigInt(a.slice(i, ni) || "0");
    const nb = BigInt(b.slice(j, nj) || "0");
    if (na !== nb) return na < nb ? -1 : 1;
    i = ni;
    j = nj;
  }
  return 0;
}

// The version as Debian file names carry it.
export const withoutEpoch = (v: string): string => v.slice(v.indexOf(":") + 1);

function split(v: string): { epoch: bigint; upstream: string; revision: string } {
  const colon = v.indexOf(":");
  const epoch = colon < 0 ? 0n : BigInt(v.slice(0, colon) || "0");
  const rest = withoutEpoch(v);
  const dash = rest.lastIndexOf("-");
  return dash < 0
    ? { epoch, upstream: rest, revision: "" }
    : { epoch, upstream: rest.slice(0, dash), revision: rest.slice(dash + 1) };
}

export function compareVersions(a: string, b: string): number {
  const x = split(a);
  const y = split(b);
  if (x.epoch !== y.epoch) return x.epoch < y.epoch ? -1 : 1;
  return compareFragment(x.upstream, y.upstream) || compareFragment(x.revision, y.revision);
}

// The upstream version without anything from the first "~": "1:0.1.1-2~ubuntu24.04" -> "0.1.1".
export function upstreamVersion(v: string): string {
  const { upstream } = split(v);
  const tilde = upstream.indexOf("~");
  return tilde < 0 ? upstream : upstream.slice(0, tilde);
}
