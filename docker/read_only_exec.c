#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <linux/audit.h>
#include <linux/filter.h>
#include <linux/landlock.h>
#include <linux/seccomp.h>
#include <stddef.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/prctl.h>
#include <sys/stat.h>
#include <sys/syscall.h>
#include <sys/sysmacros.h>
#include <unistd.h>

#if defined(__aarch64__)
#define NATIVE_ARCH AUDIT_ARCH_AARCH64
#elif defined(__x86_64__) && !defined(__ILP32__)
#define NATIVE_ARCH AUDIT_ARCH_X86_64
#else
#error Unsupported architecture
#endif

/* Bookworm's headers may predate Landlock ABI 3. */
#ifndef LANDLOCK_ACCESS_FS_TRUNCATE
#define LANDLOCK_ACCESS_FS_TRUNCATE (1ULL << 14)
#endif

#define DENY(syscall_nr)                                                       \
  BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, (syscall_nr), 0, 1),                     \
      BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ERRNO | EPERM)

static int deny_other_side_effects(void) {
  /* Filesystem metadata calls are outside the Landlock write rights. Also seal
     socket, process-control, and mount operations so a probe cannot delegate
     writes. */
  struct sock_filter rules[] = {
      BPF_STMT(BPF_LD | BPF_W | BPF_ABS, offsetof(struct seccomp_data, arch)),
      BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, NATIVE_ARCH, 1, 0),
      BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_KILL_PROCESS),
      BPF_STMT(BPF_LD | BPF_W | BPF_ABS, offsetof(struct seccomp_data, nr)),
      /* Close newer alternate entry points for filesystem and process
         operations. ENOSYS lets libc fall back to the filtered classic calls.
       */
      BPF_JUMP(BPF_JMP | BPF_JGE | BPF_K, 424, 0, 1),
      BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ERRNO | ENOSYS),
#ifdef __NR_chmod
      DENY(__NR_chmod),
#endif
#ifdef __NR_chown
      DENY(__NR_chown),
      DENY(__NR_lchown),
#endif
#ifdef __NR_utime
      DENY(__NR_utime),
#endif
#ifdef __NR_utimes
      DENY(__NR_utimes),
#endif
#ifdef __NR_futimesat
      DENY(__NR_futimesat),
#endif
      DENY(__NR_fchmod),
      DENY(__NR_fchmodat),
      DENY(__NR_fchown),
      DENY(__NR_fchownat),
      DENY(__NR_utimensat),
      DENY(__NR_setxattr),
      DENY(__NR_lsetxattr),
      DENY(__NR_fsetxattr),
      DENY(__NR_removexattr),
      DENY(__NR_lremovexattr),
      DENY(__NR_fremovexattr),
      DENY(__NR_ioctl),
      DENY(__NR_socket),
      DENY(__NR_socketpair),
      DENY(__NR_connect),
      DENY(__NR_ptrace),
      DENY(__NR_process_vm_readv),
      DENY(__NR_process_vm_writev),
      DENY(__NR_kill),
      DENY(__NR_tkill),
      DENY(__NR_tgkill),
      DENY(__NR_rt_sigqueueinfo),
      DENY(__NR_rt_tgsigqueueinfo),
      DENY(__NR_mount),
      DENY(__NR_umount2),
      DENY(__NR_pivot_root),
      DENY(__NR_unshare),
      DENY(__NR_setns),
      DENY(__NR_open_by_handle_at),
      DENY(__NR_bpf),
      BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ALLOW),
  };
  const struct sock_fprog program = {.len = sizeof(rules) / sizeof(rules[0]),
                                     .filter = rules};
  return prctl(PR_SET_SECCOMP, SECCOMP_MODE_FILTER, &program);
}

static int allow_path(int ruleset, int fd, __u64 rights) {
  const struct landlock_path_beneath_attr rule = {.allowed_access = rights,
                                                  .parent_fd = fd};
  return syscall(SYS_landlock_add_rule, ruleset, LANDLOCK_RULE_PATH_BENEATH,
                 &rule, 0);
}

static int open_workspace(const char *workspace) {
  char *canonical = realpath(workspace, NULL);
  if (!canonical)
    return -1;
  char *cwd = getcwd(NULL, 0);
  size_t length = strlen(workspace);
  int valid = cwd && workspace[0] == '/' && length > 1 &&
              strcmp(workspace, canonical) == 0 &&
              strncmp(workspace, cwd, length) == 0 &&
              (cwd[length] == '\0' || cwd[length] == '/');
  free(canonical);
  free(cwd);
  if (!valid) {
    errno = EINVAL;
    return -1;
  }
  return open(workspace, O_PATH | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC);
}

static int restrict_filesystem(const char *scratch, const char *workspace) {
  const __u64 directory_writes =
      LANDLOCK_ACCESS_FS_WRITE_FILE | LANDLOCK_ACCESS_FS_TRUNCATE |
      LANDLOCK_ACCESS_FS_REMOVE_DIR | LANDLOCK_ACCESS_FS_REMOVE_FILE |
      LANDLOCK_ACCESS_FS_MAKE_DIR | LANDLOCK_ACCESS_FS_MAKE_REG |
      LANDLOCK_ACCESS_FS_MAKE_FIFO | LANDLOCK_ACCESS_FS_MAKE_SYM |
      LANDLOCK_ACCESS_FS_REFER;
  const struct landlock_ruleset_attr attr = {
      .handled_access_fs = directory_writes | LANDLOCK_ACCESS_FS_MAKE_CHAR |
                           LANDLOCK_ACCESS_FS_MAKE_BLOCK |
                           LANDLOCK_ACCESS_FS_MAKE_SOCK};
  long abi = syscall(SYS_landlock_create_ruleset, NULL, 0,
                     LANDLOCK_CREATE_RULESET_VERSION);
  if (abi < 0)
    return -1;
  if (abi < 3) {
    errno = ENOTSUP;
    return -1;
  }
  int ruleset = syscall(SYS_landlock_create_ruleset, &attr, sizeof(attr), 0);
  if (ruleset < 0)
    return -1;
  int scratch_fd = open(scratch, O_PATH | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC);
  if (scratch_fd < 0 || allow_path(ruleset, scratch_fd, directory_writes) < 0)
    return -1;
  close(scratch_fd);

  if (workspace) {
    int workspace_fd = open_workspace(workspace);
    if (workspace_fd < 0 ||
        allow_path(ruleset, workspace_fd, directory_writes) < 0)
      return -1;
    close(workspace_fd);
  }

  int null_fd = open("/dev/null", O_PATH | O_NOFOLLOW | O_CLOEXEC);
  struct stat info;
  if (null_fd < 0 || fstat(null_fd, &info) < 0)
    return -1;
  if (!S_ISCHR(info.st_mode) || major(info.st_rdev) != 1 ||
      minor(info.st_rdev) != 3) {
    errno = ENODEV;
    return -1;
  }
  if (allow_path(ruleset, null_fd,
                 LANDLOCK_ACCESS_FS_WRITE_FILE | LANDLOCK_ACCESS_FS_TRUNCATE) <
      0)
    return -1;
  close(null_fd);
  if (syscall(SYS_landlock_restrict_self, ruleset, 0) < 0)
    return -1;
  return close(ruleset);
}

int main(int argc, char **argv) {
  if (argc < 3)
    return 2;
  const char *workspace = NULL;
  int exec_index = 2;
  /* A legacy helper passes this absolute marker to execv. The trailing slash
     requires a directory, so it cannot execute a program at that path. */
  if (strcmp(argv[2], "/--writable-workspace/") == 0) {
    if (argc < 5)
      return 2;
    workspace = argv[3];
    exec_index = 4;
  }
  if (prctl(PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0) < 0 ||
      syscall(SYS_close_range, 3U, ~0U, 0U) < 0 ||
      restrict_filesystem(argv[1], workspace) < 0 ||
      deny_other_side_effects() < 0) {
    perror("READ_ONLY_SANDBOX_UNAVAILABLE");
    return 126;
  }
  execv(argv[exec_index], &argv[exec_index]);
  perror(argv[exec_index]);
  return 126;
}
