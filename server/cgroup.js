// Per-session cgroups under the node's own (delegated) cgroup: memory, pids and a CPU weight for each sandbox,
// so one session cannot use the whole service's memory, spawn the whole service's process budget, or starve the others.
// Needs `Delegate=yes` on the systemd unit (it chowns the unit's cgroup to the service user, on v1 and v2).
// Works with cgroup v1 (memory / pids / cpu hierarchies) and v2 (unified). If anything is missing or not writable,
// detect() returns null with a reason and the runner falls back to per-process rlimits.
import { readFileSync, writeFileSync, mkdirSync, existsSync, rmdirSync, readdirSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { join } from "node:path";

const read = (f) => { try { return readFileSync(f, "utf8"); } catch { return null; } };
const write = (f, v) => writeFileSync(f, String(v));
const tryWrite = (f, v) => { try { write(f, v); return true; } catch { return false; } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** v1: mount point of each controller from /proc/self/mountinfo. */
function v1Mounts() {
  const out = {};
  for (const line of (read("/proc/self/mountinfo") || "").split("\n")) {
    const [left, right] = line.split(" - ");
    if (!right) continue;
    const [fstype, , opts = ""] = right.split(" ");
    if (fstype !== "cgroup") continue;
    const mp = left.split(" ")[4];
    for (const o of opts.split(",")) if (["memory", "pids", "cpu"].includes(o)) out[o] = mp;
  }
  return out;
}

function layout() {
  const self = read("/proc/self/cgroup");
  if (!self) return { why: "no /proc/self/cgroup (not Linux)" };
  const lines = self.trim().split("\n").map((l) => { const [, , ctl, path] = l.match(/^(\d+):([^:]*):(.*)$/) || []; return { ctl, path }; });
  const unified = existsSync("/sys/fs/cgroup/cgroup.controllers");
  const v2 = lines.find((l) => l.ctl === "");
  if (unified && v2 && lines.length === 1) return { v: 2, base: join("/sys/fs/cgroup", v2.path) };
  const mounts = v1Mounts(), bases = {};
  for (const c of ["memory", "pids", "cpu"]) {
    const l = lines.find((x) => x.ctl && x.ctl.split(",").includes(c));
    if (l && mounts[c]) bases[c] = join(mounts[c], l.path);
  }
  if (!bases.memory || !bases.pids) return { why: "cgroup v1 memory or pids controller not mounted for this process" };
  return { v: 1, bases };
}

/**
 * Returns { kind, create(name, limits) -> handle, procs(handle) -> [cgroup.procs files], destroy(handle) } or { why }.
 * limits: { memory (bytes), pids, cpuWeight (1..10000, 100 = normal) }
 */
export function detect({ log = () => {} } = {}) {
  const L = layout();
  if (!L.v) return { why: L.why };
  try {
    if (L.v === 2) {
      // v2 forbids processes in a cgroup whose controllers are handed to children: move the node into a leaf first
      const base = L.base, leaf = join(base, "node");
      const avail = (read(join(base, "cgroup.controllers")) || "").split(/\s+/);
      if (!avail.includes("memory") || !avail.includes("pids")) return { why: `v2 controllers missing in ${base} (have: ${avail.join(" ") || "none"}); is Delegate=yes set?` };
      mkdirSync(leaf, { recursive: true });
      for (const pid of (read(join(base, "cgroup.procs")) || "").split("\n").filter(Boolean)) tryWrite(join(leaf, "cgroup.procs"), pid);
      for (const c of ["memory", "pids", "cpu"]) if (avail.includes(c)) tryWrite(join(base, "cgroup.subtree_control"), "+" + c);
      const on = (read(join(base, "cgroup.subtree_control")) || "").split(/\s+/);
      if (!on.includes("memory") || !on.includes("pids")) return { why: `could not enable memory+pids in ${base}/cgroup.subtree_control` };
      const api = {
        kind: "v2",
        create(name, { memory, pids, cpuWeight = 100 }) {
          const d = join(base, name); mkdirSync(d);
          if (memory) { write(join(d, "memory.max"), memory); tryWrite(join(d, "memory.swap.max"), 0); tryWrite(join(d, "memory.oom.group"), 1); }
          if (pids) write(join(d, "pids.max"), pids);
          if (on.includes("cpu")) tryWrite(join(d, "cpu.weight"), cpuWeight);
          return { dirs: [d] };
        },
        procs: (h) => h.dirs.map((d) => join(d, "cgroup.procs")),
        destroy: (h) => destroyDirs(h.dirs),
      };
      return probe(api, log);
    }
    const B = L.bases;
    const memsw = existsSync(join(B.memory, "memory.memsw.limit_in_bytes"));
    const api = {
      kind: "v1",
      create(name, { memory, pids, cpuWeight = 100 }) {
        const dirs = [];
        try {
          const m = join(B.memory, name); mkdirSync(m); dirs.push(m);
          if (memory) { write(join(m, "memory.limit_in_bytes"), memory); if (memsw) tryWrite(join(m, "memory.memsw.limit_in_bytes"), memory); }
          const p = join(B.pids, name); mkdirSync(p); dirs.push(p);
          if (pids) write(join(p, "pids.max"), pids);
          if (B.cpu) { const c = join(B.cpu, name); try { mkdirSync(c); dirs.push(c); tryWrite(join(c, "cpu.shares"), Math.max(2, Math.round(cpuWeight * 1024 / 100))); } catch {} }
        } catch (e) { destroyDirs(dirs).catch(() => {}); throw e; }
        return { dirs };
      },
      procs: (h) => h.dirs.map((d) => join(d, "cgroup.procs")),
      destroy: (h) => destroyDirs(h.dirs),
    };
    return probe(api, log);
  } catch (e) {
    return { why: e.code === "EACCES" || e.code === "EROFS" || e.code === "EPERM" ? `cgroup not writable (${e.code}); set Delegate=yes on the unit` : e.message };
  }
}

// a child shell must be able to move itself in, with limits set; the same thing every session start does
function probe(api, log) {
  const name = `probe-${process.pid}`;
  let h;
  try {
    h = api.create(name, { memory: 64 * 1024 * 1024, pids: 8, cpuWeight: 50 });
    const r = spawnSync("sh", ["-c", 'for f in "$@"; do echo $$ > "$f" || exit 3; done; cat /proc/self/cgroup', "sh", ...api.procs(h)], { encoding: "utf8", timeout: 5000 });
    if (r.status !== 0 || !r.stdout.includes(name)) return { why: `a process could not join a session cgroup (${(r.stderr || "").trim() || "exit " + r.status})` };
    return api;
  } catch (e) {
    return { why: `cannot create a session cgroup: ${e.code || e.message}; set Delegate=yes on the unit` };
  } finally {
    if (h) api.destroy(h).catch((e) => log("cgroup probe cleanup: " + e.message));
  }
}

async function destroyDirs(dirs) {
  for (const d of dirs) {
    for (let i = 0; i < 20; i++) {
      for (const pid of (read(join(d, "cgroup.procs")) || "").split("\n").filter(Boolean)) { try { process.kill(Number(pid), "SIGKILL"); } catch {} }
      try {
        // v1 cpu and memory may have nested dirs only if something inside made them; remove those first
        for (const e of readdirSync(d, { withFileTypes: true })) if (e.isDirectory()) await destroyDirs([join(d, e.name)]);
        rmdirSync(d); break;
      } catch (e) {
        if (e.code === "ENOENT") break;
        if (i === 19) throw e;
        await sleep(50);
      }
    }
  }
}
