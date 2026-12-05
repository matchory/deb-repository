import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestProject } from "vitest/node";

declare module "vitest" {
  export interface ProvidedContext {
    testKeyPublic: string;
    testKeySecretSubkey: string;
  }
}

// Throwaway OpenPGP key for the tests, made with gpg at test time so no private key is committed:
// ed25519 cert-only primary, ed25519 signing subkey, no passphrase, secret half = subkey only.
export default function setup(project: TestProject) {
  const home = mkdtempSync(join(tmpdir(), "gnupg-"));
  const gpg = (...args: string[]) =>
    execFileSync("gpg", ["--batch", "--homedir", home, "--passphrase", "", ...args], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
  try {
    gpg("--quick-gen-key", "Test Only <test@example.invalid>", "ed25519", "cert", "never");
    const fpr = gpg("--list-keys", "--with-colons").match(/^fpr:::::::::(\w+):/m)![1];
    gpg("--quick-add-key", fpr, "ed25519", "sign", "never");
    const lines = gpg("--list-keys", "--with-colons").split("\n");
    // The signing subkey: the `sub` record with capability `s`, and the `fpr` record right after it.
    const subIndex = lines.findIndex((l) => l.startsWith("sub:") && l.split(":")[11].includes("s"));
    if (subIndex < 0) throw new Error("gpg created no signing subkey");
    const sub = lines[subIndex + 1].split(":")[9];
    project.provide("testKeyPublic", gpg("--armor", "--export", fpr));
    project.provide("testKeySecretSubkey", gpg("--armor", "--export-secret-subkeys", `${sub}!`));
  } finally {
    try {
      execFileSync("gpgconf", ["--homedir", home, "--kill", "all"], { stdio: "ignore" });
    } catch {
      // Best effort: a missing gpgconf must not mask the original error or skip the cleanup.
    }
    rmSync(home, { recursive: true, force: true });
  }
}
