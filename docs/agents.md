# Agents, logins and subscriptions

TJorch starts programs. It never logs in at a provider, never reads or stores a provider's credentials, and
never sends a request to a model itself. A subscription is used through the program its provider allows, by
the person it belongs to, who logged in with that program.

```sh
tjorch agents             # installed? logged in? usable? and how to add others
tjorch agents opencode    # the models it can be told to use
```

The API says the same: `GET /api/v1/agents` and `GET /api/v1/agents/models?agent=<name>`. TJorch finds out by
asking the program (`claude auth status`, `codex login status`, `opencode auth list`), as the user and with
the account the agent runs with. "Logged in" means that the program has a login. Whether the subscription
behind it is paid shows with the first turn.

Agents, logins and accounts are those of a machine. If there are [several](setup.md), each has its own `config.toml` with
its own agents, and people log in there; two accounts of the same name on two machines are two accounts. `tjorch agents`
shows all of them, `--runner <runner>` those of one machine, and in the API it is `?runner=<runner>`.

## Adding one

For an agent of the catalogue `tjorch agents` prints the lines for `config.toml`. Any other needs the same:

```toml
[agents.opencode]
adapter = "opencode"
command = "opencode"
args = ["--auto"]                   # nobody is there to confirm anything
terminalArgs = ["--auto"]
model = "opencode-go/some-model"    # provider/model, as `tjorch agents opencode` lists them

[agents.other]                      # any agent that speaks the Agent Client Protocol
adapter = "acp"
command = "my-agent"
args = ["acp"]
permissions = "allow"               # what it hears when it asks for permission; default "reject"
terminalArgs = ["--session", "{session}"]   # only if the program can open a session for a person
login = "my-agent login"            # shown to a person
loginCheck = ["login", "status"]    # exits with 0 if somebody is logged in
listModels = ["models"]             # prints one model per line
```

OpenCode has to be version 2, on npm `@opencode/cli`. The package `opencode-ai` is version 1, which does not know
the options TJorch needs; `tjorch agents` says so. The free models of OpenCode need no login: they work although
`tjorch agents` says that nobody is logged in.

The catalogue itself is one list in `packages/runner/src/catalogue.ts`.

## Several accounts

An agent runs on one account with its own name, or on those it lists. Each needs an `[accounts.<name>]` with the
variable that makes the program use another login; two with the same `env` would be one login, and are refused.

| Program | Variable |
|---|---|
| Claude Code | `CLAUDE_CONFIG_DIR` |
| Codex | `CODEX_HOME` |
| OpenCode | `XDG_DATA_HOME` (the commands the agent runs see it as well) |

```toml
[agents.codex]
adapter = "codex"
command = "codex"
accounts = ["work", "second"]
sharedSessions = true               # only if both homes have the same sessions, see below

[accounts.work]
env = { CODEX_HOME = "/home/me/.codex-work" }
parallel = 3                        # turns at the same time
reserve = 0.2                       # 20 % of every window stay for you
credits = 2000                      # go beyond the quota while more credits than this are left

[accounts.second]
env = { CODEX_HOME = "/home/me/.codex-second" }
```

`tjorch agents` prints the command with which you log in on each. Whether a provider allows several subscriptions
to one person is between you and the provider.

**Which account a turn gets.** The one of the task's session, while that may start turns. Otherwise the one whose
fullest window is used the least; if several are, the one with fewer running turns. This fills all accounts evenly,
the ones you use yourself as well, until all are empty at the same time. So give the account you work on a `reserve`.

**When a quota is used up**, also in the middle of a turn, that account gets no turn until the quota starts anew, or
for half an hour if the program does not say when. The task goes on with the next account at once. Nobody is asked,
and it does not count as a failed try, only as a turn of the budget. When no account is left, the task says so and
starts by itself at the earliest of these times.

**When an account does not work** (its login was revoked, a bill was refused, or the provider fails three times in a
row), it is held as well, and you hear of it once: `tjorch status` and the web UI show the account and what the
provider said. Its tasks stay in the queue or go on with the next account. One turn an hour tries it again. Once you
have logged in or paid, `tjorch release <account>` starts its tasks at once. That also lifts a used-up quota, for
instance after you have bought more. A provider's refusal is recognised for Claude Code, Codex, OpenCode and, for the
login only, agents of the `acp` adapter.

**What the agent notices.** On another account it starts with an empty context: with the goal, the notes that were
saved, and the hint that the turn before was cut off and may have left something behind. So it is worth saving notes
during a long turn (`tjorch turn checkpoint`). If the homes share their sessions, for Codex by making `sessions` of
one a symbolic link to that of the other, say `sharedSessions = true`, and it goes on where it was. TJorch does not
check that they do; if they do not, the turn fails because the program does not find the session.

**Prepaid credits.** Codex goes on with credits by itself once a quota is used up. TJorch ends such a turn within
some seconds and gives the task to another account, unless `credits` allows it, and then only down to that number. Quota
that is still there on another account goes first. An account that is billed by use, with credits "without limit",
never goes beyond its quota; if it has no quota at all, it is only used by an agent that names no other account. Only
Codex says how many credits there are. Extra usage that you have switched on at another provider is not seen by TJorch;
switch it off there if you do not want it.

**What TJorch knows of a quota** is what the program says during a turn. An account on which no turn runs says nothing,
so what you use yourself shows with the next turn. When nothing is known, or what was known is over, TJorch asks
Codex: it starts `codex app-server` with the account's login and sends `account/rateLimits/read` [13], every ten
minutes at most, one account at a time, never beside a turn. Claude Code documents no such way, so there it stays
unknown until the next turn. `tjorch quotas` shows all of it.

## Adapters

| | opencode | acp |
|---|---|---|
| headless | `opencode run --standalone --format json …`, the brief on stdin | the configured program; TJorch talks to it over stdin and stdout |
| resume | `--session <id>` | `session/resume` or `session/load`, if the agent offers one. Otherwise every turn starts fresh |
| model | `--model provider/model` | the session option of the category `model`; an agent without one refuses the turn |
| tokens | every request, cached and reasoning tokens included | unknown: some agents send a number with their answer, but the protocol leaves open whether it is that of the turn or a running total. So `turnBudget` limits such an agent, `tokenBudget` does not |
| context | the last request | `usage_update`, if the agent sends it |
| quota used up | known; when it starts anew is not | an error for a person |
| login or bill refused | known: the account is held | the login: the account is held |
| terminal | `opencode --standalone --session <id>` | none, unless `terminalArgs` contains `{session}` |

`--standalone` keeps OpenCode from handing the work to its background service. That service is shared, does not
have the environment of the turn, and would go on after TJorch has ended it.

An ACP agent works with the files and commands of the machine itself; TJorch offers it none over the
protocol. Where it asks for permission, it hears what `permissions` says, once and never for good.

## Which subscription can be used how

As of 23 December 2026. **Documented**: the provider's own page says so. **Tried**: done with TJorch or by hand
on a Linux machine. Terms change; the page counts, not this table.

| Subscription | Way | State |
|---|---|---|
| Claude Pro, Max, Team | `claude` adapter: Claude Code itself, logged in by its owner | **Documented**: `claude -p` draws from the plan's limits [1]. **Tried**: installed and logged in is recognised |
| | through another program with the plan's login | **Forbidden**: others may not offer the login of claude.ai or route requests through a plan's credentials [2]. This is why TJorch only starts the unmodified program |
| | in OpenCode | OpenCode documents a "Claude Agent" that runs Claude Code itself [3]. Not tried |
| ChatGPT Plus, Pro, Business, Enterprise | `codex` adapter: Codex, logged in with ChatGPT | **Documented**: Codex is part of these plans [4]; for automation OpenAI recommends an API key [5]. **Tried**: login and models are recognised |
| ChatGPT Plus, Pro | OpenCode, "Sign in with ChatGPT" | Documented by OpenCode [3]. No page of OpenAI about it was found. Not tried |
| GitHub Copilot Pro, Pro+, Business, Enterprise | OpenCode, login by device code | **Documented** by GitHub [6] and OpenCode [3]. Not tried |
| | Copilot CLI over ACP (`copilot --acp`) | **Documented**, a public preview [7]. Not tried |
| OpenCode Go, and the free models of OpenCode | `opencode` adapter | **Documented** [3]. **Tried**: see below |
| Google AI Pro, Ultra, and unpaid | Gemini CLI | Since 18 June 2026 replaced by Antigravity CLI for these [8]. Whether that can be driven without a person is unknown |
| | the login of Gemini CLI in other software | **Forbidden**; Google may suspend the account [8] |
| Gemini API key, Vertex AI | `gemini --acp`, or OpenCode | **Documented** [3][9]. Not tried |
| Kimi membership | `kimi acp` | **Documented**, with loading of sessions [10]. Not tried |
| | OpenCode, Claude Code, Codex with the membership | **Documented** as supported [11]. Not tried |
| Cursor | `agent acp` | **Unknown**: Cursor's own page could not be read. Not in the catalogue |
| Grok | `grok agent stdio` | Documented [12]; nothing found on loading a session. Not in the catalogue |

API keys work with every program that takes one: name the variable in `passEnv`, or set it for one account in
`[accounts.<name>] env`.

What was tried with OpenCode 2.6.7: one run with a free model, which wrote a file, ran a command and answered
(the test data of the adapter come from it); one with an OpenCode Go model, which was refused because the
subscription had ended, and reports that as an error for a person. Through TJorch, a task ran with a free model and
without any login: the server was stopped in the middle, the next turn resumed the session and finished it. `opencode acp`
was driven up to a model that does not exist, and refused it by name. Not tried: the terminal.

What was tried without a login, with Claude Code 2.1.357, Codex 0.180.0 and Gemini CLI 0.74.1: `tjorch agents` says of the
first two that nobody is logged in; Gemini CLI cannot be asked. The first turn of each holds its account.

[The list of agents that speak the protocol](https://agentclientprotocol.com/get-started/agents) names some 60.
The protocol leaves it to an agent whether it can load a session.

[1]: https://support.claude.com/en/articles/15036540-use-the-claude-agent-sdk-with-your-claude-plan
[2]: https://code.claude.com/docs/en/legal-and-compliance
[3]: https://opencode.ai/docs/providers
[4]: https://learn.chatgpt.com/docs/pricing
[5]: https://learn.chatgpt.com/docs/auth
[6]: https://github.blog/changelog/2026-01-16-github-copilot-now-supports-opencode/
[7]: https://docs.github.com/en/copilot/reference/copilot-cli-reference/acp-server
[8]: https://geminicli.com/docs/resources/tos-privacy
[9]: https://geminicli.com/docs/cli/acp-mode/
[10]: https://moonshotai.github.io/kimi-code/en/reference/kimi-acp.html
[11]: https://www.kimi.com/help/kimi-code/third-party-agents
[12]: https://docs.grok.com/build/cli/headless-scripting
[13]: https://learn.chatgpt.com/docs/app-server
