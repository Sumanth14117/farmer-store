// Guards asynchronous authentication work.
//
// Every restore or revalidation takes a ticket. A newer operation, a sign-in, a
// sign-out or a session expiry makes all older tickets stale, so a slow response
// can never overwrite newer authentication state.
export function createAuthGuard() {
  let version = 0;
  return {
    begin() {
      version += 1;
      return version;
    },
    invalidate() {
      version += 1;
    },
    isCurrent(ticket) {
      return ticket === version;
    },
  };
}
