// ABOUTME: Tests for scripts/spoolease-bambustudio-deb.sh: picking the newest SpoolEase release tag and packaging a build as a .deb.
// ABOUTME: Uses a local tagged git repo and a fake built package/ tree, so nothing is compiled, downloaded or installed.

import { execFile } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { describe, expect, it } from "vitest";

const run = promisify(execFile);
const SCRIPT = fileURLToPath(new URL("../scripts/spoolease-bambustudio-deb.sh", import.meta.url));
const linuxWithDpkg = process.platform === "linux";

async function script(...args: string[]): Promise<string> {
  const { stdout } = await run("bash", [SCRIPT, ...args]);
  return stdout.trim();
}

async function taggedRepo(tags: string[]): Promise<string> {
  const repo = await mkdtemp(join(tmpdir(), "se-tags-"));
  const git = (...args: string[]) => run("git", ["-C", repo, ...args]);
  await git("init", "-q");
  await git(
    "-c",
    "user.name=t",
    "-c",
    "user.email=t@example.com",
    "commit",
    "-q",
    "--allow-empty",
    "-m",
    "x",
  );
  for (const tag of tags) await git("tag", tag);
  return repo;
}

async function fakeBuild(): Promise<string> {
  const pkg = join(await mkdtemp(join(tmpdir(), "se-pkg-")), "package");
  await mkdir(join(pkg, "bin"), { recursive: true });
  await mkdir(join(pkg, "resources", "images"), { recursive: true });
  await writeFile(join(pkg, "bin", "bambu-studio"), "#!/bin/sh\necho fake\n");
  await writeFile(
    join(pkg, "bambu-studio"),
    '#!/bin/bash\nexec "$(dirname "$0")/bin/bambu-studio" "$@"\n',
  );
  await chmod(join(pkg, "bin", "bambu-studio"), 0o755);
  // Upstream's BuildLinuxImage.sh only runs `chmod ug+x` on its launcher.
  await chmod(join(pkg, "bambu-studio"), 0o754);
  await writeFile(join(pkg, "resources", "images", "BambuStudio.svg"), "<svg/>");
  await writeFile(join(pkg, "resources", "images", "BambuStudio_128px.png"), "png");
  return pkg;
}

async function debFile(deb: string, path: string): Promise<string> {
  const { stdout } = await run("bash", [
    "-c",
    'dpkg-deb --fsys-tarfile "$1" | tar -xO "$2"',
    "_",
    deb,
    path,
  ]);
  return stdout;
}

describe("latest-tag", () => {
  it("picks the highest SpoolEase release by version, not by text", async () => {
    const repo = await taggedRepo([
      "2.8.2.61-SpoolEase.2",
      "2.9.1.70-SpoolEase.2",
      "2.9.1.70-SpoolEase.10",
      "v02.09.01.70",
      "release-20260929",
    ]);
    expect(await script("latest-tag", "--remote", repo)).toBe("2.9.1.70-SpoolEase.10");
  });

  it("fails when the remote has no SpoolEase release tags", async () => {
    const repo = await taggedRepo(["v02.09.01.70"]);
    await expect(script("latest-tag", "--remote", repo)).rejects.toThrow(
      /no SpoolEase release tags/,
    );
  });
});

describe.runIf(linuxWithDpkg)("package", () => {
  it("builds a .deb with the app under /opt, a launcher and a desktop entry that trusts the system CA bundle", async () => {
    const pkg = await fakeBuild();
    const out = await mkdtemp(join(tmpdir(), "se-out-"));
    const deb = await script(
      "package",
      "--package-dir",
      pkg,
      "--tag",
      "2.9.1.70-SpoolEase.2",
      "--out",
      out,
    );

    expect(deb).toBe(join(out, "spoolease-bambu-studio_2.9.1.70+spoolease.2_amd64.deb"));
    const fields = await run("dpkg-deb", ["-f", deb, "Package", "Version", "Architecture"]);
    expect(fields.stdout).toBe(
      "Package: spoolease-bambu-studio\nVersion: 2.9.1.70+spoolease.2\nArchitecture: amd64\n",
    );

    const { stdout: listing } = await run("dpkg-deb", ["-c", deb]);
    expect(listing).toContain("./opt/spoolease-bambu-studio/bin/bambu-studio");
    expect(listing).toMatch(
      /^-rwxr-xr-x root\/root .* \.\/opt\/spoolease-bambu-studio\/bambu-studio$/m,
    );
    const unreadable = listing.split("\n").filter((line) => line !== "" && line[7] !== "r");
    expect(unreadable).toEqual([]);
    expect(listing).toContain("./opt/spoolease-bambu-studio/resources/images/BambuStudio.svg");
    expect(listing).toContain(
      "./usr/bin/spoolease-bambu-studio -> /opt/spoolease-bambu-studio/bambu-studio",
    );
    expect(listing).toContain("./usr/share/icons/hicolor/scalable/apps/spoolease-bambu-studio.svg");
    expect(listing).toContain("./usr/share/icons/hicolor/128x128/apps/spoolease-bambu-studio.png");

    const desktop = await debFile(deb, "./usr/share/applications/spoolease-bambu-studio.desktop");
    expect(desktop).toContain(
      "Exec=env SSL_CERT_FILE=/etc/ssl/certs/ca-certificates.crt /opt/spoolease-bambu-studio/bambu-studio %U\n",
    );
    expect(desktop).toContain("Icon=spoolease-bambu-studio\n");
    // The window's WM_CLASS is bambu-studio.BambuStudio: without this, panels show a generic icon for it.
    expect(desktop).toContain("StartupWMClass=BambuStudio\n");
    expect(desktop).toContain("Name=Bambu Studio (SpoolEase)\n");
    expect(desktop).toContain("x-scheme-handler/bambustudio;");
  });

  it("adds SpoolEase's own resources, which BuildLinuxImage.sh leaves out, where the app looks for them", async () => {
    const pkg = await fakeBuild();
    const seResources = join(await mkdtemp(join(tmpdir(), "se-res-")), "resources");
    await mkdir(join(seResources, "web"), { recursive: true });
    await writeFile(join(seResources, "web", "unavailable.html"), "<p>unavailable</p>");
    const out = await mkdtemp(join(tmpdir(), "se-out-"));
    const deb = await script(
      "package",
      "--package-dir",
      pkg,
      "--spoolease-resources",
      seResources,
      "--tag",
      "2.9.1.70-SpoolEase.2",
      "--out",
      out,
    );

    expect(await debFile(deb, "./opt/spoolease-bambu-studio/resources/web/unavailable.html")).toBe(
      "<p>unavailable</p>",
    );
    const { stdout: listing } = await run("dpkg-deb", ["-c", deb]);
    expect(listing).toContain("./opt/spoolease-bambu-studio/resources/images/BambuStudio.svg");
  });

  it("refuses a package dir that has no built binary", async () => {
    const empty = await mkdtemp(join(tmpdir(), "se-empty-"));
    await expect(
      script("package", "--package-dir", empty, "--tag", "2.9.1.70-SpoolEase.2", "--out", empty),
    ).rejects.toThrow(/no built bambu-studio/);
  });
});

describe("apt-stage", () => {
  it("copies the .deb into its own folder under /tmp that apt's _apt user can read", async () => {
    const privateDir = await mkdtemp(join(tmpdir(), "se-private-"));
    await chmod(privateDir, 0o700);
    const deb = join(privateDir, "x_1_amd64.deb");
    await writeFile(deb, "deb bytes");

    const staged = await script("apt-stage", "--deb", deb);
    try {
      expect(dirname(dirname(staged))).toBe("/tmp");
      expect(staged.endsWith("/x_1_amd64.deb")).toBe(true);
      expect(await readFile(staged, "utf8")).toBe("deb bytes");
      expect((await stat(dirname(staged))).mode & 0o777).toBe(0o755);
      expect((await stat(staged)).mode & 0o777).toBe(0o644);
    } finally {
      await rm(dirname(staged), { recursive: true, force: true });
    }
  });
});
