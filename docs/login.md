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
tjorch person remove kim               # signs her out everywhere
```

Whoever forgot a password gets another link. Passwords are stored with scrypt, logins and invitations only as
hashes. A login ends after 30 days without use. After five wrong passwords the next try has to wait, up to a
minute. Signing out, here or everywhere, also closes open streams and terminals.

Let people in over HTTPS only: put a proxy or tunnel in front and name its address in `publicUrls`. The
cookie is then marked as secure.

## With a plugin

`login = "<id of the plugin>"`. If that plugin does not run, nobody but the operator gets in; tjorch never
falls back to another way. A plugin does it in one of two ways:

- **A verified identity with every request** (`api.identity.register`), for a login in front of the server that
  signs who somebody is into a header.
- **A login of its own** (`api.login.register`). tjorch sends the browser where `start` says and takes it back at
  `/api/v1/login/callback`; `finish` says who it is, whether an operator, and until when. tjorch makes sure that it
  is the browser it sent away, and keeps cookie, sessions and signing out itself. `end` signs out at the login
  service as well. `notify` takes its call to `/api/v1/login/notify` when somebody was signed out or locked there.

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
| `GET /login` | how people log in here, and who you are; open to everybody |
| `POST /login` | `{person, password}` |
| `POST /login/invitation` | `{token}` says whom it is for; with `password` it accepts it |
| `POST /login/password` | `{old, new}`; ends the other logins |
| `GET /login/start?return=/…` | sends the browser to the login service |
| `POST /logout` | `{everywhere?}`; the answer may name an address to go on to |
| `GET /people`, `POST /people/invite`, `POST /people/remove` | the last two only for operators |
