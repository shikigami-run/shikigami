// Sandboxes. "docker" is the strongest: one locked-down container per session.
// "bwrap" is the light one for a small server: see bwrapRunner below.
// "process" runs commands as plain local processes in a temp dir with NO isolation; it exists for tests only
// and refuses to start unless the server is bound to localhost.
import { spawn, execFile } from "node:child_process";
import { mkdtempSync, rmSync, mkdirSync, readdirSync, openSync, closeSync, readFileSync, writeFileSync, chmodSync, lstatSync } from "node:fs";
import { opendir, lstat, chmod, statfs } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { program, encode } from "./seccomp.js";
import { detect as detectCgroups } from "./cgroup.js";
const run = promisify(execFile);

export const DEFAULT_IMAGES = { python: "python:3.12-slim", node: "node:22-slim", shell: "alpine:3.20" };

export function dockerRunner({ images = DEFAULT_IMAGES, memory = "512m", cpus = "1", pids = 256, network = "none", docker = "docker", runtime = "" } = {}) {
  // runtime: an extra OCI runtime registered with dockerd, e.g. "runsc" (gVisor) for a user-space kernel between sessions and the host.
  const rt = runtime ? ["--runtime", runtime] : [];
  return {
    kind: "docker",
    runtime: runtime || "runc",
    images,
    async create(id, worker) {
      const image = images[worker];
      if (!image) throw Object.assign(new Error(`unknown worker "${worker}" (have: ${Object.keys(images).join(", ")})`), { status: 400 });
      const name = "shiki-" + id.slice(2, 18);
      await run(docker, ["run", "-d", "--rm", ...rt, "--name", name, "--label", "shiki.session=" + id,
        "--network", network, "--memory", memory, "--memory-swap", memory, "--cpus", cpus, "--pids-limit", String(pids),
        "--read-only", "--tmpfs", "/tmp:rw,nosuid,size=256m", "--tmpfs", "/work:rw,exec,nosuid,size=512m,uid=1000,gid=1000",
        "--cap-drop", "ALL", "--security-opt", "no-new-privileges", "--user", "1000:1000", "-w", "/work",
        "--env", "HOME=/work", image, "sleep", "infinity"], { timeout: 120_000 });
      return { ref: name, image };
    },
    exec(box, cmd, { onData, signal }) {
      const child = spawn(docker, ["exec", "-w", "/work", box.ref, "sh", "-c", cmd], { stdio: ["ignore", "pipe", "pipe"], signal });
      return wire(child, onData);
    },
    async destroy(box) { await run(docker, ["rm", "-f", box.ref], { timeout: 60_000 }).catch(() => {}); },
    // Removes containers left behind by a crash.
    async sweep() {
      const { stdout } = await run(docker, ["ps", "-aq", "--filter", "label=shiki.session"]).catch(() => ({ stdout: "" }));
      const ids = stdout.split(/\s+/).filter(Boolean);
      if (ids.length) await run(docker, ["rm", "-f", ...ids]).catch(() => {});
      return ids.length;
    },
  };
}

/** Light sandbox for a small server: bubblewrap 0.4 (NOT setuid; it uses unprivileged user namespaces, which stay
 *  enabled on the host, so the seccomp filter below is what stops code inside from making namespaces of its own).
 *  Per session: no network, read-only /usr, a private /work and /tmp inside the box dir (so both count toward the
 *  session's disk quota), a generated seccomp filter (x86_64, on by default, SHIKI_SECCOMP=0 turns it off, a path uses
 *  that file instead), a per-session cgroup for memory / pids / CPU weight when the unit delegates its cgroup
 *  (Delegate=yes), rlimits (file size, open files, processes, address space for python and shell) as the fallback and
 *  backstop, and oom_score_adj 1000 so the kernel stops a session, not the node, when memory runs out. */
export function bwrapRunner({ root, workers, seccomp = process.env.SHIKI_SECCOMP ?? "", bwrap = "bwrap", nproc = 64, fsize = 64 * 1024 * 1024, nofile = 256,
  extraRo = [], memory = 0, nodeHeapMb = 128, cgroups = process.env.SHIKI_CGROUPS !== "0", cpuWeight = 50, log = (s) => console.log(new Date().toISOString(), s) } = {}) {
  // memory: bytes per session. With cgroups it is the session's memory.max (memory+swap on v1) for every worker; without
  // them it is RLIMIT_AS for python and shell, and a V8 heap cap for node (V8 reserves far more address space than it uses).
  if (!root) throw new Error("bwrapRunner needs a root directory for session boxes");
  root = resolve(root);
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const boxPath = (id) => join(root, String(id).replace(/[^0-9a-zA-Z]/g, "").slice(0, 66));
  const ro = ["/usr", ...extraRo];
  // seccomp: "" / "1" / "auto" = the generated filter on x86_64 Linux, "0" = none, anything else = a BPF file to load
  let filter = "";
  if (seccomp === "0" || seccomp === "off") log("!! seccomp filter turned off (SHIKI_SECCOMP=0)");
  else if (seccomp && !["1", "auto", "on"].includes(seccomp)) filter = seccomp;
  else if (process.platform === "linux" && process.arch === "x64") {
    filter = root + ".seccomp.bpf";          // next to the boxes dir, not in it: sweep() empties that one
    writeFileSync(filter, encode(program()), { mode: 0o644 });
  } else log(`!! no seccomp filter for ${process.platform}/${process.arch}: the generated one is x86_64 only`);
  // per-session cgroups, or the reason they are not used
  let cg = null;
  if (cgroups) {
    const d = detectCgroups({ log });
    if (d.why) log(`!! per-session cgroups off: ${d.why}. Falling back to rlimits only (shared RLIMIT_NPROC, RLIMIT_AS not for node)`);
    else { cg = d; log(`per-session cgroups on (${cg.kind}): memory ${Math.round(memory / 1048576)} MB, pids ${nproc}, cpu weight ${cpuWeight}`); }
  }
  // rlimits can only be lowered by an unprivileged process: clamp to the node's own hard limits (e.g. LimitNPROC on the unit)
  const hard = hardLimits();
  const clamp = (name, v) => (hard[name] != null && v > hard[name] ? hard[name] : v);
  // with a pids cgroup per session, RLIMIT_NPROC (counted per uid across every session and the node) is only a backstop
  const nprocLimit = clamp("nproc", cg ? Math.max(nproc * 8, 512) : nproc);
  return {
    kind: "bwrap",
    root,
    seccomp: filter || null,
    cgroups: cg ? cg.kind : null,
    images: Object.fromEntries(Object.entries(workers).map(([k, w]) => [k, w.label])),
    async create(id, worker) {
      if (!workers[worker]) throw Object.assign(new Error(`unknown worker "${worker}" (have: ${Object.keys(workers).join(", ")})`), { status: 400 });
      const dir = boxPath(id); mkdirSync(dir, { mode: 0o700 });
      mkdirSync(join(dir, "work"), { mode: 0o700 }); mkdirSync(join(dir, "tmp"), { mode: 0o700 });
      let cgh = null;
      if (cg) {
        try { cgh = cg.create("box-" + String(id).replace(/[^0-9a-zA-Z]/g, "").slice(2, 26), { memory, pids: nproc, cpuWeight }); }
        catch (e) { rmBox(dir, root); throw Object.assign(new Error("could not create the session cgroup: " + (e.code || e.message)), { status: 503 }); }
      }
      return { ref: dir, image: workers[worker].label, worker, cg: cgh };
    },
    exec(box, cmd, { onData, signal }) {
      const w = workers[box.worker] || {};
      const path = [...(w.path || []), "/usr/local/bin", "/usr/bin", "/bin"].join(":");
      // RLIMIT_AS breaks node (V8 reserves a large address range up front); node is bounded by the cgroup or its heap cap
      const as = memory && box.worker !== "node" ? [`--as=${clamp("as", memory)}`] : [];
      const args = ["prlimit", `--nproc=${nprocLimit}`, `--fsize=${clamp("fsize", fsize)}`, `--nofile=${clamp("nofile", nofile)}`, "--core=0", ...as, "--",
        "env", "-i", bwrap, "--unshare-all", "--die-with-parent", "--new-session",
        "--setenv", "HOME", "/work", "--setenv", "PATH", path, "--setenv", "LANG", "C.UTF-8", "--setenv", "PYTHONDONTWRITEBYTECODE", "1",
        ...(memory && box.worker === "node" ? ["--setenv", "NODE_OPTIONS", `--max-old-space-size=${nodeHeapMb}`] : []),
        ...ro.flatMap((d) => ["--ro-bind", d, d]),
        "--symlink", "usr/bin", "/bin", "--symlink", "usr/lib", "/lib", "--symlink", "usr/lib64", "/lib64", "--symlink", "usr/sbin", "/sbin",
        "--ro-bind", "/etc/ld.so.cache", "/etc/ld.so.cache", "--ro-bind-try", "/etc/alternatives", "/etc/alternatives",
        "--proc", "/proc", "--dev", "/dev",
        // /tmp is a directory in the box, not a tmpfs (bwrap 0.4 has no tmpfs size): it counts toward the disk quota
        "--bind", join(box.ref, "tmp"), "/tmp", "--bind", join(box.ref, "work"), "/work", "--chdir", "/work",
        ...(filter ? ["--seccomp", "3"] : []), "/bin/sh", "-c", cmd];
      const fd = filter ? openSync(filter, "r") : null;
      // the wrapper raises its own oom_score_adj, moves itself into the session's cgroups, then execs prlimit -> env -i -> bwrap,
      // so every process of the session starts inside the cgroup (nothing runs outside it, even briefly)
      const env = { PATH: process.env.PATH || "/usr/bin:/bin", SHIKI_CGPROCS: box.cg ? cg.procs(box.cg).join(":") : "" };
      const child = spawn("sh", ["-c", WRAP, "sh", ...args], { stdio: ["ignore", "pipe", "pipe", ...(fd === null ? [] : [fd])], signal, detached: true, env });
      if (fd !== null) closeSync(fd);
      return wire(child, onData);
    },
    diskUsage: (box) => usage(box.ref),
    freeBytes: () => freeBytes(root),
    async destroy(box) {
      let err = null;
      if (box.cg) await cg.destroy(box.cg).catch((e) => { err = e; });
      if (box.ref.startsWith(root + "/")) rmBox(box.ref, root);
      if (err) throw err;
    },
    // Removes session boxes and cgroups left behind by a crash. Never throws: a box it cannot remove is logged and skipped.
    async sweep() {
      let n = 0;
      let names = [];
      try { names = readdirSync(root); } catch (e) { log("sweep: " + e.message); }
      for (const d of names) { try { rmBox(join(root, d), root); n++; } catch (e) { log(`sweep ${d}: ${e.message}`); } }
      return n;
    },
  };
}

const WRAP = 'echo 1000 > /proc/self/oom_score_adj 2>/dev/null\n'
  + 'if [ -n "$SHIKI_CGPROCS" ]; then IFS=:; for f in $SHIKI_CGPROCS; do echo $$ > "$f" || { echo "shikigami: could not enter the session cgroup" >&2; exit 125; }; done; unset IFS; fi\n'
  + 'unset SHIKI_CGPROCS\nexec "$@"';

// the node's own hard rlimits (/proc/self/limits), so prlimit never asks for more than it may set
function hardLimits() {
  const out = {};
  let t = "";
  try { t = readFileSync("/proc/self/limits", "utf8"); } catch { return out; }
  const map = { "Max processes": "nproc", "Max file size": "fsize", "Max open files": "nofile", "Max address space": "as" };
  for (const line of t.split("\n")) for (const [label, k] of Object.entries(map)) {
    if (line.startsWith(label)) { const hardV = line.slice(label.length).trim().split(/\s+/)[1]; if (hardV && hardV !== "unlimited") out[k] = Number(hardV); }
  }
  return out;
}


export function processRunner({ workers = ["shell", "node", "python"] } = {}) {
  return {
    kind: "process",
    images: Object.fromEntries(workers.map((w) => [w, "local"])),
    async create(id, worker) {
      if (!workers.includes(worker)) throw Object.assign(new Error(`unknown worker "${worker}"`), { status: 400 });
      return { ref: mkdtempSync(join(tmpdir(), "shiki-box-")), image: "local" };
    },
    exec(box, cmd, { onData, signal }) {
      const child = spawn("sh", ["-c", cmd], { cwd: box.ref, stdio: ["ignore", "pipe", "pipe"], signal, detached: true });
      return wire(child, onData);
    },
    diskUsage: (box) => usage(box.ref),
    freeBytes: () => freeBytes(tmpdir()),
    async destroy(box) { rmBox(box.ref); },
    async sweep() { return 0; },
  };
}

/** Bytes a box uses on disk (allocated blocks, or the size if larger), walking it without following links.
 *  Directories the session made unreadable are opened back up (same uid), so nothing can be hidden from the count.
 *  More than maxEntries files counts as over any limit (an inode flood is a disk attack too). */
export async function usage(dir, { maxEntries = 100_000 } = {}) {
  let bytes = 0, n = 0;
  const seen = new Set(), stack = [dir];
  while (stack.length) {
    const d = stack.pop();
    let h;
    try { h = await opendir(d); }
    catch (e) { if (e.code !== "EACCES" && e.code !== "EPERM") continue; try { await chmod(d, 0o700); h = await opendir(d); } catch { continue; } }
    for await (const e of h) {
      if (++n > maxEntries) { await h.close().catch(() => {}); return Infinity; }
      const p = join(d, e.name);
      let st; try { st = await lstat(p); } catch { continue; }
      if (st.nlink > 1 && !st.isDirectory()) { if (seen.has(st.ino)) continue; seen.add(st.ino); }
      bytes += Math.max((st.blocks || 0) * 512, st.isFile() ? st.size : 0);
      if (st.isDirectory()) {
        if ((st.mode & 0o700) !== 0o700) await chmod(p, 0o700).catch(() => {});
        stack.push(p);
      }
    }
  }
  return bytes;
}

export async function freeBytes(dir) {
  if (typeof statfs !== "function") return Infinity;
  const s = await statfs(dir);
  return Number(s.bavail) * Number(s.bsize);
}

/** rm -rf that also works after the session ran `chmod 500` (or 000) on its own directories: chmod -R u+rwX first. */
export function rmBox(dir, root = null) {
  if (root && !resolve(dir).startsWith(resolve(root) + "/")) throw new Error(`refusing to remove ${dir}: not inside ${root}`);
  const open = (d) => {
    try { chmodSync(d, 0o700); } catch {}
    let names = [];
    try { names = readdirSync(d); } catch { return; }
    for (const name of names) {
      const p = join(d, name);
      try { const st = lstatSync(p); if (st.isDirectory()) open(p); else if (!st.isSymbolicLink() && (st.mode & 0o600) !== 0o600) chmodSync(p, st.mode | 0o600); } catch {}
    }
  };
  open(dir);
  rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
}

function wire(child, onData) {
  let killed = false;
  child.stdout.on("data", (b) => onData("stdout", b));
  child.stderr.on("data", (b) => onData("stderr", b));
  return {
    done: new Promise((resolve) => {
      child.on("error", (e) => resolve({ code: 127, signal: null, error: e.code === "ABORT_ERR" ? "aborted" : e.message }));
      child.on("close", (code, signal) => resolve({ code, signal }));
      // once killed, the session is over when the process exits, even if a grandchild still holds the output pipe (Windows)
      child.on("exit", (code, signal) => { if (killed) { child.stdout.destroy(); child.stderr.destroy(); resolve({ code, signal }); } });
    }),
    kill: () => {
      killed = true;
      // Windows has no process groups: taskkill /T ends the whole tree (sh and what it started), not only sh
      if (process.platform === "win32" && child.pid) { try { spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true }); } catch {} }
      try { child.pid && process.kill(-child.pid, "SIGKILL"); } catch {} try { child.kill("SIGKILL"); } catch {}
    },
    // backpressure: while the caller's connection is full, stop reading, so the command blocks on its own output
    pause: () => { child.stdout.pause(); child.stderr.pause(); },
    resume: () => { child.stdout.resume(); child.stderr.resume(); },
  };
}
