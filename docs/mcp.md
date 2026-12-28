---
nav_order: 14
---

# MCP servers

Circle can load tools from [Model Context Protocol](https://modelcontextprotocol.io) servers and offer them to the model next to its own. Read [what MCP tools are allowed to do](#security) before you rely on them.

## Add a server

Servers are written as `mcpServers`, an object of servers by name, as other MCP clients write them. Three places hold it:

| Where | For | Shared |
| ----- | --- | ------ |
| `mcpServers` in [`settings.json`](settings.md) in the data folder | you, in every project | no |
| `projects["<folder>"].mcpServers` in the same `settings.json` | you, in that project only | no |
| `.mcp.json` at the project's root | everyone who opens the project | yes, through version control |

When one name is in more than one place, the entry of the project in your `settings.json` is used, else the project's `.mcp.json`, else yours; the whole entry is taken from that place, its fields are not merged. Run `/reload` or `/mcp reconnect <name>` after you change one. A project's `.circle/settings.json` cannot add servers.

A server started as a program on your machine:

```json
"mcpServers": {
  "memory": {
    "type": "stdio",
    "command": "npx",
    "args": ["-y", "@modelcontextprotocol/server-memory"],
    "env": { "SOME_VAR": "value" }
  }
}
```

A server reached over the network:

```json
"mcpServers": {
  "docs": { "type": "http", "url": "https://example.com/mcp" }
}
```

| Field | Meaning |
| ----- | ------- |
| the name | The key of the entry. Its tools are offered to the model as `mcp__<name>__<tool>`: characters other than letters, digits, `_` and `-` become `_` in tool names, and a tool name over 64 characters is shortened with a short hash. |
| `type` | `stdio` (a program, the default when there is no `type`), `http` (Streamable HTTP, MCP's current HTTP transport; `streamable-http` is read as `http`), `sse` (the older HTTP with server-sent events, which the MCP SDK marks deprecated) or `ws` (WebSocket). An entry with a `url` and no `type` is not connected, and `/mcp` says to add one, since without a `type` it is read as a program. |
| `command`, `args`, `env` | Start the server as a program (stdio), in the workspace. It also gets `CIRCLE_PROJECT_DIR`, the workspace. |
| `url` | The address of an `http`, `sse` or `ws` server. It may not carry a user name or password; use `headers` instead. An entry whose `url` is empty is listed as not configured. |
| `headers` | Headers sent with every request to an `http` or `sse` server, such as `{ "Authorization": "Bearer ${DOCS_TOKEN}" }`. See [Variables in an entry](#variables-in-an-entry). A `ws` server cannot be sent headers yet (see [known issues](known-issues.md#subagents-and-tools)). |
| `headersHelper` | A command run in a shell when Circle connects the server, which prints a JSON object of header names and values; see [Headers from a command](#headers-from-a-command). |
| `enabled` | Only Circle reads it: `false` keeps the server's entry without connecting it. The desktop's MCP page switches it. |
| `max_file_bytes` | Only Circle reads it: the largest file a [file parameter](#files-a-tool-takes) of the server's tools sends, in bytes: 33554432 (32 MiB) unless set. A value that is not a whole number of bytes, 1 or more, stops that server, and `/mcp` says why. |
| `placeholders` | Only Circle reads it, and only in your own `mcpServers`: names under which an entry reached over HTTP gives tool calls its address and token as `%NAME%` placeholders: `url` names a plain variable holding the endpoint, `token` a secret holding the Bearer token its connection sends (its `Authorization` header's, or else the one its sign-in keeps), such as `{ "url": "DOCS_URL", "token": "DOCS_TOKEN" }`. A kept token with an expiry is given only until it expires: the placeholder does not refresh it, the connection does when it next reaches the server (one of its tools, or `/mcp reconnect`), and until then the name stays as written. See [Secrets by name](security.md#secrets-by-name). |
| `trust_annotations` | Only Circle reads it, and only in your own settings (`mcpServers`, or a project's `mcpServers` in your `settings.json`); default `false`. When `true`, a tool whose MCP `annotations` declare `readOnlyHint: true` and not `destructiveHint: true`, and that is not marked `circle/requiresUserInteraction`, is treated as read-only, so `manual`, `accept-edits` and plan mode show no card for it, though a call that names a secret or sends a local file still asks; `deny` and `ask` rules still apply. What the annotations of a server without it say is not taken as true. In a project's `.mcp.json` the key is ignored: the entry connects without it, the question about the file says so under the entry, and `/mcp` lists `trust_annotations is read only in your own settings, not in the project's .mcp.json: it is ignored` as its warning. The file is one a repository or a model can write, and your yes to connect a server by its name does not reach what the file says of its tools. See [Security](#security). |
| `sign_in_of` | Only Circle reads it, and only in your own `mcpServers` (not in a project's `.mcp.json`): the name of another server of yours, reached over `http` or `sse`, whose sign-in this one takes. Circle sends this server the Bearer token that other server's connection sends (its `Authorization` header's, or else the one its sign-in keeps), read again for each request, so a token renewed meanwhile and a sign-in made again are the ones sent; the server asks for no sign-in of its own and keeps none. Its `url` must be on the same origin as the other server's: where it is not, nothing is sent and it is not connected, and a redirect to another origin is not followed. It sends no credential header and no `headersHelper` of its own, and the server it signs in as signs in by itself. See [Signing in as another server](#signing-in-as-another-server). |
| `title` | Only Circle reads it, and only in your own settings (not in a project's `.mcp.json`): what the server is called beside its name, one line of at most 80 characters. `/mcp` shows it after the name, and the conversation uses it where it says that a server which signs in as another connected. |

An entry of a `type` Circle does not know, or `"type": "sdk"`, is listed by `/mcp` with the reason and not connected.

A program started for a server gets your environment without the variables whose names look secret (`KEY`, `TOKEN`, `SECRET`, `PASSWORD` and the like; see [The shell environment](security.md#the-shell-environment)), plus the `env` you give it. Put a key the server needs in `env`.

### The project's .mcp.json

A project shares servers in `.mcp.json` at its root, in the same format:

```json
{
  "mcpServers": {
    "shared-server": { "type": "http", "url": "https://example.com/mcp" }
  }
}
```

Circle reads it only in a [trusted folder](security.md#trusted-folders). Since anyone who can change the repository can change it, a server in it connects in an interactive session (the full-screen interface and the desktop application) only once you approved it: Circle asks in the question panel which of the file's servers the project may use, showing all each would run or send as the file writes it — its command and arguments or its address, its `env`, the headers it is sent and its `headersHelper` command — and saying for each `${NAME}` whether your environment or your saved secrets would fill it in, never a value; and keeps your answer for the project in your `settings.json`, as `enabledMcpjsonServers` and `disabledMcpjsonServers` under `projects["<folder>"]`. Your answer is for the server by its name: the file may not say what the server's tools may do without asking, so a `trust_annotations: true` in it is ignored, and the question says so under the entry. Until you answer, `/mcp` lists such a server as waiting for your approval; closing the panel decides nothing, in the desktop application too, while choosing none declines them all, and `/mcp reconnect <name>` asks again, also for a server you declined. `enableAllProjectMcpServers: true`, and `enabledMcpjsonServers` or `disabledMcpjsonServers` at the top of your `settings.json`, answer for every project. In [print mode, line mode](cli.md#print-mode) and [RPC mode](rpc.md), where no one can be asked, the file's servers connect unless you declined them.

The member's bot (`circle remote-bot`, see [Private remote chat](extensions.md#private-remote-chat)) is the one place where nobody is at a screen and the file is one a model can write, so its rule is stricter, and by the entry, not by its name: an entry of the file connects, and the program of a `stdio` entry starts, only after the member agreed to that entry as it is written. At the start of each request the host asks him in the conversation, in every approval mode, one card for each entry that waits (`connect the MCP server "name" from .mcp.json: it would run …`, or `reach …`): what it would run or reach, its `env`, the headers it is sent and its `headersHelper` as the file writes them, any other field it sets (`timeout`, and a `trust_annotations`, which this file cannot turn on), a `${NAME}` shown by its name and, in the bot, never filled in. An entry whose definition is too long to be shown whole (1,500 characters) is not asked about and not connected: he cannot agree to what he is not shown. The request does not wait for his answer and the model is told which entries are not connected. His yes is kept for his name and the entry exactly as written, so a changed definition, under the same name or another, asks again; it is kept in `mcp-project-servers.json` in his own folder on the host, never in the workspace, and the server is connected from his next request. His no holds for that conversation. An entry of the file that has the name of one of the bot's own servers, the Hub's or a component's, is ignored: it never takes its place.

### Variables in an entry

A server's `command`, `args`, `env`, `url` and `headers` can name a value as `${NAME}`, or as `${NAME:-default}`:

- `${NAME}` is the variable `NAME` of the environment Circle was started in, or else the [secret](security.md#secrets-by-name) saved as `NAME` (save one with `/secrets NAME`, or in the desktop settings under **variables & secrets** → **secrets**), so a token need not be written into a file.
- `${NAME:-default}` is the same, or `default` when neither is set. A variable set to the empty string is set.
- `${secret:NAME}` is the secret saved as `NAME` alone, never a variable of the environment, as Circle has always read it. A secret you name so is sent whatever its name, also one of the names below that a remote server never gets from the environment.
- A name that is neither, without a default, stays as written, and `/mcp` warns which field names it, as `warning: headers.Authorization names ${DOCS_TOKEN}, which is not set`.

A value named in `args` stands among the arguments of the server's program, which every process of the computer can read while it runs. Where the server takes a token from a variable, name it in `env`.

A remote server's `url` and `headers` never get the credentials of Circle's own model connection or a common provider's from the environment, whatever an entry names: `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN`, `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`, `AWS_SESSION_TOKEN`, `AWS_BEARER_TOKEN_BEDROCK`, `AZURE_OPENAI_API_KEY`, `GOOGLE_APPLICATION_CREDENTIALS`, `HTTP_PROXY`, `HTTPS_PROXY` and `NPM_TOKEN` read as empty there, and a default is not used. To give a server such a value, save it as a secret under a name of your own.

Circle puts the values in each time it connects: a secret saved or changed later is used from the next `/mcp reconnect`. A header name that is not a valid token, or a value with a line break, stops that server before any request, and `/mcp` names the header, never a value. `/mcp` shows a server's command line or address as written, with its references, not their values.

`/mcp` lists the names of the headers a server is sent, not their values. Where a server's answer, error or instructions, or what it says of a tool and its parameters, quotes a secret value Circle put in, Circle shows its reference in its place: `%NAME%` for a saved secret, and `${NAME}` for an environment variable whose name looks secret, by the rule of [the shell environment](security.md#the-shell-environment) (`KEY`, `TOKEN`, `SECRET`, `PASSWORD` and the like), or that goes into `Authorization`, `Proxy-Authorization` or a header whose name looks secret by the same rule, such as `X-Api-Key`. That holds in what the model reads, in the conversation, and in the server's status that `/mcp` and the desktop show. Such a value is replaced wherever it stands, also inside a longer word or number, as a secret's value is in other tool output (see [Known issues](known-issues.md#desktop-application)). Any other environment variable's value, such as a region or an API version, is no secret and is not replaced, and neither is a value written into an entry as it is, without a reference. Where a server quotes a file it was sent and a secret value lies inside that file's encoding, the model reads the file's path, size and digest, not the encoding.

### Headers from a command

`headersHelper` is a command for headers made at connection time, such as a short-lived token:

```json
"internal-api": {
  "type": "http",
  "url": "https://mcp.internal.example.com",
  "headersHelper": "/opt/bin/get-mcp-auth-headers.sh"
}
```

Circle runs it in a shell each time it connects the server, and stops it after 10 seconds. It must print a JSON object of header names and text values, which are sent over the entry's own `headers` of the same names. It runs in the project's folder for a server of `.mcp.json` or of the project in your `settings.json`, and in the data folder for yours, and gets `CIRCLE_MCP_SERVER_NAME` and `CIRCLE_MCP_SERVER_URL`. A helper of `.mcp.json` gets your environment without the variables whose names look secret, since you did not write it. A helper of a project's server runs only in a trusted folder; in another, the server is reached with its own `headers` and `/mcp` says the helper was not run. Its values are never shown: where the server quotes one back, its header's name stands in its place.

### Moved from mcp_servers

Releases before this one kept servers in `mcp_servers`, a list in `settings.json`. The first time a release with `mcpServers` starts, it moves the list into `mcpServers`, keeps a copy of the file as it was as `settings.json.mcp_servers.migrated` beside it, and does not read the list again; `/mcp` says what it did until Circle is started again. An entry is named by its `name`, else its `id`; its `transport` becomes `type` (`streamable_http` is `http`, `websocket` is `ws`, and any other or none `sse`, as it was read); `${env:NAME}` in its headers becomes `${NAME}`, which reads the environment first and then the saved secrets, and `${secret:NAME}` stays as it is, reading the saved secret alone; and `enabled`, `max_file_bytes`, `placeholders` and boolean `trust_annotations` stay. Of two entries with one name the later stays, as it was the one connected; an entry with neither a command nor a url is left out, as it was never connected. A file still in the old format that Circle saves for another reason is moved first, in the same way.

### Signing in to a server

A server reached by `url` over `http` or `sse` that answers that it needs a sign-in, by the MCP authorization (OAuth 2.1 with PKCE), is signed in to in the system browser, or in the desktop application in its browser panel beside the conversation, also when the sign-in starts before the window has loaded. Circle finds the server's sign-in service from its answer, selects the `scope` parameter from the server's `WWW-Authenticate` challenge or protected-resource `scopes_supported` metadata (merged with any additional scope a `403` `insufficient_scope` challenge asked for on the preceding call), registers itself there as `Circle on <this computer's name>`, and opens the sign-in page; `/mcp` shows `waiting for sign-in in the browser` with the page's address, in case no browser opens. Other servers connect meanwhile. The browser comes back to Circle on a `127.0.0.1` address; Circle checks that it brings back the state of this sign-in, exchanges the code for tokens, connects the server and offers its tools. If no sign-in comes back within ten minutes, or the server refuses it, `/mcp` says why. In the full-screen interface the conversation has a row for the server while it waits, whatever started the sign-in (a command, a reload, or Circle itself as it started): `MCP <name> · waiting for sign-in in the browser`, with a lamp that waits, and under it that `/mcp` shows the page's address; for a sign-in by a code the row reads the code once the server has given it. When the sign-in is over, how it ended takes the row's place: `MCP <name> signed in · <n> tools`, or, when the sign-in or the connection after it failed, a `✖` line with what the server says and `/mcp reconnect <name> tries again`. When the conversation has gone on since the row was put there, the row is taken away and that line is said after the newest message, where you read. The row of a server that was turned off or taken out while it waited is taken away.

A server whose authorization server offers the device code (RFC 8628: a `device_authorization_endpoint` and the grant `urn:ietf:params:oauth:grant-type:device_code` in its metadata) is signed in to by code instead, so nothing has to come back to this machine. Circle registers asking for that grant too, asks the server for a code, and `/mcp` shows `enter the code XXXX-XXXX on the sign-in page:` with the page, which opens as the browser sign-in's does, with the code filled in when the server gives such an address; the row in the conversation has the code too. Circle then asks the server at the interval it names, five seconds longer after each `slow_down`, until a person approved or refused the code on that page, for at most the code's lifetime and never more than 30 minutes. A server that gives no code is signed in to in the browser. A refused or expired code shows as `sign-in failed: …`; `/mcp reconnect` starts a new sign-in.

The registration and the tokens are kept per server in `mcp-auth.json` in Circle's home, readable by you only, so the next start connects without a sign-in. A server that stops taking its token on connection is signed in to again at that connection; when a resource request or connection receives `403` with `WWW-Authenticate: Bearer error="insufficient_scope"`, `/mcp` marks the server `re-authorization required` in memory while keeping the stored tokens and any live connection so concurrent calls finish and callers receive the error. Running `/mcp reconnect <name>` (or clicking **reconnect** on the desktop's MCP page) starts one sign-in asking for the additional scope and replaces the stored tokens only when that sign-in succeeds; when that sign-in ends, whether it succeeds or fails, the remembered scope is cleared, and starting Circle again leaves none in `mcp-auth.json`, so later sign-ins and reconnects behave normally unless the server answers `403` again. An entry whose `headers` send a credential, such as `Authorization` or a header whose name looks secret, is never signed in to: its header is used as written.

The MCP library checks the browser sign-in on Circle's behalf: a code the browser brings back with an `iss` that is not the issuer of the server's sign-in service is not exchanged (RFC 9207), nor is one without `iss` from a service that says it sends one, and tokens are asked for only over `https`, or at `localhost`, `127.0.0.1` or `::1`, so a browser sign-in to a service on plain `http` elsewhere, such as another machine on your network, fails. A redirect of a request the library makes, to a server or to its sign-in service, is followed only within the same origin; any other fails that request. The device code sign-in makes its requests itself and follows no redirect.

### Signing in as another server

Several servers of one origin can share one sign-in, as the components a Hub hosts share the Hub's (see [the Hub extension](extensions.md#an-interface-in-the-desktop-application)). Give each of them `sign_in_of` with the name of the server that signs in:

```json
"mcpServers": {
  "Hub": { "type": "http", "url": "https://hub.example.com/mcp" },
  "Hub-environments": {
    "type": "http",
    "url": "https://hub.example.com/components/environments/mcp",
    "sign_in_of": "Hub"
  }
}
```

The second sends the token the first sends, whichever way it was signed in (the browser, a device code, a user name and a password, or an `Authorization` header), and has no sign-in, no registration and no tokens of its own in `mcp-auth.json`. When the first renews its token, or you sign in to it again, the second has the new one with the next request; when you sign out of the first, the second has no token to send. Connecting the first again (a reload, `/mcp reconnect Hub`, or a sign-in that just finished) connects the servers that sign in as it as well, those that are not connected, that failed, were changed, or were connected under another sign-in. One that is connected under the sign-in it has is left as it is, and one that you turned off with `"enabled": false` stays off. A server whose `sign_in_of` names a server that is not there, is off, or signs in as another is not connected, and `/mcp` says why. When the token is refused and cannot be renewed, `/mcp` says `needs the sign-in of Hub` and a call says to sign in to Hub again; the second server never starts a sign-in itself. In the full-screen interface a server that waited for the sign-in of another is said to have connected under that server's line, by its `title` where it has one (`MCP Hub · Test environments connected · 3 tools`), or in a `✖` line with why it did not.

## What you get

Each tool is offered to the model as `mcp__<name>__<tool>`, for example `mcp__memory__create_entities`; a [permission rule](security.md#rules-in-a-file) and a [hook](hooks.md)'s matcher name it so. Circle connects when the full-screen interface starts or the desktop application opens a trusted folder, and again on `/reload`, `/mcp reload` and `/extensions reload`. In [print mode, line mode](cli.md#print-mode) and [RPC mode](rpc.md) it connects only with `--extensions`, before the first prompt. It connects the servers side by side and waits up to 30 seconds for each (`CIRCLE_MCP_TIMEOUT`, in milliseconds, changes that). A server reached over `http` or `sse` whose first connection fails in a way that may pass — a 5xx answer, a refused connection, a connect timeout — is tried three more times, 1, 2 and 4 seconds apart; a program, a `ws` server, an authorization or not-found answer, and a server that used up its 30 seconds are not. Listing a server's tools that fails with a 5xx or a refused connection is tried three more times too. A server that fails is listed by `/mcp` with the reason, and the other servers' tools still load.

A server that declares its tools can change (`tools.listChanged`) is listed again when it sends `notifications/tools/list_changed`, 300 ms after its last such notice, so several in a row list it once. Its tools are replaced together with the results kept for it: the next turn offers the tools it lists now, and a turn under way keeps the ones it started with. When that listing fails, the earlier tools stay, and `/mcp` and the desktop show `the server changed its tools and listing them again failed; the earlier tools stay until a reload` until a later listing succeeds. A server on the 2026-07-28 revision sends such a notice only on a stream the client holds open, so Circle holds one open with it (`subscriptions/listen`, asking for `toolsListChanged`), and opens it again when it closes: a stream that closes within 10 seconds of opening is opened again three times in a row at most, and then not for that connection; one that stayed open longer is opened again at once, until five were opened again within an hour, and the next one six hours later. Until it is open again, the tools stay as last listed; `/mcp reconnect <name>` lists them again sooner.

A list of tools given with `ttlMs`, as every list is on the 2026-07-28 revision, says how long it stays good: before the first turn after that time is up, Circle lists the server's tools again, and the turn offers what it lists now. `ttlMs: 0`, which many servers give, has the tools listed again before each turn; a `ttlMs` over a day is taken as a day. The turn waits at most 5 seconds for these listings; one that takes longer gives a later turn its tools, and no later turn waits for it again, so a server that stops answering holds up one turn, not each one. A list that comes back the same changes nothing, and one that fails leaves the earlier tools, with `/mcp` and the desktop showing `the server's list of tools expired and listing them again failed; the earlier tools stay until a reload` until a later listing succeeds. A server that gives no `ttlMs`, as on the earlier revisions, is listed only when Circle connects, when it says its tools changed, and when it is reconnected: `/mcp reload`, or `/mcp reload <name>` for it alone. Circle lists a server's resources afresh each time `list_mcp_resources` runs, and does not use MCP prompts.

A server can tell its clients how to use its tools, in the instructions it sends when Circle connects. Circle adds them to the model's system prompt in a section of their own for each server, headed "Instructions from MCP server <name>", which says they are the server's words and not yours: where they differ from what you ask, from your or the project's instructions, or from the rest of the prompt, those come first. Circle takes the first 8 KiB of each server's instructions and marks where it cut, keeps line breaks and tabs, takes out other control characters and the bidirectional-text controls, and writes each `<` in them as `&lt;` (and says so in the section), so no tag in them can end the section or pass for a part of the prompt. A server that is not connected, or sent none, has no section. They are read again on every connect, so `/mcp reload` brings changed instructions in. When a program Circle started for a server exits, its section leaves the prompt from the next turn. In the full-screen interface and the desktop application the server is then failed, and `/mcp` says so, until `/mcp reconnect <name>` starts it again; in print, line and RPC mode the next call to one of its tools starts it again. A `ws` server whose connection closes is connected again in the background, after 1, 2, 4, 8 and 16 seconds, five tries in all, and `/mcp` shows it reconnecting; a call meanwhile waits for it. After the fifth try it is failed until `/mcp reconnect`. An `http` or `sse` server is not watched between requests: a request that finds it gone is handled as the table below says.

Every request to an `http` or `sse` server carries a `Circle-Session-Id` header with the id of the Circle session at that moment, which changes when you start or switch sessions (as RPC `new_session` does). The requests of a tool call carry the conversation's session, also when a subagent made the call, and then a `Circle-Agent-Id` header with the subagent's own session: the values the call's hooks get as `session_id` and `agent_id`. The requests of each tool call, the cancellation `esc` sends included, also carry a W3C `traceparent` header, `00-<trace id>-<parent id>-01`, with a new random trace id for every call, except in a [workflow](workflows.md) run: the calls of its script and of its agents share the run's one trace id, with a new parent id for each call. A server can use them to group what one session did and to tell calls apart in its logs. Circle sets all three itself: a configured header of any of these names, in any letter case, is not sent and its value is not filled in, so a secret or variable it names need not exist, and `/mcp` lists it as not sent. A `ws` server and a program started for a server get none of them. Circle has sent `Circle-Session-Id` and `traceparent` since 1.13.0; an install of 1.12.0 or older sends neither, headless runs included.

A tool call may take about 28 hours (100,000,000 ms) unless the server's entry gives a `timeout` in milliseconds (1000 or more; less is not read) or `CIRCLE_MCP_TOOL_TIMEOUT` gives another; progress does not extend it. A call also ends when the server sends neither an answer nor a progress notice for 5 minutes, for a server reached over the network, or 30 minutes, for a program: each progress notice starts that wait again, and a server's own `timeout` is the least it can be. `CIRCLE_MCP_TOOL_IDLE_TIMEOUT` changes it, in milliseconds, and `0` turns it off. `esc` sends the server a cancellation (`notifications/cancelled`; to a server on the 2026-07-28 revision over `http`, Circle closes the call's stream instead, as that revision has it); what the server does with it is up to the server. Images and PDFs a tool returns go to the model as attachments.

### Protocol revisions

Circle speaks the MCP revisions up to 2026-07-28, through version 2 of the MCP TypeScript SDK. When it connects a server reached over `http`, or starts a program for one, it first asks the server whether it speaks 2026-07-28 (`server/discover`), and speaks that revision with a server that says so; any other answer, an error or a method the server does not know, has it connect with the older handshake (`initialize`), as before. Circle asks a program on a second copy of it, started for the question and stopped once it is answered, so a program that exits when asked something before `initialize`, as some do, is simply one of the older revisions; a program that does not answer within a third of the time a server has to connect (10 seconds by default) is taken for one too. A server over `sse` or `ws` is not asked.

What a program answered is kept in `mcp-protocol.json` in the data folder for 7 days, under a digest of its command, arguments and environment as its entry writes them (with their `${VAR}` references, not their values) and the workspace: within that time a program that answered with the older revision is connected with `initialize` at once, without a second start. A program on 2026-07-28 is asked at each start. `CIRCLE_MCP_PROTOCOL_NEGOTIATION` changes this: `auto` asks every program at every start, so one that was upgraded is found at once, and `legacy` asks no server and connects every one with `initialize`.

On 2026-07-28 there is no `initialize`: every request carries the revision, Circle's name and version and what it takes (`elicitation` with `form` and `url`) in its `_meta`, a server's questions come in the answer to a call (see [Questions from a server](#questions-from-a-server)), changes come on a stream Circle holds open, and lists say how long they stay good (above). A server that answers Circle's first question with a 5xx, or whose connection is refused, has failed a first connection in a way that may pass, and is tried again as one; a server that answers it with 401 is signed in to as before, and `/mcp` shows what a server answered that refused it, after the MCP library's words for the failure.

### When a call's connection fails

Circle tells a request that never left this machine from one that may have reached the server, and the model reads which it was:

| What happened                                                                                                                                                                                                                           | What Circle does                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Nothing was sent: the connection was refused, the name did not resolve, the host or network could not be reached, or connecting timed out (`ECONNREFUSED`, `ENOTFOUND`, `EAI_AGAIN`, `EHOSTUNREACH`, `ENETUNREACH`, a connect timeout). | Sends it again after 0.5, 1 and 2 seconds, four tries in all. When the last fails too, the model reads `<server> could not be reached in 4 tries: the request was not sent`.                                                                                                                                                                                                                                                                     |
| The connection ended after the request was sent: the program exited, the connection was cut or reset, or the event stream the answer was to come on ended without it.                                                                   | Sends the call once more, only when the server says the tool is read-only (`readOnlyHint`) or idempotent (`idempotentHint`). Any other call is not sent again, and the model reads `the connection to <server> closed before the call was answered: the tool may have run, so Circle did not send it again; check whether it did before calling it again`. The call goes once more on the server's connection while that is still open, as an HTTP one is when only that request's socket was cut, so the other calls on it go on; otherwise on a new one. |
| The connection ended between calls, as when the program Circle started for the server exited or a `ws` connection closed.                                                                                                                   | The next call to one of its tools connects the server again first, and then sends it: nothing was sent on the connection that ended. Calls that find it ended at the same time connect it once. A `ws` server is already being connected again in the background, and the call waits for that; a program that exited in the full-screen interface or the desktop is not started again by a call: the model reads `the program of <server> exited; /mcp reconnect <server> starts it again`.                                                                                                                                                                                                                                                                                                             |
| An `http` server answered 404 to a request that named its session: it forgot the session, as after a restart.                                                                                                           | Starts a new session and sends the call once more, whatever the server says of the tool: the server refused the request, so it did not run it. A second 404 is the model's to read. A 404 to a request that follows a task the call made (`tasks/get`, `tasks/update`) sends nothing again, the call least of all: the task may have run, and the model reads `the server lost the session while task <id> was running: the tool may have run, so check whether it did before calling it again` ([Progress and tasks](#progress-and-tasks)). |

`esc` ends the waits as it ends the call. A reset connection (`ECONNRESET`) counts as one that may have reached the server: it may have been cut before or after the server read the request. An error the server sends is its answer, whatever its code or words: the model reads it as sent, and the call is not sent again. A server connected again carries no call's trace or identity on its own requests: those are each call's. An event stream that carried an event id is resumed by the MCP library, as the 2025-11-25 revision has it, and that call is not sent again. Over the older HTTP+SSE transport (`sse`), and when such a stream cannot be resumed, a lost answer is not noticed: see [known issues](known-issues.md#subagents-and-tools).

The model reads a tool's text. A result with no text gives its structured content as JSON instead, and so does an error with no text. Circle never throws a result away because its structured content does not match the output schema the server listed for the tool when Circle connected, as happens when a server adds a field after an upgrade. Such a result arrives whole: its text, then the line `structured result, as the server sent it: it does not match the output schema the server listed for this tool when Circle connected`, then the structured content. That is all Circle says of it; whether the result is right is the server's to say. An error's structured content is not checked at all, and a schema Circle cannot compile is not used. The tools are not listed again for such a result: a server lists them again by saying its tools changed (above), and `/mcp reload` lists them again.

### Progress and tasks

Every tool call asks its server for progress notices (`_meta.progressToken`). While the call runs, its row shows the latest one after the call, as `3/10 · indexing`: how far it has come, the total when the server gives one, and its message. That is so in the terminal and the desktop, and in [JSON mode](cli.md#json-events) each notice is a `tool_progress` event. Circle shows the server's words on one line, without control characters, cut at 160 characters, and without the values it filled in. The model reads none of it: the result is what it would be without them. The terminal shows the progress of the conversation's own calls, not of a subagent's.

A server on the 2026-07-28 revision that says it runs tasks (the tasks extension, `io.modelcontextprotocol/tasks`, among the `extensions` of what it answers `server/discover`) may answer a call with a task instead of its result: a job it runs on its own, under a task id. A call says it may be answered so, with the extension in the client capabilities of its `_meta`, only when the conversation itself makes it in the full-screen interface or the desktop application. A subagent's call, and every call in print, line and RPC mode, says nothing of tasks, and a server that answers one with a task anyway fails it: the model reads `Unsupported result type 'task' for tools/call`. For a call answered with a task, Circle:

1. Asks how the task stands with `tasks/get`, as far apart as the server says (`pollIntervalMs`, at least 250 ms and at most 30 seconds; every 2 seconds when it says nothing), and shows its state on the call's row: `task working · <its status message>`. Each request about the task declares the extension too, and over `http` names the task in an `Mcp-Name` header.
2. Answers each question the task asks (`input_required`, by its `inputRequests`) once, as [a question in a call](#questions-from-a-server) is answered, hooks included, and sends the answers with `tasks/update`; at most 16 questions of one task are answered. A task that asks for anything else, such as the model's completion (`sampling/createMessage`), or whose answers cannot be sent, is cancelled, and the call fails.
3. Gives the call the task's result once it completed, which reaches the model as any result does (one with `isError` is a failure, as any is). A failed task gives its error's message, else its status message, else `Task failed`; a cancelled one its status message, else `Task was cancelled by the server`. A status Circle does not know has it cancel the task, and the call fails.

`esc` on the call, stopping the [background job](#long-calls-and-large-results) it went on as, and the call's time limits send `tasks/cancel`; what the server does with it is up to the server, which may already have done some of the work. The call's time limits go on while the task runs: the most it may take counts from the call's start, and its idle limit starts again with each answer to `tasks/get`. A status request that gets no answer in time, a 5xx or a cut connection is made again at the next interval while the limits allow. A server that answers that it does not know the task (-32602) ends the call: the model reads that the task's outcome is unknown and that calling the tool again may do the work twice. Once the server made the task, the call has reached it, and it is never sent again, whatever the server says of the tool: a session the server lost (a 404 to `tasks/get` or `tasks/update`), or a connection that ends under the task and cannot be made again, as when the program Circle started for the server exits, ends the call, and the model reads `the server lost the session while task <id> was running` or `the connection to <server> ended while task <id> was running`, then `: the tool may have run, so check whether it did before calling it again`.

The experimental tasks of the 2025-11-25 revision are not run. A tool its server lists, on a connection of that revision, as running only as such a task (`execution.taskSupport: "required"`) is not sent, and the model reads `<tool> runs only as a task of the 2025-11-25 revision, which Circle does not run; nothing was sent`; one that may run as one (`optional`) is called as any other.

### Questions from a server

A server can ask you for input in the middle of a call (`elicitation/create`), with a form, where it names the fields it wants, or by asking you to open a page, as a sign-in does. Circle says it takes both when it connects (`elicitation: {form: {}, url: {}}`).

The question panel the [`question` tool](tools.md) uses shows a form, headed by the server's name; a saved secret's value in what the server asks reads as `%NAME%`. The first question is the server's message, then a question follows for each field and a last one asks whether to send the answers:

- **Yes or no** is chosen from `yes` and `no`.
- **A list of values** is chosen from (`enum`, or `oneOf` with titles), and a list of several (an `array` of them) takes more than one.
- **Text and numbers** are typed. A number must be one, a whole number when the server asks for one, and inside its bounds. Text must be of the length and kind the server asks for: an email address, an address (`uri`), a date or a date and time.
- **An optional field** says `(optional)` and can be left empty. A field with a default says what an empty answer gives (`empty: …`).

When an answer does not fit, the panel comes back saying what was wrong (`Not sent: …`), and nothing reaches the server until the answers fit.

A page to open is asked about first: the panel shows the server's message and the address, and asks `open` or `decline`. Only `open` opens it, in the system browser or the desktop's browser panel, and the server is told you accepted; an address that is not `http` or `https` is declined without asking. The server gets:

| What you do                     | What the server gets                                       |
| ------------------------------- | ---------------------------------------------------------- |
| Answer **send** (or **accept**), or **open** a page | `accept`, with the answers as the values its form asks for |
| Answer **decline**              | `decline`                                                  |
| Close the panel                 | `cancel`                                                   |
| Press `esc` on the call         | `cancel`                                                   |

[Hooks](hooks.md) can answer for you: an `Elicitation` hook, whose matcher is the server's name, runs before you are asked and can accept with values, decline or cancel, and an `ElicitationResult` hook runs after you answered and can change or block the answer. The server can also take its question back. A question that came on a stream of the server's own, as a program's questions do, is withdrawn once none of that server's calls is under way, so `esc` on the only call closes it. In print, JSON, line and RPC mode no one can be asked: a question no hook answers is cancelled. A task asks this way too ([Progress and tasks](#progress-and-tasks)).

A server on the 2026-07-28 revision asks by answering the call with `input_required` instead of a request of its own: a map of questions (`inputRequests`) and, when it wants it back, an opaque `requestState`. Circle answers each `elicitation/create` in it as above, hooks included, and makes the same call again under a new id with the answers (`inputResponses`, by the server's keys) and the `requestState` exactly as it came, up to 10 rounds; the call's result is the one the last round gives. A question Circle cannot answer, such as a request for the model's completion (`sampling/createMessage`), fails the call.

### Long calls and large results

A call the conversation makes (not a subagent's) that is still running after 2 minutes goes on as a [background job](background-jobs.md) in the full-screen interface and the desktop application: the model is told the job's id at once and goes on, and reads the call's result in the job's notice when it ends. The job shows the latest progress the server reported, and stopping it cancels the call at the server, which may already have done some of the work. A call the server holds up with an open question moves once the question is answered. The call's time limits still apply. `CIRCLE_MCP_AUTO_BACKGROUND_MS` changes the 2 minutes, in milliseconds; `0` turns it off. In print, line and RPC mode a call stays where it was made until it ends, since the run can end before it does.

A result of a call that ends where it was made, longer than 50,000 characters or than 25,000 tokens (`CIRCLE_MAX_MCP_OUTPUT_TOKENS` changes the tokens), is kept in a file in Circle's data folder, and the model reads `The result of <tool> is too large to give here (<n> characters, about <m> tokens), so it was kept in full in /large_tool_results/<file>.txt` and reads the parts it needs with `read_file`. The file is removed with the conversation, or with the last copy of it, and an [export](sessions.md#export-and-import) does not have it. A result with a picture is given as it is.

### What the model reads of a result

| A block of the result | What the model gets |
|---|---|
| `text` | its text |
| `image` as PNG, JPEG, GIF or WebP | an attachment, named in the text as `Attachment: <file> (<type>)` |
| `resource` with text | `Resource <uri> (<type>):` and its text |
| `resource` with a PNG, JPEG, GIF or WebP image or a PDF | an attachment, as an image |
| `resource_link` | a line naming it, its URI and type, and that `read_mcp_resource` reads it: the link is not the content |
| anything else, such as `audio` | the block as JSON |

While a connected server declares `resources`, the model also has two tools of Circle's for them:

- `read_mcp_resource` takes the server and a URI. It reads text as text, images and PDFs as attachments, and other binary content as its size. A long result is kept in a file, as any tool's is.
- `list_mcp_resources` lists what one server or every such server publishes, ten pages at most from each. A link a tool returns need not be in that list, as the MCP specification says, so reading one does not ask for it to be listed first.

Both run as reads, without a card, in every mode, as Circle's own reads do. Both ask the server afresh each time, whatever it says of how long a list or a read stays good (`ttlMs`).

Both are reads. A server's own tool of the same name keeps the name.

## Files a tool takes

A tool can take a file as an argument: a top-level property of its input that is a JSON Schema string with `"contentEncoding": "base64"` (with or without `contentMediaType`). Circle shows the model that tool with the same schema, except that the property's description says it takes a local file path, and its `pattern`, `format`, `minLength` and `maxLength`, which describe the encoded text, are left out. The model gives a path. Circle reads the file and sends its bytes, base64-encoded, as that argument.

- The path is taken as `read_file` takes it, by the same code: relative to the workspace or absolute, a path with `..` refused, a [credential file](security.md#credential-files) refused by name, and in the desktop application a file outside the workspace only with the grant you gave the conversation, also in auto mode, where `read_file` reads a plain text file without one. In the desktop application a workspace file is also refused where its `read_file` refuses one: under `.git` or `.circle`, a credential file name in any letter case on macOS and Windows (whose file systems ignore case), and a file with other names on disk (a hard link).
- Only a regular file of at most `max_file_bytes` is sent. A folder, a missing file, a pipe or a larger file is an error the model reads, with no card, and the server is not called.
- The file is read before the approval card, and the call sends the bytes read then: a file changed while the card is up is sent as it was. Rejecting the call sends nothing.
- The approval card shows the path, the size in bytes and the SHA-256 of what is sent, not the bytes, and the result the model reads starts with a line such as `file: sent data/report.pdf (48213 bytes, sha256 9f2c…)`. Where the server's answer or error quotes the encoded file, the model reads that path, size and digest instead. The conversation keeps the path the model gave and that result, never the bytes.
- A call that sends a file asks as any call of the tool does (see [Security](#security)); a rule that allows the tool allows the calls that send files too.
- [Hook](hooks.md) path globs match the path a file parameter names, whatever the parameter is called.

A tool its server marks `idempotentHint` is not called again for the same thing while nothing has changed it since: when the conversation calls it with files of the same contents (compared by SHA-256, whatever their paths) and the same other arguments as an earlier call that succeeded, and no call that may change what the server holds has gone to that server in between, Circle gives the model that earlier result, starting with `cached (same content)`, and the server is not contacted. MCP's hint only says that the same call repeated has no further effect; any other call can change what the result says. So every call Circle sends to a server, of any of its tools that the server does not mark `readOnlyHint` and whether it then succeeds or fails, forgets the results kept for that server, and so does the end of its connection (a program Circle started that exits). Changes made to the server by anything else, such as another client or the server itself, are not seen: if those can happen, do not rely on a repeated call reaching the server. The call still asks for approval as any other, and its card says, after each file, that it is not sent and the earlier result is given again. Should a call that may change what the server holds reach it while the card is up, the call is not run, nothing is sent, and the model is told to call again. Circle keeps these results in memory for the conversation and its subagents, at most 64 of them and 16 MiB in all, the least recently used going first; a new session starts with none, and reloading the servers forgets them. A failed call is not kept. Calls that send no file, and tools without the hint, always reach the server.

## Drive a browser

Circle's own `screenshot` tool only looks at the screen. To let the model open a web app you are building, click and type in it, and read its console and network, add a browser server. Two that run with `npx`:

```json
"mcp_servers": [
  { "name": "browser", "command": "npx", "args": ["-y", "@playwright/mcp@latest"] },
  { "name": "devtools", "command": "npx", "args": ["-y", "chrome-devtools-mcp@latest"] }
]
```

[Playwright MCP](https://github.com/microsoft/playwright-mcp) gives the model the page's elements to click and type into, and screenshots of the page. [Chrome DevTools MCP](https://github.com/ChromeDevTools/chrome-devtools-mcp) adds the console, network requests and performance traces of a Chrome it starts. Their calls are approved as any MCP tool's (see [Security](#security)), and the pictures they return go to the model as attachments.

## Commands

| Command       | What it does                                                                                                                                                                       |
| ------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `/mcp`        | List the servers, the names of the headers each is sent and of the configured ones Circle does not send, their tools, the sign-in page a server waits on, and why a server failed. |
| `/mcp reload` | Re-read the settings and reconnect every server. Not while a turn runs.                                                                                                         |
| `/mcp reconnect <name>` (or `/mcp reload <name>`) | Re-read the settings and reconnect that one server, listing its tools again; for a server marked `re-authorization required`, start one sign-in asking for the requested scope, while a server already waiting on a sign-in keeps showing the one under way. The other servers, and the programs started for them, are left as they are. A server no longer configured, or turned off, is closed and its tools go; a server of the project's `.mcp.json` that waits for approval, or that you declined, is asked about again. Not while a turn runs. The desktop's MCP page has **reconnect** on each server for the same. |
| `/mcp reconnect all` | Reconnect every server that failed, waits for a sign-in, or is marked `re-authorization required`; the others are left as they are. Not while a turn runs. |

In print mode, line mode and RPC mode MCP servers load only with `--extensions` (`circle --extensions -p "…"`, `circle --mode rpc --extensions`). Closing Circle closes the connections and stops the programs it started.

## Security

An MCP server can be a program that runs with your rights, and its tools can do whatever it does. Circle cannot see what a tool changes, so, unless you say otherwise for a server in your own settings ([`trust_annotations`](#add-a-server)), whether a call asks does not depend on what the server says of the tool:

- In `manual`, `accept-edits` and read-only (plan) mode every call of a server's tool asks, unless a [rule](security.md#rules-in-a-file) in your `approvals.json` allows it: `{"tool": "mcp__docs__search", "effect": "allow"}` for one tool, `mcp__docs__*` (or `mcp__docs`) for every tool of the server `docs`. "Allow for this session" on the card covers every call to that tool. Plan mode asks rather than refusing, also when `auto` is on beneath it.
- In `auto` mode they run without asking, except a call an `ask` rule names and a tool the server marks as below.
- A `deny` rule refuses in every mode, and an `ask` rule asks in every mode.
- In print, line and RPC mode a call that would ask is not run; with `--yolo` the calls that ask in `auto` mode are still not run.

A server marks a tool whose every call a person must approve, such as a consent or access-grant step, with `{"circle/requiresUserInteraction": true}` in the `_meta` or in the `annotations` of its `tools/list` entry; only the JSON `true` counts. Its card shows on every call, in `auto` mode too; no rule, setting or hook's allow skips it, the card offers no "allow for this session", and print, line and RPC mode do not run it, `--yolo` or not.

A call can also claim that a person confirmed it, which only a person can do: a call of any MCP tool whose argument `confirmed` or `allow_partial_cases`, or an argument whose name ends in `_confirmed`, is the JSON `true` asks like a marked tool, on every call and in every mode. A server can name more arguments of a tool that count the same way, as a list in the tool's `_meta`: `{"circle/confirmationArguments": ["proceed_despite_warning"]}`. Only the JSON `true` counts: `false`, an argument that is not there and the text `"true"` do not ask. The card says `its MCP server asks that a person approve every call` for these calls too.

What a server says of its tools in their annotations still counts for the rest, and only a value of `true` does (`readOnlyHint` also decides whether a call asks for a server with `trust_annotations`, above):

- `readOnlyHint` (and not also `destructiveHint`): the calls of one reply to such tools run side by side, and a call cut off after it was sent is sent once more ([When a call's connection fails](#when-a-calls-connection-fails)).
- `idempotentHint`: such a call is sent once more as well, and [a call that sends files](#files-a-tool-takes) may get an earlier result again.

Only add servers you trust. See [Security](security.md).
