# People and logging in

The operator token in `~/.tjorch/operator-token` always works, for whoever has it, and is what the CLI uses.
Everybody else logs in, in exactly one way: the one that `login` names in `config.toml`.

There are **operators**, who see to people and plugins, and **members**. There are no other roles.

## With a password

`login = "password"` is built in and the default.

```sh
tjorch person invite kim --name Kim    # prints a link: she sets a password with it, once, within a week
tjorch person invite jo                # you, to log in from your phone without the token
tjorch person invite lee --operator
tjorch person list
tjorch person remove kim               # signs her out everywhere and stops what was hers
tjorch person name "Jo Berger"         # how you are called yourself; others change theirs in the web UI
tjorch person password                 # changes your own; in the web UI: Change password
```

The command line acts with the operator token, so it changes the password of whom that belongs to. Everybody else
does it in the web UI. Whoever forgot a password gets another link. A password has at least 12 characters and is none of those everybody
tries first. Passwords are stored with scrypt, logins and invitations only as hashes. A login ends after 30 days
without use, and after 90 days in any case. A new password ends all others. Signing out, here or everywhere, and
being removed also close open streams and terminals.

After five wrong passwords the next try has to wait, up to a minute. Strangers cannot lock anybody out with that:
a browser somebody has logged in with before is counted by itself. In a new browser they may have to wait while
somebody guesses; a link of the operator lets them in at once. The log of the server has a line for every wrong
password that was checked, with the person it was for. Of a name nobody has it shows three letters, because it may
be a password typed into the wrong field.

Let people in over HTTPS only: put a proxy or tunnel in front that passes on the `Host` header, and name its
address in `publicUrls`. The web UI logs nobody in over plain http, except on `localhost`.

### What to know before letting somebody in

- **Whoever is logged in can run commands on this machine**, through the agents. If an agent runs as the server's own
  user, they can also read the operator token, and "member" is then no wall. Agents with a `user` of their own
  cannot ([separate-user.md](separate-user.md)).
- **The probe of an automation is a program**, and if the agent has no `user` of its own, it runs as the server's. So
  only operators say which one: a member can make, change and run automations, but not give one a probe, change it, copy such an
  automation, give it to another agent or take it to another space. Keep the program and what it reads where no agent can write.
- **Removing somebody** also stops their work; see below. If they could have read the operator token, delete
  `operator-token` and start the server again; it makes a new one.
- **Give TJorch a host name of its own.** A browser sends a cookie to every port of a host, also to a page an agent
  has just started on another one.
- **The operator token in a browser** (`tjorch open`) stays there, readable for the page, until you sign out. Use it on
  your own machine; elsewhere, invite yourself.

### What somebody leaves behind

Nothing of a person who was removed goes on by itself, and nothing is lost: it is all the operator's from then on,
whose server it is.

- **Tasks** that run are stopped. Tasks that are queued or wait for a time, a check or another task wait for the
  operator, with the reason, under "Needs you". `tjorch task resume <id>` lets one go on, also waiting for what it had
  been waiting for; `tjorch task close <id>` ends it.
- **Questions** are the operator's to answer. An answer or a message that could still have been taken back does not count.
- **Automations** are switched off. The operator can switch them on again.
- **Spaces** stay with their other members. The operator becomes a member where something of the above is, or where
  nobody would be left.

`tjorch person remove` names what it has stopped. This also holds for somebody a plugin logs in, but the plugin has
to stop letting them in: if it does not, they come back with their next request, as a new person without a space or a task.

### What there is not

No roles besides the two, no second factor, no reset by mail, no list of leaked passwords, and no limit per
address: behind a proxy the server sees only the proxy, and what a header says about the caller can be made
up. Limit requests in the proxy if the server is open to the internet; a flood can keep people from logging in with
a new browser. Whoever needs more puts a login service in the place of the password, as below.

### Why a cookie and not a JSON Web Token

The cookie holds a random number, and the server looks up whose it is with every request. So signing out, a new
password and removing somebody count at once. A signed token is valid until it runs out, unless the server
keeps a list of those that are not, and then it is a lookup again. A token would also have to lie where scripts can
read it, or in the same cookie. Such tokens are right between services: the login service below signs one, TJorch
checks it once and then gives out its own cookie.

## With a plugin

`login = "<id of the plugin>"`. If that plugin does not run, nobody but the operator gets in; TJorch never
falls back to another way. A plugin does it in one of two ways:

- **A verified identity with every request** (`api.identity.register`), for a login in front of the server that
  signs who somebody is into a header.
- **A login of its own** (`api.login.register`). TJorch sends the browser where `start` says and takes it back at
  `/api/v1/login/callback`; `finish` says who it is, whether an operator, and until when. TJorch makes sure that it
  is the browser it sent away, and keeps cookie, sessions and signing out itself. `end` signs out at the login
  service as well. `notify` takes its call to `/api/v1/login/notify` when somebody was signed out or locked there.
  Without `notify`, that and a change of roles count from the next login, so let `finish` give a short time.
  What `start` or `finish` throws is for the person who wanted in: the browser goes back to the web UI, and `GET /login`
  has it as `refused` for a minute. Whoever is in already and comes back once more, with the Back button, sees the web UI.

With an identity in every request there is nothing to sign out here, and a stream or terminal that is open stays
open until its connection ends.

[examples/oidc-login](../examples/oidc-login/index.mjs) is such a plugin for any OpenID Connect provider: code
flow with PKCE, roles from a claim, back-channel logout. It has no dependencies and is tested against a fake
provider, not against a real one.

```sh
tjorch plugin add examples/oidc-login     # after the settings at the top of its index.mjs are in config.toml
```

The id a login gives is what tasks and decisions are stored under. It must never change or go to somebody
else, so use what the provider promises that for, such as `sub`, and not a mail address.

## API

| Route | |
|---|---|
| `GET /login` | how people log in here, who you are, and why a login service has just `refused` you; open to everybody |
| `POST /login` | `{person, password}` |
| `POST /login/invitation` | `{token}` says whom it is for; with `password` it accepts it |
| `POST /login/password` | `{old, new}`: changes your own; ends all your other logins |
| `POST /people/name` | `{name}`: how you are called yourself; not with a login service, which says it |
| `GET /login/start?return=/…` | sends the browser to the login service |
| `POST /logout` | `{everywhere?}`; the answer may name an address to go on to |
| `GET /push`, `POST /push/…` | the devices you are [told on](push.md), which end with their login |
| `GET /people`, `POST /people/invite`, `POST /people/remove` | the last two only for operators; `remove` answers with the tasks and automations it `stopped` |
