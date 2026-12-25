#!/usr/bin/env node
import { appendFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface, type Interface } from 'node:readline';
import { parseArgs as parseFlags } from 'node:util';
import { generateText } from 'ai';
import { loadAgent } from './agent.ts';
import { runTask } from './back.ts';
import { CHECKING, reply } from './brain.ts';
import { Conversation, type Meeting } from './conversation.ts';
import { fixName } from './gate.ts';
import { Jobs } from './jobs.ts';
import { joinMeet } from './joiner.ts';
import { resolveModel } from './models.ts';
import { loadSettings, requireKey } from './settings.ts';
import { openToolbox, type Toolbox } from './toolbox.ts';
import { Turns, type Utterance } from './turns.ts';
import { kokoroVoice, prepared, sayVoice, type Voice } from './voice.ts';

const USAGE = 'Usage: wingman join <agent> <meet link>';
const MEET = /^https:\/\/meet\.google\.com\/[a-z]{3}-[a-z]{4}-[a-z]{3}(?:[/?#]|$)/;

// Names, captions, provider errors and model text come from strangers or a model: drop control characters, hide keys, keep it short.
function clean(text: string, max = 1000): string {
  let out = text;
  for (const name of ['ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'COMPOSIO_API_KEY']) {
    const value = process.env[name];
    if (value && value.length >= 8) out = out.split(value).join('[key]');
  }
  out = out.replace(/\bsk-\S+/g, '[key]').replace(/[\p{Cc}\p{Zl}\p{Zp}]+/gu, ' ').replace(/\s+/g, ' ').trim();
  return out.length > max ? `${out.slice(0, max - 3)}...` : out;
}

const detail = (error: unknown, max = 200) => clean(error instanceof Error ? error.message : String(error), max);

function parseArgs(argv: string[]): { agentId: string; link: string } {
  let positionals: string[];
  try {
    ({ positionals } = parseFlags({ args: argv, allowPositionals: true }));
  } catch {
    throw new Error(USAGE); // an unknown flag
  }
  const [command, agentId, link, ...rest] = positionals;
  if (command !== 'join' || !agentId || !link || rest.length) throw new Error(USAGE);
  return { agentId, link };
}

// Kokoro's native threads make process.exit() abort on macOS (exit 134), so the normal exit path lets Node finish on its own.
let rl: Interface | undefined;
// Out here so that every way out of the program can close the tool programs.
let toolbox: Toolbox | undefined;

const median = (values: number[]) => {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 ? sorted[mid] : Math.round((sorted[mid - 1] + sorted[mid]) / 2);
};

// A tiny call first: it warms a local model and fails here, not after Chrome has opened.
async function checkModel(label: string, id: string, resolved: ReturnType<typeof resolveModel>): Promise<void> {
  try {
    await generateText({
      model: resolved.model,
      providerOptions: resolved.providerOptions,
      prompt: 'Reply with OK.',
      maxOutputTokens: 16,
      maxRetries: 0,
      abortSignal: AbortSignal.timeout(60_000),
    });
  } catch (error) {
    const name = id.slice(id.indexOf('/') + 1);
    const hint = id.startsWith('ollama/') ? ` Check that Ollama is running and that ${name} is pulled (ollama pull ${name}).` : '';
    throw new Error(`${label} model ${id} did not answer: ${detail(error, 120).replace(/\.+$/, '')}.${hint}`);
  }
}

async function main(): Promise<void> {
  const { agentId, link } = parseArgs(process.argv.slice(2));
  if (!MEET.test(link)) throw new Error('The link must be a Google Meet link, such as https://meet.google.com/abc-defg-hij');
  const agent = loadAgent(agentId);
  const settings = loadSettings();
  const usesTools = agent.tools.length > 0;
  if (usesTools && !settings.allowed_speakers.some((name) => name.trim() && name.trim() !== 'Your Name')) {
    throw new Error('allowed_speakers in settings.yaml has no name yet. Put your name there, as Meet shows it.');
  }
  const front = settings.model.front;
  const back = settings.model.back ?? front;
  requireKey(front);
  if (usesTools) requireKey(back);
  if (agent.tools.some((name) => settings.tools[name]?.composio)) requireKey('composio');
  const resolved = resolveModel(front);
  const resolvedBack = resolveModel(back, 'back');
  await checkModel('Front', front, resolved);
  if (usesTools) {
    if (back !== front) await checkModel('Back', back, resolvedBack);
    toolbox = await openToolbox(agent.tools, settings).catch((error: unknown) => {
      const hint = detail(error).startsWith('Tool "calendar" ') ? ' See "Calendar and meetings" in the README.' : '';
      throw new Error(`${detail(error, 600).replace(/\.+$/, '')}.${hint}`);
    });
  }

  console.log(`Loading the ${agent.voice} voice. The first run downloads 326 MB.`);
  let voice: Voice;
  try {
    voice = await kokoroVoice(agent.voice);
  } catch (error) {
    console.warn(`Warning: the Kokoro voice did not load (${detail(error)}). Using the macOS say voice instead.`);
    voice = sayVoice();
  }
  if (usesTools) voice = await prepared(voice, CHECKING).catch(() => voice);

  const runs = join('.wingman', 'runs');
  mkdirSync(runs, { recursive: true, mode: 0o700 }); // the run file is a transcript, so it stays private
  const file = join(runs, `${new Date().toISOString().replace(/[:.]/g, '-')}.jsonl`);
  const log = (type: string, data: object = {}) => {
    try {
      appendFileSync(file, `${JSON.stringify({ at: new Date().toISOString(), type, ...data })}\n`, { mode: 0o600 });
    } catch {
      // a full disk must not stop the bot from leaving the call
    }
  };

  const delays: number[] = [];
  let heard = 0;
  const onLog = (type: string, data: object) => {
    const entry = data as Record<string, unknown>;
    if (type === 'error') {
      const message = clean(String(entry.message ?? ''), 200);
      log(type, { ...entry, message });
      console.log(`  problem: ${message}`);
      return;
    }
    log(type, data);
    if (type === 'first-sound') {
      delays.push(entry.afterCaptionMs as number);
      console.log(`  reply started ${entry.afterCaptionMs} ms after the last caption`);
    }
    if (type === 'said') console.log(`${agent.name}: ${clean(String(entry.text))}`);
  };

  let meeting: Meeting | undefined;
  let conversation: Conversation | undefined;
  let jobs: Jobs | undefined;
  let stopping = false;
  let crashed = false;
  const controller = new AbortController();

  const named = (u: Utterance) => ({ ...u, text: fixName(u.text, agent.name, agent.heard_as ?? []) });
  const onDone = (said: Utterance) => {
    const u = named(said);
    if (u.text !== said.text) log('misheard', { text: said.text });
    heard++;
    console.log(`${clean(u.speaker) || '(no name)'}: ${clean(u.text)}`);
    // Not awaited: the next caption must not wait for a reply to be spoken.
    conversation?.heard(u).catch((error) => onLog('error', { where: 'heard', message: detail(error) }));
  };
  const turns = new Turns(onDone, undefined, (u) => void conversation?.expect(named(u)));

  // Starts when leaving starts. unref: it only fires if something else keeps Node alive, such as a leave that never returns.
  const deadline = () => {
    setTimeout(() => {
      console.error('Still shutting down after 15 s, exiting.');
      process.exit(1);
    }, 15_000).unref();
  };

  async function finish(m: Meeting, code: number): Promise<void> {
    turns.stop();
    jobs?.stop();
    conversation?.stop();
    const confirmed = await m.leave();
    await toolbox?.close();
    log('leave', { confirmed });
    console.log(confirmed ? 'Meet confirmed that Wingman left.' : 'Could not confirm that Wingman left. Check the call.');
    console.log(`\nHeard ${heard} utterances, replied ${delays.length} times.`);
    if (delays.length) {
      const slowest = Math.max(...delays);
      console.log(`Reply delay: median ${median(delays)} ms, slowest ${slowest} ms. Delays count from the last caption change. Captions trail the voice, so the real wait is a little longer.`);
      log('summary', { heard, replies: delays.length, medianMs: median(delays), slowestMs: slowest });
    } else {
      log('summary', { heard, replies: 0 });
    }
    console.log(`Log: ${file}`);
    process.exitCode = code;
    rl?.close();
  }

  // Ctrl+C, q, SIGTERM and SIGHUP share this path, and only the first one counts.
  const stop = () => {
    if (stopping) return;
    stopping = true;
    deadline();
    if (!meeting) {
      console.log('Cancelling the join...');
      controller.abort();
      return;
    }
    console.log('Leaving...');
    void finish(meeting, 0);
  };

  // An unexpected error must not cut a leave short, and after joining it must still leave the call.
  const crash = (error: unknown) => {
    console.error(detail(error, 300));
    if (stopping) return;
    stopping = true;
    crashed = true;
    deadline();
    if (meeting) void finish(meeting, 1);
    else controller.abort(); // Meet may already have admitted the bot, so let the join clean up and leave
  };

  // Only once the browser is about to open: before this, Ctrl+C just stops the start-up checks.
  rl = createInterface({ input: process.stdin, output: process.stdout });
  rl.on('line', (line) => {
    if (line.trim() === 'q') stop();
  });
  rl.on('SIGINT', stop);
  rl.on('error', () => {});
  process.stdin.on('error', () => {});
  process.stdout.on('error', () => {});
  process.stderr.on('error', () => {});
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  process.on('SIGHUP', stop);
  process.on('uncaughtException', crash);
  process.on('unhandledRejection', crash);
  process.on('exit', () => void toolbox?.close()); // also after the forced exit above

  console.log('Tell people in the call that Wingman is listening: it hears everything said.');
  let m: Meeting;
  try {
    m = await joinMeet(link, {
      name: `${agent.name} (AI)`,
      profile: join('.wingman', 'profile'),
      signal: controller.signal,
      captionLanguage: settings.caption_language,
      onNote: (text) => {
        console.log(clean(text));
        log('note', { text });
      },
      onState: (state) => {
        console.log(`Call state: ${state}`);
        log('state', { state });
      },
      onCaption: (c) => {
        conversation?.captioned();
        turns.update(c);
      },
      onSpeaking: (name, on) => conversation?.speaking(name, on),
      onEnd: () => {
        console.log('The call ended.');
        stop();
      },
    });
  } catch (error) {
    if (controller.signal.aborted) {
      await toolbox?.close();
      console.log('Join cancelled.');
      process.exitCode = crashed ? 1 : 0;
      rl?.close();
      return;
    }
    throw error;
  }
  meeting = m;
  conversation = new Conversation({
    agentName: agent.name,
    meeting: m,
    voice,
    think: (history, signal) =>
      reply({
        agent,
        resolved,
        history,
        signal,
        handOver: jobs && (() => jobs!.request(history)),
        working: jobs?.working,
        unspoken: jobs?.unspokenFor(history[history.length - 1].speaker),
      }),
    log: onLog,
  });
  if (toolbox) {
    const talk = conversation;
    jobs = new Jobs({
      allowed: settings.allowed_speakers,
      toolbox,
      run: (tools, history, request, signal) =>
        runTask({ agent, resolved: resolvedBack, tools, history, allowed: settings.allowed_speakers, request, now: new Date(), timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone, signal }),
      announce: (text, signal) => talk.announce(text, signal),
      print: (text) => console.log(`  ${clean(text)}`),
      log: onLog,
    });
  }
  if (stopping) {
    void finish(m, crashed ? 1 : 0);
    return;
  }
  console.log('In the call. Type q and Enter to leave, or press Ctrl+C.');
  log('joined', { agent: agent.name, link });
}

main().catch(async (error) => {
  await toolbox?.close();
  console.error(detail(error, 400));
  process.exitCode = 1;
  rl?.close();
});
