# Wingman

Describe an AI teammate in one markdown file, give it a Google Meet link, and it joins the call and talks. It runs on your own machine, with your own model.

This is an early version. It can listen, talk, and use your Google Calendar and Meet if you set that up. The design is in [wingman-design.md](wingman-design.md).

## What you need

- A Mac. Other systems have not been tried.
- [Node.js](https://nodejs.org) 22.18 or newer (tested on 26.13)
- Google Chrome
- A model: either [Ollama](https://ollama.com) for a local one, or an Anthropic or OpenAI API key

## Set up

Clone this repository, open a terminal in its folder, and run:

```bash
npm install
cp settings.example.yaml settings.yaml
```

`settings.yaml` picks the model. The default is a small local one. Start Ollama, then download the model once:

```bash
ollama pull qwen3.5:4b
```

To use a hosted model instead, change `front` in `settings.yaml`, for example to `anthropic/claude-haiku-5-5`, and put your key in a file called `keys.env`:

```
ANTHROPIC_API_KEY=your-key
```

Git ignores both files, so they stay on your machine.

## Join a call

```bash
node src/cli.ts join tars https://meet.google.com/abc-defg-hij
```

1. Use your own Meet link, including `https://`. The first run downloads the Kokoro voice (326 MB).
2. A Chrome window opens. Leave it open.
3. Admit the bot from the meeting. It asks to join as "TARS (AI)". If that Chrome window is signed in to Google, Meet may show the account's name instead, so tell people it is an AI.
4. Talk to it. If you are the only other person, just speak. In a group, say its name: "TARS, what do you think?"
5. Talk over it to stop it.
6. To make it leave, type `q` and press Enter, or press Ctrl+C.

Join the meeting from a phone, or wear headphones, so the bot's voice doesn't go back into the call.

**Tell people it is listening.** The bot hears everything said in the call and saves a transcript in `.wingman/runs` on your machine. With a hosted model, what people say is also sent to that provider. Some places require everyone's consent.

## Calendar and meetings

With this, people on your list can ask the agent about your calendar, or ask it to set up, move or cancel events and make Meet links. The agent for it is `tars-calendar`. It reaches your apps through [Composio](https://composio.dev), a service that connects many apps in one place.

**Know this first**

- Everyone in the call hears the answers, and can ask the agent to repeat what it said.
- **Changes happen at once.** Nobody is asked to confirm them, and a misheard request can change the wrong thing.
- The agent only does tasks for names in `allowed_speakers`. Keep that list short, ideally just you. It goes by the display name in Meet, which anyone can type in, so someone using your name can read and change your calendar. Only let people into the call that you know.
- Other people in the call cannot start a task, but the model sees what they said, so that "put that on my calendar" works. It is told not to act on their words by themselves. That is not a guarantee either.
- Text in your calendar, such as the title of an invite from a stranger, is read by the model. It is told to ignore instructions in there, but that is not a guarantee.
- Composio holds the access to the apps you connect, and your requests and their results pass through it. It was broken into in May 2026 ([its own report](https://composio.dev/blog/composio-may-2026-security-incident)). Connect only what you need. You can disconnect an app in Composio's dashboard, and remove its access in your Google account.
- With a hosted `back` model, your calendar results and the recent conversation go to that provider too.

**Set it up**

1. In the [Composio dashboard](https://dashboard.composio.dev), select **Platform**, then your project, then **Settings** and **API Keys**. Create a key with "Session management" set to read and write, and "Session tool execution" set to write. It starts with `ak_`. A key that starts with `ck_` is from the "For You" side and does not work here.
2. Add it to `keys.env` as `COMPOSIO_API_KEY=your-key`.
3. In `settings.yaml`, put your name in `allowed_speakers` exactly as Meet shows it, choose a `back` model, and uncomment the calendar block. Use a hosted model such as `anthropic/claude-sonnet-5-6`: the small local one got most calendar tasks wrong in our tests.
4. Join with `tars-calendar` instead of `tars`. The first time, it prints sign-in links for Google Calendar and Google Meet. Open them, sign in, then join again.

When someone on the list asks for a change, the agent makes it and says what it did. The terminal shows what was sent (the first 1,000 characters). For a deleted event that is only its ID, so look in Google Calendar's trash to get it back. The run log only notes which tool was used. Guests are not emailed unless the request asks for it. New Meet links are shown in the terminal.

Composio's free plan has a monthly limit on calls.

## Make your own teammate

Copy `agents/tars.md` to `agents/yourname.md`, edit it, and join with `yourname` instead of `tars`:

```markdown
---
name: TARS
heard_as: [taurus, stars]
voice: am_michael
humor: 75
honesty: 90
tools: []
---
You are TARS, a dry, helpful teammate in our daily standup.
Keep answers to one or two sentences.
```

`heard_as` lists the ways captions get the name wrong. They count only when used to call the agent, as in "Taurus, what's next?". The run log notes each one it corrected. `voice` is the name of a [Kokoro voice](https://huggingface.co/hexgrad/Kokoro-82M/blob/main/VOICES.md). `tools` names what the agent may use, such as `[calendar]`. How each tool is started stays in your own `settings.yaml`, so an agent file you download cannot run programs.

## If it mishears you

Wingman reads Meet's captions, so it knows only what Meet wrote down. Set `caption_language` in `settings.yaml` to the kind of English you speak, such as `en-IN` or `en-GB`. The terminal says whether Meet accepted it. In our test calls `en-IN` wrote "can u" and "hu r u", so go back if your setting makes things worse.

## Known limits

- Meet's captions sometimes mishear names, so it may miss "TARS" in a group call.
- Small local models make things up. Don't rely on what it says about your work.
- It starts answering a few seconds after you stop talking.

## Develop

```bash
npm test
npm run check
```
