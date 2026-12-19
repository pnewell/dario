// Native Codex compaction for Claude Code (src/codex-compaction.ts).
//
// A Claude Code compaction served by a ChatGPT seat sends the backend a second request ending in
// `compaction_trigger`, ends the text summary with a marker naming the stored item, and a later
// request whose summary carries the marker sends the item in the summary's place.
//
// (Build first: imports the compiled ../dist/*.js, like every sibling.)

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// The store lives under ~/.dario, computed when the module loads.
process.env.HOME = await mkdtemp(join(tmpdir(), 'dario-compaction-'));
process.env.USERPROFILE = process.env.HOME;
process.env.DARIO_CODEX_NATIVE_COMPACTION = '1';
const { forwardToCodex } = await import('../dist/codex-backend.js');
const { withoutCompactPrompt, retainedUserMessages } = await import('../dist/codex-compaction.js');

const CREDS = { alias: 'test', accessToken: 'tok', idToken: undefined };
const PROMPT = 'CRITICAL: Respond with TEXT ONLY. Do NOT call any tools.\n\nYour task is to create a detailed summary... <summary>';
const SUMMARY = '<analysis>a</analysis>\n<summary>1. Primary Request: fix router</summary>';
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
    sent.push(body);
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

const history = [
  { role: 'user', content: 'My secret word is PELICAN-42.' },
  { role: 'assistant', content: [{ type: 'text', text: 'Noted.' }] },
];

test('a compaction request runs the native compaction beside the summary and ends the summary with its marker', async () => {
  const b = backend(SUMMARY);
  const wire = await forward([...history, { role: 'user', content: [{ type: 'text', text: 'and fix src/router.ts' }, { type: 'text', text: PROMPT }] }], b);
  assert.equal(b.sent.length, 2);
  const native = b.sent.find((s) => s.input.at(-1)?.type === 'compaction_trigger');
  assert.ok(native, 'one request ends in compaction_trigger');
  assert.ok(!JSON.stringify(native.input).includes('CRITICAL: Respond with TEXT ONLY'), 'the summary prompt is taken out');
  assert.ok(JSON.stringify(native.input).includes('and fix src/router.ts'), 'the rest of that user turn stays');
  const text = streamedText(wire);
  assert.ok(text.startsWith(SUMMARY));
  assert.match(text, /\n\n\[dario:codex-compaction:[0-9a-f-]{36}\]$/);
});

test('a later request sends the stored items in place of the summary that names them', async () => {
  const b = backend(SUMMARY);
  const marker = streamedText(await forward([...history, { role: 'user', content: PROMPT }], b)).match(/\[dario:codex-compaction:[^\]]+\]/)[0];
  const next = backend('ok');
  const summaryMessage = `This session is being continued from a previous conversation that ran out of context. The summary below covers the earlier portion of the conversation.\n\nSummary:\n1. Primary Request: fix router\n\n${marker}\n\nContinue the conversation from where it left off.`;
  await forward([{ role: 'user', content: [{ type: 'text', text: summaryMessage }, { type: 'text', text: 'what is my secret word?' }] }], next);
  const input = next.sent[0].input;
  assert.deepEqual(input.at(-2), COMPACTION);
  assert.deepEqual(input.slice(0, -2), [{ role: 'user', content: [{ type: 'input_text', text: 'My secret word is PELICAN-42.' }] }]);
  assert.deepEqual(input.at(-1), { role: 'user', content: [{ type: 'input_text', text: 'Continue the conversation from where it left off.' }, { type: 'input_text', text: 'what is my secret word?' }] });
});

test('a kept message the request already carries is not sent twice', async () => {
  const b = backend(SUMMARY);
  const marker = streamedText(await forward([...history, { role: 'user', content: PROMPT }], b)).match(/\[dario:codex-compaction:[^\]]+\]/)[0];
  const next = backend('ok');
  await forward([{ role: 'user', content: [{ type: 'text', text: 'My secret word is PELICAN-42.' }, { type: 'text', text: `Summary:\nx\n\n${marker}` }, { type: 'text', text: 'go on' }] }], next);
  assert.deepEqual(next.sent[0].input, [
    { role: 'user', content: [{ type: 'input_text', text: 'My secret word is PELICAN-42.' }] },
    COMPACTION,
    { role: 'user', content: [{ type: 'input_text', text: 'go on' }] },
  ]);
});

test('not streaming: the collapsed summary carries the marker too', async () => {
  const msg = JSON.parse(await forward([...history, { role: 'user', content: PROMPT }], backend(SUMMARY), false));
  assert.match(msg.content.find((c) => c.type === 'text').text, /\[dario:codex-compaction:[0-9a-f-]{36}\]$/);
});

test('a failed native compaction leaves the summary as it was', async () => {
  const b = backend(SUMMARY);
  const fetchImpl = async (url, init) => (JSON.parse(init.body).input.at(-1)?.type === 'compaction_trigger'
    ? { ok: false, status: 400, text: async () => '{"detail":"nope"}' }
    : b.fetchImpl(url, init));
  const res = fakeRes();
  const body = { model: 'gpt-6-sol', max_tokens: 100, stream: true, messages: [...history, { role: 'user', content: PROMPT }] };
  await forwardToCodex({}, res, Buffer.from(JSON.stringify(body)), CREDS, '*', {}, 5000, false, 'anthropic', fetchImpl);
  assert.equal(streamedText(res.body), SUMMARY);
});

test('an answer without a summary gets no marker', async () => {
  assert.equal(streamedText(await forward([...history, { role: 'user', content: PROMPT }], backend('no tags here'))), 'no tags here');
});

test('with hint headers, the request class decides: the prompt alone in a main request is not a compaction', async () => {
  const main = backend(SUMMARY);
  await forward([...history, { role: 'user', content: PROMPT }], main, true, { 'x-claude-code-request-class': 'main' });
  assert.equal(main.sent.length, 1);
  const compaction = backend(SUMMARY);
  const wire = await forward([...history, { role: 'user', content: PROMPT }], compaction, true, { 'x-claude-code-request-class': 'compaction', 'x-claude-code-compaction': 'manual' });
  assert.equal(compaction.sent.length, 2);
  assert.match(streamedText(wire), /\[dario:codex-compaction:[0-9a-f-]{36}\]$/);
});

test('an ordinary request is not a compaction request and is sent once', async () => {
  const b = backend('hi');
  await forward([{ role: 'user', content: 'hello' }], b);
  assert.equal(b.sent.length, 1);
  assert.equal(withoutCompactPrompt([{ role: 'user', content: 'hello' }]), null);
});

test('retained user messages: newest first within the budget, without system reminders', () => {
  const big = 'x'.repeat(200_000);
  const kept = retainedUserMessages([
    { role: 'user', content: big },
    { role: 'user', content: [{ type: 'input_text', text: '<system-reminder>ctx</system-reminder>' }, { type: 'input_text', text: big }] },
    { type: 'function_call_output', call_id: 'c', output: 'out' },
    { role: 'user', content: 'last' },
  ]);
  assert.deepEqual(kept.map((k) => k.content.map((p) => p.text.length)), [[200_000], [4]]);
});
