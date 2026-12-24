# Wingman

Describe an AI teammate in one markdown file, give it a Google Meet link, and it joins the call and talks. It runs on your own machine, with your own model.

This is an early version. It can listen and talk, but it can't look things up or do tasks yet. The design is in [wingman-design.md](wingman-design.md).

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

## Make your own teammate

Copy `agents/tars.md` to `agents/yourname.md`, edit it, and join with `yourname` instead of `tars`:

```markdown
---
name: TARS
voice: am_michael
humor: 75
honesty: 90
tools: []
---
You are TARS, a dry, helpful teammate in our daily standup.
Keep answers to one or two sentences.
```

`voice` is the name of a [Kokoro voice](https://huggingface.co/hexgrad/Kokoro-82M/blob/main/VOICES.md). `tools` does nothing yet.

## Known limits

- Meet's captions sometimes mishear names, so it may miss "TARS" in a group call.
- Small local models make things up. Don't rely on what it says about your work.
- It starts answering a few seconds after you stop talking.

## Develop

```bash
npm test
npm run check
```
