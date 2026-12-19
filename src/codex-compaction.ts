/**
 * Native Codex compaction for Claude Code on a ChatGPT seat.
 *
 * Claude Code compacts on its own side: it sends the whole conversation plus a
 * prompt asking for a text summary, then opens the next window with that text.
 * The Codex CLI asks the backend instead: the same request with a
 * `compaction_trigger` input item returns one encrypted `compaction` item, and
 * later requests send that item, after the user messages it keeps, in place of
 * the history (codex-rs compact_remote_v2.rs). Probed 2026-12-19 on gpt-6-luna
 * and gpt-6-sol: an item one seat made is read by another seat and by other
 * models, so it is not tied to the seat or model that made it.
 *
 * With DARIO_CODEX_NATIVE_COMPACTION on, a Claude Code compaction served by a
 * ChatGPT seat does both. The text summary streams to Claude Code as before;
 * the native request runs beside it, and once both are back the items are
 * stored under ~/.dario/codex-compactions and a marker naming them ends the
 * summary. A later request whose summary carries the marker sends the stored
 * items in the summary's place. Anything that goes wrong leaves the text
 * summary as the model's context, as it was before.
 */
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, readdir, stat, unlink } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { ResponsesAnthropicStreamEvent } from './anthropic-responses-translate.js';
import { durableWriteFile } from './durable-write.js';

const COMPACTIONS_DIR = join(homedir(), '.dario', 'codex-compactions');

/** The start of every Claude Code compaction prompt (2.1.x), the partial ones included. */
const COMPACT_PROMPT = 'CRITICAL: Respond with TEXT ONLY. Do NOT call any tools.';

const MARKER_RE = /\[dario:codex-compaction:([0-9a-f-]{36})\]/;

/** Codex keeps up to 64,000 tokens of user messages beside the item (RETAINED_MESSAGE_TOKEN_BUDGET), at four bytes a token. */
const RETAINED_BYTES = 64_000 * 4;

/** How long a finished summary waits for its native compaction before going without it. */
const WAIT_MS = 60_000;

/** A stored compaction older than this is deleted; a session resumed later falls back to its text summary. */
const KEEP_MS = 30 * 24 * 60 * 60 * 1000;

interface UserItem { role: 'user'; content: unknown }
type Part = { type?: unknown; text?: unknown };

/** `DARIO_CODEX_NATIVE_COMPACTION`: 1, true, yes or on (any case) turns it on. */
export function codexNativeCompactionFromEnv(env: NodeJS.ProcessEnv = process.env): boolean {
  return ['1', 'true', 'yes', 'on'].includes((env['DARIO_CODEX_NATIVE_COMPACTION'] ?? '').trim().toLowerCase());
}

function isUserItem(item: unknown): item is UserItem {
  return !!item && typeof item === 'object' && (item as { role?: unknown }).role === 'user';
}

/** A user item's content as parts; the translator writes a lone text part as a string. */
function partsOf(item: UserItem): Part[] {
  if (typeof item.content === 'string') return [{ type: 'input_text', text: item.content }];
  return Array.isArray(item.content) ? (item.content as Part[]) : [];
}

/** The last sentence of every one of those prompts. */
const COMPACT_PROMPT_END = 'you will fail the task.';

/**
 * `text` without the compaction prompt in it, or null when it has none. Claude
 * Code can fold its system reminders into the prompt's text block, so the
 * prompt is not always at the start of it.
 */
function cutCompactPrompt(text: unknown): string | null {
  if (typeof text !== 'string') return null;
  const at = text.indexOf(COMPACT_PROMPT);
  if (at < 0 || !text.includes('<summary>', at)) return null;
  const end = text.lastIndexOf(COMPACT_PROMPT_END);
  return (text.slice(0, at) + (end > at ? text.slice(end + COMPACT_PROMPT_END.length) : '')).trim();
}

/**
 * A compaction request's input without Claude Code's summary prompt, or null
 * when the request is not one. The prompt is in a text part of the last user
 * message: Claude Code merges it into a user turn that is already last.
 */
export function withoutCompactPrompt(input: readonly unknown[]): unknown[] | null {
  const last = input[input.length - 1];
  if (!isUserItem(last)) return null;
  let found = false;
  const kept: Part[] = [];
  for (const p of partsOf(last)) {
    const rest = cutCompactPrompt(p.text);
    if (rest === null) { kept.push(p); continue; }
    found = true;
    if (rest) kept.push({ ...p, text: rest });
  }
  if (!found) return null;
  return kept.length > 0 ? [...input.slice(0, -1), { ...last, content: kept }] : input.slice(0, -1);
}

/** Why a request that mentions a summary was not taken for a compaction, for the log; null when it was or does not. */
export function missedCompactPrompt(input: readonly unknown[]): string | null {
  const last = input[input.length - 1];
  const texts = input.flatMap((item) => (isUserItem(item) ? partsOf(item).map((p) => p.text).filter((t): t is string => typeof t === 'string') : []));
  const hit = [...texts].reverse().find((t) => t.includes('<summary>') && t.includes('TEXT ONLY'));
  if (!hit) return null;
  const type = isUserItem(last) ? 'user' : String((last as { type?: unknown; role?: unknown })?.type ?? (last as { role?: unknown })?.role);
  return `last item ${type}; prompt-like text starts ${JSON.stringify(hit.slice(0, 120))}`;
}

/**
 * The user messages Codex keeps beside its compaction item: newest first while
 * they fit the budget, in their order, text only. Claude Code's system
 * reminders and earlier summaries are context it re-sends, not what the user said.
 */
export function retainedUserMessages(input: readonly unknown[]): UserItem[] {
  const kept: UserItem[] = [];
  let room = RETAINED_BYTES;
  for (let i = input.length - 1; i >= 0; i--) {
    const item = input[i];
    if (!isUserItem(item)) continue;
    const parts = partsOf(item).filter((p): p is { type: 'input_text'; text: string } =>
      p.type === 'input_text' && typeof p.text === 'string'
      && !p.text.trimStart().startsWith('<system-reminder>') && !MARKER_RE.test(p.text));
    if (parts.length === 0) continue;
    const size = parts.reduce((n, p) => n + Buffer.byteLength(p.text), 0);
    if (size > room) break;
    room -= size;
    kept.unshift({ role: 'user', content: parts });
  }
  return kept;
}

const loaded = new Map<string, unknown[] | null>();

async function loadCompaction(id: string): Promise<unknown[] | null> {
  if (loaded.has(id)) return loaded.get(id)!;
  let items: unknown[] | null = null;
  try {
    const stored = JSON.parse(await readFile(join(COMPACTIONS_DIR, `${id}.json`), 'utf-8')) as { items?: unknown };
    if (Array.isArray(stored.items)) items = stored.items;
  } catch { /* missing or unreadable: the text summary stays */ }
  loaded.set(id, items);
  return items;
}

async function storeCompaction(items: unknown[]): Promise<string> {
  const id = randomUUID();
  await mkdir(COMPACTIONS_DIR, { recursive: true, mode: 0o700 });
  await durableWriteFile(join(COMPACTIONS_DIR, `${id}.json`), JSON.stringify({ items }));
  loaded.set(id, items);
  void pruneCompactions();
  return id;
}

async function pruneCompactions(now = Date.now()): Promise<void> {
  for (const name of await readdir(COMPACTIONS_DIR).catch(() => [] as string[])) {
    const path = join(COMPACTIONS_DIR, name);
    try {
      if (now - (await stat(path)).mtimeMs > KEEP_MS) await unlink(path);
    } catch { /* gone already */ }
  }
}

/**
 * Each Claude Code summary that carries a marker, replaced by its stored items
 * and then the text Claude Code wrote after the summary. A summary whose items
 * are missing stays as it is.
 */
export async function withStoredCompactions(input: unknown[]): Promise<unknown[]> {
  // Claude Code sends its context (environment, CLAUDE.md, memory) again after a compaction: a kept
  // message the request already carries is not sent twice.
  const present = new Set(input.flatMap((item) => (isUserItem(item) ? partsOf(item).map((p) => p.text) : [])));
  const unsent = (item: unknown): unknown | null => {
    if (!isUserItem(item)) return item;
    const parts = partsOf(item).filter((p) => !present.has(p.text));
    return parts.length > 0 ? { ...item, content: parts } : null;
  };
  const out: unknown[] = [];
  for (const item of input) {
    const parts = isUserItem(item) ? partsOf(item) : [];
    const at = parts.findIndex((p) => typeof p.text === 'string' && MARKER_RE.test(p.text));
    const found = at < 0 ? null : MARKER_RE.exec(parts[at].text as string)!;
    const items = found ? await loadCompaction(found[1]) : null;
    if (found && !items) console.error(`[dario] codex native compaction ${found[1]} not found; the text summary stays`);
    if (!found || !items) {
      out.push(item);
      continue;
    }
    console.log(`[dario] codex native compaction ${found[1]} sent in place of the summary`);
    const tail = (parts[at].text as string).slice(found.index + found[0].length).trim();
    const before = parts.slice(0, at);
    const after = [...(tail ? [{ type: 'input_text', text: tail }] : []), ...parts.slice(at + 1)];
    if (before.length > 0) out.push({ role: 'user', content: before });
    for (const kept of items) {
      const item = unsent(kept);
      if (item) out.push(item);
    }
    if (after.length > 0) out.push({ role: 'user', content: after });
  }
  return out;
}

/** The one `compaction` item of a streamed answer to a `compaction_trigger`, or null. */
async function readCompactionItem(response: Response): Promise<unknown | null> {
  if (!response.ok) throw new Error(`HTTP ${response.status}: ${(await response.text().catch(() => '')).slice(0, 200)}`);
  const found: unknown[] = [];
  for (const line of (await response.text()).split('\n')) {
    if (!line.startsWith('data: ')) continue;
    try {
      const ev = JSON.parse(line.slice(6)) as { type?: string; item?: { type?: string } };
      if (ev.type === 'response.output_item.done' && ev.item?.type === 'compaction') found.push(ev.item);
    } catch { /* keep-alive or a partial line */ }
  }
  if (found.length !== 1) throw new Error(`expected one compaction item, got ${found.length}`);
  return found[0];
}

export interface NativeCompaction {
  /** The events to send now. From the end of a text block on, they wait for release(). */
  hold(events: ResponsesAnthropicStreamEvent[]): ResponsesAnthropicStreamEvent[];
  /** The held events and `closing`, the summary's text ending in the marker when the compaction came back. */
  release(closing: ResponsesAnthropicStreamEvent[], ok: boolean): Promise<ResponsesAnthropicStreamEvent[]>;
}

/**
 * Start the native compaction of `input` (the compaction request's input,
 * Claude Code's prompt taken out) with `send`, beside the text summary.
 *
 * Claude Code reads the summary from the first text block of its last answer
 * that has one, so the marker has to go inside that block: the stop of a text
 * block is held until the stream shows whether anything follows it.
 */
export function startNativeCompaction(
  input: unknown[],
  send: (body: unknown[]) => Promise<Response>,
  verbose: boolean,
): NativeCompaction {
  const pending = send([...input, { type: 'compaction_trigger' }])
    .then(readCompactionItem)
    .then((item) => [...retainedUserMessages(input), item])
    .catch((err: unknown) => {
      console.error(`[dario] codex native compaction failed, keeping the text summary: ${err instanceof Error ? err.message : String(err)}`);
      return null;
    });
  let textIndex = -1;
  let text = '';
  const held: ResponsesAnthropicStreamEvent[] = [];
  return {
    hold(events) {
      const now: ResponsesAnthropicStreamEvent[] = [];
      for (const e of events) {
        if (held.length > 0) {
          if (e.type !== 'content_block_start') { held.push(e); continue; }
          now.push(...held.splice(0)); // more content after the text: it did not end the answer
        }
        if (e.type === 'content_block_start') {
          textIndex = e.content_block.type === 'text' ? e.index : -1;
          text = '';
        } else if (e.type === 'content_block_delta' && e.index === textIndex && e.delta.type === 'text_delta') {
          text += e.delta.text;
        } else if (e.type === 'content_block_stop' && e.index === textIndex) {
          held.push(e);
          continue;
        }
        now.push(e);
      }
      return now;
    },
    async release(closing, ok) {
      const rest = [...held.splice(0), ...closing];
      const skip = !ok ? 'the summary request failed' : textIndex < 0 || !text.includes('</summary>') ? 'the answer has no </summary>' : null;
      if (skip) {
        console.error(`[dario] codex native compaction not used: ${skip}`);
        return rest;
      }
      let timer: NodeJS.Timeout | undefined;
      const items = await Promise.race([pending, new Promise<'late'>((r) => { timer = setTimeout(() => r('late'), WAIT_MS); })]);
      clearTimeout(timer);
      if (items === 'late') console.error(`[dario] codex native compaction not used: not back ${WAIT_MS / 1000}s after the summary`);
      if (!items || items === 'late') return rest;
      try {
        const id = await storeCompaction(items);
        console.log(`[dario] codex native compaction ${id} stored; later turns send it in place of the summary`);
        if (verbose) console.log(`[dario] codex native compaction ${id}: ${items.length - 1} user message(s) kept beside the item`);
        return [{ type: 'content_block_delta', index: textIndex, delta: { type: 'text_delta', text: `\n\n[dario:codex-compaction:${id}]` } }, ...rest];
      } catch (err) {
        console.error(`[dario] codex native compaction could not be stored, keeping the text summary: ${err instanceof Error ? err.message : String(err)}`);
        return rest;
      }
    },
  };
}
