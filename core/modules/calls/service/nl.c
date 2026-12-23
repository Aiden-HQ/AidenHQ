#define _GNU_SOURCE
#include <dlfcn.h>
#include <errno.h>
#include <linux/netlink.h>
#include <linux/rtnetlink.h>
#include <sys/socket.h>
/* gVisor refuses the whole bind over RTMGRP_NOTIFY, a group Chromium asks for; without a network list WebRTC never connects. */
int bind(int fd, const struct sockaddr *a, socklen_t n) {
  static int (*real)(int, const struct sockaddr *, socklen_t);
  if (!real) real = dlsym(RTLD_NEXT, "bind");
  int r = real(fd, a, n);
  if (r == 0 || errno != EOPNOTSUPP || !a || a->sa_family != AF_NETLINK || n < sizeof(struct sockaddr_nl)) return r;
  struct sockaddr_nl quiet = *(const struct sockaddr_nl *)a;
  quiet.nl_groups &= ~RTMGRP_NOTIFY;
  return real(fd, (struct sockaddr *)&quiet, sizeof quiet);
}
