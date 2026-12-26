// Starts one program inside a workspace's boundary on Linux, then waits for it and exits as it did.
//
//   launcher [--listen SOCKET] [--lock FILE] POLICY PROGRAM ARG...
//   launcher --probe
//
// POLICY is a text file, one directive a line, a tab between the word and its value:
//   namespaces 0|1   a private file view, process list and System V IPC (user, mount, PID and IPC namespaces)
//   landlock 0|1     Landlock, at the kernel's ABI version
//   sockets 0|1      connections go through this process, which refuses socket files outside the boundary and every
//                    abstract socket (seccomp user notification)
//   read PATH        readable and runnable; `read?` may be absent
//   write PATH       readable, runnable and writable; `write?` may be absent
//   temp PATH        PATH, a folder already writable, also appears as /tmp and /var/tmp (namespaces only)
//   pin PATH         PATH cannot be renamed or replaced (namespaces only)
//   keep PATH        PATH, inside a writable folder, stays read-only (namespaces only)
// Paths are canonical: a symlink anywhere in one is refused, so what a workspace plants cannot redirect a grant.
//
// Any failure before PROGRAM runs exits 125 with a line on stderr: a boundary that cannot be applied starts nothing.
// `--listen` hands PROGRAM a listening Unix socket as descriptor 3, bound outside the boundary. `--lock` holds an
// exclusive lock on FILE while this process lives and exits 75 when another holds it.
#define _GNU_SOURCE
#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <linux/audit.h>
#include <linux/capability.h>
#include <linux/filter.h>
#include <linux/seccomp.h>
#include <poll.h>
#include <sched.h>
#include <signal.h>
#include <stdarg.h>
#include <stddef.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/file.h>
#include <sys/ioctl.h>
#include <sys/mount.h>
#include <sys/prctl.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/syscall.h>
#include <sys/un.h>
#include <sys/wait.h>
#include <unistd.h>

// System calls Linux added after 5.0 have one number on every architecture.
#define NR_open_tree 428
#define NR_move_mount 429
#define NR_pidfd_open 434
#define NR_openat2 437
#define NR_pidfd_getfd 438
#define NR_mount_setattr 442
#define NR_landlock_create_ruleset 444
#define NR_landlock_add_rule 445
#define NR_landlock_restrict_self 446

#define OPEN_TREE_CLONE_FLAG 1
#define RECURSIVE 0x8000
#define MOVE_MOUNT_F_EMPTY 0x4
#define MOVE_MOUNT_T_EMPTY 0x40
#define ATTR_RDONLY 0x1
#define RESOLVE_NO_SYMLINKS_FLAG 0x04
#define RESOLVE_NO_MAGICLINKS_FLAG 0x02

struct open_how_v0 { uint64_t flags, mode, resolve; };
struct mount_attr_v0 { uint64_t attr_set, attr_clr, propagation, userns_fd; };
struct landlock_ruleset_v6 { uint64_t access_fs, access_net, scoped; };
struct landlock_path_beneath { uint64_t allowed_access; int32_t parent_fd; } __attribute__((packed));

#define LL_EXECUTE (1ULL << 0)
#define LL_WRITE_FILE (1ULL << 1)
#define LL_READ_FILE (1ULL << 2)
#define LL_READ_DIR (1ULL << 3)
#define LL_MAKE_CHAR (1ULL << 6)
#define LL_MAKE_BLOCK (1ULL << 11)
#define LL_TRUNCATE (1ULL << 14)
#define LL_IOCTL_DEV (1ULL << 15)
#define LL_READ (LL_EXECUTE | LL_READ_FILE | LL_READ_DIR)
#define LL_ON_FILE (LL_EXECUTE | LL_WRITE_FILE | LL_READ_FILE | LL_TRUNCATE | LL_IOCTL_DEV)

enum kind { READ, WRITE, TEMP, PIN, KEEP };
struct entry { enum kind kind; int optional; char *path; };
static struct entry *entries;
static size_t entry_count;
static int use_namespaces, use_landlock, use_sockets;
static char *temp_path;

static void die(const char *format, ...) {
  int error = errno;
  va_list args;
  va_start(args, format);
  fputs("GitSpace could not apply this workspace's sandbox, so the command did not run: ", stderr);
  vfprintf(stderr, format, args);
  if (error) fprintf(stderr, ": %s", strerror(error));
  fputc('\n', stderr);
  va_end(args);
  _exit(125);
}

static void parse_policy(const char *file) {
  FILE *stream = fopen(file, "re");
  if (!stream) die("policy %s", file);
  char *line = NULL;
  size_t capacity = 0;
  ssize_t length;
  while ((length = getline(&line, &capacity, stream)) > 0) {
    if (line[length - 1] != '\n') { errno = 0; die("the policy is cut short"); }
    line[length - 1] = 0;
    char *value = strchr(line, '\t');
    if (!value) { errno = 0; die("policy line %s", line); }
    *value++ = 0;
    if (!strcmp(line, "namespaces")) { use_namespaces = *value == '1'; continue; }
    if (!strcmp(line, "landlock")) { use_landlock = *value == '1'; continue; }
    if (!strcmp(line, "sockets")) { use_sockets = *value == '1'; continue; }
    struct entry entry = { .optional = 0, .path = strdup(value) };
    size_t word = strlen(line);
    if (word && line[word - 1] == '?') { entry.optional = 1; line[word - 1] = 0; }
    if (!strcmp(line, "read")) entry.kind = READ;
    else if (!strcmp(line, "write")) entry.kind = WRITE;
    else if (!strcmp(line, "temp")) entry.kind = TEMP;
    else if (!strcmp(line, "pin")) entry.kind = PIN;
    else if (!strcmp(line, "keep")) entry.kind = KEEP;
    else { errno = 0; die("policy word %s", line); }
    if (value[0] != '/') { errno = 0; die("policy path %s", value); }
    if (entry.kind == TEMP) temp_path = entry.path;
    entries = realloc(entries, (entry_count + 1) * sizeof *entries);
    if (!entries) die("memory");
    entries[entry_count++] = entry;
  }
  if (ferror(stream)) die("policy %s", file);
  free(line);
  fclose(stream);
}

/** Opens `path` under directory `root` as a location, refusing symlinks on the way. */
static int open_beneath(int root, const char *path, int flags) {
  while (*path == '/') path++;
  struct open_how_v0 how = { .flags = O_PATH | O_CLOEXEC | flags, .resolve = RESOLVE_NO_SYMLINKS_FLAG | RESOLVE_NO_MAGICLINKS_FLAG };
  return (int)syscall(NR_openat2, root, *path ? path : ".", &how, sizeof how);
}

static int landlock_abi(void) {
  long abi = syscall(NR_landlock_create_ruleset, NULL, 0, 1);
  return abi > 0 ? (int)abi : 0;
}

// ---- The private file view ----

static int old_root, new_root;

/** Makes the folder or empty file `path` in the new view, with its parents. */
static void make_target(const char *path, int directory) {
  char copy[4096];
  if (snprintf(copy, sizeof copy, "%s", path) >= (int)sizeof copy) { errno = ENAMETOOLONG; die("%s", path); }
  for (char *slash = copy + 1; (slash = strchr(slash, '/')); slash++) {
    *slash = 0;
    if (mkdirat(new_root, copy + 1, 0755) && errno != EEXIST && errno != EROFS) die("folder %s", copy);
    *slash = '/';
  }
  if (!copy[1]) return;
  if (directory) {
    if (mkdirat(new_root, copy + 1, 0755) && errno != EEXIST && errno != EROFS) die("folder %s", copy);
    return;
  }
  struct stat existing;
  if (!fstatat(new_root, copy + 1, &existing, AT_SYMLINK_NOFOLLOW)) return;
  int file = openat(new_root, copy + 1, O_CREAT | O_EXCL | O_WRONLY | O_NOFOLLOW | O_CLOEXEC, 0644);
  if (file < 0) die("file %s", copy);
  close(file);
}

/** Attaches the location `source` (opened) at `target` in the new view. */
static void attach(int source, const char *target, int readonly) {
  struct stat info;
  if (fstat(source, &info)) die("%s", target);
  make_target(target, S_ISDIR(info.st_mode));
  int tree = (int)syscall(NR_open_tree, source, "", OPEN_TREE_CLONE_FLAG | O_CLOEXEC | AT_EMPTY_PATH | RECURSIVE);
  if (tree < 0) die("copying %s", target);
  if (readonly) {
    struct mount_attr_v0 attributes = { .attr_set = ATTR_RDONLY };
    if (syscall(NR_mount_setattr, tree, "", AT_EMPTY_PATH | RECURSIVE, &attributes, sizeof attributes)) die("read-only %s", target);
  }
  int place = open_beneath(new_root, target, 0);
  if (place < 0) die("placing %s", target);
  if (syscall(NR_move_mount, tree, "", place, "", MOVE_MOUNT_F_EMPTY | MOVE_MOUNT_T_EMPTY)) die("attaching %s", target);
  close(place);
  close(tree);
}

static void attach_entry(const struct entry *entry) {
  const char *path = entry->path;
  int source;
  if (entry->kind == PIN || entry->kind == KEEP) {
    // From the new view, where the folder around it is already attached. What is absent or a link there needs no
    // protection from its own workspace.
    source = open_beneath(new_root, path, 0);
    if (source < 0) return;
  } else {
    source = open_beneath(old_root, path, 0);
    if (source < 0 && errno == ELOOP && entry->kind == READ) {
      // A system link such as /bin -> usr/bin.
      char link[4096];
      ssize_t length = readlinkat(old_root, path + 1, link, sizeof link - 1);
      if (length > 0) {
        link[length] = 0;
        char parent[4096];
        snprintf(parent, sizeof parent, "%s", path);
        char *slash = strrchr(parent, '/');
        if (slash != parent) { *slash = 0; make_target(parent, 1); }
        if (symlinkat(link, new_root, path + 1) && errno != EEXIST) die("link %s", path);
        return;
      }
      errno = ELOOP;
    }
    if (source < 0) { if (entry->optional && errno == ENOENT) return; die("%s", path); }
  }
  attach(source, path, entry->kind == READ || entry->kind == KEEP);
  close(source);
}

static void at_new_root(char *buffer, size_t size, const char *path) { snprintf(buffer, size, "/view%s", path); }

static void mount_new(const char *type, const char *path, unsigned long flags, const char *data) {
  char target[256];
  make_target(path, 1);
  at_new_root(target, sizeof target, path);
  if (mount(type, target, type, flags, data)) die("mounting %s", path);
}

static void build_view(void) {
  // This process's own: the one that waits keeps the machine's /proc, to look after this one.
  if (unshare(CLONE_NEWNS)) die("private mounts");
  if (mount(NULL, "/", NULL, MS_REC | MS_SLAVE, NULL)) die("private mounts");
  // The old root moves aside under a scratch filesystem, so the view can be built from it, /tmp included.
  if (mount("tmpfs", "/tmp", "tmpfs", MS_NOSUID | MS_NODEV, "mode=0755")) die("scratch filesystem");
  if (mkdir("/tmp/view", 0755) || mkdir("/tmp/old", 0755)) die("scratch folders");
  if (syscall(SYS_pivot_root, "/tmp", "/tmp/old")) die("moving the root aside");
  if (chdir("/")) die("root");
  if (mount("tmpfs", "/view", "tmpfs", MS_NOSUID | MS_NODEV, "mode=0755")) die("view filesystem");
  old_root = open("/old", O_PATH | O_DIRECTORY | O_CLOEXEC);
  new_root = open("/view", O_PATH | O_DIRECTORY | O_CLOEXEC);
  if (old_root < 0 || new_root < 0) die("view");

  // Mounted while the machine's /proc is still visible, which the kernel requires.
  mount_new("proc", "/proc", MS_NOSUID | MS_NODEV | MS_NOEXEC, NULL);
  // Written by root alone, but a cloud machine's commands are root: these reach outside every namespace.
  const char *const kernel[] = { "/proc/sys", "/proc/sysrq-trigger", "/proc/irq", "/proc/bus" };
  for (size_t index = 0; index < sizeof kernel / sizeof *kernel; index++) {
    int source = open_beneath(new_root, kernel[index], 0);
    if (source < 0) continue;
    attach(source, kernel[index], 1);
    close(source);
  }
  mount_new("tmpfs", "/dev", MS_NOSUID, "mode=0755");
  const char *const devices[] = { "/dev/null", "/dev/zero", "/dev/full", "/dev/random", "/dev/urandom", "/dev/tty" };
  for (size_t index = 0; index < sizeof devices / sizeof *devices; index++) {
    int source = open_beneath(old_root, devices[index], 0);
    if (source < 0) die("%s", devices[index]);
    attach(source, devices[index], 0);
    close(source);
  }
  mount_new("devpts", "/dev/pts", MS_NOSUID | MS_NOEXEC, "newinstance,ptmxmode=0666,mode=620");
  mount_new("tmpfs", "/dev/shm", MS_NOSUID | MS_NODEV, "mode=1777");
  if (symlinkat("pts/ptmx", new_root, "dev/ptmx") || symlinkat("/proc/self/fd", new_root, "dev/fd") || symlinkat("/proc/self/fd/0", new_root, "dev/stdin")
    || symlinkat("/proc/self/fd/1", new_root, "dev/stdout") || symlinkat("/proc/self/fd/2", new_root, "dev/stderr")) die("device links");

  if (temp_path) {
    // First: a checkout or folder of GitSpace's that itself lives under /tmp is attached on top.
    int source = open_beneath(old_root, temp_path, 0);
    if (source < 0) die("%s", temp_path);
    attach(source, "/tmp", 0);
    attach(source, "/var/tmp", 0);
    close(source);
  }
  for (size_t index = 0; index < entry_count; index++) if (entries[index].kind != TEMP) attach_entry(&entries[index]);

  if (chdir("/view") || syscall(SYS_pivot_root, ".", ".") || umount2(".", MNT_DETACH) || chdir("/")) die("entering the view");
  close(old_root);
  close(new_root);
}

static void write_file(const char *path, const char *text) {
  int file = open(path, O_WRONLY | O_CLOEXEC);
  if (file < 0 || write(file, text, strlen(text)) != (ssize_t)strlen(text)) die("%s", path);
  close(file);
}

static int enter_namespaces(void) {
  uid_t uid = geteuid();
  gid_t gid = getegid();
  if (unshare(CLONE_NEWUSER | CLONE_NEWPID | CLONE_NEWIPC)) return -1;
  char map[64];
  write_file("/proc/self/setgroups", "deny");
  snprintf(map, sizeof map, "%u %u 1\n", uid, uid);
  write_file("/proc/self/uid_map", map);
  snprintf(map, sizeof map, "%u %u 1\n", gid, gid);
  write_file("/proc/self/gid_map", map);
  return 0;
}

// ---- What the program may never regain ----

static void drop_privileges(void) {
  // A session keyring of its own: the one it inherits holds the machine user's keys.
  syscall(SYS_keyctl, 1 /* KEYCTL_JOIN_SESSION_KEYRING */, NULL);
  for (int capability = 0; capability <= 63; capability++) if (prctl(PR_CAPBSET_DROP, capability, 0, 0, 0) && errno != EINVAL && errno != EPERM) die("capabilities");
  prctl(PR_CAP_AMBIENT, PR_CAP_AMBIENT_CLEAR_ALL, 0, 0, 0);
  struct __user_cap_header_struct header = { _LINUX_CAPABILITY_VERSION_3, 0 };
  struct __user_cap_data_struct none[2] = { 0 };
  if (syscall(SYS_capset, &header, none)) die("capabilities");
  if (prctl(PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0)) die("privileges");
}

static void allow_path(int ruleset, const char *path, uint64_t access, int optional, int flags) {
  int place = open(path, O_PATH | O_CLOEXEC | flags);
  if (place < 0) { if (optional && (errno == ENOENT || errno == ELOOP)) return; die("%s", path); }
  struct stat info;
  if (fstat(place, &info)) die("%s", path);
  if (S_ISLNK(info.st_mode)) { close(place); return; }
  struct landlock_path_beneath rule = { .allowed_access = S_ISDIR(info.st_mode) ? access : access & LL_ON_FILE, .parent_fd = place };
  if (rule.allowed_access && syscall(NR_landlock_add_rule, ruleset, 1, &rule, 0)) die("rule for %s", path);
  close(place);
}

static void apply_landlock(void) {
  int abi = landlock_abi();
  if (!abi) die("Landlock");
  uint64_t handled = abi >= 5 ? 0xffff : abi >= 3 ? 0x7fff : abi >= 2 ? 0x3fff : 0x1fff;
  // Signals and abstract sockets to anything started outside this boundary.
  struct landlock_ruleset_v6 attributes = { .access_fs = handled, .scoped = abi >= 6 ? 3 : 0 };
  int ruleset = (int)syscall(NR_landlock_create_ruleset, &attributes, abi >= 6 ? 24 : abi >= 4 ? 16 : 8, 0);
  if (ruleset < 0) die("Landlock rules");
  uint64_t read = LL_READ & handled;
  uint64_t write = handled & ~(LL_MAKE_CHAR | LL_MAKE_BLOCK | LL_IOCTL_DEV);
  uint64_t device = (LL_READ | LL_WRITE_FILE | LL_TRUNCATE | LL_IOCTL_DEV) & handled;
  for (size_t index = 0; index < entry_count; index++) {
    if (entries[index].kind == READ) allow_path(ruleset, entries[index].path, read, entries[index].optional, O_NOFOLLOW);
    if (entries[index].kind == WRITE) allow_path(ruleset, entries[index].path, write, entries[index].optional, O_NOFOLLOW);
  }
  if (use_namespaces) {
    // The view's own: /dev and /proc hold only what belongs to this boundary.
    allow_path(ruleset, "/dev", device | write, 0, 0);
    allow_path(ruleset, "/proc", read | (LL_WRITE_FILE & handled), 0, 0);
    if (temp_path) { allow_path(ruleset, "/tmp", write, 0, 0); allow_path(ruleset, "/var/tmp", write, 0, 0); }
    // The root folder itself, to list it.
    allow_path(ruleset, "/", LL_READ_DIR & handled, 0, 0);
  } else {
    const char *const devices[] = { "/dev/null", "/dev/zero", "/dev/full", "/dev/random", "/dev/urandom", "/dev/tty", "/dev/ptmx", "/dev/pts" };
    for (size_t index = 0; index < sizeof devices / sizeof *devices; index++) allow_path(ruleset, devices[index], device, 1, 0);
    // A browser sets up its own sandbox through its /proc files. Another program's take only its owner's writes, none of
    // which reach its memory; a command that is root could write the kernel's settings there.
    allow_path(ruleset, "/proc", geteuid() ? read | (LL_WRITE_FILE & handled) : read, 0, 0);
  }
  if (syscall(NR_landlock_restrict_self, ruleset, 0)) die("Landlock");
  close(ruleset);
}

// ---- Connections made on the program's behalf ----

#if defined(__x86_64__)
#define NATIVE_ARCH AUDIT_ARCH_X86_64
#elif defined(__aarch64__)
#define NATIVE_ARCH AUDIT_ARCH_AARCH64
#endif
#define LOAD(field) BPF_STMT(BPF_LD | BPF_W | BPF_ABS, offsetof(struct seccomp_data, field))
#define ANSWER(value) BPF_STMT(BPF_RET | BPF_K, value)

/** Installs the filter and returns its notification descriptor. `connect` waits for this program's parent. A datagram
 * Unix socket names its destination on each message, which no filter can read, and io_uring connects without a system
 * call: neither can be made. */
static int install_filter(void) {
  struct sock_filter program[] = {
    LOAD(arch),
    BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, NATIVE_ARCH, 1, 0),
    ANSWER(SECCOMP_RET_ERRNO | ENOSYS),
    LOAD(nr),
#if defined(__x86_64__)
    BPF_JUMP(BPF_JMP | BPF_JGE | BPF_K, 0x40000000, 0, 1),
    ANSWER(SECCOMP_RET_ERRNO | ENOSYS),
#endif
    BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, SYS_connect, 0, 1),
    ANSWER(SECCOMP_RET_USER_NOTIF),
    BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, 425 /* io_uring_setup */, 0, 1),
    ANSWER(SECCOMP_RET_ERRNO | ENOSYS),
    BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, SYS_socket, 2, 0),
    BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, SYS_socketpair, 1, 0),
    ANSWER(SECCOMP_RET_ALLOW),
    BPF_STMT(BPF_LD | BPF_W | BPF_ABS, offsetof(struct seccomp_data, args[0])),
    BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, AF_UNIX, 1, 0),
    ANSWER(SECCOMP_RET_ALLOW),
    BPF_STMT(BPF_LD | BPF_W | BPF_ABS, offsetof(struct seccomp_data, args[1])),
    BPF_STMT(BPF_ALU | BPF_AND | BPF_K, 0xf),
    // The kernel makes a datagram socket of an AF_UNIX SOCK_RAW.
    BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, SOCK_DGRAM, 1, 0),
    BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, SOCK_RAW, 0, 1),
    ANSWER(SECCOMP_RET_ERRNO | EACCES),
    ANSWER(SECCOMP_RET_ALLOW),
  };
  struct sock_fprog filter = { .len = sizeof program / sizeof *program, .filter = program };
  return (int)syscall(SYS_seccomp, SECCOMP_SET_MODE_FILTER, SECCOMP_FILTER_FLAG_NEW_LISTENER, &filter);
}

static int send_descriptor(int channel, int descriptor) {
  char byte = 0, control[CMSG_SPACE(sizeof(int))] = { 0 };
  struct iovec data = { &byte, 1 };
  struct msghdr message = { .msg_iov = &data, .msg_iovlen = 1, .msg_control = control, .msg_controllen = sizeof control };
  struct cmsghdr *header = CMSG_FIRSTHDR(&message);
  header->cmsg_level = SOL_SOCKET; header->cmsg_type = SCM_RIGHTS; header->cmsg_len = CMSG_LEN(sizeof(int));
  memcpy(CMSG_DATA(header), &descriptor, sizeof(int));
  return sendmsg(channel, &message, 0) == 1 ? 0 : -1;
}

static int receive_descriptor(int channel) {
  char byte, control[CMSG_SPACE(sizeof(int))] = { 0 };
  struct iovec data = { &byte, 1 };
  struct msghdr message = { .msg_iov = &data, .msg_iovlen = 1, .msg_control = control, .msg_controllen = sizeof control };
  if (recvmsg(channel, &message, MSG_CMSG_CLOEXEC) != 1) return -1;
  struct cmsghdr *header = CMSG_FIRSTHDR(&message);
  if (!header || header->cmsg_type != SCM_RIGHTS) return -1;
  int descriptor;
  memcpy(&descriptor, CMSG_DATA(header), sizeof(int));
  return descriptor;
}

/** Whether the socket file `place` names lies in the boundary: beneath a writable or readable path of the policy. */
static int socket_allowed(int place) {
  if (use_namespaces) return 1;
  char link[64], path[4096];
  snprintf(link, sizeof link, "/proc/self/fd/%d", place);
  ssize_t length = readlink(link, path, sizeof path - 1);
  if (length <= 0) return 0;
  path[length] = 0;
  for (size_t index = 0; index < entry_count; index++) {
    if (entries[index].kind != READ && entries[index].kind != WRITE) continue;
    size_t size = strlen(entries[index].path);
    if (!strncmp(path, entries[index].path, size) && (path[size] == '/' || !path[size])) return 1;
  }
  return 0;
}

struct connection { int socket; struct sockaddr_storage address; socklen_t size; };

/** Prepares the connection `request` asks for from an address and a socket copied once, so nothing the program changes
 * meanwhile matters. Returns 0 or a negative error. Only this process, the program's ancestor, may read its memory. */
static int prepare(int listener, const struct seccomp_notif *request, struct connection *connection) {
  struct sockaddr_storage *address = &connection->address;
  size_t size = (size_t)request->data.args[2];
  if (size > sizeof *address || size < sizeof(sa_family_t)) return -EINVAL;
  connection->size = (socklen_t)size;
  char path[64];
  snprintf(path, sizeof path, "/proc/%u/mem", request->pid);
  int memory = open(path, O_RDONLY | O_CLOEXEC);
  if (memory < 0) return -EACCES;
  ssize_t copied = pread(memory, address, size, (off_t)request->data.args[1]);
  close(memory);
  if (copied != (ssize_t)size) return -EFAULT;
  // The descriptor table is the thread's process's.
  snprintf(path, sizeof path, "/proc/%u/status", request->pid);
  FILE *status = fopen(path, "re");
  if (!status) return -EACCES;
  char line[256];
  int group = 0;
  while (fgets(line, sizeof line, status)) if (sscanf(line, "Tgid: %d", &group) == 1) break;
  fclose(status);
  int process = (int)syscall(NR_pidfd_open, group, 0);
  if (process < 0) return -EACCES;
  connection->socket = (int)syscall(NR_pidfd_getfd, process, (int)request->data.args[0], 0);
  int error = errno;
  close(process);
  if (connection->socket < 0) return -error;
  // Still the same program: a process that ended could have left its number to another.
  if (ioctl(listener, SECCOMP_IOCTL_NOTIF_ID_VALID, &request->id)) return -EACCES;
  int family;
  socklen_t length = sizeof family;
  if (getsockopt(connection->socket, SOL_SOCKET, SO_DOMAIN, &family, &length)) return -errno;
  if (family != AF_UNIX || address->ss_family != AF_UNIX) return 0;
  struct sockaddr_un local;
  memcpy(&local, address, sizeof local);
  char name[sizeof local.sun_path + 1] = { 0 };
  size_t named = size - offsetof(struct sockaddr_un, sun_path);
  memcpy(name, local.sun_path, named > sizeof local.sun_path ? sizeof local.sun_path : named);
  if (!name[0]) return -EACCES;
  snprintf(path, sizeof path, name[0] == '/' ? "/proc/%u/root" : "/proc/%u/cwd", request->pid);
  int base = open(path, O_PATH | O_DIRECTORY | O_CLOEXEC);
  if (base < 0) return -EACCES;
  // A name relative to a folder of the private view may not lead out of that folder: from here an absolute link in it
  // would lead into the machine's files.
  struct open_how_v0 how = { .flags = O_PATH | O_CLOEXEC, .resolve = RESOLVE_NO_MAGICLINKS_FLAG | (name[0] == '/' ? 0x10 /* RESOLVE_IN_ROOT */ : use_namespaces ? 0x08 /* RESOLVE_BENEATH */ : 0) };
  int place = (int)syscall(NR_openat2, base, name, &how, sizeof how);
  error = errno;
  close(base);
  if (place < 0) return -error;
  if (!socket_allowed(place)) { close(place); return -EACCES; }
  // The file just checked, whatever its name leads to now. It stays open for the connection.
  struct sockaddr_un direct = { .sun_family = AF_UNIX };
  snprintf(direct.sun_path, sizeof direct.sun_path, "/proc/self/fd/%d", place);
  memset(address, 0, sizeof *address);
  memcpy(address, &direct, sizeof direct);
  connection->size = sizeof direct;
  return 0;
}

/** Answers one waiting `connect`. The connection is made from a process of its own, so one that blocks holds up no
 * other. */
static void answer(int listener) {
  struct seccomp_notif request = { 0 };
  if (ioctl(listener, SECCOMP_IOCTL_NOTIF_RECV, &request)) return;
  struct seccomp_notif_resp response = { .id = request.id };
  int lowest = dup(listener);
  struct connection connection = { .socket = -1 };
  response.error = prepare(listener, &request, &connection);
  pid_t worker = response.error ? -1 : fork();
  if (!worker) {
    if (connect(connection.socket, (struct sockaddr *)&connection.address, connection.size)) response.error = -errno;
    ioctl(listener, SECCOMP_IOCTL_NOTIF_SEND, &response);
    _exit(0);
  }
  if (worker < 0) {
    if (!response.error) response.error = -EAGAIN;
    ioctl(listener, SECCOMP_IOCTL_NOTIF_SEND, &response);
  }
  // Everything opened since `lowest`.
  if (lowest >= 0) syscall(436 /* close_range */, lowest, ~0U, 0);
}

// ---- Waiting ----

static volatile sig_atomic_t main_child;
static void forward(int signal) { if (main_child > 0) kill(main_child, signal); }

static void forward_signals(void) {
  struct sigaction action = { .sa_handler = forward, .sa_flags = SA_RESTART };
  const int signals[] = { SIGTERM, SIGINT, SIGHUP, SIGQUIT, SIGUSR1, SIGUSR2, SIGWINCH };
  for (size_t index = 0; index < sizeof signals / sizeof *signals; index++) sigaction(signals[index], &action, NULL);
}

static int exit_code(int status) { return WIFSIGNALED(status) ? 128 + WTERMSIG(status) : WEXITSTATUS(status); }

static void on_child(int signal) { (void)signal; }

/** Waits for `child`, reaping whatever else ends, answering connections on `listener` (-1: none), and returns how it
 * ended. */
static int wait_for(pid_t child, int listener) {
  sigset_t blocked, open;
  if (listener >= 0) {
    struct sigaction action = { .sa_handler = on_child };
    sigaction(SIGCHLD, &action, NULL);
    sigemptyset(&blocked);
    sigaddset(&blocked, SIGCHLD);
    sigprocmask(SIG_BLOCK, &blocked, &open);
  }
  for (;;) {
    int status;
    pid_t ended = waitpid(-1, &status, listener >= 0 ? WNOHANG : 0);
    if (ended == child) return status;
    if (ended > 0) continue;
    if (ended < 0 && errno == ECHILD) return 125 << 8;
    if (listener < 0) continue;
    struct pollfd waiting = { .fd = listener, .events = POLLIN };
    if (ppoll(&waiting, 1, NULL, &open) > 0) {
      if (waiting.revents & POLLIN) answer(listener);
      else if (waiting.revents & (POLLHUP | POLLERR)) listener = -1, sigprocmask(SIG_SETMASK, &open, NULL);
    }
  }
}

/** Ends what the program left running: a process of a boundary never outlives it. */
static void end_children(void) {
  char path[64];
  snprintf(path, sizeof path, "/proc/self/task/%d/children", getpid());
  for (int round = 0; round < 1000; round++) {
    FILE *children = fopen(path, "re");
    if (!children) return;
    int child, found = 0;
    while (fscanf(children, "%d", &child) == 1) { found = 1; kill(child, SIGKILL); }
    fclose(children);
    if (!found) return;
    while (waitpid(-1, NULL, WNOHANG) > 0) { }
    usleep(1000);
  }
}

/** Closes what was handed to the program, but for standard error and `channel`, so that readers see the
 * program's end. */
static void close_handed(int channel) {
  for (int descriptor = 0; descriptor < 16; descriptor++) {
    if (descriptor == 2 || descriptor == channel) continue;
    int flags = fcntl(descriptor, F_GETFD);
    if (flags >= 0 && !(flags & FD_CLOEXEC)) close(descriptor);
  }
}

static int probe(void) {
  int abi = landlock_abi();
  int channel[2];
  if (pipe2(channel, O_CLOEXEC)) return 1;
  pid_t child = fork();
  if (!child) {
    // The whole private view, as a command gets it.
    if (enter_namespaces()) _exit(1);
    pid_t inner = fork();
    if (!inner) { int silent = open("/dev/null", O_WRONLY | O_CLOEXEC); dup2(silent, 2); build_view(); _exit(0); }
    int status;
    _exit(waitpid(inner, &status, 0) == inner && status == 0 ? 0 : 1);
  }
  int status = 1;
  waitpid(child, &status, 0);
  int namespaces = status == 0;
  child = fork();
  if (!child) { prctl(PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0); _exit(install_filter() < 0); }
  waitpid(child, &status, 0);
  printf("{\"namespaces\":%s,\"landlock\":%d,\"sockets\":%s}\n", namespaces ? "true" : "false", abi, status == 0 ? "true" : "false");
  return 0;
}

int main(int argc, char **argv) {
  const char *listen_path = NULL, *lock_path = NULL;
  int index = 1;
  if (argc == 2 && !strcmp(argv[1], "--probe")) return probe();
  for (; index + 1 < argc && !strncmp(argv[index], "--", 2); index += 2) {
    if (!strcmp(argv[index], "--listen")) listen_path = argv[index + 1];
    else if (!strcmp(argv[index], "--lock")) lock_path = argv[index + 1];
    else break;
  }
  errno = 0;
  if (argc - index < 2) die("usage: launcher [--listen SOCKET] [--lock FILE] POLICY PROGRAM ARG...");
  if (lock_path) {
    int lock = open(lock_path, O_RDWR | O_CREAT | O_CLOEXEC | O_NOFOLLOW, 0600);
    if (lock < 0) die("%s", lock_path);
    if (flock(lock, LOCK_EX | LOCK_NB)) _exit(75);
  }
  parse_policy(argv[index]);
  errno = 0;
  if (!use_namespaces && !use_landlock) die("the policy names no boundary");
  if (listen_path) {
    struct sockaddr_un address = { .sun_family = AF_UNIX };
    if (strlen(listen_path) >= sizeof address.sun_path) die("socket path %s is too long", listen_path);
    strcpy(address.sun_path, listen_path);
    unlink(listen_path);
    int server = socket(AF_UNIX, SOCK_STREAM, 0);
    if (server < 0 || bind(server, (struct sockaddr *)&address, sizeof address) || chmod(listen_path, 0600) || listen(server, 511)) die("%s", listen_path);
    if (server != 3) { if (dup2(server, 3) < 0) die("socket"); close(server); }
  }
  char cwd[4096];
  if (!getcwd(cwd, sizeof cwd)) die("working directory");
  signal(SIGPIPE, SIG_DFL);

  int channel[2] = { -1, -1 };
  if (use_sockets && socketpair(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC, 0, channel)) die("channel");
  prctl(PR_SET_CHILD_SUBREAPER, 1, 0, 0, 0);
  if (use_namespaces && enter_namespaces()) die("private file view");
  pid_t parent = getpid();
  pid_t child = fork();
  if (child < 0) die("process");
  if (!child) {
    // The boundary ends with this process, however that ends.
    prctl(PR_SET_PDEATHSIG, SIGKILL, 0, 0, 0);
    if (!use_namespaces && getppid() != parent) _exit(125);
    if (use_namespaces) {
      build_view();
      pid_t program = fork();
      if (program < 0) die("process");
      if (program) {
        // The first process of the boundary's process list reaps its orphans; its end is the end of all of them.
        close_handed(-1);
        close(2);
        main_child = program;
        forward_signals();
        _exit(exit_code(wait_for(program, -1)));
      }
    }
    if (chdir(cwd)) die("%s is outside this workspace's sandbox", cwd);
    drop_privileges();
    if (use_landlock) apply_landlock();
    if (use_sockets) {
      int listener = install_filter();
      if (listener < 0 || send_descriptor(channel[1], listener)) die("connection filter");
      close(listener);
    }
    execvp(argv[index + 1], &argv[index + 1]);
    fprintf(stderr, "%s: %s\n", argv[index + 1], strerror(errno));
    _exit(errno == ENOENT ? 127 : 126);
  }
  close_handed(channel[0]);
  int listener = -1;
  if (use_sockets) {
    close(channel[1]);
    listener = receive_descriptor(channel[0]);
    close(channel[0]);
  }
  close(2);
  main_child = child;
  forward_signals();
  int status = wait_for(child, listener);
  end_children();
  return exit_code(status);
}
