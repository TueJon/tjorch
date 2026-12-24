# Push

TJorch tells people on their devices when something waits for them or is done, and its operators when the server runs
short of something, also while no page of it is open. It does that by web push: the server hands a message to the push
service of the browser (that of Google, Mozilla, Apple or Microsoft), and this wakes the web UI on the device.

The web UI that comes along does not use this yet. What another one has to do is at the end.

## What it needs

An address with https in `config.toml`, under which people open TJorch:

```toml
publicUrls = ["https://tjorch.example.com"]
```

Browsers offer push only there. The first such address also goes along with every message as the contact that push
services want, so that they can find out who sends. Without one there is no push, and `GET /push` says so with
`address: null`. The server must reach the push services; they never have to reach the server.

On iPhone and iPad push exists from version 16.4 on, and only for a web app that was added to the home screen.

## What is sent

| When | To whom |
|---|---|
| A question is asked, or handed to somebody else | the person it is for |
| A task does not go on without a person: it failed, is stuck, has used up its budget | the person it works for |
| A task is done | whoever created it, if that was a person |
| The storage, the disk or the memory of the server gets tight, or a lack of memory has ended it | every operator |
| A machine with agents has not been connected for ten minutes ([when exactly](operation.md#what-tells-you-before-something-is-full)) | every operator |

A message has the title of the question or task and the name of its space, never the background, evidence or
result; one about the server has the sentence that `tjorch status` shows. Each person says for all their devices which of
the two they want, waiting and done, and whether a message may have content at all; otherwise it only says that something
is there. What is about the server comes with what waits.

- **At once, and once.** There are no reminders, except the one you ask for: a question that you put off sends one message when
  it comes back by itself. One whose text was changed does not. If your answer came to nothing because its premise was no longer
  true, the question is new.
- **As things are when it is sent.** If the question was answered, the person has left the space, or the server has room
  again, nothing is sent.
- **Taken back.** When a question is answered elsewhere or a warning is over, the web UI is told to remove the
  notification. Not on Apple's devices: a page that shows nothing for a message loses the permission there.
- **Tried again** when the push service does not answer or is busy, for a day at most. What it refuses is not.
- **After a restart** the server goes on where it was. If it was stopped while a message was on its way, it sends that
  again, and the second takes the place of the first on the device.

## Who sees what

The text is encrypted for the one browser (RFC 8291), and every message has the same length. The push service sees which
installation sends to which device, and when. What is on a lock screen everybody nearby can read; for that there is the setting
without content.

A device ends when its login does: with signing out, a new password, or when the person is removed. One that was
added with the operator token has no login and ends when it is removed, or by signing out everywhere. A browser that the push service does
not know any more is forgotten.

The address to send to comes from a browser, so the server does not trust it. It sends only by https to port 443 of a name,
looks up that name itself and connects only if it stands for public addresses, follows no redirect, reads
nothing of the answer but its status, and waits ten seconds at most. Nobody has more than 20 devices.

## The key

`push-key` in the data directory is made when it is first needed (mode 0600). With it an installation shows push services
that it is the one the browser knows. It is **in none of the copies** of the database: those have the addresses of the
devices, and with the key beside them whoever finds a copy could send messages in the name of TJorch. So give it to
your backup program with the rest of the data directory. If it is lost, nothing else is: a new one is made, and every
device has to be added again.

## For a web UI

1. `GET /push` has `key`, what `PushManager.subscribe` takes as `applicationServerKey`.
2. Send what `subscribe` gives you to `POST /push/subscribe`, with a label the person knows the device by. If the browser
   changes its address later, send it with `replaces: <the old one>` (the service worker hears of it in `pushsubscriptionchange`); a 404 means that the person has removed the device.
3. The service worker gets a `PushMessage` ([types.ts](../packages/client/src/types.ts)) as JSON: what it is about, by number, and the words of the
   person's own question. Everything else that is shown is up to the web UI, and so is its language. Give the
   notification a `tag` made of `kind` and number; `gone: true` closes it. The kind `warning` is about the server: it has
   its number in `warning`, and no task and no space.
4. `POST /push/test` sends one message and answers when the push service has taken it.
