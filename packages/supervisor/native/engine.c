// A project's container engine in walls of its own; part of launcher.c.
//
//   launcher --engine FOLDER POLICY PROGRAM ARG...
//   launcher --as-everyone POLICY PROGRAM ARG...
//
// FOLDER, which only GitSpace writes, gets the sockets: `socket/docker.sock`, where the project's workspaces ask for
// containers; `ports.sock`, where the engine asks for a port of this computer; `control.sock`, where GitSpace adds a
// checkout. PROGRAM (dockerd) starts with the first connection, takes the listening socket as descriptor 3, and is
// stopped once nothing has run or been asked for `idle` seconds.
//
// The walls don't rest on what the engine is asked. Whoever reaches its socket may start a container with every right
// it has, so what holds is what the engine itself can reach: user, mount, PID, IPC, network, UTS and cgroup namespaces
// of its own, where the machine's user is root, the extra ids of `/etc/subuid` are everyone else, and the file view has
// the project's checkouts, the engine's own storage and the system's programs. Landlock can't be used: under it nothing
// can be mounted. Never as root: its root would be the computer's, to whom the kernel's settings belong.
//
// Processes: the one started here stays outside, listens and hands over descriptors. Its child, the keeper, is root in
// the user namespace the view is built in and keeps the machine's files, to attach checkouts opened later. The keeper's
// child is the first process of the engine's process list: it has the view alone and is root in a second user
// namespace, below the keeper's; everything the engine starts is below it. `slirp4netns` carries its network, as the
// machine's user.
//
// Policy words beside a boundary's:
//   users START COUNT   the user ids containers' other users are, from /etc/subuid; `groups` likewise
//   idle SECONDS        how long an unused engine keeps running
#include <arpa/inet.h>
#include <netinet/in.h>
#include <sys/resource.h>
#include <sys/statvfs.h>

#ifndef CLONE_NEWCGROUP
#define CLONE_NEWCGROUP 0x02000000
#endif
#define NR_close_range 436
#define SLIRP_DNS "10.0.2.3"

static const char *engine_folder;

static void engine_path(char *buffer, size_t size, const char *name) {
  if (snprintf(buffer, size, "%s/%s", engine_folder, name) >= (int)size) { errno = ENAMETOOLONG; die("%s", engine_folder); }
}

// ---- The view ----

static void write_new(const char *path, const char *text) {
  int file = openat(new_root, path, O_WRONLY | O_CREAT | O_EXCL | O_CLOEXEC, 0644);
  if (file < 0 || write(file, text, strlen(text)) != (ssize_t)strlen(text)) die("%s", path);
  close(file);
}

static void mount_engine_folders(void) {
  // The engine puts its own over it (`first_process`), which the kernel allows only where one shows, and can take it
  // away again. So this is not the machine's, with the groups of processes its user may stop.
  mount_new("sysfs", "/sys", MS_NOSUID | MS_NODEV | MS_NOEXEC, NULL);
  mount_new("tmpfs", "/run", MS_NOSUID | MS_NODEV, "mode=0755");
  mount_new("tmpfs", "/etc", MS_NOSUID | MS_NODEV, "mode=0755");
  mount_new("tmpfs", "/root", MS_NOSUID | MS_NODEV, "mode=0700");
  if (mkdirat(new_root, "var", 0755) || symlinkat("../run", new_root, "var/run")) die("folders");
  write_new("etc/resolv.conf", "nameserver " SLIRP_DNS "\n");
  write_new("etc/hosts", "127.0.0.1 localhost\n::1 localhost\n");
  write_new("etc/passwd", "root:x:0:0:root:/root:/bin/sh\nnobody:x:65534:65534:nobody:/nonexistent:/usr/sbin/nologin\n");
  write_new("etc/group", "root:x:0:\nnogroup:x:65534:\n");
}

static void attach_engine_sockets(void) {
  // `run_as_everyone` has none.
  if (!engine_folder) return;
  const char *const sockets[][2] = { { "socket/docker.sock", "/run/docker.sock" }, { "ports.sock", "/run/gitspace-ports.sock" } };
  for (size_t index = 0; index < 2; index++) {
    char path[4096];
    engine_path(path, sizeof path, sockets[index][0]);
    int source = open_beneath(old_root, path, 0);
    if (source < 0) die("%s", path);
    attach(source, sockets[index][1], 1);
    close(source);
  }
}

// ---- Messages between the process outside and the keeper ----

/** One letter, a text after it, and up to two descriptors. */
struct message { char kind, text[4096]; int descriptors[2]; };

static int send_message(int channel, char kind, const char *text, int first, int second) {
  struct message message = { .kind = kind };
  size_t length = strlen(text);
  if (length >= sizeof message.text) { errno = ENAMETOOLONG; return -1; }
  memcpy(message.text, text, length);
  int descriptors[2] = { first, second };
  char control[CMSG_SPACE(sizeof descriptors)] = { 0 };
  struct iovec data = { &message, offsetof(struct message, text) + length };
  struct msghdr header = { .msg_iov = &data, .msg_iovlen = 1 };
  if (first >= 0) {
    header.msg_control = control;
    header.msg_controllen = sizeof control;
    struct cmsghdr *rights = CMSG_FIRSTHDR(&header);
    rights->cmsg_level = SOL_SOCKET; rights->cmsg_type = SCM_RIGHTS; rights->cmsg_len = CMSG_LEN(sizeof descriptors);
    memcpy(CMSG_DATA(rights), descriptors, sizeof descriptors);
  }
  return sendmsg(channel, &header, MSG_NOSIGNAL) < 0 ? -1 : 0;
}

/** Waits for a message; its letter, or 0 when the other side is gone or silent for `seconds`. */
static char receive_message(int channel, struct message *message, int seconds) {
  struct pollfd waiting = { .fd = channel, .events = POLLIN };
  int ready;
  while ((ready = poll(&waiting, 1, seconds * 1000)) < 0 && errno == EINTR) { }
  if (ready <= 0) return 0;
  memset(message, 0, sizeof *message);
  message->descriptors[0] = message->descriptors[1] = -1;
  char control[CMSG_SPACE(sizeof message->descriptors)] = { 0 };
  struct iovec data = { message, offsetof(struct message, text) + sizeof message->text - 1 };
  struct msghdr header = { .msg_iov = &data, .msg_iovlen = 1, .msg_control = control, .msg_controllen = sizeof control };
  if (recvmsg(channel, &header, MSG_CMSG_CLOEXEC) <= 0) return 0;
  struct cmsghdr *rights = CMSG_FIRSTHDR(&header);
  if (rights && rights->cmsg_type == SCM_RIGHTS && rights->cmsg_len == CMSG_LEN(sizeof message->descriptors)) memcpy(message->descriptors, CMSG_DATA(rights), sizeof message->descriptors);
  return message->kind;
}

// ---- Published ports ----

/** Copies what arrives on either socket to the other until both sides are done. */
static void carry(int left, int right) {
  int ends[2] = { left, right }, open_ends = 2;
  struct pollfd waiting[2] = { { .fd = left, .events = POLLIN }, { .fd = right, .events = POLLIN } };
  static char data[65536];
  while (open_ends) {
    if (poll(waiting, 2, -1) < 0) { if (errno == EINTR) continue; return; }
    for (int side = 0; side < 2; side++) {
      if (!waiting[side].revents) continue;
      ssize_t size = recv(ends[side], data, sizeof data, 0);
      if (size < 0) { if (errno == EINTR) continue; return; }
      if (!size) { shutdown(ends[!side], SHUT_WR); waiting[side].fd = -1; open_ends--; continue; }
      if (transfer(ends[!side], data, (size_t)size, 1)) return;
    }
  }
}

/** Passes connections to `server`, a port of this computer, on to the same port in the engine's network, where this
 * process is, until `client`, which asked for it, goes away. */
static void forward_port(int server, int client) {
  prctl(PR_SET_PDEATHSIG, SIGKILL, 0, 0, 0);
  signal(SIGCHLD, SIG_IGN);
  struct sockaddr_in address;
  socklen_t size = sizeof address;
  if (getsockname(server, (struct sockaddr *)&address, &size)) _exit(1);
  struct pollfd waiting[2] = { { .fd = server, .events = POLLIN }, { .fd = client, .events = 0 } };
  for (;;) {
    if (poll(waiting, 2, -1) < 0) { if (errno == EINTR) continue; _exit(1); }
    if (waiting[1].revents) _exit(0);
    int accepted = accept4(server, NULL, NULL, SOCK_CLOEXEC);
    if (accepted < 0) { usleep(10000); continue; }
    if (!fork()) {
      prctl(PR_SET_PDEATHSIG, SIGKILL, 0, 0, 0);
      close(server);
      close(client);
      int inside = socket(AF_INET, SOCK_STREAM | SOCK_CLOEXEC, 0);
      address.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
      if (inside >= 0 && !connect(inside, (struct sockaddr *)&address, sizeof address)) carry(accepted, inside);
      _exit(0);
    }
    close(accepted);
  }
}

/** The same for datagrams, whose senders each get a socket of their own there, the longest unused one's. */
static void forward_datagrams(int server, int client) {
  static char data[65536];
  struct { struct sockaddr_in from; time_t used; } senders[64] = { 0 };
  struct pollfd waiting[66] = { { .fd = server, .events = POLLIN }, { .fd = client, .events = 0 } };
  struct sockaddr_in address, from;
  socklen_t size = sizeof address;
  prctl(PR_SET_PDEATHSIG, SIGKILL, 0, 0, 0);
  if (getsockname(server, (struct sockaddr *)&address, &size)) _exit(1);
  for (int index = 0; index < 64; index++) waiting[index + 2] = (struct pollfd){ .fd = -1, .events = POLLIN };
  for (;;) {
    if (poll(waiting, 66, -1) < 0) { if (errno == EINTR) continue; _exit(1); }
    if (waiting[1].revents) _exit(0);
    for (int index = 0; index < 64; index++) {
      if (waiting[index + 2].fd < 0 || !waiting[index + 2].revents) continue;
      ssize_t length = recv(waiting[index + 2].fd, data, sizeof data, MSG_DONTWAIT);
      if (length >= 0) sendto(server, data, (size_t)length, MSG_DONTWAIT, (struct sockaddr *)&senders[index].from, sizeof from);
    }
    if (!waiting[0].revents) continue;
    size = sizeof from;
    ssize_t length = recvfrom(server, data, sizeof data, MSG_DONTWAIT, (struct sockaddr *)&from, &size);
    if (length < 0) continue;
    int place = 0;
    for (int index = 0; index < 64; index++) {
      if (waiting[index + 2].fd >= 0 && senders[index].from.sin_port == from.sin_port && senders[index].from.sin_addr.s_addr == from.sin_addr.s_addr) { place = index; break; }
      if (senders[index].used < senders[place].used) place = index;
    }
    int *inside = &waiting[place + 2].fd;
    if (*inside < 0 || senders[place].from.sin_port != from.sin_port || senders[place].from.sin_addr.s_addr != from.sin_addr.s_addr) {
      if (*inside >= 0) close(*inside);
      *inside = socket(AF_INET, SOCK_DGRAM | SOCK_CLOEXEC, 0);
      address.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
      if (*inside < 0 || connect(*inside, (struct sockaddr *)&address, sizeof address)) _exit(1);
      senders[place].from = from;
    }
    senders[place].used = time(NULL);
    send(*inside, data, (size_t)length, MSG_DONTWAIT);
  }
}

/** Inside: what dockerd asks for a port of the computer, as it would ask RootlessKit (`GET /v1/info`, `POST /v1/ports`,
 * `DELETE /v1/ports/N` on its socket). Each port is one connection to the process outside, open as long as the port is.
 * On IPv4 alone. */
static void serve_ports(void) {
  static int held[4096];
  static char request[8192], answer[1024], body[512];
  if (mkdir("/run/rootlesskit", 0700)) die("folders");
  int server = listen_at("/run/rootlesskit/api.sock");
  if (write(1, "", 1) != 1) _exit(125);
  close(1);
  for (int client;; close(client)) {
    client = accept4(server, NULL, NULL, SOCK_CLOEXEC);
    if (client < 0) { if (errno == EINTR || errno == ECONNABORTED) continue; _exit(1); }
    struct timeval patience = { .tv_sec = 5 };
    setsockopt(client, SOL_SOCKET, SO_RCVTIMEO, &patience, sizeof patience);
    size_t length = 0, wanted = sizeof request - 1;
    for (ssize_t got; length < wanted && (got = recv(client, request + length, sizeof request - 1 - length, 0)) > 0;) {
      length += (size_t)got;
      request[length] = 0;
      char *end = strstr(request, "\r\n\r\n"), *size = strstr(request, "Content-Length: ");
      if (end) wanted = (size_t)(end + 4 - request) + (size && size < end ? strtoul(size + 16, NULL, 10) : 0);
    }
    request[length] = 0;
    const char *status = "200 OK";
    strcpy(body, "{}");
    char *port = strstr(request, "\"parentPort\":");
    int id = 0;
    if (!strncmp(request, "GET /v1/info ", 13)) strcpy(body, "{\"apiVersion\":\"1.1.1\",\"version\":\"3.0.0\",\"stateDir\":\"/run/rootlesskit\",\"childPID\":1,\"networkDriver\":{\"driver\":\"gitspace\",\"dns\":[\"" SLIRP_DNS "\"],\"childIP\":\"10.0.2.100\"},\"portDriver\":{\"driver\":\"gitspace\",\"protos\":[\"tcp4\",\"udp4\"],\"disallowLoopbackChildIP\":false}}");
    else if (!strncmp(request, "POST /v1/ports ", 15) && port) {
      char number[24], said[256] = "GitSpace does not answer";
      struct sockaddr_un place;
      int datagrams = strstr(request, "\"proto\":\"udp") != NULL;
      unsigned long wants = strtoul(port + 13, NULL, 10);
      snprintf(number, sizeof number, "%lu%s", wants, datagrams ? "d" : "");
      for (id = 1; id < 4096 && held[id]; id++) { }
      int beside, outside = unix_socket("/run/gitspace-ports.sock", &place, &beside);
      ssize_t size = -1;
      if (id == 4096) strcpy(said, "too many ports");
      else if (!connect(outside, (struct sockaddr *)&place, sizeof place) && send(outside, number, strlen(number), MSG_NOSIGNAL) > 0) size = recv(outside, said, sizeof said - 1, 0);
      if (size >= 0) said[size] = 0;
      if (!strcmp(said, "ok")) {
        held[id] = outside;
        status = "201 Created";
        snprintf(body, sizeof body, "{\"id\":%d,\"spec\":{\"proto\":\"%s\",\"parentPort\":%lu,\"childPort\":%lu}}", id, datagrams ? "udp4" : "tcp4", wants, wants);
      } else {
        close(outside);
        status = "500 Internal Server Error";
        snprintf(body, sizeof body, "{\"message\":\"port %lu of this computer: %s\"}", wants, said);
      }
    } else if (sscanf(request, "DELETE /v1/ports/%d ", &id) == 1 && id > 0 && id < 4096 && held[id]) { close(held[id]); held[id] = 0; }
    else { status = "404 Not Found"; strcpy(body, "{\"message\":\"not found\"}"); }
    int size = snprintf(answer, sizeof answer, "HTTP/1.1 %s\r\nContent-Type: application/json\r\nContent-Length: %zu\r\nConnection: close\r\n\r\n%s", status, strlen(body), body);
    send(client, answer, (size_t)size, MSG_NOSIGNAL);
  }
}

/** Answers one request for a port, its number and `d` for UDP: takes it on 127.0.0.1 here and has the keeper pass it on. */
static void open_port(int ports, int channel) {
  int client = accept4(ports, NULL, NULL, SOCK_CLOEXEC);
  if (client < 0) return;
  struct timeval patience = { .tv_sec = 1 };
  setsockopt(client, SOL_SOCKET, SO_RCVTIMEO, &patience, sizeof patience);
  setsockopt(client, SOL_SOCKET, SO_SNDTIMEO, &patience, sizeof patience);
  char text[16] = { 0 };
  char *end = text;
  long port = recv(client, text, sizeof text - 1, 0) > 0 ? strtol(text, &end, 10) : 0;
  int datagrams = *end == 'd';
  if (datagrams) end++;
  const char *answer = "ok";
  int server = -1, on = 1;
  if (end == text || *end || port < 1 || port > 65535) answer = "not a port";
  else {
    struct sockaddr_in address = { .sin_family = AF_INET, .sin_port = htons((uint16_t)port), .sin_addr.s_addr = htonl(INADDR_LOOPBACK) };
    server = socket(AF_INET, (datagrams ? SOCK_DGRAM : SOCK_STREAM) | SOCK_CLOEXEC | SOCK_NONBLOCK, 0);
    // For datagrams that option would share a port another program holds.
    if (server < 0 || (!datagrams && setsockopt(server, SOL_SOCKET, SO_REUSEADDR, &on, sizeof on)) || bind(server, (struct sockaddr *)&address, sizeof address) || (!datagrams && listen(server, 511)))
      answer = errno == EADDRINUSE ? "address already in use" : errno == EACCES ? "only an administrator may open ports this low" : strerror(errno);
    else if (send_message(channel, datagrams ? 'd' : 'p', "", server, client)) answer = "the engine is stopping";
  }
  send(client, answer, strlen(answer), MSG_NOSIGNAL);
  if (server >= 0) close(server);
  close(client);
}

// ---- The keeper ----

/** Attaches the machine's folder `path` at the same place in the running engine's view, `view`, unless it is there. Its
 * place is made in `frame`, the view as it was built, which nothing inside reaches. */
static int attach_checkout(const char *path, int frame, int view) {
  pid_t child = fork();
  if (child < 0) return -1;
  if (!child) {
    old_root = open("/", O_PATH | O_DIRECTORY | O_CLOEXEC);
    int source = open_beneath(old_root, path, O_DIRECTORY);
    if (source < 0) die("%s", path);
    int tree = (int)syscall(NR_open_tree, source, "", OPEN_TREE_CLONE_FLAG | O_CLOEXEC | AT_EMPTY_PATH | RECURSIVE);
    if (tree < 0) die("copying %s", path);
    const unsigned long flags = MS_REMOUNT | MS_BIND | MS_NOSUID | MS_NODEV;
    if (setns(frame, CLONE_NEWNS) || mount(NULL, "/", NULL, flags, NULL)) die("the view's root");
    new_root = open("/", O_PATH | O_DIRECTORY | O_CLOEXEC);
    make_target(path, 1);
    if (mount(NULL, "/", NULL, flags | MS_RDONLY, NULL)) die("the view's root");
    // From here only the engine's files exist for this process: whatever stands in the way there leads nowhere else.
    if (setns(view, CLONE_NEWNS)) die("entering the engine's view");
    int root = open("/", O_PATH | O_DIRECTORY | O_CLOEXEC), place = open_beneath(root, path, O_DIRECTORY);
    if (place < 0) die("placing %s", path);
    struct stat asked, there;
    if (!fstat(source, &asked) && !fstat(place, &there) && asked.st_dev == there.st_dev && asked.st_ino == there.st_ino) _exit(0);
    if (syscall(NR_move_mount, tree, "", place, "", MOVE_MOUNT_F_EMPTY | MOVE_MOUNT_T_EMPTY)) die("attaching %s", path);
    _exit(0);
  }
  int status = 1;
  while (waitpid(child, &status, 0) < 0 && errno == EINTR) { }
  return status ? -1 : 0;
}

/** Has the keeper do the step `letter` names. */
static void take_step(int steps, char letter) {
  char answer;
  if (write(steps, &letter, 1) != 1 || read(steps, &answer, 1) != 1) _exit(125);
}

/** The first process of the engine's process list. It builds the view and then enters a second user namespace with a
 * copy of it: what is read-only there was made so by another, so nobody inside, root included, can make it writable or
 * look beneath it. The engine's network, IPC and cgroup namespaces belong to the second one, as Docker needs. */
static void first_process(int docker, char **program, int steps) {
  char self[4096];
  prctl(PR_SET_PDEATHSIG, SIGKILL, 0, 0, 0);
  ssize_t length = readlink("/proc/self/exe", self, sizeof self - 1);
  if (length <= 0) die("its own program");
  self[length] = 0;
  build_view();
  if (unshare(CLONE_NEWUSER)) die("a second user namespace");
  prctl(PR_SET_DUMPABLE, 1, 0, 0, 0);
  prctl(PR_SET_PDEATHSIG, SIGKILL, 0, 0, 0);
  take_step(steps, 'u');
  if (unshare(CLONE_NEWNS | CLONE_NEWIPC | CLONE_NEWNET | CLONE_NEWUTS | CLONE_NEWCGROUP)) die("its namespaces");
  const unsigned long flags = MS_NOSUID | MS_NODEV | MS_NOEXEC;
  if (mount("sysfs", "/sys", "sysfs", flags, NULL) || mount("cgroup2", "/sys/fs/cgroup", "cgroup2", flags, NULL)) die("its view of the system");
  if (mkdir("/dev/mqueue", 0755) || mount("mqueue", "/dev/mqueue", "mqueue", flags, NULL)) die("message queues");
  take_step(steps, 'n');
  // Docker counts up from the lowest for ports it picks itself: projects start apart, since they share this computer's.
  unsigned slot = 5381;
  for (const char *at = engine_folder; *at; at++) slot = slot * 33 + (unsigned char)*at;
  char range[32];
  snprintf(range, sizeof range, "%u %u", 32768 + slot % 14 * 2000, 32768 + slot % 14 * 2000 + 1999);
  write_file("/proc/sys/net/ipv4/ip_local_port_range", range);
  // A session keyring of its own; the rules then keep every key from the engine.
  syscall(SYS_keyctl, 1 /* KEYCTL_JOIN_SESSION_KEYRING */, NULL);
  if (install_rules()) die("system call rules");
  // Descriptors 3 and 4 stay. Started again from the view, where its program is read-only, it holds nothing of the
  // machine's.
  int listening = fcntl(docker, F_DUPFD, 10), asking = fcntl(steps, F_DUPFD, 10);
  if (listening < 0 || asking < 0 || dup2(listening, 3) < 0 || dup2(asking, 4) < 0 || syscall(NR_close_range, 5, ~0U, 0)) die("descriptors");
  size_t count = 0;
  while (program[count]) count++;
  char **arguments = calloc(count + 3, sizeof *arguments);
  if (!arguments) die("memory");
  arguments[0] = self;
  arguments[1] = "--engine-inside";
  memcpy(arguments + 2, program, count * sizeof *arguments);
  execv(self, arguments);
  die("%s", self);
}

/** `first_process`, started again from the engine's view: starts the engine and looks after what it leaves. */
static int engine_inside(char **program) {
  int ready[2];
  char byte;
  refusal = "GitSpace could not start this project's container engine";
  prctl(PR_SET_PDEATHSIG, SIGKILL, 0, 0, 0);
  if (pipe2(ready, O_CLOEXEC)) die("channel");
  pid_t ports = fork();
  if (ports < 0) die("process");
  if (!ports) {
    if (dup2(ready[1], 1) < 0 || syscall(NR_close_range, 3, ~0U, 0)) die("descriptors");
    serve_ports();
  }
  close(ready[1]);
  if (read(ready[0], &byte, 1) != 1) die("its ports");
  setenv("ROOTLESSKIT_STATE_DIR", "/run/rootlesskit", 1);
  pid_t child = fork();
  if (child < 0) die("process");
  if (!child) {
    char own[16];
    snprintf(own, sizeof own, "%d", getpid());
    setenv("LISTEN_PID", own, 1);
    setenv("LISTEN_FDS", "1", 1);
    syscall(NR_close_range, 4, ~0U, 0);
    execvp(program[0], program);
    die("%s", program[0]);
  }
  if (write(4, "s", 1) != 1) return 125;
  syscall(NR_close_range, 3, ~0U, 0);
  main_child = child;
  forward_signals();
  return exit_code(wait_for(child, -1, -1));
}

/** A cgroup of the engine's own where this process may make one. In its new namespace that is the topmost: the one
 * GitSpace runs in, which the machine's user may own, can't be stopped from inside. */
static void own_cgroup(char *path, size_t size) {
  char line[2048];
  *path = 0;
  FILE *file = fopen("/proc/self/cgroup", "re");
  while (file && fgets(line, sizeof line, file)) {
    if (strncmp(line, "0::/", 4)) continue;
    line[strcspn(line, "\n")] = 0;
    if (snprintf(path, size, "/sys/fs/cgroup%s/gitspace-engine-%d", strcmp(line + 3, "/") ? line + 3 : "", getpid()) >= (int)size) *path = 0;
  }
  if (file) fclose(file);
  if (!*path) return;
  char members[4096];
  snprintf(members, sizeof members, "%s/cgroup.procs", path);
  int made = !mkdir(path, 0755), entered = made ? open(members, O_WRONLY | O_CLOEXEC) : -1;
  if (entered >= 0 && write(entered, "0", 1) == 1) { close(entered); return; }
  // Without one the engine stays in GitSpace's, which must then be nobody's to stop but the system's.
  if (entered >= 0) close(entered);
  if (made) rmdir(path);
  char *slash = strrchr(path, '/');
  *slash = 0;
  if (!access(path, W_OK)) { errno = 0; die("GitSpace runs in a group of processes the engine could stop"); }
  *path = 0;
}

static int namespace_of(pid_t process, const char *kind) {
  char path[64];
  snprintf(path, sizeof path, "/proc/%d/ns/%s", process, kind);
  int file = open(path, O_RDONLY | O_CLOEXEC);
  if (file < 0) die("%s", path);
  return file;
}

/** Gives the second user namespace every id of the first, under the same numbers. */
static void map_same(pid_t process, const char *map, const char *range) {
  char path[64], text[64];
  unsigned count = 0;
  if (!range || sscanf(range, "%*u %u", &count) != 1) { errno = 0; die("the policy names no ids for %s", map); }
  snprintf(path, sizeof path, "/proc/%d/%s", process, map);
  snprintf(text, sizeof text, "0 0 1\n1 1 %u\n", count);
  write_file(path, text);
}

/** How many ports of this computer one project's containers may hold. */
#define MOST_PORTS 512

/** What the disk gives the files below `folder`, which it closes; other file systems are left out, links not followed. */
static uint64_t bytes_below(int folder, dev_t device, int depth) {
  DIR *names = depth < 128 ? fdopendir(folder) : NULL;
  if (!names) { close(folder); return 0; }
  uint64_t total = 0;
  for (struct dirent *entry; (entry = readdir(names));) {
    struct stat info;
    if (!strcmp(entry->d_name, ".") || !strcmp(entry->d_name, "..") || fstatat(folder, entry->d_name, &info, AT_SYMLINK_NOFOLLOW) || info.st_dev != device) continue;
    total += (uint64_t)info.st_blocks * 512 / (S_ISDIR(info.st_mode) || !info.st_nlink ? 1 : info.st_nlink);
    int below = S_ISDIR(info.st_mode) ? openat(folder, entry->d_name, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC) : -1;
    if (below >= 0) total += bytes_below(below, device, depth + 1);
  }
  closedir(names);
  return total;
}

/** Answers on `answer` how much of the disk the project holds: the engine's storage and the checkouts. The keeper is root
 * of every id files there belong to. */
static void add_up(int answer) {
  uint64_t total = 0;
  prctl(PR_SET_PDEATHSIG, SIGKILL, 0, 0, 0);
  signal(SIGPIPE, SIG_DFL);
  // At most five minutes, and only what nobody else wants of the disk and the processors.
  alarm(300);
  if (nice(19) == -1) errno = 0;
  syscall(SYS_ioprio_set, 1 /* this process */, 0, 3 << 13 /* idle */);
  int root = open("/", O_PATH | O_DIRECTORY | O_CLOEXEC);
  for (size_t index = 0; index < entry_count; index++) {
    int place = entries[index].kind == WRITE ? open_beneath(root, entries[index].path, O_DIRECTORY) : -1;
    struct stat info;
    int folder = place >= 0 && !fstat(place, &info) ? openat(place, ".", O_RDONLY | O_DIRECTORY | O_CLOEXEC) : -1;
    if (folder >= 0) total += bytes_below(folder, info.st_dev, 0);
    if (place >= 0) close(place);
  }
  _exit(write(answer, &total, sizeof total) != sizeof total);
}

/** What only the process outside answers on, and the lock that keeps a second engine from the same storage. */
static int held[3];

/** Closes all of that in a helper of the keeper's: the next engine may start before the kernel has ended the last one's
 * helpers. */
static void leave_outside(int channel, int docker) {
  close(channel);
  close(docker);
  for (int index = 0; index < 3; index++) close(held[index]);
}

static void keep_engine(int channel, int docker, int log, char **program) {
  struct message message;
  pid_t starter = getppid();
  int nothing = open("/dev/null", O_RDWR | O_CLOEXEC);
  if (nothing < 0 || dup2(nothing, 0) < 0 || dup2(log, 1) < 0 || dup2(log, 2) < 0) _exit(125);
  setsid();
  umask(022);
  struct rlimit files;
  if (!getrlimit(RLIMIT_NOFILE, &files)) { files.rlim_cur = files.rlim_max; setrlimit(RLIMIT_NOFILE, &files); }
  char group[4096];
  own_cgroup(group, sizeof group);
  unsigned budget = namespace_budget();
  if (unshare(CLONE_NEWUSER)) die("a user namespace");
  if (send_message(channel, 'u', group, -1, -1) || receive_message(channel, &message, 30) != 'u') _exit(125);
  if (setgroups(0, NULL) || setresgid(0, 0, 0) || setresuid(0, 0, 0)) die("its root user");
  // Set after the change of user, which clears both.
  prctl(PR_SET_DUMPABLE, 1, 0, 0, 0);
  prctl(PR_SET_PDEATHSIG, SIGKILL, 0, 0, 0);
  if (getppid() != starter) _exit(125);
  // A network that stays empty: its /sys is what the engine's own lies over.
  limit_namespaces(budget);
  if (unshare(CLONE_NEWNS | CLONE_NEWNET)) die("its namespaces");
  if (mount(NULL, "/", NULL, MS_REC | MS_SLAVE, NULL)) die("private mounts");
  int steps[2];
  if (socketpair(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC, 0, steps)) die("channel");
  sigset_t blocked, open_signals;
  struct sigaction action = { .sa_handler = on_child };
  sigaction(SIGCHLD, &action, NULL);
  // The only one in the engine's process list: what the keeper starts later stays out of it.
  pid_t first = (pid_t)syscall(SYS_clone, CLONE_NEWPID | SIGCHLD, 0, 0, 0, 0);
  if (first < 0) die("process");
  if (!first) first_process(docker, program, steps[1]);
  close(steps[1]);
  // It asks for one thing after another by a letter, and goes on when it gets the letter back.
  char step, path[64];
  int frame = -1, view = -1, network = -1;
  while (read(steps[0], &step, 1) == 1 && step != 's') {
    if (step == 'u') {
      frame = namespace_of(first, "mnt");
      map_same(first, "uid_map", extra_users);
      map_same(first, "gid_map", extra_groups);
    } else {
      network = namespace_of(first, "net");
      snprintf(path, sizeof path, "%d", first);
      if (send_message(channel, 'n', path, -1, -1) || receive_message(channel, &message, 60) != 'n') _exit(125);
    }
    if (write(steps[0], &step, 1) != 1) _exit(125);
  }
  if (step != 's') _exit(125);
  close(steps[0]);
  view = namespace_of(first, "mnt");
  if (send_message(channel, 's', "", -1, -1)) _exit(125);
  sigemptyset(&blocked);
  sigaddset(&blocked, SIGCHLD);
  sigprocmask(SIG_BLOCK, &blocked, &open_signals);
  for (int forwarders = 0;;) {
    int status;
    pid_t ended;
    while ((ended = waitpid(-1, &status, WNOHANG)) > 0) { if (ended == first) _exit(exit_code(status)); forwarders--; }
    struct pollfd waiting = { .fd = channel, .events = POLLIN };
    if (ppoll(&waiting, 1, NULL, &open_signals) <= 0) continue;
    char kind = receive_message(channel, &message, 0);
    if (!kind) _exit(125);
    if (kind == 't') kill(first, SIGTERM);
    if (kind == 'a') {
      sigprocmask(SIG_SETMASK, &open_signals, NULL);
      int failed = attach_checkout(message.text, frame, view);
      sigprocmask(SIG_BLOCK, &blocked, NULL);
      send_message(channel, failed ? 'e' : 'a', "", -1, -1);
      size_t known = 0;
      while (known < entry_count && (entries[known].kind != WRITE || strcmp(entries[known].path, message.text))) known++;
      if (known == entry_count) { char entry[4200]; snprintf(entry, sizeof entry, "write?\t%s", message.text); add_entry(entry); }
    }
    if ((kind == 'p' || kind == 'd') && message.descriptors[0] >= 0) {
      pid_t forwarder = forwarders < MOST_PORTS ? fork() : -1;
      if (!forwarder) {
        leave_outside(channel, docker);
        sigprocmask(SIG_SETMASK, &open_signals, NULL);
        if (setns(network, CLONE_NEWNET)) die("the engine's network");
        (kind == 'd' ? forward_datagrams : forward_port)(message.descriptors[0], message.descriptors[1]);
      }
      if (forwarder > 0) forwarders++;
      close(message.descriptors[0]);
      close(message.descriptors[1]);
    }
    if (kind == 'm' && message.descriptors[0] >= 0) {
      pid_t counting = fork();
      if (!counting) { leave_outside(channel, docker); sigprocmask(SIG_SETMASK, &open_signals, NULL); add_up(message.descriptors[0]); }
      if (counting > 0) forwarders++;
      close(message.descriptors[0]);
      close(message.descriptors[1]);
    }
  }
}

// ---- The process outside ----

static struct { pid_t keeper, network, first; int channel, life, log; time_t used, began; char group[4096]; } running = { .channel = -1 };

static int run_and_wait(char *const *arguments) {
  pid_t child = fork();
  if (!child) { dup2(running.log, 2); execv(arguments[0], arguments); _exit(127); }
  int status = -1;
  while (waitpid(child, &status, 0) < 0 && errno == EINTR) { }
  return status;
}

/** Makes the machine's user the engine's root and its extra ids everyone else. `newuidmap` and `newgidmap` belong to the
 * system and give a user only the ids `/etc/subuid` and `/etc/subgid` list for them. */
static int map_users(pid_t keeper) {
  const struct { const char *program; char *range; unsigned own; } maps[] = { { "/usr/bin/newuidmap", extra_users, geteuid() }, { "/usr/bin/newgidmap", extra_groups, getegid() } };
  for (int index = 0; index < 2; index++) {
    char process[16], own[16], start[16], count[16];
    snprintf(process, sizeof process, "%d", keeper);
    snprintf(own, sizeof own, "%u", maps[index].own);
    if (!maps[index].range || sscanf(maps[index].range, "%15s %15s", start, count) != 2) return -1;
    char *const arguments[] = { (char *)maps[index].program, process, "0", own, "1", "1", start, count, NULL };
    if (run_and_wait(arguments)) return -1;
  }
  return 0;
}

/** Starts the engine's network: packets it sends become this user's own connections, as those of the workspace's commands
 * are. Names are looked up as the computer does. */
static int start_network(pid_t first) {
  int ready[2], life[2];
  if (pipe2(ready, O_CLOEXEC) || pipe2(life, O_CLOEXEC)) return -1;
  running.network = fork();
  if (!running.network) {
    prctl(PR_SET_PDEATHSIG, SIGKILL, 0, 0, 0);
    char tell[32], end[32], process[16];
    snprintf(tell, sizeof tell, "--ready-fd=%d", ready[1]);
    snprintf(end, sizeof end, "--exit-fd=%d", life[0]);
    snprintf(process, sizeof process, "%d", first);
    fcntl(ready[1], F_SETFD, 0);
    fcntl(life[0], F_SETFD, 0);
    dup2(running.log, 1);
    dup2(running.log, 2);
    execl("/usr/bin/slirp4netns", "slirp4netns", "--configure", "--mtu=65520", "--disable-host-loopback", "--enable-sandbox", "--enable-seccomp", tell, end, process, "tap0", NULL);
    dprintf(2, "slirp4netns: %s\n", strerror(errno));
    _exit(127);
  }
  close(ready[1]);
  close(life[0]);
  running.life = life[1];
  char byte;
  struct pollfd waiting = { .fd = ready[0], .events = POLLIN };
  int up = poll(&waiting, 1, 30000) > 0 && read(ready[0], &byte, 1) == 1;
  close(ready[0]);
  return up ? 0 : -1;
}

/** Lets go of an engine that ended, or ends one that didn't in time. */
static void forget_engine(void) {
  if (running.keeper > 0) { kill(running.keeper, SIGKILL); waitpid(running.keeper, NULL, 0); }
  if (running.life >= 0) close(running.life);
  if (running.network > 0) { kill(running.network, SIGKILL); waitpid(running.network, NULL, 0); }
  if (running.channel >= 0) close(running.channel);
  // Emptied a moment after its last process is gone.
  for (int round = 0; *running.group && rmdir(running.group) && errno == EBUSY && round < 100; round++) usleep(10000);
  running.keeper = running.network = running.first = 0;
  running.channel = running.life = -1;
  *running.group = 0;
}

static int start_engine(int docker, char **program) {
  struct message message;
  int channel[2];
  running.began = running.used = time(NULL);
  if (ftruncate(running.log, 0) || lseek(running.log, 0, SEEK_SET) < 0) return -1;
  struct statvfs whole;
  if (!statvfs(engine_folder, &whole) && (uint64_t)whole.f_bavail * whole.f_frsize < 100ULL << 20) { dprintf(running.log, "there is no room left on its disk\n"); return -1; }
  if (socketpair(AF_UNIX, SOCK_SEQPACKET | SOCK_CLOEXEC, 0, channel)) return -1;
  running.keeper = fork();
  if (!running.keeper) { close(channel[0]); keep_engine(channel[1], docker, running.log, program); }
  close(channel[1]);
  running.channel = channel[0];
  if (running.keeper < 0 || receive_message(channel[0], &message, 30) != 'u') return -1;
  strcpy(running.group, message.text);
  if (map_users(running.keeper) || send_message(channel[0], 'u', "", -1, -1) || receive_message(channel[0], &message, 30) != 'n') return -1;
  running.first = atoi(message.text);
  if (start_network(running.first) || send_message(channel[0], 'n', "", -1, -1) || receive_message(channel[0], &message, 60) != 's') return -1;
  return 0;
}

/** Ends the engine; its containers are stopped first. */
static void stop_engine(void) {
  struct message message;
  if (running.keeper > 0 && !send_message(running.channel, 't', "", -1, -1)) while (receive_message(running.channel, &message, 40)) { }
  forget_engine();
}

/** Whether a client is connected at `path`, or something runs in a container: a running container is a child of the
 * engine's first process, as the engine itself is. */
static int in_use(const char *path) {
  char line[4400], children[64];
  snprintf(children, sizeof children, "/proc/%d/task/%d/children", running.first, running.first);
  FILE *file = fopen(children, "re");
  int child, count = 0;
  while (file && fscanf(file, "%d", &child) == 1) count++;
  if (file) fclose(file);
  // The engine itself and `serve_ports`.
  if (count > 2) return 1;
  file = fopen("/proc/net/unix", "re");
  int connected = 0;
  while (file && !connected && fgets(line, sizeof line, file)) {
    unsigned state;
    line[strcspn(line, "\n")] = 0;
    char *name = strchr(line, '/');
    // 3 is a connection, 2 one the engine has not taken yet, as while it starts.
    connected = name && sscanf(line, "%*s %*s %*s %*s %*s %x", &state) == 1 && (state == 2 || state == 3) && !strcmp(name, path);
  }
  if (file) fclose(file);
  return connected;
}

// ---- Who fills the disk ----
//
// Nearly full is a twentieth of the disk or 5 GB, whichever is less. Then only an engine whose own project took most of
// the room that went is ended; the others go on, whoever took it, as long as they can write. What a project had is known
// from while there was still twice as much room.

static struct { int answer, guard, filled; uint64_t asked, left, had; time_t at, looked, told, spared; } disk = { .answer = -1 };

/** The room left on the engine's disk; `nearly`: below what it is nearly full. */
static uint64_t room_left(uint64_t *nearly) {
  struct statvfs whole;
  *nearly = 0;
  if (statvfs(engine_folder, &whole)) return UINT64_MAX;
  uint64_t part = (uint64_t)whole.f_blocks * whole.f_frsize / 20, most = 5ULL << 30;
  *nearly = part < most ? part : most;
  return (uint64_t)whole.f_bavail * whole.f_frsize;
}

/** Has the keeper add up what the project holds, when that is due: hourly while there is room, and when there is none. */
static void watch_disk(time_t now) {
  uint64_t nearly, left = room_left(&nearly);
  int full = left < nearly, ends[2];
  if (disk.answer >= 0 || now < disk.spared) return;
  if (full && disk.at ? disk.guard && now - disk.looked < 120 : disk.at && (now - disk.at < 3600 || left < 2 * nearly)) return;
  if (pipe2(ends, O_CLOEXEC)) return;
  disk.guard = full && disk.at;
  disk.asked = left;
  disk.looked = now;
  disk.answer = ends[0];
  if (send_message(running.channel, 'm', "", ends[1], ends[1])) { close(ends[0]); disk.answer = -1; }
  close(ends[1]);
}

/** Takes the keeper's answer. Whether the disk is nearly full and most of the room that went is in this project. */
static int filled_the_disk(void) {
  uint64_t holds = 0, nearly, left = room_left(&nearly);
  int known = read(disk.answer, &holds, sizeof holds) == sizeof holds;
  close(disk.answer);
  disk.answer = -1;
  // More than it could add up in its time: not again at once. An engine that ended meanwhile is asked when it is back.
  if (!known && running.keeper > 0) disk.spared = time(NULL) + 3600;
  if (!known) return 0;
  if (!disk.guard) {
    disk.left = disk.asked;
    disk.had = holds;
    // Looked at with little room, it is looked at again as soon as there is more.
    disk.at = disk.asked >= 2 * nearly ? disk.looked : 1;
    return 0;
  }
  uint64_t took = holds > disk.had ? holds - disk.had : 0, went = disk.left > left ? disk.left - left : 0;
  return left < nearly && took > nearly / 2 && took > went / 2;
}

/** Whether a request may start the engine: at once, but for one ended for the disk, whose project is told first. */
static int may_start_again(void) {
  time_t now = time(NULL);
  if (!disk.filled) return 1;
  if (!disk.told) disk.told = now;
  // One command of Docker's asks more than once.
  if (now - disk.told < 10) return 0;
  disk.filled = 0;
  disk.spared = now + 600;
  return 1;
}

/** Tells the clients that wait why there is no engine, as its own answer would be read. */
static void refuse_clients(int docker) {
  char last[1024] = { 0 }, text[1400], quoted[1200];
  off_t size = lseek(running.log, 0, SEEK_END);
  ssize_t got = pread(running.log, last, sizeof last - 1, size > (off_t)sizeof last - 1 ? size - (off_t)sizeof last + 1 : 0);
  while (got > 0 && (last[got - 1] == '\n' || last[got - 1] == '\r')) last[--got] = 0;
  char *from = strrchr(last, '\n');
  size_t length = 0;
  for (from = from ? from + 1 : last; *from && length < sizeof quoted - 1; from++) if (*from >= ' ' && *from != '"' && *from != '\\') quoted[length++] = *from;
  quoted[length] = 0;
  int size_of = snprintf(text, sizeof text, "{\"message\":\"The container engine of this project could not start on this machine: %s\"}\n", *quoted ? quoted : "it ended without a word");
  for (int client; (client = accept4(docker, NULL, NULL, SOCK_CLOEXEC | SOCK_NONBLOCK)) >= 0; close(client)) {
    char request[4096];
    struct pollfd waiting = { .fd = client, .events = POLLIN };
    if (poll(&waiting, 1, 1000) > 0) (void)!recv(client, request, sizeof request, 0);
    dprintf(client, "HTTP/1.1 503 Service Unavailable\r\nContent-Type: application/json\r\nContent-Length: %d\r\nConnection: close\r\n\r\n%s", size_of, text);
    shutdown(client, SHUT_WR);
  }
}

/** Answers GitSpace: `add` a checkout, `remove` one from later engines, `status`, `stop`. Returns 0 for `stop`. */
static int answer_control(int control) {
  int client = accept4(control, NULL, NULL, SOCK_CLOEXEC);
  if (client < 0) return 1;
  struct timeval patience = { .tv_sec = 5 };
  setsockopt(client, SOL_SOCKET, SO_RCVTIMEO, &patience, sizeof patience);
  char line[4200] = { 0 };
  size_t length = 0;
  for (ssize_t got; length < sizeof line - 1 && !strchr(line, '\n') && (got = recv(client, line + length, sizeof line - 1 - length, 0)) > 0;) length += (size_t)got;
  char *path = strchr(line, '\t'), *end = strchr(line, '\n');
  const char *answer = "unknown request\n";
  int stay = 1;
  if (end) *end = 0;
  if (path) *path++ = 0;
  if (end && !strcmp(line, "status")) answer = running.keeper > 0 ? "running\n" : "waiting\n";
  if (end && !strcmp(line, "stop")) { stop_engine(); answer = "ok\n"; stay = 0; }
  if (end && path && (!strcmp(line, "add") || !strcmp(line, "remove")) && *path == '/') {
    answer = "ok\n";
    size_t kept = 0;
    for (size_t index = 0; index < entry_count; index++) if (entries[index].kind != WRITE || strcmp(entries[index].path, path)) entries[kept++] = entries[index];
    entry_count = kept;
    if (*line == 'a') {
      struct message message;
      char entry[4200];
      snprintf(entry, sizeof entry, "write?\t%s", path);
      add_entry(entry);
      if (running.keeper > 0 && (send_message(running.channel, 'a', path, -1, -1) || receive_message(running.channel, &message, 30) != 'a')) answer = "the running engine did not take the folder\n";
    }
  }
  send(client, answer, strlen(answer), MSG_NOSIGNAL);
  close(client);
  return stay;
}

static int engine(const char *folder, const char *policy, char **program) {
  char path[4096], docker_path[4096];
  as_engine = 1;
  engine_folder = folder;
  refusal = "GitSpace could not start this project's container engine";
  errno = 0;
  if (!geteuid()) die("it never runs as the computer's administrator");
  engine_path(path, sizeof path, "lock");
  int lock = held[0] = open(path, O_RDWR | O_CREAT | O_CLOEXEC | O_NOFOLLOW, 0600);
  if (lock < 0) die("%s", path);
  if (flock(lock, LOCK_EX | LOCK_NB)) _exit(75);
  parse_policy(policy);
  if (!use_namespaces || use_landlock || use_sockets || !temp_path) { errno = 0; die("the policy is not an engine's"); }
  engine_path(path, sizeof path, "engine.log");
  running.log = open(path, O_RDWR | O_CREAT | O_APPEND | O_CLOEXEC | O_NOFOLLOW, 0600);
  if (running.log < 0) die("%s", path);
  engine_path(docker_path, sizeof docker_path, "socket/docker.sock");
  int docker = listen_at(docker_path);
  engine_path(path, sizeof path, "ports.sock");
  int ports = held[1] = listen_at(path);
  engine_path(path, sizeof path, "control.sock");
  int control = held[2] = listen_at(path);
  fcntl(docker, F_SETFL, O_NONBLOCK);
  setsid();
  signal(SIGPIPE, SIG_IGN);
  struct sigaction action = { .sa_handler = stop };
  sigaction(SIGTERM, &action, NULL);
  sigaction(SIGINT, &action, NULL);
  signal(SIGHUP, SIG_IGN);
  running.life = -1;
  if (write(1, "ready\n", 6) != 6) return 125;
  int nothing = open("/dev/null", O_RDWR | O_CLOEXEC);
  for (int descriptor = 0; descriptor < 3; descriptor++) dup2(nothing, descriptor);

  while (!stopping) {
    int up = running.keeper > 0;
    struct pollfd waiting[] = { { .fd = control, .events = POLLIN }, { .fd = up ? -1 : docker, .events = POLLIN }, { .fd = up ? ports : -1, .events = POLLIN }, { .fd = running.channel, .events = POLLIN }, { .fd = disk.answer, .events = POLLIN } };
    int ready = poll(waiting, 5, up ? 1000 * (idle_seconds < 60 ? idle_seconds : 30) : -1);
    if (ready < 0) continue;
    if (waiting[3].revents) {
      // It ended by itself.
      time_t lived = time(NULL) - running.began;
      forget_engine();
      if (lived < 60) refuse_clients(docker);
      continue;
    }
    if (waiting[0].revents && !answer_control(control)) break;
    if (waiting[1].revents && !may_start_again()) refuse_clients(docker);
    else if (waiting[1].revents && start_engine(docker, program)) { forget_engine(); refuse_clients(docker); sleep(1); }
    if (waiting[2].revents) open_port(ports, running.channel);
    if (waiting[4].revents && filled_the_disk()) {
      stop_engine();
      if (!ftruncate(running.log, 0)) dprintf(running.log, "this project took most of the room that was left on its disk, so its containers were stopped. Delete what it doesn't need. From ten seconds after this message a request starts the engine again for ten minutes, so that docker can delete images and volumes\n");
      disk.told = 0;
      disk.filled = 1;
    }
    if (running.keeper > 0) {
      time_t now = time(NULL);
      if (in_use(docker_path)) running.used = now;
      // Without its network containers can't go on either.
      if (now - running.used >= idle_seconds || waitpid(running.network, NULL, WNOHANG) == running.network) stop_engine();
      else watch_disk(now);
    }
  }
  stop_engine();
  return 0;
}

/** `--as-everyone POLICY PROGRAM ARG...`: runs a program of the system once in such a view, as the root of every id a
 * container's files can belong to. The machine's user can't delete those. */
static int run_as_everyone(const char *policy, char **program) {
  struct message message;
  int channel[2];
  refusal = "GitSpace could not work on a container's files";
  errno = 0;
  if (!geteuid()) die("it never runs as the computer's administrator");
  parse_policy(policy);
  as_engine = 1;
  running.log = 2;
  if (socketpair(AF_UNIX, SOCK_SEQPACKET | SOCK_CLOEXEC, 0, channel)) die("channel");
  pid_t child = fork();
  if (child < 0) die("process");
  if (!child) {
    prctl(PR_SET_PDEATHSIG, SIGKILL, 0, 0, 0);
    if (unshare(CLONE_NEWUSER)) die("a user namespace");
    if (send_message(channel[1], 'u', "", -1, -1) || receive_message(channel[1], &message, 30) != 'u') _exit(125);
    if (setgroups(0, NULL) || setresgid(0, 0, 0) || setresuid(0, 0, 0)) die("its root user");
    prctl(PR_SET_PDEATHSIG, SIGKILL, 0, 0, 0);
    if (unshare(CLONE_NEWPID | CLONE_NEWIPC | CLONE_NEWNET)) die("its namespaces");
    pid_t inner = fork();
    if (inner < 0) die("process");
    if (!inner) {
      prctl(PR_SET_PDEATHSIG, SIGKILL, 0, 0, 0);
      build_view();
      if (install_rules()) die("system call rules");
      execvp(program[0], program);
      die("%s", program[0]);
    }
    _exit(exit_code(wait_for(inner, -1, -1)));
  }
  if (receive_message(channel[0], &message, 30) != 'u' || map_users(child) || send_message(channel[0], 'u', "", -1, -1)) kill(child, SIGKILL);
  return exit_code(wait_for(child, -1, -1));
}
