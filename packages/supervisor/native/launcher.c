// Starts one program inside a workspace's boundary on Linux, then waits for it and exits as it did.
//
//   launcher [--listen SOCKET] [--lock FILE] POLICY PROGRAM ARG...
//   launcher --serve SOCKET POLICY
//   launcher --join SOCKET FOLDER [--extra LINE]... -- PROGRAM ARG...
//   launcher --engine FOLDER POLICY PROGRAM ARG...   (engine.c)
//   launcher --probe
//
// POLICY is a text file, one directive a line, a tab between the word and its value:
//   namespaces 0|1   a private file view, process list and System V IPC (user, mount, PID and IPC namespaces)
//   landlock 0|1     Landlock, at the kernel's ABI version
//   sockets 0|1      connections go through this process, which makes those to socket files in a `write`, `temp` or
//                    `lend` path, and none to another or to an abstract socket (seccomp user notification)
//   read PATH        readable and runnable; `read?` may be absent
//   lend PATH        as `read`, and programs may connect to the socket files in it
//   write PATH       readable, runnable and writable; `write?` may be absent
//   temp PATH        PATH, a folder already writable, also appears as /tmp and /var/tmp (namespaces only)
//   own PLACE FOLDER FOLDER, already writable, also appears at PLACE, a folder in a `read` path; a tab between them. Left
//                    out where either is missing or no plain folder (namespaces only)
//   show PLACE FILE  the same for a file, which can only be read there (namespaces only)
//   pin PATH         PATH cannot be renamed or replaced (namespaces only)
//   scratch PATH     with `--serve`: empty but for the folders a request adds in it, and gone with that request
// Paths are canonical: a symlink anywhere in one is refused, so what a workspace plants cannot redirect a grant.
//
// Any failure before PROGRAM runs exits 125 with a line on stderr: a boundary that cannot be applied starts nothing.
// `--listen` hands PROGRAM a listening Unix socket as descriptor 3, bound outside the boundary. `--lock` holds an
// exclusive lock on FILE while this process lives and exits 75 when another holds it. `--serve` keeps a boundary ready
// for many programs and prints `ready`; `--join` runs one there, with the policy lines it adds (`--extra`).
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
#include <time.h>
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

enum kind { READ, LEND, WRITE, TEMP, PIN, OWN, SHOW };
/** `source`: what an OWN or SHOW entry puts at `path`. */
struct entry { enum kind kind; int optional; char *path, *source; };
static struct entry *entries;
static size_t entry_count;
static int use_namespaces, use_landlock, use_sockets;
static char *temp_path, *scratch_path;
/** Whether this process builds the walls of a project's container engine (`engine.c`), and what its policy adds. */
static int as_engine, idle_seconds = 900;
static char *extra_users, *extra_groups;
static const char *refusal = "GitSpace could not apply this workspace's sandbox, so the command did not run";

static void die(const char *format, ...) {
  int error = errno;
  va_list args;
  va_start(args, format);
  fprintf(stderr, "%s: ", refusal);
  vfprintf(stderr, format, args);
  if (error) fprintf(stderr, ": %s", strerror(error));
  fputc('\n', stderr);
  va_end(args);
  _exit(125);
}

/** Takes one line of a policy: a word, a tab and its value. */
static void add_entry(char *line) {
  char *value = strchr(line, '\t');
  if (!value) { errno = 0; die("policy line %s", line); }
  *value++ = 0;
  if (!strcmp(line, "namespaces")) { use_namespaces = *value == '1'; return; }
  if (!strcmp(line, "landlock")) { use_landlock = *value == '1'; return; }
  if (!strcmp(line, "sockets")) { use_sockets = *value == '1'; return; }
  if (!strcmp(line, "scratch")) { scratch_path = strdup(value); return; }
  if (!strcmp(line, "users")) { extra_users = strdup(value); return; }
  if (!strcmp(line, "groups")) { extra_groups = strdup(value); return; }
  if (!strcmp(line, "idle")) { idle_seconds = atoi(value); return; }
  struct entry entry = { .optional = 0, .path = strdup(value) };
  size_t word = strlen(line);
  if (word && line[word - 1] == '?') { entry.optional = 1; line[word - 1] = 0; }
  if (!strcmp(line, "read")) entry.kind = READ;
  else if (!strcmp(line, "lend")) entry.kind = LEND;
  else if (!strcmp(line, "write")) entry.kind = WRITE;
  else if (!strcmp(line, "temp")) entry.kind = TEMP;
  else if (!strcmp(line, "pin")) entry.kind = PIN;
  else if (!strcmp(line, "own") || !strcmp(line, "show")) {
    entry.kind = *line == 'o' ? OWN : SHOW;
    entry.source = strchr(entry.path, '\t');
    if (!entry.source || entry.source[1] != '/') { errno = 0; die("policy path %s", value); }
    *entry.source++ = 0;
  }
  else { errno = 0; die("policy word %s", line); }
  if (value[0] != '/') { errno = 0; die("policy path %s", value); }
  if (entry.kind == TEMP) temp_path = entry.path;
  entries = realloc(entries, (entry_count + 1) * sizeof *entries);
  if (!entries) die("memory");
  entries[entry_count++] = entry;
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
    add_entry(line);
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

/** Enters folder `name` of `folder` and never through a link, making it where it is missing. `replace`: what is no
 * folder there is removed first. */
static int enter_folder(int folder, const char *name, int replace) {
  struct open_how_v0 how = { .flags = O_PATH | O_DIRECTORY | O_CLOEXEC, .resolve = RESOLVE_NO_SYMLINKS_FLAG | RESOLVE_NO_MAGICLINKS_FLAG | 0x08 /* RESOLVE_BENEATH */ };
  for (int made = 0;; made = 1) {
    int entered = (int)syscall(NR_openat2, folder, name, &how, sizeof how);
    if (entered >= 0 || made) return entered;
    if (replace && (errno == ELOOP || errno == ENOTDIR)) unlinkat(folder, name, 0);
    else if (errno != ENOENT) return -1;
    if (mkdirat(folder, name, 0755) && errno != EEXIST) return -1;
  }
}

/** Makes the folder or empty file `path` in the new view, with its parents. Some lie in folders the workspace writes,
 * where a link may lead to the machine's files: each step is taken from the folder before it. */
static void make_target(const char *path, int directory) {
  char copy[4096];
  if (snprintf(copy, sizeof copy, "%s", path) >= (int)sizeof copy) { errno = ENAMETOOLONG; die("%s", path); }
  // The temporary folder also appears as /tmp, so its own path there leads through itself. What the workspace put in the
  // way would keep every later command from starting.
  int folder = new_root, replace = temp_path && !strncmp(path, "/tmp/", 5);
  char *name = copy + 1;
  for (char *slash; (slash = strchr(name, '/')); name = slash + 1) {
    *slash = 0;
    int next = enter_folder(folder, name, replace);
    if (next < 0) die("folder %s", path);
    if (folder != new_root) close(folder);
    folder = next;
  }
  struct stat existing;
  if (*name && directory) {
    int made = enter_folder(folder, name, replace);
    if (made < 0) die("folder %s", path);
    close(made);
  } else if (*name && fstatat(folder, name, &existing, AT_SYMLINK_NOFOLLOW)) {
    int file = openat(folder, name, O_CREAT | O_EXCL | O_WRONLY | O_NOFOLLOW | O_CLOEXEC, 0644);
    if (file < 0) die("file %s", path);
    close(file);
  }
  if (folder != new_root) close(folder);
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
  if (entry->kind == OWN || entry->kind == SHOW) {
    struct stat there, shown;
    int place = open_beneath(new_root, path, 0);
    source = open_beneath(old_root, entry->source, 0);
    mode_t type = entry->kind == OWN ? S_IFDIR : S_IFREG;
    if (place >= 0 && source >= 0 && !fstat(place, &there) && !fstat(source, &shown) && (there.st_mode & S_IFMT) == type && (shown.st_mode & S_IFMT) == type) attach(source, path, entry->kind == SHOW);
    if (place >= 0) close(place);
    if (source >= 0) close(source);
    return;
  }
  if (entry->kind == PIN) {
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
  attach(source, path, entry->kind == READ || entry->kind == LEND);
  close(source);
}

static void at_new_root(char *buffer, size_t size, const char *path) { snprintf(buffer, size, "/view%s", path); }

static void mount_new(const char *type, const char *path, unsigned long flags, const char *data) {
  char target[4200];
  make_target(path, 1);
  at_new_root(target, sizeof target, path);
  if (mount(type, target, type, flags, data)) die("mounting %s", path);
}

/** The machine's files and the view beside them, as this process's file view holds them. */
static void open_roots(void) {
  old_root = open("/old", O_PATH | O_DIRECTORY | O_CLOEXEC);
  new_root = open("/view", O_PATH | O_DIRECTORY | O_CLOEXEC);
  if (old_root < 0 || new_root < 0) die("view");
}

/** Written by root alone, but a cloud machine's commands are root: these reach outside every namespace. */
static void seal_kernel_settings(void) {
  const char *const kernel[] = { "/proc/sys", "/proc/sysrq-trigger", "/proc/irq", "/proc/bus" };
  for (size_t index = 0; index < sizeof kernel / sizeof *kernel; index++) {
    int source = open_beneath(new_root, kernel[index], 0);
    if (source < 0) continue;
    attach(source, kernel[index], 1);
    close(source);
  }
}

// What an engine's view holds besides (`engine.c`).
static void mount_engine_folders(void);
static void attach_engine_sockets(void);

/** Builds the view under /view, with the machine's files still at /old. */
static void build_view_beside(void) {
  // This process's own: the one that waits keeps the machine's /proc, to look after this one.
  if (unshare(CLONE_NEWNS)) die("private mounts");
  if (mount(NULL, "/", NULL, MS_REC | MS_SLAVE, NULL)) die("private mounts");
  // The old root moves aside under a scratch filesystem, so the view can be built from it, /tmp included.
  if (mount("tmpfs", "/tmp", "tmpfs", MS_NOSUID | MS_NODEV, "mode=0755")) die("scratch filesystem");
  if (mkdir("/tmp/view", 0755) || mkdir("/tmp/old", 0755)) die("scratch folders");
  if (syscall(SYS_pivot_root, "/tmp", "/tmp/old")) die("moving the root aside");
  if (chdir("/")) die("root");
  if (mount("tmpfs", "/view", "tmpfs", MS_NOSUID | MS_NODEV, "mode=0755")) die("view filesystem");
  open_roots();

  // Mounted while the machine's /proc is still visible, which the kernel requires.
  mount_new("proc", "/proc", MS_NOSUID | MS_NODEV | MS_NOEXEC, NULL);
  if (as_engine) mount_engine_folders();
  else seal_kernel_settings();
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
  if (as_engine) attach_engine_sockets();
}

/** Moves this process into the view and lets go of the machine's files. */
static void enter_view(void) {
  if (chdir("/view") || syscall(SYS_pivot_root, ".", ".") || umount2(".", MNT_DETACH) || chdir("/")) die("entering the view");
  // Its own folders only hold what is attached in them, and later requests are attached in the same ones.
  if (mount(NULL, "/", NULL, MS_REMOUNT | MS_BIND | MS_RDONLY | MS_NOSUID | MS_NODEV, NULL)) die("the view's root");
  close(old_root);
  close(new_root);
}

static void build_view(void) {
  build_view_beside();
  enter_view();
}

/** For the first process of a program's own process list, in a view made for others too: a /proc that shows that list
 * alone. Another program's would lead to its files. */
static void own_process_list(void) {
  if (unshare(CLONE_NEWNS)) die("private mounts");
  if (mount("proc", "/proc", "proc", MS_NOSUID | MS_NODEV | MS_NOEXEC, NULL)) die("its process list");
  new_root = open("/", O_PATH | O_DIRECTORY | O_CLOEXEC);
  if (new_root < 0) die("view");
  seal_kernel_settings();
  close(new_root);
}

static void write_file(const char *path, const char *text) {
  int file = open(path, O_WRONLY | O_CLOEXEC);
  if (file < 0 || write(file, text, strlen(text)) != (ssize_t)strlen(text)) die("%s", path);
  close(file);
}

/** How many namespaces of a kind one boundary or container engine may hold. The kernel counts them for the machine's user
 * as a whole, and every command needs some: one workspace may not take what the others' start with. */
static unsigned namespace_budget(void) {
  unsigned long all = 0;
  FILE *file = fopen("/proc/sys/user/max_user_namespaces", "re");
  if (file && fscanf(file, "%lu", &all) != 1) all = 0;
  if (file) fclose(file);
  return !all || all > 512 * 16 ? 512 : all < 16 * 16 ? 16 : (unsigned)(all / 16);
}

/** Sets that budget for the user namespace this process has just made. Its programs are never this namespace's root, and
 * one below it can't raise it. Where the system keeps its settings read-only there is none. */
static void limit_namespaces(unsigned budget) {
  const char *const kinds[] = { "user", "mnt", "pid", "net", "ipc", "uts", "cgroup", "time" };
  for (size_t index = 0; index < sizeof kinds / sizeof *kinds; index++) {
    char path[64];
    snprintf(path, sizeof path, "/proc/sys/user/max_%s_namespaces", kinds[index]);
    int file = open(path, O_WRONLY | O_CLOEXEC);
    if (file < 0) continue;
    dprintf(file, "%u\n", budget);
    close(file);
  }
}

static int enter_namespaces(void) {
  uid_t uid = geteuid();
  gid_t gid = getegid();
  unsigned budget = namespace_budget();
  if (unshare(CLONE_NEWUSER | CLONE_NEWPID | CLONE_NEWIPC)) return -1;
  limit_namespaces(budget);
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
    if (entries[index].kind == READ || entries[index].kind == LEND) allow_path(ruleset, entries[index].path, read, entries[index].optional, O_NOFOLLOW);
    if (entries[index].kind == WRITE) allow_path(ruleset, entries[index].path, write, entries[index].optional, O_NOFOLLOW);
    if (entries[index].kind == OWN && use_namespaces) allow_path(ruleset, entries[index].path, write, 1, O_NOFOLLOW);
    if (entries[index].kind == SHOW && use_namespaces) allow_path(ruleset, entries[index].path, read, 1, O_NOFOLLOW);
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

static struct sock_filter rules[192];
static unsigned short rule_count;
static void rule(struct sock_filter filter) {
  if (rule_count == sizeof rules / sizeof *rules) { errno = 0; die("too many system call rules"); }
  rules[rule_count++] = filter;
}
#define RULE(...) rule((struct sock_filter)__VA_ARGS__)

/** Rules for one kind of program: `refused` calls answer that they don't exist, a socket is of a family that stays on
 * this computer's network or in files, and `fcntl` and `fcntl64` take no lease on a file. An engine also makes packet
 * sockets, which see its own network alone: Docker announces a container's new hardware address through one. Without that
 * a container started in the place of another can't be reached until the old one's address is forgotten. */
static void rules_for(uint32_t arch, uint32_t socket_call, uint32_t fcntl_call, uint32_t fcntl64_call, const uint32_t *refused, size_t count) {
  const uint32_t controls[] = { fcntl_call, fcntl64_call };
  RULE(LOAD(arch));
  unsigned short skip = rule_count;
  RULE(BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, arch, 0, 0));
  RULE(LOAD(nr));
  if (arch == AUDIT_ARCH_X86_64) {
    RULE(BPF_JUMP(BPF_JMP | BPF_JGE | BPF_K, 0x40000000, 0, 1));
    RULE(ANSWER(SECCOMP_RET_ERRNO | ENOSYS));
  }
  for (size_t index = 0; index < count; index++) {
    RULE(BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, refused[index], 0, 1));
    RULE(ANSWER(SECCOMP_RET_ERRNO | ENOSYS));
  }
  for (int index = 0; index < 2; index++) {
    RULE(BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, controls[index], 0, 5));
    RULE(BPF_STMT(BPF_LD | BPF_W | BPF_ABS, offsetof(struct seccomp_data, args[1])));
    RULE(BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, 1024 /* F_SETLEASE */, 1, 0));
    RULE(BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, 1040 /* F_SETDELEG */, 0, 1));
    RULE(ANSWER(SECCOMP_RET_ERRNO | EINVAL));
    RULE(ANSWER(SECCOMP_RET_ALLOW));
  }
  RULE(BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, socket_call, 1, 0));
  RULE(ANSWER(SECCOMP_RET_ALLOW));
  RULE(BPF_STMT(BPF_LD | BPF_W | BPF_ABS, offsetof(struct seccomp_data, args[0])));
  const uint32_t families[] = { AF_UNIX, AF_INET, AF_INET6, AF_NETLINK, AF_PACKET };
  for (size_t index = 0; index < (as_engine ? 5 : 4); index++) {
    RULE(BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, families[index], 0, 1));
    RULE(ANSWER(SECCOMP_RET_ALLOW));
  }
  RULE(ANSWER(SECCOMP_RET_ERRNO | EAFNOSUPPORT));
  rules[skip].jf = (unsigned char)(rule_count - skip - 1);
}

/** What no program of a boundary may do, whatever else holds it. A virtual socket reaches a virtual machine's host (on
 * WSL, Windows). The kernel's keys are kept per user, not per boundary. io_uring makes sockets and connections without
 * a system call these rules see. fanotify watches whole folders by names no rule of Landlock covers. A lease has others
 * wait to open a file, and programs every project runs belong to this user. */
static int install_rules(void) {
  // add_key, request_key, keyctl, io_uring_setup, fanotify_init; for 32-bit x86 also socketcall, whose arguments no
  // filter can read.
#if defined(__x86_64__)
  // For a container engine, whose containers may hold every right in its own user namespace, also perf_event_open,
  // open_by_handle_at (a file by its number, not its name), bpf and userfaultfd.
  const uint32_t native[] = { 248, 249, 250, 425, 300, 298, 304, 321, 323 }, compatible[] = { 286, 287, 288, 425, 338, 102, 336, 342, 357, 374 };
  rules_for(AUDIT_ARCH_X86_64, SYS_socket, SYS_fcntl, SYS_fcntl, native, as_engine ? 9 : 5);
  rules_for(AUDIT_ARCH_I386, 359, 55, 221, compatible, as_engine ? 10 : 6);
#elif defined(__aarch64__)
  const uint32_t native[] = { 217, 218, 219, 425, 262, 241, 265, 280, 282 }, compatible[] = { 309, 310, 311, 425, 367, 364, 371, 386, 388 };
  rules_for(AUDIT_ARCH_AARCH64, SYS_socket, SYS_fcntl, SYS_fcntl, native, as_engine ? 9 : 5);
  rules_for(AUDIT_ARCH_ARM, 281, 55, 221, compatible, as_engine ? 9 : 5);
#endif
  RULE(ANSWER(SECCOMP_RET_ERRNO | ENOSYS));
  struct sock_fprog filter = { .len = rule_count, .filter = rules };
  return (int)syscall(SYS_seccomp, SECCOMP_SET_MODE_FILTER, 0, &filter);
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

/** Whether the file `place` holds open lies beneath a path of the policy: one to write, or to read with `reading`. */
static int in_boundary(int place, int reading) {
  if (use_namespaces) return 1;
  char link[64], path[4096];
  snprintf(link, sizeof link, "/proc/self/fd/%d", place);
  ssize_t length = readlink(link, path, sizeof path - 1);
  if (length <= 0) return 0;
  path[length] = 0;
  for (size_t index = 0; index < entry_count; index++) {
    if (entries[index].kind != WRITE && !(reading && (entries[index].kind == READ || entries[index].kind == LEND))) continue;
    size_t size = strlen(entries[index].path);
    if (!strncmp(path, entries[index].path, size) && (path[size] == '/' || !path[size])) return 1;
  }
  return 0;
}

/** Where the file `place` holds open lies in its file system, whatever folder shows it: its name in the view it was opened
 * in, with the place of its mount there exchanged for what that mount shows (`list`, a program's `mountinfo`). Returns 0
 * when the list doesn't have it. */
static int file_system_path(int place, const char *list, char *found, size_t size) {
  char path[4096], line[8448], shows[4096], at[4096];
  snprintf(path, sizeof path, "/proc/self/fdinfo/%d", place);
  int wanted = -1, mount;
  FILE *file = fopen(path, "re");
  while (file && fgets(line, sizeof line, file)) if (sscanf(line, "mnt_id: %d", &wanted) == 1) break;
  if (file) fclose(file);
  snprintf(line, sizeof line, "/proc/self/fd/%d", place);
  ssize_t length = readlink(line, path, sizeof path - 1);
  if (wanted < 0 || length <= 0) return 0;
  path[length] = 0;
  int known = 0;
  file = fopen(list, "re");
  while (file && !known && fgets(line, sizeof line, file)) known = sscanf(line, "%d %*d %*s %4095s %4095s", &mount, shows, at) == 3 && mount == wanted;
  if (file) fclose(file);
  if (!known) return 0;
  // The list writes a space, a tab, a line's end and a backslash as `\` and three octal digits.
  char *const names[] = { shows, at };
  for (int index = 0; index < 2; index++) {
    char *to = names[index];
    for (const char *from = names[index]; *from; to++) {
      if (*from == '\\' && from[1] && from[2] && from[3]) { *to = (char)((from[1] - '0') * 64 + (from[2] - '0') * 8 + from[3] - '0'); from += 4; }
      else *to = *from++;
    }
    *to = 0;
  }
  size_t skipped = strcmp(at, "/") ? strlen(at) : 0;
  if (strncmp(path, at, skipped) || (path[skipped] && path[skipped] != '/')) return 0;
  int written = snprintf(found, size, "%s%s", strcmp(shows, "/") ? shows : "", path + skipped);
  return written > 0 && (size_t)written < size;
}

/** What follows `folder` in `path`, from its slash; NULL where `path` isn't beneath it. */
static const char *beneath(const char *path, const char *folder) {
  size_t size = strcmp(folder, "/") ? strlen(folder) : 0;
  return !strncmp(path, folder, size) && path[size] == '/' ? path + size : NULL;
}

/** Whether the socket file `place` holds open, for process `pid`, is in a folder of the workspace's or in one lent to it.
 * Every other folder it can read may hold a daemon's. A program can show one folder at the place of another in a view of
 * its own, so neither its name there nor that view's list of mounts settles it: they only say where to look, and the same
 * file has to stand there in this process's view. */
static int own_socket(int place, uint32_t pid) {
  char link[64], path[4096], shown[4096], folder_shown[4096];
  struct stat asked, there;
  snprintf(link, sizeof link, "/proc/self/fd/%d", place);
  ssize_t length = readlink(link, path, sizeof path - 1);
  if (length <= 0 || fstat(place, &asked)) return 0;
  path[length] = 0;
  snprintf(link, sizeof link, "/proc/%u/mountinfo", pid);
  // By its name first, as nearly every program has it.
  for (int by_mount = 0; by_mount < 2; by_mount++) {
    if (by_mount && !file_system_path(place, link, shown, sizeof shown)) return 0;
    for (size_t index = 0; index < entry_count; index++) {
      const struct entry *entry = &entries[index];
      if (entry->kind != WRITE && entry->kind != LEND && entry->kind != TEMP) continue;
      int folder = open(entry->path, O_PATH | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC);
      if (folder < 0) continue;
      const char *names[3] = { NULL, NULL, NULL };
      if (!by_mount) {
        names[0] = beneath(path, entry->path);
        if (entry->kind == TEMP) { names[1] = beneath(path, "/tmp"); names[2] = beneath(path, "/var/tmp"); }
      } else if (file_system_path(folder, "/proc/self/mountinfo", folder_shown, sizeof folder_shown)) names[0] = beneath(shown, folder_shown);
      int same = 0;
      for (int name = 0; name < 3 && !same; name++) {
        int found = names[name] ? open_beneath(folder, names[name], O_NOFOLLOW) : -1;
        same = found >= 0 && !fstat(found, &there) && there.st_dev == asked.st_dev && there.st_ino == asked.st_ino;
        if (found >= 0) close(found);
      }
      close(folder);
      if (same) return 1;
    }
  }
  return 0;
}

/** The process that thread `pid` belongs to; 0 when it is gone. */
static int thread_group(uint32_t pid) {
  char path[64], line[256];
  snprintf(path, sizeof path, "/proc/%u/status", pid);
  FILE *status = fopen(path, "re");
  int group = 0;
  while (status && fgets(line, sizeof line, status)) if (sscanf(line, "Tgid: %d", &group) == 1) break;
  if (status) fclose(status);
  return group;
}

/** This process's own copy of a descriptor of process `group`, or a negative error. */
static int copy_descriptor(int group, int descriptor) {
  int process = (int)syscall(NR_pidfd_open, group, 0);
  if (process < 0) return -EACCES;
  int copy = (int)syscall(NR_pidfd_getfd, process, descriptor, 0);
  int error = errno;
  close(process);
  return copy < 0 ? -error : copy;
}

/** `place`: the socket file it goes to, held open; -1 for another kind. */
struct connection { int socket, place; struct sockaddr_storage address; socklen_t size; };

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
  connection->socket = copy_descriptor(thread_group(request->pid), (int)request->data.args[0]);
  if (connection->socket < 0) return connection->socket;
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
  int error = errno;
  close(base);
  if (place < 0) return -error;
  if (!own_socket(place, request->pid)) { close(place); return -EACCES; }
  // The file just checked, whatever its name leads to now. It stays open for the connection.
  connection->place = place;
  struct sockaddr_un direct = { .sun_family = AF_UNIX };
  snprintf(direct.sun_path, sizeof direct.sun_path, "/proc/self/fd/%d", place);
  memset(address, 0, sizeof *address);
  memcpy(address, &direct, sizeof direct);
  connection->size = sizeof direct;
  return 0;
}

// ---- Calls Landlock has no rule for ----

/** What a call changes, watches or signals. */
enum subject { MODE, OWNER, TIMES, TIMEVALS, SECONDS, SET_ATTRIBUTE, REMOVE_ATTRIBUTE, WATCH, SIGNAL, THREAD, DESCRIPTOR, PROCESS, PRIORITY, IO_PRIORITY };
/** `folder`, `path`, `value`, `flags`: the arguments that hold them, -1 for none. Without a path `folder` is the open
 * file itself; of a call on a process, `folder` is its number. */
struct call { int number; enum subject subject; signed char folder, path, value, flags; int nofollow; };
/** Without a file view and a process list of its own a program finds every file and process of the machine's user, and
 * no file has to be opened for these. Each waits until this process has looked at what it names. */
static const struct call calls[] = {
  { SYS_fchmod, MODE, 0, -1, 1, -1, 0 }, { SYS_fchmodat, MODE, 0, 1, 2, -1, 0 }, { 452 /* fchmodat2 */, MODE, 0, 1, 2, 3, 0 },
  { SYS_fchown, OWNER, 0, -1, 1, -1, 0 }, { SYS_fchownat, OWNER, 0, 1, 2, 4, 0 },
  { SYS_utimensat, TIMES, 0, 1, 2, 3, 0 },
  { SYS_setxattr, SET_ATTRIBUTE, -1, 0, 1, -1, 0 }, { SYS_lsetxattr, SET_ATTRIBUTE, -1, 0, 1, -1, 1 }, { SYS_fsetxattr, SET_ATTRIBUTE, 0, -1, 1, -1, 0 },
  { SYS_removexattr, REMOVE_ATTRIBUTE, -1, 0, 1, -1, 0 }, { SYS_lremovexattr, REMOVE_ATTRIBUTE, -1, 0, 1, -1, 1 }, { SYS_fremovexattr, REMOVE_ATTRIBUTE, 0, -1, 1, -1, 0 },
  { SYS_inotify_add_watch, WATCH, -1, 1, 2, -1, 0 },
  { SYS_kill, SIGNAL, 0, -1, 1, -1, 0 }, { SYS_tkill, THREAD, 0, -1, -1, -1, 0 }, { SYS_tgkill, THREAD, 0, -1, -1, -1, 0 },
  { SYS_rt_sigqueueinfo, THREAD, 0, -1, -1, -1, 0 }, { SYS_rt_tgsigqueueinfo, THREAD, 0, -1, -1, -1, 0 }, { 424 /* pidfd_send_signal */, DESCRIPTOR, 0, -1, 1, -1, 0 },
  { SYS_prlimit64, PROCESS, 0, -1, -1, -1, 0 }, { SYS_sched_setparam, PROCESS, 0, -1, -1, -1, 0 }, { SYS_sched_setscheduler, PROCESS, 0, -1, -1, -1, 0 },
  { SYS_sched_setaffinity, PROCESS, 0, -1, -1, -1, 0 }, { SYS_sched_setattr, PROCESS, 0, -1, -1, -1, 0 },
  { SYS_setpriority, PRIORITY, 1, -1, -1, -1, 0 }, { SYS_ioprio_set, IO_PRIORITY, 1, -1, -1, -1, 0 },
#if defined(__x86_64__)
  { SYS_chmod, MODE, -1, 0, 1, -1, 0 }, { SYS_chown, OWNER, -1, 0, 1, -1, 0 }, { SYS_lchown, OWNER, -1, 0, 1, -1, 1 },
  { SYS_utime, SECONDS, -1, 0, 1, -1, 0 }, { SYS_utimes, TIMEVALS, -1, 0, 1, -1, 0 }, { SYS_futimesat, TIMEVALS, 0, 1, 2, -1, 0 },
#endif
};
#define CALLS (sizeof calls / sizeof *calls)

/** Installs the filter and returns its notification descriptor. `connect` waits for this program's parent, and without a
 * private view so do `calls`. A datagram Unix socket names its destination on each message, which no filter can read:
 * none can be made. */
static int install_filter(void) {
  rule_count = 0;
  RULE(LOAD(arch));
  RULE(BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, NATIVE_ARCH, 1, 0));
  RULE(ANSWER(SECCOMP_RET_ERRNO | ENOSYS));
  RULE(LOAD(nr));
#if defined(__x86_64__)
  RULE(BPF_JUMP(BPF_JMP | BPF_JGE | BPF_K, 0x40000000, 0, 1));
  RULE(ANSWER(SECCOMP_RET_ERRNO | ENOSYS));
#endif
  RULE(BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, SYS_connect, 0, 1));
  RULE(ANSWER(SECCOMP_RET_USER_NOTIF));
  if (!use_namespaces) {
    for (size_t index = 0; index < CALLS; index++) {
      int own = calls[index].subject == PROCESS;
      RULE(BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, (uint32_t)calls[index].number, 0, own ? 4 : 1));
      if (own) {
        // 0 is the caller itself.
        RULE(BPF_STMT(BPF_LD | BPF_W | BPF_ABS, offsetof(struct seccomp_data, args[0])));
        RULE(BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, 0, 0, 1));
        RULE(ANSWER(SECCOMP_RET_ALLOW));
      }
      RULE(ANSWER(SECCOMP_RET_USER_NOTIF));
    }
    // setxattrat, removexattrat and file_setattr, whose arguments are more than one call's: programs fall back.
    const uint32_t newer[] = { 463, 466, 469 };
    for (size_t index = 0; index < sizeof newer / sizeof *newer; index++) {
      RULE(BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, newer[index], 0, 1));
      RULE(ANSWER(SECCOMP_RET_ERRNO | ENOSYS));
    }
    // A file's flags change through one opened to read. A descriptor's owner is sent a signal by the kernel.
    const uint32_t controls[] = { 0x40086602 /* FS_IOC_SETFLAGS */, 0x40046602, 0x401c5820 /* FS_IOC_FSSETXATTR */, 0x40806685 /* FS_IOC_ENABLE_VERITY */, 0x8901 /* FIOSETOWN */, 0x8902 /* SIOCSPGRP */ };
    const uint32_t owners[] = { 8 /* F_SETOWN */, 15 /* F_SETOWN_EX */ };
    const struct { uint32_t number; const uint32_t *values; size_t count; } refused[] = { { SYS_ioctl, controls, 6 }, { SYS_fcntl, owners, 2 } };
    for (size_t index = 0; index < 2; index++) {
      RULE(BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, refused[index].number, 0, (unsigned char)(refused[index].count * 2 + 2)));
      RULE(BPF_STMT(BPF_LD | BPF_W | BPF_ABS, offsetof(struct seccomp_data, args[1])));
      for (size_t value = 0; value < refused[index].count; value++) {
        RULE(BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, refused[index].values[value], 0, 1));
        RULE(ANSWER(SECCOMP_RET_ERRNO | EPERM));
      }
      RULE(ANSWER(SECCOMP_RET_ALLOW));
    }
  }
  RULE(BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, SYS_socket, 2, 0));
  RULE(BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, SYS_socketpair, 1, 0));
  RULE(ANSWER(SECCOMP_RET_ALLOW));
  RULE(BPF_STMT(BPF_LD | BPF_W | BPF_ABS, offsetof(struct seccomp_data, args[0])));
  RULE(BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, AF_UNIX, 1, 0));
  RULE(ANSWER(SECCOMP_RET_ALLOW));
  RULE(BPF_STMT(BPF_LD | BPF_W | BPF_ABS, offsetof(struct seccomp_data, args[1])));
  RULE(BPF_STMT(BPF_ALU | BPF_AND | BPF_K, 0xf));
  // The kernel makes a datagram socket of an AF_UNIX SOCK_RAW.
  RULE(BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, SOCK_DGRAM, 1, 0));
  RULE(BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, SOCK_RAW, 0, 1));
  RULE(ANSWER(SECCOMP_RET_ERRNO | EACCES));
  RULE(ANSWER(SECCOMP_RET_ALLOW));
  struct sock_fprog filter = { .len = rule_count, .filter = rules };
  return (int)syscall(SYS_seccomp, SECCOMP_SET_MODE_FILTER, SECCOMP_FILTER_FLAG_NEW_LISTENER, &filter);
}

/** Copies the text at `address`, or `size` bytes where `text` is 0. Returns 0 or a negative error. */
static int read_memory(uint32_t pid, uint64_t address, char *copy, size_t size, int text) {
  char path[64];
  snprintf(path, sizeof path, "/proc/%u/mem", pid);
  int memory = open(path, O_RDONLY | O_CLOEXEC);
  if (memory < 0) return -EACCES;
  int error = text ? -ENAMETOOLONG : 0;
  for (size_t done = 0; done < size;) {
    // Text may end just before memory that can't be read.
    size_t part = 4096 - (size_t)((address + done) & 4095);
    if (part > size - done) part = size - done;
    ssize_t got = pread(memory, copy + done, part, (off_t)(address + done));
    if (got <= 0) { error = -EFAULT; break; }
    if (text && memchr(copy + done, 0, (size_t)got)) { error = 0; break; }
    done += (size_t)got;
  }
  close(memory);
  return error;
}

/** The descriptor the program names as a file of `/proc`, where this process's `/proc/self` would be another; -1 for any
 * other name. `rest`: what follows it. */
static int named_descriptor(char *name, int group, char **rest) {
  char own[64];
  snprintf(own, sizeof own, "/proc/%d/fd/", group);
  const char *const folders[] = { "/proc/self/fd/", "/proc/thread-self/fd/", "/dev/fd/", own };
  for (size_t index = 0; index < 4; index++) {
    size_t length = strlen(folders[index]);
    if (strncmp(name, folders[index], length) || name[length] < '0' || name[length] > '9') continue;
    char *end;
    long descriptor = strtol(name + length, &end, 10);
    if ((*end && *end != '/') || descriptor > 0x7fffffff) return -1;
    while (*end == '/') end++;
    *rest = end;
    return (int)descriptor;
  }
  return -1;
}

/** Opens the file `request` names, its name copied once, as the program would find it: whatever takes the name later,
 * this stays the file. Returns a negative error. */
static int open_named(const struct seccomp_notif *request, const struct call *call, int group) {
  const uint64_t *arguments = request->data.args;
  int flags = call->flags < 0 ? 0 : (int)arguments[call->flags];
  int nofollow = call->nofollow || flags & AT_SYMLINK_NOFOLLOW || (call->subject == WATCH && arguments[call->value] & 0x02000000 /* IN_DONT_FOLLOW */);
  int folder = call->folder < 0 ? AT_FDCWD : (int)arguments[call->folder];
  if (call->path < 0 || (!arguments[call->path] && (call->subject == TIMES || call->subject == TIMEVALS))) return copy_descriptor(group, folder);
  char name[4096], path[64], *rest = name;
  int error = read_memory(request->pid, arguments[call->path], name, sizeof name, 1);
  if (error) return error;
  if (!name[0] && !(flags & AT_EMPTY_PATH)) return -ENOENT;
  int descriptor = named_descriptor(name, group, &rest), base;
  if (descriptor >= 0) base = copy_descriptor(group, descriptor);
  else if (name[0] != '/' && folder != AT_FDCWD) base = copy_descriptor(group, folder);
  else {
    snprintf(path, sizeof path, name[0] == '/' ? "/proc/%u/root" : "/proc/%u/cwd", request->pid);
    base = open(path, O_PATH | O_DIRECTORY | O_CLOEXEC);
    if (base < 0) return -EACCES;
  }
  if (base < 0 || !*rest) return base;
  struct open_how_v0 how = { .flags = O_PATH | O_CLOEXEC | (nofollow ? O_NOFOLLOW : 0), .resolve = RESOLVE_NO_MAGICLINKS_FLAG | (*rest == '/' ? 0x10 /* RESOLVE_IN_ROOT */ : 0) };
  int place = (int)syscall(NR_openat2, base, rest, &how, sizeof how);
  error = errno;
  close(base);
  return place < 0 ? -error : place;
}

/** Does what `call` asks to the file it names, if that is the workspace's to change, or to see for a watch. */
static int change_file(int listener, const struct seccomp_notif *request, const struct call *call, int64_t *value) {
  const uint64_t *arguments = request->data.args;
  int group = thread_group(request->pid), error = 0, instance = -1;
  int place = open_named(request, call, group);
  if (place < 0) return place;
  struct stat info;
  int opened = fcntl(place, F_GETFL);
  // Landlock let the program open it to write.
  int writing = !(opened & O_PATH) && (opened & O_ACCMODE) != O_RDONLY && !fstat(place, &info) && S_ISREG(info.st_mode);
  // The program has no more rights than its user, which this process may have.
  if (!writing && !in_boundary(place, call->subject == WATCH)) error = call->subject == WATCH ? -EACCES : -EPERM;
  else if (call->subject != WATCH && (fstat(place, &info) || info.st_uid != geteuid())) error = -EPERM;
  char at[64], name[256] = { 0 }, *content = NULL;
  snprintf(at, sizeof at, "/proc/self/fd/%d", place);
  struct timespec times[2] = { 0 };
  long pairs[4] = { 0 };
  uint64_t given = arguments[call->value];
  if (!error && given && call->subject >= TIMES && call->subject <= SECONDS) {
    error = read_memory(request->pid, given, (char *)pairs, call->subject == SECONDS ? sizeof pairs / 2 : sizeof pairs, 0);
    for (int index = 0; index < 2 && !error; index++) {
      if (call->subject == SECONDS) { times[index].tv_sec = pairs[index]; continue; }
      long part = pairs[index * 2 + 1];
      if (call->subject == TIMEVALS && (part < 0 || part > 999999)) error = -EINVAL;
      times[index].tv_sec = pairs[index * 2];
      times[index].tv_nsec = call->subject == TIMEVALS ? part * 1000 : part;
    }
  }
  size_t size = call->subject == SET_ATTRIBUTE ? (size_t)arguments[call->value + 2] : 0;
  if (!error && (call->subject == SET_ATTRIBUTE || call->subject == REMOVE_ATTRIBUTE)) {
    error = read_memory(request->pid, given, name, sizeof name, 1);
    if (error == -ENAMETOOLONG) error = -ERANGE;
    if (!error && strncmp(name, "user.", 5) && strncmp(name, "system.posix_acl_", 17)) error = -EPERM;
    if (!error && size > 65536) error = -E2BIG;
    if (!error && size && !(content = malloc(size))) error = -ENOMEM;
    if (!error && size) error = read_memory(request->pid, arguments[call->value + 1], content, size, 0);
  }
  if (!error && call->subject == WATCH && (instance = copy_descriptor(group, (int)arguments[0])) < 0) error = instance;
  // Still the same program: a process that ended could have left its number to another.
  if (!error && ioctl(listener, SECCOMP_IOCTL_NOTIF_ID_VALID, &request->id)) error = -EACCES;
  if (!error) {
    long result = 0;
    switch (call->subject) {
      case MODE: result = chmod(at, (mode_t)given & 07777); break;
      case OWNER: {
        uid_t user = (uid_t)given;
        gid_t owner = (gid_t)arguments[call->value + 1], groups[256];
        int count = getgroups(256, groups), member = owner == (gid_t)-1 || owner == getegid() || owner == info.st_gid;
        for (int index = 0; index < count; index++) member |= groups[index] == owner;
        errno = EPERM;
        result = (user != (uid_t)-1 && user != geteuid()) || !member ? -1 : fchownat(place, "", user, owner, AT_EMPTY_PATH);
        break;
      }
      case SET_ATTRIBUTE: result = syscall(SYS_setxattr, at, name, content, size, (int)arguments[call->value + 3]); break;
      case REMOVE_ATTRIBUTE: result = syscall(SYS_removexattr, at, name); break;
      case WATCH: result = syscall(SYS_inotify_add_watch, instance, at, (uint32_t)given & ~0x02000000u); break;
      default: result = syscall(SYS_utimensat, AT_FDCWD, at, given ? times : NULL, 0); break;
    }
    if (result < 0) error = -errno;
    else *value = result;
  }
  free(content);
  if (instance >= 0) close(instance);
  close(place);
  return error;
}

/** The parent and process group of `pid`; 0 when it is gone. */
static int process_of(int pid, int *parent, int *group) {
  char path[64], text[512];
  snprintf(path, sizeof path, "/proc/%d/stat", pid);
  int file = open(path, O_RDONLY | O_CLOEXEC);
  if (file < 0) return 0;
  ssize_t size = read(file, text, sizeof text - 1);
  close(file);
  if (size <= 0) return 0;
  text[size] = 0;
  char *end = strrchr(text, ')');
  return end && sscanf(end + 1, " %*c %d %d", parent, group) == 2;
}

/** Whether `pid` runs in this boundary: this process is an ancestor of all that does, and takes in its orphans. */
static int runs_here(int pid) {
  int parent, group;
  for (int depth = 0; depth < 4096 && pid > 1 && process_of(pid, &parent, &group); depth++) {
    if (parent == getpid()) return 1;
    pid = parent;
  }
  return 0;
}

/** Signals process `pid`, or, negative, each process of the boundary in that group (-1: each but the caller). */
static int send_signal(int caller, int pid, int signal) {
  if (pid > 0) {
    // Held open, so its number can't pass to another between the look and the signal.
    int process = (int)syscall(NR_pidfd_open, pid, 0);
    if (process < 0) return -errno;
    int error = !runs_here(pid) ? -EPERM : syscall(424, process, signal, NULL, 0) ? -errno : 0;
    close(process);
    return error;
  }
  int parent, group, wanted = -pid, error = -ESRCH;
  if (!pid && !process_of(caller, &parent, &wanted)) return -ESRCH;
  DIR *processes = opendir("/proc");
  if (!processes) return -EPERM;
  for (struct dirent *entry; (entry = readdir(processes));) {
    int each = atoi(entry->d_name);
    if (each <= 0 || !process_of(each, &parent, &group) || (pid == -1 ? each == caller : group != wanted)) continue;
    int answer = send_signal(caller, each, signal);
    if (!answer || error == -ESRCH) error = answer;
  }
  closedir(processes);
  return error;
}

/** Answers a call on a process. `pass`: the call goes on as it is, which is only for one that names what it means in the
 * call itself, not in memory the program could change. */
static int reach_process(int listener, const struct seccomp_notif *request, const struct call *call, int *pass) {
  const uint64_t *arguments = request->data.args;
  int group = thread_group(request->pid), named = (int)arguments[call->folder];
  char path[64];
  struct stat theirs, ours;
  snprintf(path, sizeof path, "/proc/%u/ns/pid", request->pid);
  if (stat(path, &theirs) || stat("/proc/self/ns/pid", &ours)) return -EPERM;
  // A program with a process list of its own names what is in it, by other numbers.
  int own = theirs.st_ino != ours.st_ino;
  if (call->subject == DESCRIPTOR) {
    int process = copy_descriptor(group, named), pid = 0;
    if (process < 0) return process;
    snprintf(path, sizeof path, "/proc/self/fdinfo/%d", process);
    FILE *info = fopen(path, "re");
    char line[256];
    while (info && fgets(line, sizeof line, info)) if (sscanf(line, "Pid: %d", &pid) == 1) break;
    if (info) fclose(info);
    int error = ioctl(listener, SECCOMP_IOCTL_NOTIF_ID_VALID, &request->id) || !runs_here(pid) ? -EPERM : syscall(424, process, (int)arguments[call->value], NULL, 0) ? -errno : 0;
    close(process);
    return error;
  }
  if (call->subject == PRIORITY && arguments[0] != 0 /* PRIO_PROCESS */) return -EPERM;
  if (call->subject == IO_PRIORITY && arguments[0] != 1 /* IOPRIO_WHO_PROCESS */) return -EPERM;
  if (!own && call->subject == SIGNAL) return ioctl(listener, SECCOMP_IOCTL_NOTIF_ID_VALID, &request->id) ? -EPERM : send_signal(group, named, (int)arguments[call->value]);
  // A thread is found by its number too.
  if (own || named == group || named == (int)request->pid || (!named && call->subject >= PROCESS) || (named > 0 && runs_here(named))) { *pass = 1; return 0; }
  snprintf(path, sizeof path, "/proc/%d", named);
  return named > 0 && !access(path, F_OK) ? -EPERM : -ESRCH;
}

/** Answers one waiting call. A connection is made from a process of its own, so one that blocks holds up no other. */
static void answer(int listener) {
  struct seccomp_notif request = { 0 };
  if (ioctl(listener, SECCOMP_IOCTL_NOTIF_RECV, &request)) return;
  struct seccomp_notif_resp response = { .id = request.id };
  for (size_t index = 0; index < CALLS; index++) {
    if (calls[index].number != request.data.nr) continue;
    int pass = 0;
    if (calls[index].subject >= SIGNAL) response.error = reach_process(listener, &request, &calls[index], &pass);
    else {
      int64_t value = 0;
      response.error = change_file(listener, &request, &calls[index], &value);
      response.val = response.error ? 0 : value;
    }
    if (pass) response.flags = SECCOMP_USER_NOTIF_FLAG_CONTINUE;
    ioctl(listener, SECCOMP_IOCTL_NOTIF_SEND, &response);
    return;
  }
  struct connection connection = { .socket = -1, .place = -1 };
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
  if (connection.socket >= 0) close(connection.socket);
  if (connection.place >= 0) close(connection.place);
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

/** Waits for `child`, reaping whatever else ends, answering connections on `listener` and passing on the signals
 * `client` sends (-1: none), and returns how it ended. A client that goes away ends the child. */
static int wait_for(pid_t child, int listener, int client) {
  sigset_t blocked, open;
  int polling = listener >= 0 || client >= 0;
  if (polling) {
    struct sigaction action = { .sa_handler = on_child };
    sigaction(SIGCHLD, &action, NULL);
    sigemptyset(&blocked);
    sigaddset(&blocked, SIGCHLD);
    sigprocmask(SIG_BLOCK, &blocked, &open);
  }
  for (;;) {
    int status;
    pid_t ended = waitpid(-1, &status, polling ? WNOHANG : 0);
    if (ended == child) return status;
    if (ended > 0) continue;
    if (ended < 0 && errno == ECHILD) return 125 << 8;
    if (!polling) continue;
    struct pollfd waiting[] = { { .fd = listener, .events = POLLIN }, { .fd = client, .events = POLLIN } };
    if (ppoll(waiting, 2, NULL, &open) > 0) {
      if (waiting[0].revents & POLLIN) answer(listener);
      else if (waiting[0].revents & (POLLHUP | POLLERR)) listener = -1;
      if (waiting[1].revents) {
        char byte;
        if (recv(client, &byte, 1, MSG_DONTWAIT) == 1) kill(child, byte);
        else { kill(child, SIGKILL); client = -1; }
      }
      if (listener < 0 && client < 0) { polling = 0; sigprocmask(SIG_SETMASK, &open, NULL); }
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
  if (!child) { prctl(PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0); _exit(install_rules() ? 1 : install_filter() >= 0 ? 0 : errno == EBUSY ? 3 : 2); }
  waitpid(child, &status, 0);
  // Without system call rules there is no boundary at all.
  int rules = WIFEXITED(status) && WEXITSTATUS(status) != 1;
  // The kernel gives a process one such watcher: whoever started this one has it already.
  int watched = WIFEXITED(status) && WEXITSTATUS(status) == 3;
  printf("{\"namespaces\":%s,\"landlock\":%d,\"sockets\":%s,\"watched\":%s}\n", namespaces && rules ? "true" : "false", rules ? abi : 0, status == 0 ? "true" : "false", watched ? "true" : "false");
  return 0;
}

/** What a boundary runs, and where. `stdio`: descriptors for its standard ones, -1 to keep this process's. `client`:
 * the connection it was asked for on, or -1. */
struct program { char **argv, **env; const char *cwd; int stdio[3]; int client; };

/** Runs `program` inside the boundary and returns its exit code. `enter` builds the view its first process moves into;
 * without one this process stands in the view already. */
static int run_program(const struct program *program, void (*enter)(void)) {
  int channel[2] = { -1, -1 };
  if (use_sockets && socketpair(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC, 0, channel)) die("channel");
  pid_t parent = getpid();
  pid_t child = fork();
  if (child < 0) die("process");
  if (!child) {
    // The boundary ends with this process, however that ends.
    prctl(PR_SET_PDEATHSIG, SIGKILL, 0, 0, 0);
    // A session of its own: /dev/tty is the terminal of whoever started this process.
    if (setsid() < 0) die("session");
    if (!use_namespaces && getppid() != parent) _exit(125);
    if (use_namespaces) {
      if (enter) enter();
      pid_t inner = fork();
      if (inner < 0) die("process");
      if (inner) {
        // The first process of the boundary's process list reaps its orphans; its end is the end of all of them.
        close_handed(-1);
        close(2);
        for (int index = 0; index < 3; index++) if (program->stdio[index] >= 0) close(program->stdio[index]);
        main_child = inner;
        forward_signals();
        _exit(exit_code(wait_for(inner, -1, -1)));
      }
    }
    for (int index = 0; index < 3; index++) if (program->stdio[index] >= 0 && dup2(program->stdio[index], index) < 0) die("standard streams");
    if (chdir(program->cwd)) die("%s is outside this workspace's sandbox", program->cwd);
    drop_privileges();
    if (use_landlock) apply_landlock();
    if (install_rules()) die("system call rules");
    if (use_sockets) {
      int listener = install_filter();
      if (listener < 0 || send_descriptor(channel[1], listener)) die("connection filter");
      close(listener);
    }
    environ = program->env;
    execvp(program->argv[0], program->argv);
    fprintf(stderr, "%s: %s\n", program->argv[0], strerror(errno));
    _exit(errno == ENOENT ? 127 : 126);
  }
  close_handed(channel[0]);
  for (int index = 0; index < 3; index++) if (program->stdio[index] >= 0) close(program->stdio[index]);
  int listener = -1;
  if (use_sockets) {
    close(channel[1]);
    listener = receive_descriptor(channel[0]);
    close(channel[0]);
  }
  close(2);
  main_child = child;
  forward_signals();
  int status = wait_for(child, listener, program->client);
  end_children();
  return exit_code(status);
}

// ---- One boundary for many programs ----
//
// `--serve SOCKET POLICY` builds the view once and runs each program `--join` asks for in it: with a process list and
// rules of its own, ended with everything it started, and with the folders that request names besides. Whoever can open
// the socket is trusted, so it lies outside every boundary.

/** Makes a socket for the file `path` and its address. An address holds 107 characters, and a person's home folder can
 * be longer than what is left of them: a longer path is named by its folder, which `folder` then holds open. */
static int unix_socket(const char *path, struct sockaddr_un *address, int *folder) {
  *address = (struct sockaddr_un){ .sun_family = AF_UNIX };
  *folder = -1;
  if (strlen(path) < sizeof address->sun_path) strcpy(address->sun_path, path);
  else {
    const char *name = strrchr(path, '/');
    char parent[4096];
    if (!name || name == path || (size_t)(name - path) >= sizeof parent || strlen(name) > 64) { errno = ENAMETOOLONG; die("%s", path); }
    memcpy(parent, path, (size_t)(name - path));
    parent[name - path] = 0;
    *folder = open(parent, O_PATH | O_DIRECTORY | O_CLOEXEC);
    if (*folder < 0) die("%s", parent);
    snprintf(address->sun_path, sizeof address->sun_path, "/proc/self/fd/%d%s", *folder, name);
  }
  int made = socket(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC, 0);
  if (made < 0) die("socket");
  return made;
}

static int listen_at(const char *path) {
  struct sockaddr_un address;
  int folder, server = unix_socket(path, &address, &folder);
  unlink(path);
  if (bind(server, (struct sockaddr *)&address, sizeof address) || chmod(path, 0600) || listen(server, 511)) die("%s", path);
  if (folder >= 0) close(folder);
  return server;
}

static int transfer(int channel, char *data, size_t size, int sending) {
  while (size) {
    ssize_t moved = sending ? send(channel, data, size, MSG_NOSIGNAL) : recv(channel, data, size, 0);
    if (moved < 0 && errno == EINTR) continue;
    if (moved <= 0) return -1;
    data += moved;
    size -= (size_t)moved;
  }
  return 0;
}

struct request_head { uint32_t size, arguments, variables, extras; };

static int joined = -1;
static void pass_signal(int signal) { char byte = (char)signal; send(joined, &byte, 1, MSG_NOSIGNAL); }

/** `--join SOCKET FOLDER [--extra LINE]... -- PROGRAM ARG...`: has the boundary at `SOCKET` run the program in `FOLDER`
 * with this process's streams and environment, and ends as it does. The folder is entered inside alone: a link there
 * may lead anywhere. */
static int join_boundary(int argc, char **argv) {
  int index = 4, extras = 0;
  for (; index + 1 < argc && !strcmp(argv[index], "--extra"); index += 2) extras++;
  errno = 0;
  if (index + 1 >= argc || strcmp(argv[index], "--")) die("usage: launcher --join SOCKET FOLDER [--extra LINE]... -- PROGRAM ARG...");
  char **program = &argv[index + 1];
  struct request_head head = { .extras = (uint32_t)extras };
  char *payload = NULL;
  size_t size = 0;
  FILE *stream = open_memstream(&payload, &size);
  if (!stream) die("memory");
  fwrite(argv[3], 1, strlen(argv[3]) + 1, stream);
  for (; *program; program++, head.arguments++) fwrite(*program, 1, strlen(*program) + 1, stream);
  for (char **variable = environ; *variable; variable++, head.variables++) fwrite(*variable, 1, strlen(*variable) + 1, stream);
  for (int extra = 0; extra < extras; extra++) { const char *line = argv[5 + 2 * extra]; fwrite(line, 1, strlen(line) + 1, stream); }
  if (fclose(stream)) die("memory");
  if (size > UINT32_MAX) { errno = E2BIG; die("arguments"); }
  head.size = (uint32_t)size;

  struct sockaddr_un address;
  int folder;
  joined = unix_socket(argv[2], &address, &folder);
  if (connect(joined, (struct sockaddr *)&address, sizeof address)) die("reaching the boundary at %s", argv[2]);
  if (folder >= 0) close(folder);
  int streams[3] = { 0, 1, 2 };
  char control[CMSG_SPACE(sizeof streams)] = { 0 };
  struct iovec data = { &head, sizeof head };
  struct msghdr message = { .msg_iov = &data, .msg_iovlen = 1, .msg_control = control, .msg_controllen = sizeof control };
  struct cmsghdr *header = CMSG_FIRSTHDR(&message);
  header->cmsg_level = SOL_SOCKET; header->cmsg_type = SCM_RIGHTS; header->cmsg_len = CMSG_LEN(sizeof streams);
  memcpy(CMSG_DATA(header), streams, sizeof streams);
  if (sendmsg(joined, &message, MSG_NOSIGNAL) != (ssize_t)sizeof head || transfer(joined, payload, size, 1)) die("asking the boundary");
  struct sigaction action = { .sa_handler = pass_signal, .sa_flags = SA_RESTART };
  const int signals[] = { SIGTERM, SIGINT, SIGHUP, SIGQUIT };
  for (size_t each = 0; each < sizeof signals / sizeof *signals; each++) sigaction(signals[each], &action, NULL);
  // Readers of the program's output see its end, not this process's.
  close(0); close(1); close(2);
  unsigned char code;
  return transfer(joined, (char *)&code, 1, 0) ? 125 : code;
}

static int view_namespace = -1;

/** Keeps the view built once, before this process moves into it, and a second one already moved into. */
static void build_shared_view(void) {
  build_view_beside();
  int ready[2];
  if (pipe2(ready, O_CLOEXEC)) die("channel");
  pid_t holder = fork();
  if (holder < 0) die("process");
  if (!holder) {
    prctl(PR_SET_PDEATHSIG, SIGKILL, 0, 0, 0);
    if (unshare(CLONE_NEWNS)) die("private mounts");
    enter_view();
    if (write(ready[1], "", 1) != 1) _exit(125);
    for (;;) pause();
  }
  close(ready[1]);
  char byte, path[64];
  errno = 0;
  if (read(ready[0], &byte, 1) != 1) die("the shared view");
  close(ready[0]);
  snprintf(path, sizeof path, "/view/proc/%d/ns/mnt", holder);
  view_namespace = open(path, O_RDONLY | O_CLOEXEC);
  if (view_namespace < 0) die("the shared view");
  kill(holder, SIGKILL);
  waitpid(holder, NULL, 0);
  close(old_root);
  close(new_root);
}

/** Runs the program asked for on `client` and answers with its exit code. */
static void serve_request(int client) {
  prctl(PR_SET_PDEATHSIG, SIGKILL, 0, 0, 0);
  prctl(PR_SET_CHILD_SUBREAPER, 1, 0, 0, 0);
  signal(SIGTERM, SIG_DFL);
  struct request_head head;
  int streams[3];
  char control[CMSG_SPACE(sizeof streams)] = { 0 };
  struct iovec data = { &head, sizeof head };
  struct msghdr message = { .msg_iov = &data, .msg_iovlen = 1, .msg_control = control, .msg_controllen = sizeof control };
  if (recvmsg(client, &message, MSG_CMSG_CLOEXEC | MSG_WAITALL) != (ssize_t)sizeof head) _exit(125);
  struct cmsghdr *header = CMSG_FIRSTHDR(&message);
  if (!header || header->cmsg_type != SCM_RIGHTS || header->cmsg_len != CMSG_LEN(sizeof streams)) _exit(125);
  memcpy(streams, CMSG_DATA(header), sizeof streams);
  // What goes wrong from here is told to whoever asked.
  dup2(streams[2], 2);
  char *payload = malloc((size_t)head.size + 1);
  size_t words = (size_t)head.arguments + head.variables + 2;
  char **list = calloc(words, sizeof *list);
  if (!payload || !list) die("memory");
  if (transfer(client, payload, head.size, 0)) _exit(125);
  payload[head.size] = 0;
  char *at = payload, *end = payload + head.size;
  struct program program = { .argv = list, .env = list + head.arguments + 1, .cwd = at, .stdio = { streams[0], streams[1], streams[2] }, .client = client };
  at += strlen(at) + 1;
  for (uint32_t index = 0; index < head.arguments + head.variables; index++, at += strlen(at) + 1) {
    if (at >= end) { errno = 0; die("the request is cut short"); }
    list[index < head.arguments ? index : index + 1] = at;
  }
  if (use_namespaces) {
    if (head.extras) {
      if (unshare(CLONE_NEWNS)) die("private mounts");
      open_roots();
      // Where its folders are attached is made in memory of its own: the view stays as it was for the others.
      if (scratch_path) mount_new("tmpfs", scratch_path, MS_NOSUID | MS_NODEV, "mode=0700,size=1m");
    } else if (setns(view_namespace, CLONE_NEWNS)) die("entering the view");
  }
  for (uint32_t index = 0; index < head.extras; index++) {
    if (at >= end) { errno = 0; die("the request is cut short"); }
    char *next = at + strlen(at) + 1;
    add_entry(at);
    if (use_namespaces) attach_entry(&entries[entry_count - 1]);
    at = next;
  }
  if (use_namespaces) {
    if (head.extras) enter_view();
    if (unshare(CLONE_NEWPID)) die("process list");
  }
  char code = (char)run_program(&program, use_namespaces ? own_process_list : NULL);
  transfer(client, &code, 1, 1);
  _exit(0);
}

static volatile sig_atomic_t stopping;
static void stop(int signal) { (void)signal; stopping = 1; }

/** An unused boundary ends after this long. `GIT_HOST_MS` in `src/command-sandbox.ts` is shorter. */
#define IDLE_SECONDS 900

static int serve_requests(int server) {
  struct sigaction action = { .sa_handler = stop };
  sigaction(SIGTERM, &action, NULL);
  time_t used = time(NULL);
  while (!stopping) {
    struct pollfd waiting = { .fd = server, .events = POLLIN };
    int ready = poll(&waiting, 1, 5000);
    pid_t ended;
    while ((ended = waitpid(-1, NULL, WNOHANG)) > 0) { }
    if (ready <= 0) {
      if (ended == 0) used = time(NULL);
      else if (time(NULL) - used >= IDLE_SECONDS) break;
      continue;
    }
    used = time(NULL);
    int client = accept4(server, NULL, NULL, SOCK_CLOEXEC);
    if (client < 0) continue;
    pid_t request = fork();
    if (!request) { close(server); serve_request(client); }
    close(client);
  }
  close(server);
  // Requests under way end on their own.
  while (waitpid(-1, NULL, 0) > 0 || errno == EINTR) { }
  return 0;
}

static int serve(const char *path) {
  pid_t starter = getppid();
  int server = listen_at(path);
  if (use_namespaces && enter_namespaces()) die("private file view");
  // The boundary ends with the machine's process that started it. Set after the namespaces, which clear it.
  prctl(PR_SET_PDEATHSIG, SIGTERM, 0, 0, 0);
  if (getppid() != starter) return 125;
  if (use_namespaces) {
    pid_t child = fork();
    if (child < 0) die("process");
    if (child) {
      close(server);
      close_handed(-1);
      main_child = child;
      forward_signals();
      return exit_code(wait_for(child, -1, -1));
    }
    prctl(PR_SET_PDEATHSIG, SIGKILL, 0, 0, 0);
    build_shared_view();
  }
  if (write(1, "ready\n", 6) != 6 || dup2(0, 1) < 0) die("telling it is ready");
  return serve_requests(server);
}

#include "engine.c"

int main(int argc, char **argv) {
  const char *listen_path = NULL, *lock_path = NULL, *serve_path = NULL;
  int index = 1;
  if (argc == 2 && !strcmp(argv[1], "--probe")) return probe();
  if (argc > 2 && !strcmp(argv[1], "--join")) return join_boundary(argc, argv);
  if (argc > 4 && !strcmp(argv[1], "--engine")) return engine(argv[2], argv[3], &argv[4]);
  if (argc > 2 && !strcmp(argv[1], "--engine-inside")) return engine_inside(&argv[2]);
  if (argc > 3 && !strcmp(argv[1], "--as-everyone")) return run_as_everyone(argv[2], &argv[3]);
  for (; index + 1 < argc && !strncmp(argv[index], "--", 2); index += 2) {
    if (!strcmp(argv[index], "--listen")) listen_path = argv[index + 1];
    else if (!strcmp(argv[index], "--lock")) lock_path = argv[index + 1];
    else if (!strcmp(argv[index], "--serve")) serve_path = argv[index + 1];
    else break;
  }
  errno = 0;
  if (argc - index < (serve_path ? 1 : 2)) die("usage: launcher [--listen SOCKET] [--lock FILE] POLICY PROGRAM ARG... | --serve SOCKET POLICY");
  if (lock_path) {
    int lock = open(lock_path, O_RDWR | O_CREAT | O_CLOEXEC | O_NOFOLLOW, 0600);
    if (lock < 0) die("%s", lock_path);
    if (flock(lock, LOCK_EX | LOCK_NB)) _exit(75);
  }
  parse_policy(argv[index]);
  errno = 0;
  if (!use_namespaces && !use_landlock) die("the policy names no boundary");
  signal(SIGPIPE, SIG_DFL);
  if (serve_path) return serve(serve_path);
  if (listen_path) {
    int server = listen_at(listen_path);
    // Descriptor 3, left open for the program.
    if (server == 3 ? fcntl(3, F_SETFD, 0) : dup2(server, 3) < 0) die("socket");
    if (server != 3) close(server);
  }
  char cwd[4096];
  if (!getcwd(cwd, sizeof cwd)) die("working directory");
  prctl(PR_SET_CHILD_SUBREAPER, 1, 0, 0, 0);
  if (use_namespaces && enter_namespaces()) die("private file view");
  struct program program = { .argv = &argv[index + 1], .env = environ, .cwd = cwd, .stdio = { -1, -1, -1 }, .client = -1 };
  return run_program(&program, build_view);
}
