/** Raw OpenSSH observations, shared by onboarding and operator diagnostics. */
export function sshIdentityLines(stdout: string): string[] {
  return stdout
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "" && !/has no identities/i.test(line));
}

export function sshAgentUnavailable(code: number | null, text: string): boolean {
  return (
    code === 2 || /could not open a connection|error connecting to agent|agent refused/i.test(text)
  );
}

/** Every `key value` row of the output, lowercased key, in order and unmerged.
 * SSH's first scalar value wins, but this parser applies no precedence: the
 * caller picks the first row of a scalar key, and repeated identityfile rows
 * stay separate. */
export function sshConfigRows(text: string): Array<readonly [string, string]> {
  return text.split("\n").flatMap((line) => {
    const match = /^(\S+)\s+(.+)$/.exec(line.trim());
    return match ? [[match[1]!.toLowerCase(), match[2]!.trim()] as const] : [];
  });
}

/** What follows a remedy that starts an ssh agent in the operator's own shell:
 * ssh finds an agent through SSH_AUTH_SOCK, which `eval "$(ssh-agent -s)"`
 * sets in that shell alone, so a qcr already running never reaches it.
 * `relaunch` is the command to start again from that shell. One wording for
 * the onboarding ssh step and the TUI's connection triage. */
export function newAgentFollowUp(relaunch: string): string {
  return (
    "The agent this starts is known only to that shell, through its SSH_AUTH_SOCK, and this session cannot " +
    `reach it: quit, start \`${relaunch}\` again from that same shell`
  );
}

export const SSH_HOST_KEY_FAILURE =
  /host key verification failed|remote host identification has changed/i;
export const SSH_DNS_FAILURE = /could not resolve hostname|name or service not known/i;
export const SSH_TIMEOUT_FAILURE = /connection timed out|operation timed out|timed out after/i;
export const SSH_ROUTE_FAILURE = /connection refused|no route to host|network is unreachable/i;
