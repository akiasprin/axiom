#define _GNU_SOURCE
#include <errno.h>
#include <linux/audit.h>
#include <linux/capability.h>
#include <linux/filter.h>
#include <linux/seccomp.h>
#include <signal.h>
#include <stddef.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/prctl.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/syscall.h>
#include <sys/un.h>
#include <sys/wait.h>
#include <unistd.h>

#if defined(__x86_64__) && !defined(__ILP32__)
#define NATIVE_ARCH AUDIT_ARCH_X86_64
#elif defined(__aarch64__)
#define NATIVE_ARCH AUDIT_ARCH_AARCH64
#else
#error Unsupported architecture
#endif

#define DENY BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ERRNO | EACCES)
#define FAIL_SYSCALL(nr) BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, (nr), 0, 1), DENY

static int seal_browser(int isolate_network) {
  struct sock_filter rules[] = {
      BPF_STMT(BPF_LD | BPF_W | BPF_ABS, offsetof(struct seccomp_data, arch)),
      BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, NATIVE_ARCH, 1, 0),
      BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_KILL_PROCESS),
      BPF_STMT(BPF_LD | BPF_W | BPF_ABS, offsetof(struct seccomp_data, nr)),
#if defined(__x86_64__)
      /* Reject the alternate x32 system call ABI, including its legacy range.
       */
      BPF_JUMP(BPF_JMP | BPF_JGE | BPF_K, 512, 0, 1),
      DENY,
#endif
      FAIL_SYSCALL(__NR_io_uring_setup),
      FAIL_SYSCALL(__NR_pidfd_getfd),
      FAIL_SYSCALL(__NR_ptrace),
      FAIL_SYSCALL(__NR_process_vm_writev),
      /* Keep the process restrictions in both modes. Continue into the
         socket rules only when the broker allowlists are enabled. */
      BPF_STMT(isolate_network ? BPF_JMP | BPF_JA : BPF_RET | BPF_K,
               isolate_network ? 0 : SECCOMP_RET_ALLOW),
      /* Allow only AF_UNIX stream sockets so GTK/libX11 can connect to the
         local Xvfb virtual display; keep all IP/network families (AF_INET,
         AF_INET6, etc.) blocked. Container invariant: never mount privileged
         Unix sockets (such as /var/run/docker.sock or host Bridge sockets) into
         the browser container. */
      BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, __NR_socket, 0, 8),
      BPF_STMT(BPF_LD | BPF_W | BPF_ABS,
               offsetof(struct seccomp_data, args[0])),
      BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, AF_UNIX, 1, 0),
      DENY,
      BPF_STMT(BPF_LD | BPF_W | BPF_ABS,
               offsetof(struct seccomp_data, args[1])),
      BPF_STMT(BPF_ALU | BPF_AND | BPF_K, ~(SOCK_CLOEXEC | SOCK_NONBLOCK)),
      BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, SOCK_STREAM, 1, 0),
      DENY,
      BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ALLOW),
      FAIL_SYSCALL(__NR_bind),
      FAIL_SYSCALL(__NR_listen),
      FAIL_SYSCALL(__NR_accept),
      FAIL_SYSCALL(__NR_accept4),
      /* Firefox uses stream pairs for IPC and seqpacket pairs for its sandbox
         reporter. Datagram pairs can address a separate Unix socket. */
      BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, __NR_socketpair, 0, 8),
      BPF_STMT(BPF_LD | BPF_W | BPF_ABS,
               offsetof(struct seccomp_data, args[0])),
      BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, AF_UNIX, 1, 0),
      DENY,
      BPF_STMT(BPF_LD | BPF_W | BPF_ABS,
               offsetof(struct seccomp_data, args[1])),
      BPF_STMT(BPF_ALU | BPF_AND | BPF_K, ~(SOCK_CLOEXEC | SOCK_NONBLOCK)),
      BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, SOCK_STREAM, 2, 0),
      BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, SOCK_SEQPACKET, 1, 0),
      DENY,
      BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ALLOW),
  };
  const struct sock_fprog program = {
      .len = (unsigned short)(sizeof(rules) / sizeof(rules[0])),
      .filter = rules,
  };
  struct __user_cap_header_struct cap_header = {
      .version = _LINUX_CAPABILITY_VERSION_3};
  struct __user_cap_data_struct capabilities[_LINUX_CAPABILITY_U32S_3] = {{0}};
  return prctl(PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0) == 0 &&
         syscall(__NR_capset, &cap_header, capabilities) == 0 &&
         prctl(PR_SET_SECCOMP, SECCOMP_MODE_FILTER, &program) == 0;
}

static int check_descriptors(void) {
  struct stat info;
  for (int fd = 0; fd < 5; fd++) {
    if (fstat(fd, &info) < 0) {
      if (fd >= 3 || errno != EBADF)
        return 0;
      continue;
    }
    /* Node may implement child stdio with Unix stream pairs. Only 0-4 are
       retained, and launch verifies that their peer is the Playwright parent.
     */
    if (fd >= 3 && !S_ISFIFO(info.st_mode) && !S_ISSOCK(info.st_mode))
      return 0;
    if (S_ISSOCK(info.st_mode)) {
      struct sockaddr_storage addr;
      socklen_t length = sizeof(addr);
      if (getpeername(fd, (struct sockaddr *)&addr, &length) < 0 ||
          addr.ss_family != AF_UNIX ||
          length != offsetof(struct sockaddr_un, sun_path))
        return 0;
      struct ucred peer;
      length = sizeof(peer);
      if (getsockopt(fd, SOL_SOCKET, SO_PEERCRED, &peer, &length) < 0 ||
          peer.pid != getppid())
        return 0;
    }
  }
  return syscall(__NR_close_range, 5U, ~0U, 0U) == 0;
}

static int denied_socket(int family, int type) {
  int fd = socket(family, type, 0);
  if (fd >= 0)
    close(fd);
  return fd < 0 && errno == EACCES;
}

static int probe(int isolate_network) {
  if (syscall(__NR_close_range, 5U, ~0U, 0U) != 0 ||
      !seal_browser(isolate_network))
    return 1;
  if (!isolate_network) {
    int fd = socket(AF_INET, SOCK_DGRAM, 0);
    if (fd < 0)
      return 1;
    close(fd);
    puts("axiom-browser-sandbox-v3-direct");
    return 0;
  }
  if (!denied_socket(AF_INET, SOCK_STREAM) ||
      !denied_socket(AF_INET6, SOCK_DGRAM) ||
      !denied_socket(AF_UNIX, SOCK_DGRAM))
    return 1;
  int unix_fd = socket(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC, 0);
  if (unix_fd < 0)
    return 1;
  close(unix_fd);
  int pair[2];
  if (socketpair(AF_UNIX, SOCK_DGRAM, 0, pair) == 0 || errno != EACCES ||
      socketpair(AF_UNIX, SOCK_SEQPACKET | SOCK_CLOEXEC, 0, pair) < 0)
    return 1;
  close(pair[0]);
  close(pair[1]);
  if (socketpair(AF_UNIX, SOCK_STREAM, 0, pair) < 0)
    return 1;
  pid_t child = fork();
  if (child < 0)
    return 1;
  if (child == 0)
    _exit(denied_socket(AF_INET, SOCK_DGRAM) && write(pair[1], "x", 1) == 1
              ? 0
              : 1);
  close(pair[1]);
  char message;
  int received = read(pair[0], &message, 1) == 1 && message == 'x';
  close(pair[0]);
  int status;
  if (waitpid(child, &status, 0) != child || !WIFEXITED(status) ||
      WEXITSTATUS(status) || !received)
    return 1;
  puts("axiom-browser-sandbox-v3-isolated");
  return 0;
}

int main(int argc, char **argv) {
  const char *network_sandbox = getenv("AXIOM_CAMOUCAT_NETWORK_SANDBOX");
  const int isolate_network =
      network_sandbox && strcmp(network_sandbox, "1") == 0;
  if (argc == 2 && strcmp(argv[1], "--probe") == 0)
    return probe(isolate_network);
  const char *executable = getenv("AXIOM_CAMOUCAT_EXECUTABLE");
  pid_t parent = getppid();
  if (!executable || executable[0] != '/' ||
      prctl(PR_SET_PDEATHSIG, SIGKILL, 0, 0, 0) != 0 || getppid() != parent ||
      !check_descriptors() || !seal_browser(isolate_network)) {
    fputs("Axiom could not configure the browser sandbox.\n", stderr);
    return 1;
  }
  unsetenv("AXIOM_CAMOUCAT_EXECUTABLE");
  unsetenv("AXIOM_CAMOUCAT_NETWORK_SANDBOX");
  argv[0] = (char *)executable;
  execv(executable, argv);
  fputs("Axiom could not start the installed browser.\n", stderr);
  return 1;
}
