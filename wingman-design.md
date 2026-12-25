# Wingman: system design (approved 2026-12-23)

Only the throwaway joining test is built. Items marked **(proposed)** are my calls and you can change them.

## 1. What it is

An open-source tool. You describe an agent in a text file, give it a meeting link, and it joins the call as a named participant. It listens, answers out loud, and does small jobs.

**Goals**
- Setup a stranger can follow from a post on X.
- Runs on your own machine, open source, free or cheap.
- Bring your own model: an API key or a local model.
- Agents are saved and easy to share.
- Feels like a teammate, not a command bot.

**Not in version 1 (proposed):** Teams, a hosted service, accounts, video avatar, screen sharing, several agents in one call.

## 2. What you would do (command line first, agreed)

```
wingman new standup                            # creates the agent file
# edit agents/standup.md
wingman join standup https://meet.google.com/... # a Chrome window joins the call
```

You admit the bot, talk to it by name, and press Ctrl+C to make it leave.

## 3. The agent file

An agent is one markdown file (agreed). The top part holds settings, the rest says who it is in plain English.

```markdown
---
name: TARS
voice: <kokoro voice>
humor: 75
honesty: 90
tools: [calendar, github]
---
You are TARS, a dry, helpful teammate in our daily standup.
Keep answers to one or two sentences.
```

Anything personal stays out of it, so the file is safe to share **(proposed)**:

```
agents/standup.md   shareable
settings.yaml       yours: your name in calls, models, tool connections (git-ignored)
keys.env            API keys (git-ignored)
```

```yaml
# settings.yaml
allowed_speakers: [Your Name]         # who may trigger actions
model:
  front: <small fast model>          # ollama/..., anthropic/..., openai/...
  back: <stronger model>             # may be the same as front
tools:
  calendar: <how to start this MCP server>
```

An agent file can only name tools, never say how to run them. So a downloaded agent cannot start programs on your Mac.

## 4. Architecture

```
                 agents/standup.md + settings.yaml       
                        |
   +--------------------v---------------------------------------+
   |  Wingman runner (we write this, one local Node process)    |
   |                                                            |
   |  Listener -> Gate -> Brain -> Voice                        |
   |  captions    speak?  model +  text to                      |
   |  into turns          tools    audio                        |
   +------^-----------------------|----------------|------------+
          | captions              | MCP            | audio clip
   +------|-----------------------v----+   +-------v------------+
   |  Joiner: @vibeconferencing/calls  |   | calendar, GitHub   |
   |  (existing, MIT)  <---------------+---+ (MCP servers)      |
   +------|----------------------------+   +--------------------+
          v
   Chrome window on your Mac  ->  Google Meet
```

| Part | Job | Built with |
|---|---|---|
| Joiner | Join, read captions, play audio, leave | Existing library, behind our own small interface so it can be replaced |
| Listener | Turn caption updates into finished sentences with a speaker; ignore the bot's own | Ours |
| Gate | Decide whether to speak | Ours |
| Brain | A fast front that talks and a back that calls tools (section 5) | Ours, plus an MCP client |
| Voice | Text to speech, one sentence at a time | Kokoro, with macOS `say` as a fallback |

The library is JavaScript, so the runner is Node/TypeScript **(proposed)**.

## 5. One turn

1. Someone says "TARS, what's open on the login fix?"
2. Captions arrive as text with the speaker's name.
3. The Listener waits for a pause.
4. The Gate sees its name, so it answers.
5. The front says "checking" and hands the question to the back.
6. The back reads GitHub through MCP and returns the answer.
7. The front says it. The Voice turns the first sentence into audio and the Joiner plays it while the rest is prepared.

**Speed is the main risk.** The pause alone is about 1.4 seconds in Open Meetings' default, before the model or voice do anything. The two layers below are how we cover the gap. None of this is measured yet.

### Two layers: a fast front and a slower back (proposed)

The Brain in section 4 is split in two, so the conversation never stalls while work is being done.

```
Someone speaks
      |
FRONT  small, fast model: answers simple things, or says "checking"
      |  hands over the task          ^ reports the result
BACK   stronger model + MCP tools: reads GitHub, creates the invite
```

| | Front | Back |
|---|---|---|
| Model | Small and fast | Stronger, can be slow |
| Sees | The agent file and the recent transcript | The same, plus the tools |
| Can act | No, it only talks and hands over | Yes, within the rules in section 8 |

- The front never claims a task is done until the back reports it.
- While the back works, people can keep talking to the front.
- If the back fails, the front says so.
- The Gate still decides whether TARS speaks at all, including when the back's result arrives.
- Both can be the same model, so someone with one local model can still run Wingman. It will be slower.

### Tech stack

| Part | Choice | Why |
|---|---|---|
| Language | TypeScript on Node 22+ | The calls library is JavaScript, and the AI SDK needs Node 22 |
| Joining | `@vibeconferencing/calls` (pinned version) + `playwright-core` + your Chrome | Tested in step 0 |
| Models | Vercel AI SDK (`ai`) with its Anthropic, OpenAI and OpenAI-compatible packages | One interface for hosted models and Ollama, with streaming |
| Tools | `@ai-sdk/mcp` | MCP client that plugs into the same SDK |
| Voice | `kokoro-js`, with macOS `say` as fallback | Free and local. Last published May 2025, so it sits behind our own interface |
| Settings | `yaml` + `zod` | Read the files and give clear errors |
| Commands and tests | Built into Node (`parseArgs`, `node:test`) | No extra packages |
| Storage | Plain files | No database |

## 6. How it hears (proposed)

| | Captions (version 1) | Audio transcription (later) |
|---|---|---|
| How | Read Meet's live subtitles off the page | Capture the call's sound and run Whisper on your Mac |
| Work to build | Little, the library does it | More |
| Delay | We wait for Meet to write | We control it |
| Knowing you've finished | Guessed from pauses in the text | Heard in the sound |
| Accuracy | Whatever Meet gives | Depends on the Whisper model |
| Load on your Mac | Almost none | Noticeable |

Both sit behind one "hearing" interface that hands the Listener the speaker and their words, so switching does not change the rest of Wingman. We switch only if captions prove too slow or inaccurate.

Open Meetings uses its own transcription for calls without captions, such as phone calls. Whether the standalone library can do it for Meet is not checked. Naming who spoke is also harder from audio than from captions.

## 7. When it speaks

- **Called by name:** it answers.
- **Chiming in:** only for a question nobody answered after a long pause, and it can be switched off. It starts off **(proposed)**.
- **Interrupted:** it stops talking.

## 8. Safety

- **Anyone in the call can talk to it, and captions are untrusted text.** A guest could say "TARS, delete the meeting". So only `allowed_speakers` can trigger actions. They then happen at once: the typed yes was removed on 2026-12-25, because nobody watches the terminal during a call. Accepted risk: a display name can be faked, so someone using a listed name can change things. The README says to list one person and to let in only people you know.
- It asks to join under a name that says it is an AI, such as "TARS (AI)". Meet can show another name instead (it showed "tars" on 2026-12-24), so the name alone is not enough. People in the call should be told it is listening.
- Transcripts stay on your machine.
- Keys, the browser profile and transcripts are git-ignored from the first commit.

## 9. Approaches to joining a call

| Approach | For | Against |
|---|---|---|
| **A. Use `@vibeconferencing/calls`** (recommended) | MIT, no Docker or cloud, join, hear and speak already there | Alpha; its docs say platforms can break it overnight; visible Chrome window; hears only through captions |
| B. Write our own joiner | Full control | Weeks spent on fragile page automation that already exists |
| C. Run on Attendee | Speaking worked in our test | Elastic License, not open source; needs Docker |

**Long term (recommended, not yet agreed):** start with A and keep the Joiner behind our own interface. If the library breaks or stalls, its MIT licence lets us fork it or replace it with B. Google's own Meet Media API is not an option: it only receives audio, and a web search says it is being wound down (not checked on Google's page).

## 10. What we know

| Claim | Status |
|---|---|
| A bot can speak into a Meet call | Tested with Attendee |
| A guest bot can join Meet | Worked once; a second attempt was blocked by Google |
| A bot can hear the call | Tested: captions arrive under the right name. Word accuracy not scored |
| The calls library works on your Mac | Tested 2026-12-23: 2 of 2 guest joins, spoke, left cleanly after a fix |
| Kokoro is fast enough from Node | Measured 2026-12-23 on an M5: full-size model 0.41 s for 2 words, 0.65 s for 7, 0.83 s for 10. The compressed model takes twice as long. Chosen: full size (326 MB), with replies that open with a few words |
| A local front model is fast enough on your Mac (M5, 16 GB) | Measured: `qwen3.5:4b` with thinking off takes 0.55 s to its first sentence, 0.77 s at worst. Answer quality not judged. Open Meetings found that a model that thinks out loud first is a poor fit for the front |
| The local front model knows when to hand a request to the back | Measured 2026-12-24 and 2026-12-25 with `qwen3.5:4b`. Given a tool, it used it 3 of 30 times. Asked "calendar or chat?" first, 30 of 30 on lines never used for tuning, 0 of 30 wrong. On lines that mix both, 28 of 30, and 3 of 30 wrong |
| A local back model is good enough (M5, 16 GB) | No. `qwen3.5:4b` got 9 of the first 12 made-up calendar requests wrong, so that run was stopped |
| A hosted back model is good enough | Measured 2026-12-25 on 12 made-up requests, 3 times each. `claude-sonnet-5-6`: 36 of 36, median 2.5 s, slowest 4.3 s. `claude-haiku-5-5`: 35 of 36, median 2.7 s, slowest 6.3 s, and one more answer gave a wrong date that the script missed. No wrong calendar changes from either. Cost not measured. Not yet tried on a real calendar |

## 11. Build order

One branch and pull request per phase. Each ends with a real call.

### Step 0: joining test (throwaway, approved 2026-12-23)

Question: does the calls library join, hear and speak well enough on your Mac?

**Setup**
- Lives in `joining-test/`, which git ignores completely.
- `@vibeconferencing/calls` 0.1.0-alpha.2 and `playwright-core`. The library has no install scripts and drives your installed Chrome.
- One short script: join as "TARS (AI)" as a guest, print finished sentences with speaker names, play a fixed macOS `say` line when someone says "TARS", leave on `q` or Ctrl+C.
- The library has no reliable "finished talking" flag for captions, so the script waits for 1 second without new words.
- You create the Meet link, admit the bot, and join from your phone or with headphones so the bot's Chrome window does not echo.

**Three separate joins, a few minutes apart, same browser profile.** In each, say five normal sentences, then "Hey TARS, are you there?" five times.

| Check | Pass |
|---|---|
| Joining | 3 out of 3, no Google block |
| Hearing | At least 4 of 5 sentences readable, under your name, each join |
| Name caught | At least 4 of 5, each join |
| Speaking | You hear the line clearly, and it never answers itself |
| Delay | Recorded by the script; you judge if it feels OK. It is a minimum, since there is no model yet |
| Leaving | It leaves the call and Chrome closes, 3 out of 3 (Ctrl+C on the third) |

**If it fails:** joining blocked, try a separate Google account for the bot (you create and sign in to it). Name misheard, accept close spellings or pick another name. Hearing bad, look at audio transcription (section 6). Library broken, discuss B.

**Not covered:** the model, Kokoro, interruptions, several speakers.

**Results so far (2026-12-23, 2 of 3 joins)**
- Joining, speaking and hearing work. It never answered itself.
- Delay with no model: 2.0 to 2.4 s after Meet showed you quiet, possibly up to 1.2 s more.
- Leaving: wait for Meet's Leave button to disappear before closing Chrome, or a ghost TARS stays in the meeting. The library's own `leave()` does not wait.
- **Known issue, postponed:** captions often mishear "TARS" ("haters", "Tar", "Tarsus"). Later: compare other spoken names, or accept close spellings.
- Not done: third join, leaving with Ctrl+C, scoring caption accuracy.

### First live call of Phase 1 (2026-12-24)

- Worked: joining, hearing, answering without its name in a one-to-one call, and leaving with `q`, which Meet confirmed.
- **Every reply was cut off.** 9 started and none finished; 8 stopped after 1.3 to 2.7 s. Meet listed the bot as "tars", not "TARS (AI)", so it took its own voice for an interruption. It now uses Meet's own "(You)" marker.
- **Questions were split.** With a 600 ms pause, "What is your purpose?" arrived as two. Gaps between captions inside a question reached about 1.1 s, so the pause is now 1200 ms.
- Delay with the 600 ms pause: median 1.7 s, slowest 3.6 s, possibly up to 1.2 s more.

**Second call, with both fixes (2026-12-24)**
- 6 questions, 6 replies, 13 sentences spoken in full. It never interrupted itself or answered itself, and no question was split.
- It stopped when talked over (1 of 1), and Meet confirmed it left after `q`.
- Delay with the 1200 ms pause: median 2.2 s, slowest 2.9 s, possibly up to 1.2 s more. So the logged times are within the 3 second target, but the real wait may be over it (up to 3.4 s median, 4.1 s slowest).
- Not yet checked: a call with several people, leaving with Ctrl+C, and Node 22.18 (only 26.13 was run).

### First live call of Phase 2 (2026-12-25)

One person and the bot, with a real Google Calendar through Composio and `claude-sonnet-5-6` as the back.

| Check | Result |
|---|---|
| Lookup | 1 of 1 right |
| Create an event, typed yes | Created at the right time, with a Meet link, on a personal Gmail account |
| Move it, typed no | Left as it was |
| Delete it, typed yes | Deleted, confirmed afterwards |
| Something not connected (email) | It said so and made nothing up |
| Talking over a result | It stopped, and printed the answer in the terminal |
| Leaving with `q` | Meet confirmed it |
| First sound | Median 2.1 s after the last caption, slowest 2.7 s; the real wait can be up to 1.2 s longer |
| Lookup, from request to result | 5.6 s, and 2.0 s for the email question |

Fixed after it: the agent read the time zone out loud, and the yes prompt showed the whole raw event with times in UTC. It now shows chosen fields in local time.

Not tried yet: talking while it works, asking for the rest of a cut-off answer, two events with the same name, leaving with Ctrl+C, and a group call.

### After that call: no typed yes, sooner replies, misheard names (2026-12-25)

The user found the typed yes too much work, the replies slow, and the name often misheard.

**Changes happen at once.** If one fails or gets no answer, the same task changes nothing more, so nothing is made twice. In the task trial (19 made-up requests, 3 times each), 12 of the 57 runs were cut-off requests or "I already cancelled it". None of them changed anything.

| Back model | Right | Wrong changes | Time per task |
|---|---|---|---|
| `claude-sonnet-5-6` | 56 of 57 | 0 | median 2.6 s, slowest 6.0 s |
| `claude-haiku-5-5` | 50 of 57 | 0 | median 2.7 s, slowest 7.3 s |

So the back stays Sonnet: Haiku was not faster here.

The front model still takes talk for a task now and then (3 of 228 talk lines in the last trial). So all 76 different talk lines were also given straight to Sonnet as if they were tasks: none changed the calendar. No change failed in that run either, so the rule about failed changes did not get in the way.

**Where the time went, and what changed**

| Cause | Change | Measured |
|---|---|---|
| The library read Meet's captions once a second | Five times a second | 5 reads in 5 s became 25, in a real Chrome with a made-up page. It did not work in the next real call, see below |
| Thinking started after the 1.2 s pause | It starts 0.4 s into the pause and is thrown away if the person goes on. A task itself still waits for the full pause | "Let me check.": 1.7 to 1.8 s became 1.2 s. Chat: 2.1 to 2.4 s became 1.6 to 1.7 s |
| "Let me check." was turned into speech each time | Made once at the start | Included in the line above |
| A finished task waited 1.5 s more, even in a silent call | It counts the silence that already passed | Up to 1.5 s sooner |
| Before a move or delete, the event was read again to show it | Not needed without the yes | About 1.1 s per change |

The reply times count from the last caption change to the first sound, with the real local model and voice but a made-up call, and captions that grow word by word with pauses in between. The 1.2 s pause stays: a shorter one cut questions in half, and half a request could now change something.

**Names.** An agent file can list how captions get its name wrong (`heard_as`). Those count only where someone is calling the agent, so "the stars are out" does not wake it. `caption_language` in `settings.yaml` sets the language Meet writes the bot's captions in. Neither has been tried in a real call yet.

### Second live call of Phase 2 (2026-12-25)

One person, about two minutes, four questions, no calendar requests. First sound: median 1.8 s after the last caption, slowest 2.5 s. Leaving with `q` was confirmed. The captions had no obvious mistakes, and the name did not come up.

| Problem | Cause | Fix |
|---|---|---|
| Captions still arrived in steps of one second | Meet wraps every timer's function in its own, so the caption timer was not recognised | It is now recognised by its caller. Checked in Chrome with a page that wraps timers like Meet, not yet in a real call |
| The caption language was not changed | Meet renamed the menu to "Meeting language", and our library version looks for the old name | The menu gets the old name back while the library works. Library `0.1.0-alpha.4` knows the new name |
| A seven-sentence answer | The local front model ignored the prompt | A reply now stops after three sentences |
| It asked about an "API bug" nobody mentioned, and did not say it can use the calendar | The local front model makes things up, and the prompt never named its apps | It is told not to guess at people's work, and hears its apps when someone asks what it can do |

While testing this, the local model also said "I'm not an AI" once. Such a sentence is now replaced in the code. In the same replayed questions `claude-haiku-5-5` made nothing up and answered better, but its first sentence took 1.1 to 1.2 s instead of 0.5 s, and everything said in the call would go to Anthropic. The user chose to keep the front local (2026-12-25).

### Review before merging Phase 2 (2026-12-25)

A fresh reviewer read the whole branch and found nothing critical. Fixed, each with a test that failed first:

| Problem | Fix |
|---|---|
| "Delete the standup." followed by a quick "yeah" lost the request | Words added before the answer starts belong to the same request |
| A guest who names themselves TARS could fake a question from the agent, and the user's "yes" would then start a task | The agent's name is reserved: such a guest is shown as "TARS (guest)" |
| What guests said reached the task model without a mark | People who are not on the list are marked as guests, and the model is told not to act on their words. Their lines stay, because "put that on my calendar" needs them. 20 of 20 made-up tricks and normal requests went right |
| "Avatars" and "guitars" were taken for a misheard name | Only the versions listed in `heard_as` count |
| After a finished change, a lost answer was reported as "may not have gone through" | It says that the change went through |
| A misspelled setting under `set` was ignored, so guests could have been emailed | Wingman refuses to start |

The task trial after these fixes: 57 of 57 right, no wrong changes, and none of the 76 talk lines changed anything.

Known and left for later: a sign-in that ends during a call gives a general apology without a link. If a change hangs for a minute, the agent asks the user to check it, and a repeated request could then make it twice. Invisible characters in an event title are not removed from the terminal.

### Third live call of Phase 2 (2026-12-25)

One person, three and a half minutes, the reviewed version.

| Check | Result |
|---|---|
| Create, move and delete a made-up event, nothing to type | 3 of 3 right, 6.2 to 8.5 s each |
| Lookup | Done in 6.0 s, but the answer waited 25 s for a quiet moment and was then talked over. The terminal showed it |
| Caption language | Set to `en-IN` |
| First sound | Median 1.7 s after the last caption, slowest 2.8 s. "Let me check." after 1.2 s |
| Leaving with `q` | Meet confirmed it |

Problems, not fixed yet:
- With `en-IN`, Meet wrote "hu r u", "can u" and "watch on my calendar" for "how are you", "can you" and "what's on my calendar". The call before, without it, had no such words. One call each, so not certain, but it looks like a step back.
- The local front model answered small talk oddly, asked to hear a weather question again, and once said that it cannot use the calendar.

Not tried in any real call: saying "go on" after talking over an answer, a request that stops halfway, a misheard name, leaving with Ctrl+C with this version, and a group call with someone who is not on the list.

### Phases

| Phase | You can | Done when |
|---|---|---|
| **1. Talk** | Start an agent from its markdown file and have a spoken conversation | It answers in character, stops when interrupted, leaves cleanly, and delay is measured |
| **2. Act** | Ask it to look something up or do something | It reads your calendar, makes the changes you ask for, and refuses people not on the list |
| **3. Share** | Give Wingman to a stranger | One app to install, a one-time setup, connecting a calendar with one click, example agents, and someone else gets it running |
| **Later** | | A Claude Code session as the back, Zoom, web page, audio transcription |

Phase 1 starts with a speed check of Kokoro and two or three front models on your Mac, before the rest is written. Target **(proposed)**: first sound within 3 seconds of you finishing. The joining test took 2.0 to 2.4 s with no model, possibly up to 1.2 s more, so the 1 second pause will need tuning.

## 12. Decisions

**Agreed**
- Project name: Wingman. The default agent is called TARS.
- An agent is a markdown file. Bringing your own Claude Code session comes later, as an optional back.
- Google Meet first. Zoom later.
- Command line first. A web page later.
- TARS asks before it changes something or messages someone. (Reversed on 2026-12-25, see below.)

**Agreed 2026-12-23 (final plan)**
- Joining: approach A, behind our own interface (section 9).
- One agent file, with personal settings kept separate (section 3).
- The tech stack (section 5).
- The three phases and the 3 second target (section 11).

**Agreed 2026-12-24 and 2026-12-25 (Phase 2)**
- The back model is `anthropic/claude-sonnet-5-6`. The front stays local. Calendar results and the recent conversation go to Anthropic when a task runs.
- The front model sorts each request with a question of its own, CALENDAR or CHAT, instead of calling a tool.
- The calendar comes from the community program `@cocal/google-calendar-mcp`, pinned to 2.8.1 and run locally.
- A name on `allowed_speakers` is enough for lookups and for changes. Changes needed a yes typed in the terminal until the first live call; the user removed that on 2026-12-25.

**Agreed 2026-12-25 (Phase 3, to be planned)**
- People should install Wingman on their Mac, set it up once inside the app and start. No Composio account and no files to edit.
- To connect apps, we run a small service of our own that holds the one Composio key, as other products built on Composio do. Everything else stays on the user's Mac.
