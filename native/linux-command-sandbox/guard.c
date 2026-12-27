// SPDX-License-Identifier: MPL-2.0
// The last trusted program inside Bubblewrap. Validate the namespace view
// before handing over the target environment or executing any user code.
#define _GNU_SOURCE
#include <errno.h>
#include <linux/audit.h>
#include <linux/filter.h>
#include <linux/magic.h>
#include <sys/vfs.h>
#include <linux/seccomp.h>
#include <stddef.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/prctl.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/statvfs.h>
#include <sys/syscall.h>
#include <time.h>
#include <unistd.h>

#if defined(__x86_64__)
#define HOST_ARCH AUDIT_ARCH_X86_64
#elif defined(__aarch64__)
#define HOST_ARCH AUDIT_ARCH_AARCH64
#else
#error "Unsupported Linux sandbox ABI"
#endif

#define REJECT BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ERRNO | EPERM)
#define ALLOW BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ALLOW)
#define BLOCK(n) BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, __NR_##n, 0, 1), REJECT
#define STREAM_ONLY \
    BPF_STMT(BPF_LD | BPF_W | BPF_ABS, offsetof(struct seccomp_data, args[1])), \
    BPF_STMT(BPF_ALU | BPF_AND | BPF_K, 0xf), \
    BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, SOCK_STREAM, 1, 0), REJECT, ALLOW

static int restrict_sockets(int network_enabled) {
    // The network namespace does not isolate filesystem-backed host sockets
    // (for example an SSH agent). Also close indirect socket creation paths.
    struct sock_filter rules[] = {
        BPF_STMT(BPF_LD | BPF_W | BPF_ABS, offsetof(struct seccomp_data, arch)),
        BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, HOST_ARCH, 1, 0),
        BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_KILL_PROCESS),
        BPF_STMT(BPF_LD | BPF_W | BPF_ABS, offsetof(struct seccomp_data, nr)),
#ifdef __X32_SYSCALL_BIT
        BPF_JUMP(BPF_JMP | BPF_JSET | BPF_K, __X32_SYSCALL_BIT, 0, 1), REJECT,
#endif
        BLOCK(io_uring_setup),
        BLOCK(ptrace),
        BLOCK(process_vm_writev),
        BLOCK(setns),
        BLOCK(mount),
        BLOCK(open_by_handle_at),
        BLOCK(pidfd_getfd),
        // Offline tools such as LibreOffice need to bind a private stream
        // socket. They cannot connect to a host socket or send Unix datagrams.
        BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, __NR_connect, 0, 1),
        BPF_STMT(BPF_RET | BPF_K, network_enabled ? SECCOMP_RET_ALLOW : (SECCOMP_RET_ERRNO | EPERM)),
        BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, __NR_socketpair, 0, 5),
        STREAM_ONLY,
        BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, __NR_socket, 1, 0), ALLOW,
        BPF_STMT(BPF_LD | BPF_W | BPF_ABS, offsetof(struct seccomp_data, args[0])),
        BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, AF_INET, 0, 1), ALLOW,
        BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, AF_INET6, 0, 1), ALLOW,
        BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, AF_UNIX, network_enabled ? 0 : 1, 0), REJECT,
        STREAM_ONLY,
    };
    struct sock_fprog program = {
        .len = sizeof(rules) / sizeof(rules[0]),
        .filter = rules,
    };
    return prctl(PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0) == 0
        && prctl(PR_SET_SECCOMP, SECCOMP_MODE_FILTER, &program) == 0;
}

static int current(clockid_t clock, const char *expiry) {
    if (strcmp(expiry, "0") == 0) return 1;
    struct timespec now;
    char *end;
    errno = 0;
    unsigned long long deadline = strtoull(expiry, &end, 10);
    if (errno || !*expiry || *end || clock_gettime(clock, &now) != 0) return 0;
    return (unsigned long long)now.tv_sec * 1000 + now.tv_nsec / 1000000 < deadline;
}

static int verify_path(const char *access, const char *name, const char *id) {
    struct stat st;
    struct statvfs mount;
    char identity[64];
    if (*name != '/' || lstat(name, &st) || (!S_ISDIR(st.st_mode) && !S_ISREG(st.st_mode))) return 0;
    char *resolved = realpath(name, NULL);
    int canonical = resolved && !strcmp(name, resolved);
    free(resolved);
    if (!canonical || statvfs(name, &mount)) return 0;
    // Sparse inference namespaces have a fresh tmpfs root, not the host / inode.
    if (!strcmp(name, "/") && !strcmp(id, "private-tmpfs")) {
        struct statfs info;
        return !strcmp(access, "read") && (mount.f_flag & ST_RDONLY)
            && !statfs(name, &info) && info.f_type == TMPFS_MAGIC;
    }
    snprintf(identity, sizeof(identity), "%016llx:%032llx",
             (unsigned long long)st.st_dev, (unsigned long long)st.st_ino);
    if (strcmp(id, identity) != 0) return 0;
    if (!strcmp(access, "cwd")) {
        struct stat cwd;
        return !stat(".", &cwd) && cwd.st_dev == st.st_dev && cwd.st_ino == st.st_ino;
    }
    return !strcmp(access, (mount.f_flag & ST_RDONLY) ? "read" : "write");
}

int main(int argc, char **argv, char **envp) {
    if (argc < 12 || strcmp(argv[4], "read") || strcmp(argv[5], "/")) return 125;
    int network_enabled = !strcmp(argv[3], "enabled");
    if (!network_enabled && strcmp(argv[3], "restricted")) return 125;
    int i = 4;
    for (; i < argc && strcmp(argv[i], "--"); i += 3) {
        if (i + 2 >= argc || !verify_path(argv[i], argv[i + 1], argv[i + 2])) return 125;
    }
    if (i + 1 >= argc || argv[i + 1][0] != '/' || !restrict_sockets(network_enabled)) return 125;
    if (!current(CLOCK_REALTIME, argv[1]) || !current(CLOCK_BOOTTIME, argv[2])) return 125;

    // Loader variables must never affect bwrap or this verifier. They only
    // become the authorized shell environment inside the verified boundary.
    const char prefix[] = "HBS_TARGET_";
    char **out = envp;
    for (char **p = envp; *p; ++p) {
        if (!strncmp(*p, prefix, sizeof(prefix) - 1)) *out++ = *p + sizeof(prefix) - 1;
    }
    *out = NULL;
    // Consumed by the worker before it makes stdout visible to the supervisor.
    if (write(STDOUT_FILENO, "\036", 1) != 1) return 125;
    execve(argv[i + 1], argv + i + 1, envp);
    return errno == ENOENT ? 127 : 126;
}
