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
 * ChatGPT seat is only the backend's: Claude Code's summary request is never
 * sent, so no text summary is written. Claude Code says a request is a
 * compaction in its `x-claude-code-request-class` header, which it sends to a
 * gateway only with CLAUDE_CODE_GATEWAY_HINT_HEADERS set. The item is stored
 * under ~/.dario/codex-compactions and Claude Code is answered with a summary
 * that only names it; a later request whose summary carries that marker sends
 * the stored items in its place. A compaction the backend does not return is
 * an error, and Claude Code keeps the conversation as it was.
 */
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, readdir, stat, unlink } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { durableWriteFile } from './durable-write.js';

const COMPACTIONS_DIR = join(homedir(), '.dario', 'codex-compactions');

const MARKER_RE = /\[dario:codex-compaction:([0-9a-f-]{36})\]/;

/** Codex keeps up to 64,000 tokens of what the user typed beside the item (RETAINED_MESSAGE_TOKEN_BUDGET). */
const RETAINED_TOKENS = 64_000;

/** codex-rs approx_token_count: four bytes a token, rounded up. */
const tokenCount = (text: string): number => Math.ceil(Buffer.byteLength(text) / 4);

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

/** A compaction request's input without its last user message, the turn Claude Code added to ask for the summary. */
export function withoutSummaryTurn(input: readonly unknown[]): unknown[] {
  return isUserItem(input[input.length - 1]) ? input.slice(0, -1) : [...input];
}

/**
 * What the user typed in Claude Code session `sessionId`, oldest first, or
 * null when its transcript is not on this machine. A request cannot say: in it
 * Claude Code's own context, reminders and notifications are user text like
 * the rest. The transcript marks each typed message `origin.kind: "human"`.
 * Only the conversation's active chain counts, so a rewound branch is not in
 * it, and a compaction boundary is crossed by its logicalParentUuid.
 */
export async function typedUserMessages(
  sessionId: string,
  home: string = process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), '.claude'),
): Promise<string[] | null> {
  if (!/^[0-9a-f-]{36}$/.test(sessionId)) return null;
  const projects = join(home, 'projects');
  let raw: string | null = null;
  for (const dir of await readdir(projects).catch(() => [] as string[])) {
    raw = await readFile(join(projects, dir, `${sessionId}.jsonl`), 'utf-8').catch(() => null);
    if (raw !== null) break;
  }
  if (raw === null) return null;
  type Entry = { uuid?: string; parentUuid?: string | null; logicalParentUuid?: string | null; type?: string; origin?: { kind?: string }; message?: { content?: unknown } };
  const byId = new Map<string, Entry>();
  let leaf: Entry | undefined;
  for (const line of raw.split('\n')) {
    try {
      const entry = JSON.parse(line) as Entry;
      if (entry.uuid) { byId.set(entry.uuid, entry); leaf = entry; }
    } catch { /* a partial last line */ }
  }
  const typed: string[] = [];
  for (let entry = leaf, steps = 0; entry && steps < byId.size; steps++) {
    if (entry.type === 'user' && entry.origin?.kind === 'human') {
      const content = entry.message?.content;
      const text = typeof content === 'string'
        ? content
        : Array.isArray(content) ? content.filter((b) => b?.type === 'text').map((b) => String(b.text)).join('\n') : '';
      if (text) typed.push(text);
    }
    const parent = entry.parentUuid ?? entry.logicalParentUuid;
    entry = parent ? byId.get(parent) : undefined;
  }
  return typed.reverse();
}

/**
 * The typed messages Codex keeps beside its compaction item (codex-rs
 * select_retained_items): newest first while they fit the budget, the one that
 * crosses it cut in the middle, in their order.
 */
export function retainedUserMessages(typed: readonly string[]): UserItem[] {
  const kept: UserItem[] = [];
  let room = RETAINED_TOKENS;
  for (let i = typed.length - 1; i >= 0 && room > 0; i--) {
    let text = typed[i];
    const tokens = tokenCount(text);
    if (tokens > room) {
      const half = Math.floor((room * 4) / 2);
      text = `${text.slice(0, half)}…${tokens - room} tokens truncated…${text.slice(-half)}`;
      room = 0;
    } else {
      room -= tokens;
    }
    kept.unshift({ role: 'user', content: [{ type: 'input_text', text }] });
  }
  return kept;
}

/**
 * The metadata the Codex CLI sends with a compaction, in the x-codex-turn-metadata
 * header and in client_metadata. `kind` is Claude Code's x-claude-code-compaction.
 */
export function codexCompactionMetadata(kind: string): string {
  const manual = kind === 'manual';
  return JSON.stringify({
    request_kind: 'compaction',
    compaction: {
      trigger: manual ? 'manual' : 'auto',
      reason: manual ? 'user_requested' : 'context_limit',
      implementation: 'responses_compaction_v2',
      phase: manual ? 'standalone_turn' : 'pre_turn',
      strategy: 'memento',
    },
  });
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

/**
 * Store the compaction a `compaction_trigger` request streamed back, beside the
 * typed messages Codex keeps (null when they are not known: nothing is kept).
 * Returns its id, the response's usage and how many messages it kept. Like the Codex CLI, it needs
 * response.completed and exactly one compaction item; anything else throws.
 */
export async function storeNativeCompaction(typed: readonly string[] | null, response: Response): Promise<{ id: string; usage: unknown; kept: number }> {
  const found: unknown[] = [];
  let completed: { usage?: unknown } | null = null;
  for (const line of (await response.text()).split('\n')) {
    if (!line.startsWith('data: ')) continue;
    let ev: { type?: string; item?: { type?: string }; response?: { usage?: unknown; error?: { message?: string } } };
    try { ev = JSON.parse(line.slice(6)); } catch { continue; }
    if (ev.type === 'response.output_item.done' && ev.item?.type === 'compaction') found.push(ev.item);
    if (ev.type === 'response.completed') completed = ev.response ?? {};
    if (ev.type === 'response.failed' || ev.type === 'response.incomplete' || ev.type === 'error') {
      throw new Error(`${ev.type}${ev.response?.error?.message ? `: ${ev.response.error.message}` : ''}`);
    }
  }
  if (!completed) throw new Error('the stream ended before response.completed');
  if (found.length !== 1) throw new Error(`expected one compaction item, got ${found.length}`);
  const kept = retainedUserMessages(typed ?? []);
  const id = await storeCompaction([...kept, found[0]]);
  return { id, usage: completed.usage ?? null, kept: kept.length };
}

/** What Claude Code keeps as the summary of a native compaction: a note, and the marker later turns replace it by. */
export function nativeCompactionSummary(id: string): string {
  return `<summary>\nCompacted by the Codex backend; dario sends that compaction in place of this summary.\n\n[dario:codex-compaction:${id}]\n</summary>`;
}
