#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <linux/magic.h>
#include <linux/mount.h>
#include <sched.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/mount.h>
#include <sys/stat.h>
#include <sys/statfs.h>
#include <sys/syscall.h>
#include <unistd.h>

#ifndef AT_RECURSIVE
#define AT_RECURSIVE 0x8000
#endif

static int checked(int result, const char *step) {
  if (result < 0) {
    perror(step);
    exit(1);
  }
  return result;
}

static int valid_alias(const char *alias) {
  if (strlen(alias) != 24)
    return 0;
  return strspn(alias, "0123456789abcdef") == 24;
}

int main(int argc, char **argv) {
  if (argc != 3 || !valid_alias(argv[2]))
    return 2;
  int readonly = strcmp(argv[1], "read-only") == 0;
  int detach = strcmp(argv[1], "detach") == 0;
  if (!readonly && !detach && strcmp(argv[1], "read-write") != 0)
    return 2;
  const char *alias = argv[2];

  // The launcher joins only the selected container's PID namespace. Pin the
  // namespace, directory and mount with file descriptors before moving it.
  int ns = checked(open("/proc/1/ns/mnt", O_RDONLY | O_CLOEXEC),
                   "open target mount namespace");
  int root = checked(open("/proc/1/root", O_PATH | O_DIRECTORY | O_CLOEXEC),
                     "open target root");
  int parent = checked(openat(root, "axiom-connected",
                              O_PATH | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC),
                       "open mount directory");
  struct stat info;
  struct statfs filesystem;
  checked(fstat(parent, &info), "check mount directory");
  checked(fstatfs(parent, &filesystem), "check mount filesystem");
  if (info.st_uid != 0 || (info.st_mode & 0022) ||
      filesystem.f_type != TMPFS_MAGIC) {
    fputs("The mount directory must be an owner-controlled tmpfs.\n", stderr);
    return 1;
  }

  if (detach) {
    checked(setns(ns, CLONE_NEWNS), "join target mount namespace");
    checked(fchdir(parent), "enter mount directory");
    if (umount2(alias, MNT_DETACH | UMOUNT_NOFOLLOW) < 0 && errno != EINVAL &&
        errno != ENOENT)
      checked(-1, "detach directory");
    if (unlinkat(parent, alias, AT_REMOVEDIR) < 0 && errno != ENOENT)
      checked(-1, "remove mount point");
    return 0;
  }

  // Clone /source with the mounts the launcher nested under it: read-only Git
  // hooks and configuration, and pinned directories. Setting attributes
  // recursively keeps those read-only mounts read-only, since only flags in
  // attr_clr are cleared.
  int tree =
      checked(syscall(SYS_open_tree, AT_FDCWD, "/source",
                      OPEN_TREE_CLONE | OPEN_TREE_CLOEXEC | AT_RECURSIVE),
              "clone source mount");
  struct mount_attr attr = {.attr_set = MOUNT_ATTR_NODEV | MOUNT_ATTR_NOSUID |
                                        (readonly ? MOUNT_ATTR_RDONLY : 0)};
  checked(syscall(SYS_mount_setattr, tree, "", AT_EMPTY_PATH | AT_RECURSIVE,
                  &attr, sizeof(attr)),
          "set mount permissions");
  checked(mkdirat(parent, alias, 0755), "create mount point");
  int target =
      openat(parent, alias, O_PATH | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC);
  const char *step = "open mount point";
  if (target >= 0) {
    step = "join target mount namespace";
    if (setns(ns, CLONE_NEWNS) == 0) {
      step = "attach source directory";
      if (syscall(SYS_move_mount, tree, "", target, "",
                  MOVE_MOUNT_F_EMPTY_PATH | MOVE_MOUNT_T_EMPTY_PATH) == 0)
        return 0;
    }
  }
  int failure = errno;
  unlinkat(parent, alias, AT_REMOVEDIR);
  errno = failure;
  return checked(-1, step);
}
