# Security

## Reporting a weakness

Please do not open a public issue. Report it on GitHub under **Security → Report a vulnerability**
([private vulnerability reporting](https://github.com/TueJon/tjorch/security/advisories/new)). If that is not offered to you,
open an issue that says only that you have something to report, without what it is.

Say what somebody could do, how, and with which commit. This is a project of one person: expect an answer within
a week or so, not a day. There is no stable release yet; corrections go into `main`.

## What to know

TJorch starts coding agents that run commands on your machine. **By default they run without asking for
confirmation**, because nobody is there to give it, and as your own user. Such an agent can do whatever you can, and can
be talked into things by what it reads: an issue, a web page, a dependency.

What TJorch protects:

- The API and the web UI answer only to somebody who is logged in, under the server's own addresses, and take
  writes only from their own pages. The server listens on `127.0.0.1` unless you change that. [docs/login.md](docs/login.md)
- Spaces keep people apart: who is no member sees nothing of a space.
- A running agent has a token for its own turn. With it, it can end the turn and work on its own task, but not answer a
  question or act as a person. It opens nothing at the address people use, only one on `127.0.0.1` of the agent's machine.
- An agent with an operating system `user` of its own cannot read the server's files. TJorch checks that
  before it starts one. [docs/separate-user.md](docs/separate-user.md)
- The server sends push messages only to public addresses, although browsers name them, and encrypts them for the
  one device. [docs/push.md](docs/push.md)
- A plugin runs only after an operator has added it, and only in that version.
- Without a login the server says only whether it works, which commit it is, and how much memory it uses (`/health`).
  `/metrics` needs a token of its own, which opens nothing else, and gives numbers only: no title, no person, no space.

What it does not protect:

- **An agent that runs as the server's user** can read the operator token and get around all of the above. The limits
  are then instructions, no wall.
- Agents of one user from each other, and anything on the machine or the network that this user can reach.
- The server from its plugins: they can do whatever it can. [docs/plugins.md](docs/plugins.md)
- Whoever is logged in can run commands on the machine, through the agents. Log in only people you would give a shell.

Not a weakness, therefore: an agent of the server's user that reads the token, or a person who is logged in and
lets an agent run a command. A way around one of the points in the first list is one.
