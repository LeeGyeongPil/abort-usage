import assert from 'node:assert/strict';
import { test } from 'node:test';
import { generateText } from 'ai';
import { MockLanguageModelV4 } from 'ai/test';
import { createUsageTracker, usageMiddleware } from '../src/index.ts';
import { usage } from './helpers/mock-models.ts';

const finishReason = { unified: 'stop', raw: 'stop' };

function generateModel(content: unknown[], u: ReturnType<typeof usage>, delayMs = 0) {
  return new MockLanguageModelV4({
    doGenerate: async ({ abortSignal }: { abortSignal?: AbortSignal }) => {
      if (abortSignal?.aborted) throw abortSignal.reason; // a real provider rejects an aborted request
      if (delayMs > 0) {
        await new Promise<void>((resolve, reject) => {
          const t = setTimeout(resolve, delayMs);
          abortSignal?.addEventListener('abort', () => {
            clearTimeout(t);
            reject(abortSignal.reason);
          });
        });
      }
      return { content, finishReason, usage: u, warnings: [] };
    },
  } as never) as never;
}

// AC-1: a normal generateText call is recorded with the provider's numbers.
test('generateText: a finished call is one reported step matching the SDK usage', async () => {
  const tracker = createUsageTracker();
  const model = generateModel([{ type: 'text', text: 'hello there' }], usage(42, 20));
  const result = await generateText({ model: tracker.wrap(model), prompt: 'Say hello' });
  assert.equal(tracker.steps.length, 1);
  const step = tracker.steps[0]!;
  assert.equal(step.outcome, 'finish');
  assert.equal(step.finishReason, 'stop');
  assert.equal(step.input.source, 'reported');
  assert.equal(step.output.source, 'reported');
  assert.equal(step.input.tokens, 42);
  assert.equal(step.output.tokens, 20);
  assert.equal(step.confidence, 'exact');
  const summary = tracker.summary();
  assert.equal(summary.complete, true);
  assert.equal(summary.totalTokens, (result.usage.inputTokens ?? 0) + (result.usage.outputTokens ?? 0));
});

test('generateText: missing provider usage falls back to the estimate rules', async () => {
  const tracker = createUsageTracker();
  const model = generateModel(
    [
      { type: 'reasoning', text: 'thinking about it' },
      { type: 'text', text: 'the answer is long enough to count' },
      { type: 'tool-call', toolCallId: 'c', toolName: 'x', input: '{"q":"tokens"}' },
    ],
    usage(undefined, undefined),
  );
  await generateText({ model: tracker.wrap(model), prompt: 'Question?' });
  const step = tracker.steps[0]!;
  assert.equal(step.input.source, 'estimated');
  assert.equal(step.output.source, 'estimated');
  assert.ok(step.output.tokens > 0);
  assert.equal(step.output.chars.text, 'the answer is long enough to count'.length);
  assert.equal(step.output.chars.reasoning, 'thinking about it'.length);
  assert.ok(step.warnings.includes('reported-usage-missing'));
});

// AC-2: abort and error.
test('generateText: an abort mid-call is one abort step, input estimated, output 0', async () => {
  const tracker = createUsageTracker();
  const controller = new AbortController();
  const model = generateModel([{ type: 'text', text: 'never seen' }], usage(5, 5), 500);
  setTimeout(() => controller.abort(new Error('stop')), 30);
  await assert.rejects(generateText({ model: tracker.wrap(model), prompt: 'Tell me a long story', abortSignal: controller.signal }));
  assert.equal(tracker.steps.length, 1);
  const step = tracker.steps[0]!;
  assert.equal(step.outcome, 'abort');
  assert.equal(step.input.source, 'estimated');
  assert.ok(step.input.tokens > 0);
  assert.equal(step.output.tokens, 0);
  assert.ok(step.warnings.includes('upstream-may-continue'));
  assert.match(step.error ?? '', /stop/);
  const summary = tracker.summary();
  // `complete` only means "no step is still open" (same as streamText); the lower bound shows in confidence
  assert.equal(summary.complete, true);
  assert.notEqual(summary.confidence, 'exact');
  assert.equal(summary.reportedTokens, 0);
  assert.equal(summary.estimatedTokens, summary.totalTokens);
});

test('generateText: already aborted before the call counts the prompt once', async () => {
  const tracker = createUsageTracker();
  const controller = new AbortController();
  controller.abort(new Error('early stop'));
  const model = generateModel([{ type: 'text', text: 'x' }], usage(5, 5));
  await assert.rejects(generateText({ model: tracker.wrap(model), prompt: 'Hello', abortSignal: controller.signal }));
  assert.equal(tracker.steps.length, 1);
  assert.equal(tracker.steps[0]!.outcome, 'abort');
  assert.notEqual(tracker.summary().confidence, 'exact');
});

test('generateText: a provider error is recorded and rethrown unchanged', async () => {
  const tracker = createUsageTracker();
  const boom = new Error('provider exploded');
  const model = new MockLanguageModelV4({
    doGenerate: async () => {
      throw boom;
    },
  } as never) as never;
  await assert.rejects(
    generateText({ model: tracker.wrap(model), prompt: 'Hi', maxRetries: 0 }),
    (e: unknown) => e === boom || (e as Error).message.includes('provider exploded'),
  );
  assert.equal(tracker.steps.length, 1);
  const step = tracker.steps[0]!;
  assert.equal(step.outcome, 'error');
  assert.equal(step.output.tokens, 0);
  assert.ok(step.warnings.includes('upstream-may-continue'));
  assert.notEqual(tracker.summary().confidence, 'exact');
});

test('generateText: warnUpstreamMayContinue=false removes the warning', async () => {
  const tracker = createUsageTracker({ warnUpstreamMayContinue: false });
  const model = new MockLanguageModelV4({
    doGenerate: async () => {
      throw new Error('nope');
    },
  } as never) as never;
  await assert.rejects(generateText({ model: tracker.wrap(model), prompt: 'Hi', maxRetries: 0 }));
  assert.ok(!tracker.steps[0]!.warnings.includes('upstream-may-continue'));
});

// AC-3: exactly once, same callback behaviour as wrapStream.
test('generateText: onStep fires once per call and a failing onStep never breaks the result', async () => {
  const seen: number[] = [];
  const callbackErrors: unknown[] = [];
  const tracker = createUsageTracker({
    onStep: (s) => {
      seen.push(s.index);
      throw new Error('callback bug');
    },
    onCallbackError: (e) => callbackErrors.push(e),
  });
  const controller = new AbortController();
  const model = generateModel([{ type: 'text', text: 'ok' }], usage(3, 2));
  const result = await generateText({ model: tracker.wrap(model), prompt: 'Hi', abortSignal: controller.signal });
  assert.equal(result.text, 'ok');
  controller.abort(new Error('late abort')); // after the end: must not add a second step
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(seen, [0]);
  assert.equal(callbackErrors.length, 1);
  assert.equal(tracker.steps.length, 1);
});

test('generateText: usageMiddleware shared across calls numbers each call', async () => {
  const seen: number[] = [];
  const { wrapLanguageModel } = await import('ai');
  const model = wrapLanguageModel({
    model: generateModel([{ type: 'text', text: 'ok' }], usage(3, 2)),
    middleware: usageMiddleware({ onStep: (s) => void seen.push(s.index) }),
  });
  await generateText({ model, prompt: 'a' });
  await generateText({ model, prompt: 'b' });
  assert.deepEqual(seen, [0, 1]);
});
