# Security

## Reporting a weakness

Please do not open a public issue. Report it on GitHub under **Security → Report a vulnerability**
([private vulnerability reporting](https://github.com/TueJon/tjorch/security/advisories/new)). If that is not offered to you,
open an issue that says only that you have something to report, without what it is.

Say what somebody could do, how, and with which commit. This is a project of one person: expect an answer within
a week or so, not a day. Corrections go into `main` and the next release; older releases get none.

## What to know

TJorch starts coding agents that run commands on your machine, or on another one that you have paired with the server.
**By default they run without asking for confirmation**, because nobody is there to give it, and as your own user. Such
an agent can do whatever you can, and can be talked into things by what it reads: an issue, a web page, a dependency.

What TJorch protects:

- The API and the web UI answer only to somebody who is logged in, under the server's own addresses, and take
  writes only from their own pages. The server listens on `127.0.0.1` unless you change that. [docs/login.md](docs/login.md)
- Spaces keep people apart: who is no member sees nothing of a space.
- A running agent has a token for its own turn. With it, it can end the turn and work on its own task, but not answer a
  question or act as a person. It opens nothing at the address people use, only one on `127.0.0.1` of the agent's machine.
- An agent with an operating system `user` of its own cannot read the server's files. TJorch checks that
  before it starts one. [docs/separate-user.md](docs/separate-user.md)
- A machine with agents is let in with a code that works once, for ten minutes, and afterwards by a key that never leaves it; what
  the server has stored lets nobody pose as that machine. The machine opens the connection, over https only unless the server is
  on the same one, and nothing listens on it but that address on `127.0.0.1`. [More below](#when-the-agents-are-on-another-machine)
- The server sends push messages only to public addresses, although browsers name them, and encrypts them for the
  one device. [docs/push.md](docs/push.md)
- A plugin runs only after an operator has added it, and only in that version.
- Without a login the server says only whether it works, which commit it is, and how much memory it uses (`/health`).
  `/metrics` needs a token of its own, which opens nothing else, and gives numbers only: no title, no person, no space.

What it does not protect:

- **An agent that runs as the server's user**, on the server's machine, can read the operator token and get around all of the
  above. The limits are then instructions, no wall.
- A machine with agents from its server: see below.
- Agents of one user from each other, and anything on the machine or the network that this user can reach.
- The server from its plugins: they can do whatever it can. [docs/plugins.md](docs/plugins.md)
- Whoever is logged in can run commands on every machine with agents, through them. Log in only people you would give a shell there.

Not a weakness, therefore: an agent of the server's user that reads the token, or a person who is logged in and
lets an agent run a command. A way around one of the points in the first list is one.

### When the agents are on another machine

The operator token is not on that machine, unless you put it there. An agent that runs as the user of `tjorch runner` can read
the key of that machine, end the turns of other agents there and say untrue things about them. It cannot answer questions or act as
a person. An agent with a `user` of its own cannot do that either, as on one machine. What such a machine says counts only for what
is on it: it cannot write into a terminal of another machine, end a turn there, or stop a task that has moved there.

**Whoever has taken over the server can do nearly everything on the machine that the agents can**, because the server writes
what they are told. `config.toml` on the machine keeps this from it, and the server cannot change it:

- which programs run as agents, with which arguments, environment and accounts, and as which user;
- how many at once, and whether they may use up credits you have bought;
- in which `directories` an agent starts, with the repository around them; that stops mistakes, but an agent with a shell goes
  where its user may;
- whether there are `terminals` and `probes` at all;
- that no worktree is removed with something in it that is nowhere else, also if git has been told to overlook it.

So put a server that can be reached from the internet behind a login with a second factor, through a plugin, and give the
agents a user or a machine that owns nothing else. `tjorch runner revoke` ends what a machine that is lost, or that you no
longer trust, may do.

**What the server stores of such a machine**, in its copies too: goals, notes, results, questions with their evidence and diffs,
attachments, what a probe has found, paths of docks and checkouts, names of branches, agents, accounts, users and models, tokens and
quotas, and why a turn failed, with up to 4,000 characters of what it printed. The output of a turn and the screen of a terminal pass
through while somebody looks and are not kept there. Logins, environments, arguments, the agents' own session files and
files nobody attached never leave the machine.
