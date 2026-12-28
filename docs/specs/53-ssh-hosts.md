# 53 — SSH hosts for agents

Issue #954. Status: **built**. The measurements below come from a throwaway server, agent and keys on 127.0.0.1
(OpenSSH for Windows 9.5p2, OpenSSH 10.6p2 of Git for Windows).

The user keeps a list of SSH hosts. A session's agent sees the ones that apply to its project, by name, and runs commands and copies
files through Switchboard's own MCP server. Switchboard starts the installed `ssh` and `scp`; it stores no private key and no passphrase.

## Measured

| Question | Result |
|---|---|
| Which `ssh` on Windows | Two are usual. The one of Git for Windows comes first on `PATH` and cannot reach the agent a password manager offers (a named pipe): `Bad file descriptor`. The one in `System32\OpenSSH` can. |
| Offering one key | Without a choice, `ssh` offered all three keys of the agent. With the public part as `IdentityFile` and `IdentitiesOnly yes` it offered the picked one only. |
| An unknown host | `StrictHostKeyChecking yes` refuses before any sign-in. A connection with `PreferredAuthentications none` and `accept-new` into a file of its own fetches the host's key without offering one of the user's. |
| A changed host key | Refused, also with `accept-new`. |
| Two `UserKnownHostsFile` entries | Both are read, only the first one is written. |
| A jump host | Options on the command line do not reach the connection to the jump host. A generated config file with a block per host does. The picked key was offered to both. |
| `ProxyJump` | It puts the path of the config into a command without quotes, so a space or a `%` in it breaks the connection. The same command written out as `ProxyCommand`, with quotes, works. |
| A host of the user's own config | An option given with `-o` wins over what the config says. |
| A command | It arrives as one text, unchanged, and its exit code comes back. 255 can also mean that `ssh` itself failed. With `-E`, what `ssh` says itself goes to a file, also from the connection to a jump host, so the two are told apart. One line is not caught: when the connection drops during a command, `Connection to <address> closed by remote host.` is on the error output, and the `ssh` of Windows ends with 4294967295 instead of 255. |
| Limits | A hanging command ends when the process is killed. 26 MB of output came through in 1.5 s, so Switchboard cuts it itself. |
| Copying | `scp` with the same config copies names with spaces and umlauts. It reads a remote name to download as a pattern, so `\ * ? [ ]` are escaped. Killing `scp` leaves its `ssh` running, so the whole process tree is ended. |
| A name inside `.git` | Windows opens `.git::$INDEX_ALLOCATION/hooks/x` as `.git/hooks/x`, so a check of the text alone lets it through. |
| A missing agent | `ssh` then tries to read the public file as a private key and complains about its permissions. The message for the user is Switchboard's own. |

Not measured: macOS and Linux, a password manager that asks on each use, a real host on another machine.

## Decisions

E1 to E5 are in the issue's comment. The owner settled E6, E7, E10 and E11 on 2026-12-23, before the build.

| ID | Decision | Why |
|---|---|---|
| E1 | Keys come from the SSH agent, or as a reference to an existing key file. | The password manager keeps the private key. |
| E2 | No password sign-in. | Each password manager would need its own integration. |
| E3 | The user confirms an unknown host's fingerprint. A changed key is always refused. | Somebody may be in between. |
| E4 | Allow once, always allow, deny, through `src/app/consent.js`; a host can ask before every command and copy. | One pattern with the browser (spec 52). |
| E5 | The host list is a module of its own, not part of the tools. | #40 needs it. |
| E6 | Each host is one of two kinds. **Own**: address, user and key are in Switchboard, which writes a config for the one run; the user's `~/.ssh/config` is not read, exactly one key is offered, and a jump host is another host of the list. **From the SSH config**: a name in the user's `~/.ssh/config`, which `ssh` reads itself. | Identity files add up in a config, so an included one would offer further keys. Who has a working config should not have to type it again. |
| E7 | Confirmed host keys go to a file of the app. The user's `known_hosts` is read as well and never written. | A host the user already knows asks nothing. |
| E8 | On Windows `System32\OpenSSH` comes first, then `PATH`; a setting names another one. | Measured: Git's cannot reach the agent. |
| E9 | A call answers after 45 seconds at the latest: with its result, or with an id to ask again. This covers the questions as well. The run ends after 10 minutes. | A tool call has a limit of its own (spec 51). |
| E10 | A file is copied only from and into the session's project, and folders the user adds in the project's settings, checked on real paths. The user's `~/.ssh` and the app's own data folder are locked in every case (a project that lies in the data folder itself, such as a task's worktree, can be used), `.git` for writing; the real path is checked and handed to `scp`. There is no switch for "everywhere". | The agent works on the project; more is the user's choice per folder. |
| E11 | The record holds time, session, host, kind and result, not the command. | A command can contain a password, and the transcript has it anyway. |
| E12 | A host marked as production asks every time by default. | Requirement of the issue. |

## The parts

| Module | What it does |
|---|---|
| `src/app/ssh-hosts.js` | The list, its rules, which project may use what, the added folders. The one writer of `sshHosts`, `sshAccess`, `sshPath` and `sshAgent`. |
| `src/app/ssh-exec.js` | Finds `ssh`, `scp` and `ssh-add`, writes the config, runs, cuts output, ends the process tree, reads the agent's public keys and a host's key, turns `ssh`'s own failures into sentences. |
| `src/app/ssh-service.js` | One object per registration: the questions, the host keys on the way, the jobs, the local path check, the record. Also the settings pages' IPC and Test. |
| `src/servers/ssh-tools.js` | The `ssh` tool group: `sshHosts`, `sshRun`, `sshUpload`, `sshDownload`, `sshResult`. |
| `src/renderer/panels/settings-ssh.js` | The SSH hosts page of the global and the project settings. |

The launch toggle is `sshTools`, off by default. A session that a review or a task started gets no host (depth 1, spec 39).

Since #970 (2026-12-28) a global switch per tool group (Settings → Switchboard tools, off by default) lies under the backend's own value; `sshTools` follows that order.

## How a call goes

1. The host is looked up among those of the project. An unknown name and a host of another project give the same sentence. The agent
   never gets an address, a user or a key from Switchboard. What `ssh` says itself names the address, so the agent gets a sentence of
   Switchboard instead.
2. The user is asked, unless the host is on a list. A host that asks every time shows the command or the file; characters that cannot be
   seen, or that turn the reading direction, are spelled out in it, and a long text says how long it is.
3. The key of every host on the way is checked, the far jump host first. An unknown one is shown with its fingerprint. A found key is not
   asked about ahead of a run again for 10 minutes, unless a run fails at the sign-in or at a key; `ssh` itself checks it on every run.
4. The program runs without a terminal and without input, in the app's own folder and not in the project. Agent and port forwarding are
   off. For each stream the first and the last 20,000 bytes are kept.
5. Copying always uses the SFTP protocol (`scp -s`, OpenSSH 8.7 or newer): the old protocol runs the remote path through the host's shell.
6. The files written for the run are removed when it ends, and leftovers of a killed app at a start more than an hour later.

Changing where a host leads (address, user, port, jump host, kind) takes the "always allow" of that host, and of every host reached through it, back
everywhere. A project that is moved keeps its hosts. A settings import brings no
host, no grant and no program path.

## Known limits

- This is not a barrier. An agent with a shell can call `ssh` itself, and an unlocked agent answers it.
- Commands and their output are in the CLI's transcript.
- A command that is ended here may go on running on the host.
- For a host from the SSH config, that config decides which keys are offered, how a jump host is reached and which programs it starts. What the connection to such a jump host says, a login banner for example, can reach the agent.
- A host that is known by a key of one type and answers with another type is shown as unknown, without a word about the known one (not measured).
- An allowed host can be asked for its own address by a command. Hiding it keeps it out of Switchboard's answers only.
- Between the check of a local path and the copy somebody with a shell could swap a folder for a link.
- Only single files are copied, no folders.
