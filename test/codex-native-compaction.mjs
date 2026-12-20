// Native Codex compaction for Claude Code (src/codex-compaction.ts).
//
// A Claude Code compaction served by a ChatGPT seat is the backend's alone, as the Codex CLI does it:
// the history and a `compaction_trigger`, never Claude Code's summary request. Claude Code is answered
// with a summary that only names the stored item, and a later request whose summary carries that
// marker sends the item in its place, after the messages the user typed.
//
// (Build first: imports the compiled ../dist/*.js, like every sibling.)

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// The store lives under ~/.dario, computed when the module loads.
process.env.HOME = await mkdtemp(join(tmpdir(), 'dario-compaction-'));
process.env.USERPROFILE = process.env.HOME;
process.env.DARIO_CODEX_NATIVE_COMPACTION = '1';
process.env.CLAUDE_CONFIG_DIR = join(process.env.HOME, '.claude');
const { forwardToCodex } = await import('../dist/codex-backend.js');
const { retainedUserMessages, typedUserMessages } = await import('../dist/codex-compaction.js');

const CREDS = { alias: 'test', accessToken: 'tok', idToken: undefined };
const PROMPT = 'Summarize the conversation in <summary> tags.';
const SESSION = '0f0f0f0f-1111-2222-3333-444444444444';
const HINTS = { 'x-claude-code-request-class': 'compaction', 'x-claude-code-compaction': 'manual', 'x-claude-code-session-id': SESSION };
const SUMMARY = '<summary>1. Primary Request: fix router</summary>';
const COMPACTION = { type: 'compaction', id: 'cmp_1', encrypted_content: 'enc' };

function fakeRes() {
  return {
    chunks: [], headersSent: false,
    writeHead() { this.headersSent = true; },
    write(s) { this.chunks.push(s); return true; },
    end(s) { if (s !== undefined) this.chunks.push(s); },
    on() { return this; },
    removeListener() { return this; },
    get body() { return this.chunks.join(''); },
  };
}
const sse = (events) => ({
  ok: true,
  status: 200,
  text: async () => events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(''),
  body: new ReadableStream({
    start(c) {
      c.enqueue(new TextEncoder().encode(events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join('')));
      c.close();
    },
  }),
});
const created = { type: 'response.created', response: { id: 'resp_1', model: 'gpt-6-sol' } };
const completed = { type: 'response.completed', response: { id: 'resp_1', status: 'completed', output: [], usage: { input_tokens: 5, output_tokens: 5 } } };
const textAnswer = (text) => [
  created,
  { type: 'response.output_item.added', output_index: 0, item: { type: 'message', id: 'msg' } },
  { type: 'response.output_text.delta', output_index: 0, delta: text },
  { type: 'response.output_item.done', output_index: 0, item: { type: 'message', id: 'msg' } },
  completed,
];
const compactionAnswer = [created, { type: 'response.output_item.done', output_index: 0, item: COMPACTION }, completed];

/** A fake backend: answers a compaction_trigger with the item, anything else with `text`; records what it was sent. */
function backend(text) {
  const sent = [];
  const fetchImpl = async (_url, init) => {
    const body = JSON.parse(init.body);
    sent.push({ ...body, headers: init.headers });
    return sse(body.input.at(-1)?.type === 'compaction_trigger' ? compactionAnswer : textAnswer(text));
  };
  return { sent, fetchImpl };
}

async function forward(messages, b, stream = true, headers = {}) {
  const res = fakeRes();
  const body = { model: 'gpt-6-sol', max_tokens: 100, stream, messages };
  await forwardToCodex({ headers }, res, Buffer.from(JSON.stringify(body)), CREDS, '*', {}, 5000, false, 'anthropic', b.fetchImpl);
  return res.body;
}

const streamedText = (wire) => wire.split('\n').filter((l) => l.startsWith('data: ')).map((l) => JSON.parse(l.slice(6)))
  .filter((e) => e.type === 'content_block_delta' && e.delta.type === 'text_delta').map((e) => e.delta.text).join('');
const markerOf = (wire) => streamedText(wire).match(/\[dario:codex-compaction:[^\]]+\]/)[0];

const history = [
  { role: 'user', content: 'My secret word is PELICAN-42.' },
  { role: 'assistant', content: [{ type: 'text', text: 'Noted.' }] },
];

// The session's transcript: two typed messages on the active chain, a reminder Claude Code added,
// and a typed message on a branch the user rewound.
const entry = (uuid, parentUuid, fields) => JSON.stringify({ uuid, parentUuid, sessionId: SESSION, ...fields });
await mkdir(join(process.env.CLAUDE_CONFIG_DIR, 'projects', '-tmp-project'), { recursive: true });
await writeFile(join(process.env.CLAUDE_CONFIG_DIR, 'projects', '-tmp-project', `${SESSION}.jsonl`), [
  entry('u1', null, { type: 'user', origin: { kind: 'human' }, message: { role: 'user', content: 'My secret word is PELICAN-42.' } }),
  entry('a1', 'u1', { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'Noted.' }] } }),
  entry('u3', 'a1', { type: 'user', origin: { kind: 'human' }, message: { role: 'user', content: 'a message the user rewound' } }),
  entry('u2', 'a1', { type: 'user', isMeta: true, message: { role: 'user', content: [{ type: 'text', text: 'Concise output style is active.' }] } }),
  entry('u4', 'u2', { type: 'user', origin: { kind: 'human' }, message: { role: 'user', content: [{ type: 'text', text: 'and fix src/router.ts' }] } }),
  JSON.stringify({ type: 'last-prompt', sessionId: SESSION }),
].join('\n'));

test('the typed messages are the ones the transcript marks human, on the active chain', async () => {
  assert.deepEqual(await typedUserMessages(SESSION), ['My secret word is PELICAN-42.', 'and fix src/router.ts']);
  assert.equal(await typedUserMessages('11111111-2222-3333-4444-555555555555'), null);
});

test('a compaction request is only the backend\'s: the history and a trigger, with the Codex CLI\'s metadata', async () => {
  const b = backend(SUMMARY);
  const messages = [...history, { role: 'user', content: [{ type: 'text', text: 'and fix src/router.ts' }, { type: 'text', text: PROMPT }] }];
  const wire = await forward(messages, b, true, HINTS);
  assert.equal(b.sent.length, 1, 'one request, the compaction');
  const plain = backend('x');
  await forward(messages, plain);
  assert.deepEqual(b.sent[0].input, [...plain.sent[0].input.slice(0, -1), { type: 'compaction_trigger' }], 'the history, without the summary turn, then the trigger');
  const metadata = JSON.parse(b.sent[0].headers['x-codex-turn-metadata']);
  assert.deepEqual(metadata, { request_kind: 'compaction', compaction: { trigger: 'manual', reason: 'user_requested', implementation: 'responses_compaction_v2', phase: 'standalone_turn', strategy: 'memento' } });
  assert.equal(b.sent[0].client_metadata['x-codex-turn-metadata'], b.sent[0].headers['x-codex-turn-metadata']);
  assert.equal(b.sent[0].headers['x-codex-beta-features'], 'remote_compaction_v2');
  assert.match(streamedText(wire), /^<summary>\n.*\n\n\[dario:codex-compaction:[0-9a-f-]{36}\]\n<\/summary>$/s);
});

test('a later request sends the typed messages and the item in place of the summary that names them', async () => {
  const marker = markerOf(await forward([...history, { role: 'user', content: PROMPT }], backend(SUMMARY), true, HINTS));
  const next = backend('ok');
  const summaryMessage = `This session is being continued from a previous conversation that ran out of context.\n\nSummary:\nCompacted.\n\n${marker}\n\nContinue the conversation from where it left off.`;
  await forward([{ role: 'user', content: [{ type: 'text', text: summaryMessage }, { type: 'text', text: 'what is my secret word?' }] }], next);
  assert.deepEqual(next.sent[0].input, [
    { role: 'user', content: [{ type: 'input_text', text: 'My secret word is PELICAN-42.' }] },
    { role: 'user', content: [{ type: 'input_text', text: 'and fix src/router.ts' }] },
    COMPACTION,
    { role: 'user', content: [{ type: 'input_text', text: 'Continue the conversation from where it left off.' }, { type: 'input_text', text: 'what is my secret word?' }] },
  ]);
});

test('a typed message the request already carries is not sent twice', async () => {
  const marker = markerOf(await forward([...history, { role: 'user', content: PROMPT }], backend(SUMMARY), true, HINTS));
  const next = backend('ok');
  await forward([{ role: 'user', content: [{ type: 'text', text: `Summary:\nx\n\n${marker}` }, { type: 'text', text: 'and fix src/router.ts' }] }], next);
  assert.deepEqual(next.sent[0].input, [
    { role: 'user', content: [{ type: 'input_text', text: 'My secret word is PELICAN-42.' }] },
    COMPACTION,
    { role: 'user', content: [{ type: 'input_text', text: 'and fix src/router.ts' }] },
  ]);
});

test('without the session\'s transcript the compaction still runs, with nothing kept beside the item', async () => {
  const marker = markerOf(await forward([...history, { role: 'user', content: PROMPT }], backend(SUMMARY), true, { ...HINTS, 'x-claude-code-session-id': 'none' }));
  const next = backend('ok');
  await forward([{ role: 'user', content: [{ type: 'text', text: `Summary:\nx\n\n${marker}` }, { type: 'text', text: 'go on' }] }], next);
  assert.deepEqual(next.sent[0].input, [COMPACTION, { role: 'user', content: [{ type: 'input_text', text: 'go on' }] }]);
});

test('not streaming: the collapsed summary carries the marker too', async () => {
  const msg = JSON.parse(await forward([...history, { role: 'user', content: PROMPT }], backend(SUMMARY), false, HINTS));
  assert.match(msg.content.find((c) => c.type === 'text').text, /\[dario:codex-compaction:[0-9a-f-]{36}\]\n<\/summary>$/);
});

test('a server error is tried once more, as the Codex CLI retries', async () => {
  const b = backend(SUMMARY);
  let calls = 0;
  const fetchImpl = async (url, init) => (++calls === 1 ? { ok: false, status: 502, text: async () => '' } : b.fetchImpl(url, init));
  const res = fakeRes();
  const body = { model: 'gpt-6-sol', max_tokens: 100, stream: true, messages: [...history, { role: 'user', content: PROMPT }] };
  await forwardToCodex({ headers: HINTS }, res, Buffer.from(JSON.stringify(body)), CREDS, '*', {}, 5000, false, 'anthropic', fetchImpl);
  assert.equal(calls, 2);
  assert.match(streamedText(res.body), /\[dario:codex-compaction:/);
});

test('a compaction the backend does not return is an error, never a text summary', async () => {
  const sent = [];
  const fetchImpl = async (_url, init) => { sent.push(JSON.parse(init.body)); return { ok: false, status: 400, text: async () => '{"detail":"nope"}' }; };
  const res = fakeRes();
  const body = { model: 'gpt-6-sol', max_tokens: 100, stream: true, messages: [...history, { role: 'user', content: PROMPT }] };
  await forwardToCodex({ headers: HINTS }, res, Buffer.from(JSON.stringify(body)), CREDS, '*', {}, 5000, false, 'anthropic', fetchImpl);
  assert.equal(sent.length, 1);
  assert.equal(streamedText(res.body), '');
  assert.match(res.body, /Codex compaction failed: HTTP 400/);
});

test('a stream without response.completed is an error too', async () => {
  const fetchImpl = async () => sse([created, { type: 'response.output_item.done', output_index: 0, item: COMPACTION }]);
  const res = fakeRes();
  const body = { model: 'gpt-6-sol', max_tokens: 100, stream: true, messages: [...history, { role: 'user', content: PROMPT }] };
  await forwardToCodex({ headers: HINTS }, res, Buffer.from(JSON.stringify(body)), CREDS, '*', {}, 5000, false, 'anthropic', fetchImpl);
  assert.match(res.body, /Codex compaction failed: the stream ended before response.completed/);
});

test('only the header makes a compaction request: the same request without it is sent once', async () => {
  for (const headers of [{}, { 'x-claude-code-request-class': 'main' }]) {
    const b = backend(SUMMARY);
    assert.equal(streamedText(await forward([...history, { role: 'user', content: PROMPT }], b, true, headers)), SUMMARY);
    assert.equal(b.sent.length, 1);
  }
});

test('kept messages: newest first within 64,000 tokens, the one that crosses it cut in the middle', () => {
  const big = 'x'.repeat(200_000);
  const kept = retainedUserMessages([big, big, big, 'last']);
  assert.equal(kept.length, 3, 'the oldest does not fit at all');
  assert.equal(kept[2].content[0].text, 'last');
  assert.equal(kept[1].content[0].text, big);
  assert.match(kept[0].content[0].text, /^x{27998}…36001 tokens truncated…x{27998}$/);
});
