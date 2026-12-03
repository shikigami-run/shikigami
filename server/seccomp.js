// A classic seccomp BPF program for x86_64, generated in plain JS (the box has libseccomp's runtime but no compiler
// and no headers). bwrap loads it with `--seccomp FD` right before it execs the session's command, after it has
// set up its own namespaces, so bwrap itself is unaffected and everything inside the sandbox is filtered.
//
// What it does:
//   - any syscall made with another ABI (i386 via int 0x80, which has its own numbers) kills the process;
//   - x32 syscalls (nr with bit 30 set) get EPERM;
//   - the list below gets EPERM: namespaces, mounts, kernel keyrings, bpf, perf, ptrace and cross-process memory,
//     io_uring, module and kexec loading, clock and host name changes, raw I/O ports...;
//   - clone with any CLONE_NEW* flag gets EPERM (plain fork/threads are allowed); clone3 gets ENOSYS, because its flags
//     sit in a struct that BPF cannot read, and libc falls back to clone on ENOSYS;
//   - personality is allowed only for 0 (PER_LINUX) and 0xffffffff (query);
//   - ioctl TIOCSTI (pushing keystrokes into a terminal) gets EPERM;
//   - everything else is allowed.
// vm86/vm86old exist only in the i386 ABI, which the arch check already kills.

export const AUDIT_ARCH_X86_64 = 0xc000003e;
export const X32_SYSCALL_BIT = 0x40000000;
export const RET = { KILL_PROCESS: 0x80000000, ERRNO: 0x00050000, ALLOW: 0x7fff0000 };
export const EPERM = 1, ENOSYS = 38;
export const CLONE_NS = 0x00020000 /* NEWNS */ | 0x02000000 /* NEWCGROUP */ | 0x04000000 /* NEWUTS */ | 0x08000000 /* NEWIPC */
  | 0x10000000 /* NEWUSER */ | 0x20000000 /* NEWPID */ | 0x40000000 /* NEWNET */;

// x86_64 syscall numbers (arch/x86/entry/syscalls/syscall_64.tbl)
export const NR = {
  ioctl: 16, clone: 56, ptrace: 101, syslog: 103, uselib: 134, personality: 135, pivot_root: 155, _sysctl: 156, adjtimex: 159,
  chroot: 161, acct: 163, settimeofday: 164, mount: 165, umount2: 166, swapon: 167, swapoff: 168, reboot: 169,
  sethostname: 170, setdomainname: 171, iopl: 172, ioperm: 173, create_module: 174, init_module: 175, delete_module: 176,
  get_kernel_syms: 177, query_module: 178, quotactl: 179, nfsservctl: 180, lookup_dcookie: 212, clock_settime: 227,
  kexec_load: 246, add_key: 248, request_key: 249, keyctl: 250, unshare: 272, perf_event_open: 298,
  name_to_handle_at: 303, open_by_handle_at: 304, clock_adjtime: 305, setns: 308, process_vm_readv: 310, process_vm_writev: 311,
  finit_module: 313, kexec_file_load: 320, bpf: 321, userfaultfd: 323, io_uring_setup: 425, io_uring_enter: 426, io_uring_register: 427,
  open_tree: 428, move_mount: 429, fsopen: 430, fsconfig: 431, fsmount: 432, fspick: 433, clone3: 435, mount_setattr: 442, quotactl_fd: 443,
};

export const DENY = ["unshare", "setns", "mount", "umount2", "pivot_root", "chroot", "keyctl", "add_key", "request_key", "bpf",
  "perf_event_open", "ptrace", "process_vm_readv", "process_vm_writev", "userfaultfd", "io_uring_setup", "io_uring_enter",
  "io_uring_register", "kexec_load", "kexec_file_load", "init_module", "finit_module", "delete_module", "create_module",
  "swapon", "swapoff", "reboot", "acct", "quotactl", "quotactl_fd", "open_by_handle_at", "name_to_handle_at", "lookup_dcookie",
  "syslog", "iopl", "ioperm", "setdomainname", "sethostname", "settimeofday", "clock_settime", "clock_adjtime", "adjtimex",
  "uselib", "_sysctl", "nfsservctl", "get_kernel_syms", "query_module",
  "open_tree", "move_mount", "fsopen", "fsconfig", "fsmount", "fspick", "mount_setattr"];

const TIOCSTI = 0x5412;
// BPF opcodes
const LD_W_ABS = 0x20, JEQ_K = 0x15, JGE_K = 0x35, JSET_K = 0x45, RET_K = 0x06;
// struct seccomp_data offsets
const OFF_NR = 0, OFF_ARCH = 4, argLo = (i) => 16 + 8 * i;

const ins = (code, jt, jf, k) => ({ code, jt, jf, k: k >>> 0 });
const ld = (off) => ins(LD_W_ABS, 0, 0, off);
const ret = (v) => ins(RET_K, 0, 0, v);
const errno = (e) => ret(RET.ERRNO | e);

/** Returns the filter as an array of { code, jt, jf, k }. */
export function program() {
  const p = [
    ld(OFF_ARCH),
    ins(JEQ_K, 1, 0, AUDIT_ARCH_X86_64),
    ret(RET.KILL_PROCESS),
    ld(OFF_NR),
    ins(JGE_K, 0, 1, X32_SYSCALL_BIT),
    errno(EPERM),
  ];
  for (const name of DENY) p.push(ins(JEQ_K, 0, 1, NR[name]), errno(EPERM));
  p.push(ins(JEQ_K, 0, 1, NR.clone3), errno(ENOSYS));
  // clone: flags are arg0; every CLONE_NEW* flag is in its low 32 bits
  p.push(ins(JEQ_K, 0, 4, NR.clone), ld(argLo(0)), ins(JSET_K, 0, 1, CLONE_NS), errno(EPERM), ret(RET.ALLOW));
  // personality(unsigned int): only PER_LINUX and the 0xffffffff query
  p.push(ins(JEQ_K, 0, 5, NR.personality), ld(argLo(0)), ins(JEQ_K, 2, 0, 0), ins(JEQ_K, 1, 0, 0xffffffff), errno(EPERM), ret(RET.ALLOW));
  // ioctl(fd, unsigned int cmd): no TIOCSTI
  p.push(ins(JEQ_K, 0, 3, NR.ioctl), ld(argLo(1)), ins(JEQ_K, 0, 1, TIOCSTI), errno(EPERM));
  p.push(ret(RET.ALLOW));
  return p;
}

/** The program as bytes (struct sock_filter, little endian), the format bwrap --seccomp reads. */
export function encode(p = program()) {
  const b = Buffer.alloc(p.length * 8);
  p.forEach((x, i) => { b.writeUInt16LE(x.code, i * 8); b.writeUInt8(x.jt, i * 8 + 2); b.writeUInt8(x.jf, i * 8 + 3); b.writeUInt32LE(x.k, i * 8 + 4); });
  return b;
}

export function decode(b) {
  if (b.length % 8) throw new Error("not a whole number of instructions");
  const p = [];
  for (let i = 0; i < b.length; i += 8) p.push({ code: b.readUInt16LE(i), jt: b.readUInt8(i + 2), jf: b.readUInt8(i + 3), k: b.readUInt32LE(i + 4) });
  return p;
}

/** Structural checks the kernel also makes: size, known opcodes, jumps forward and in range, every path ends in RET. */
export function validate(p) {
  if (!p.length || p.length > 4096) throw new Error(`bad length ${p.length}`);
  p.forEach((x, i) => {
    if (![LD_W_ABS, JEQ_K, JGE_K, JSET_K, RET_K].includes(x.code)) throw new Error(`unknown opcode ${x.code} at ${i}`);
    if (x.code === LD_W_ABS && (x.k % 4 || x.k > 60)) throw new Error(`bad load offset ${x.k} at ${i}`);
    if ((x.code & 0x07) === 0x05 && (i + 1 + x.jt >= p.length || i + 1 + x.jf >= p.length)) throw new Error(`jump out of range at ${i}`);
  });
  if (p[p.length - 1].code !== RET_K) throw new Error("the last instruction is not a return");
  return true;
}

/** Runs the program on a seccomp_data { nr, arch, args: [lo32...] } and returns the action word (for tests). */
export function run(p, { nr, arch = AUDIT_ARCH_X86_64, args = [] }) {
  let a = 0;
  for (let pc = 0; pc < p.length; pc++) {
    const x = p[pc];
    if (x.code === LD_W_ABS) a = x.k === OFF_NR ? nr >>> 0 : x.k === OFF_ARCH ? arch >>> 0 : (x.k - 16) % 8 === 0 ? (args[(x.k - 16) / 8] ?? 0) >>> 0 : 0;
    else if (x.code === RET_K) return x.k;
    else {
      const hit = x.code === JEQ_K ? a === x.k : x.code === JGE_K ? a >= x.k : ((a & x.k) >>> 0) !== 0;
      pc += hit ? x.jt : x.jf;
    }
  }
  throw new Error("fell off the end");
}
