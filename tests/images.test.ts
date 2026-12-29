import { afterEach, describe, expect, it } from 'vitest';
import { Context } from '@deepseek-ai/cordis';
import { LocalSubprocessRuntime } from '@deepseek-ai/dsh-subprocess-local';
import {
  createAssistantMessage,
  createMessage,
  type StreamChunk,
  type ToolCallBlock,
} from '@deepseek-ai/dsh-llm';
import { fileURLToPath } from 'node:url';
import { AntigravityAcpAdapter } from '../src/adapter.js';
import { resolveConfig, type Config } from '../src/config.js';
import {
  DEFAULT_MAX_REQUEST_IMAGE_BYTES,
  DEFAULT_REQUEST_IMAGE_MAX_BYTES,
  DEFAULT_REQUEST_IMAGE_PIXEL_BUDGET,
  preparePromptImages,
  requestImageTarget,
  type AttachmentStoreLike,
  type ImageAttachmentRefLike,
  type ImageRequestTargetLike,
  type ImageHost,
} from '../src/images.js';
import {
  buildContinuationPromptBlocks,
  buildPromptBlocks,
  buildToolResultPromptBlocks,
} from '../src/prompt.js';
import type { AcpGenerateOptions as GenerateOptions } from '../src/request.js';

const live: AntigravityAcpAdapter[] = [];
const contexts: Context[] = [];
afterEach(async () => {
  await Promise.all(live.splice(0).map((a) => a.dispose()));
  await Promise.all(contexts.splice(0).map((c) => c.fiber.dispose()));
});

const SessionId = (id: string) => id as GenerateOptions['sessionId'];
const pngBytes = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3, 4]);
const b64 = (bytes: Uint8Array) => Buffer.from(bytes).toString('base64');
const readTool = {
  name: 'read_image',
  description: 'Read an image',
  parameters: {
    type: 'object',
    properties: { path: { type: 'string' } },
    additionalProperties: false,
  },
};

function ref(id: string, extra: Partial<ImageAttachmentRefLike> = {}): ImageAttachmentRefLike {
  return {
    attachmentId: 'sha256:' + id.padEnd(64, '0'),
    mediaType: 'image/png',
    bytes: pngBytes.byteLength,
    width: 64,
    height: 64,
    name: id + '.png',
    ...extra,
  };
}
const imageBlock = (r: ImageAttachmentRefLike, offloaded = false) =>
  ({ type: 'image', attachment: r, ...(offloaded ? { offloaded: true } : {}) }) as never;
const user = (...content: unknown[]) =>
  ({ role: 'user', source: { kind: 'user' }, content }) as never;
const human = (text: string) =>
  createMessage({ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] });

function fakeStore(
  bytesById: Record<string, Uint8Array> = {},
  hostPaths: Record<string, string> = {},
) {
  const calls: {
    ref: ImageAttachmentRefLike;
    target: ImageRequestTargetLike;
  }[] = [];
  const store: AttachmentStoreLike = {
    async readImageRequest(r, target) {
      calls.push({ ref: r, target });
      const data = bytesById[r.attachmentId] ?? pngBytes;
      return {
        mediaType: r.mediaType,
        data,
        bytes: data.byteLength,
        width: target.width,
        height: target.height,
      };
    },
    imageHostPath: (r) => hostPaths[r.attachmentId],
  };
  return { store, calls };
}
const hostOf = (store?: AttachmentStoreLike): ImageHost => ({
  resolveAttachments: () => store,
  mapHostPath: (p) => p.replace('/host', '/sandbox'),
});

function adapter(variant: string, store?: AttachmentStoreLike, extra: Partial<Config> = {}) {
  const ctx = new Context();
  contexts.push(ctx);
  const a = new AntigravityAcpAdapter(
    resolveConfig({
      command: process.execPath,
      args: [fileURLToPath(new URL('./fake-acp-server.mjs', import.meta.url)), variant],
      requestTimeoutMs: 3000,
      timeoutMs: 3000,
      disposeGraceMs: 100,
      ...extra,
    }),
    new LocalSubprocessRuntime(ctx),
    () => {},
    hostOf(store),
  );
  live.push(a);
  return a;
}
async function collect(a: AntigravityAcpAdapter, o: GenerateOptions) {
  const chunks: StreamChunk[] = [];
  for await (const c of a.stream(o)) chunks.push(c);
  return chunks;
}
const text = (chunks: StreamChunk[]) =>
  chunks
    .filter((c) => c.type === 'text-delta')
    .map((c) => c.text)
    .join('');
const request = (messages: unknown[], extra: Partial<GenerateOptions> = {}): GenerateOptions => ({
  provider: 'antigravity-acp',
  model: 'fake-model',
  messages: messages as never,
  ...extra,
});

describe('image preparation', () => {
  it('scales large images into the pixel budget and never enlarges small ones', () => {
    expect(requestImageTarget(ref('s', { width: 640, height: 480 }))).toEqual({
      width: 640,
      height: 480,
      maxBytes: DEFAULT_REQUEST_IMAGE_MAX_BYTES,
      maxImageBytes: DEFAULT_REQUEST_IMAGE_MAX_BYTES,
      imageTargetBytes: DEFAULT_REQUEST_IMAGE_MAX_BYTES,
    });
    const big = requestImageTarget(ref('b', { width: 4000, height: 3000 }));
    expect(big.width * big.height).toBeLessThanOrEqual(DEFAULT_REQUEST_IMAGE_PIXEL_BUDGET);
    expect(big.width / big.height).toBeCloseTo(4 / 3, 1);
    expect(Number.isInteger(big.maxImageBytes) && big.maxImageBytes > 0).toBe(true);
    expect(Number.isInteger(big.imageTargetBytes) && big.imageTargetBytes > 0).toBe(true);
    expect(big.imageTargetBytes).toBeLessThanOrEqual(big.maxImageBytes);
  });

  it('projects offloaded images to text without reading them', async () => {
    const old = ref('old');
    const { store, calls } = fakeStore({}, { [old.attachmentId]: '/host/attachments/old.png' });
    const prepared = await preparePromptImages(
      [user(imageBlock(old, true))],
      hostOf(store),
      'm',
      true,
    );
    expect(calls).toHaveLength(0);
    expect(prepared.hasActiveImages).toBe(false);
    const block = prepared.messages[0]!.content[0] as { type: string; text: string };
    expect(block.type).toBe('text');
    expect(block.text).toContain('/sandbox/attachments/old.png');
  });

  it('requires an offload when the retained images exceed the route budget', async () => {
    const a = ref('a');
    const b = ref('b');
    const { store } = fakeStore();
    await expect(
      preparePromptImages(
        [user(imageBlock(a), imageBlock(b))],
        hostOf(store),
        'm',
        true,
        undefined,
        {
          maxImages: 1,
          maxBytes: DEFAULT_MAX_REQUEST_IMAGE_BYTES,
        },
      ),
    ).rejects.toMatchObject({ code: 'IMAGE_OFFLOAD_REQUIRED', failure: { offloadImages: 1 } });
  });

  it('refuses images for a text-only model or without the attachment service', async () => {
    const { store } = fakeStore();
    const messages = [user(imageBlock(ref('x')))];
    await expect(preparePromptImages(messages, hostOf(store), 'm', false)).rejects.toMatchObject({
      code: 'UNSUPPORTED_CONTENT',
    });
    await expect(preparePromptImages(messages, hostOf(undefined), 'm', true)).rejects.toMatchObject(
      {
        code: 'UNSUPPORTED_CONTENT',
      },
    );
  });

  it('sends no image whose message was condensed out of the prompt', async () => {
    const oldRef = ref('old');
    const newRef = ref('new');
    const newBytes = new Uint8Array([4, 5, 6, 7]);
    const { store } = fakeStore({
      [oldRef.attachmentId]: new Uint8Array([1, 2, 3]),
      [newRef.attachmentId]: newBytes,
    });
    const messages = [
      user({ type: 'text', text: 'old ' + 'a'.repeat(3000) }, imageBlock(oldRef)),
      { role: 'assistant', content: [{ type: 'text', text: 'ack ' + 'b'.repeat(3000) }] },
      user({ type: 'text', text: 'inspect latest' }, imageBlock(newRef)),
    ] as never;
    const prepared = await preparePromptImages(messages, hostOf(store), 'm', true);
    const blocks = buildPromptBlocks(
      request(prepared.messages as never),
      resolveConfig({ toolPolicy: 'text-only', promptBudgetBytes: 4000 }),
      prepared,
    );
    const images = blocks.filter((b) => b.type === 'image');
    expect(images).toEqual([{ type: 'image', mimeType: 'image/png', data: b64(newBytes) }]);
    expect(JSON.stringify(blocks[0])).not.toContain(oldRef.attachmentId);
  });

  it('answers an image-only human message instead of reporting no new request', async () => {
    const { store } = fakeStore();
    const added = [user(imageBlock(ref('only')))];
    const prepared = await preparePromptImages(added, hostOf(store), 'm', true);
    const blocks = buildContinuationPromptBlocks(
      request([]),
      prepared.messages as never,
      resolveConfig({ toolPolicy: 'bridge' }),
      prepared,
    );
    const first = blocks![0] as { text: string };
    expect(first.text).toContain('Latest human request:');
    expect(first.text).not.toContain('No new human request arrived');
    expect(blocks!.filter((b) => b.type === 'image')).toHaveLength(1);
  });
});

describe('image delivery through the adapter', () => {
  it('declares image input only where the server and model accept it', async () => {
    const a = adapter('normal');
    expect(await a.listModels('antigravity-acp')).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: 'fake-model', inputModalities: ['text', 'image'] }),
      ]),
    );
    expect((await a.resolveModel('antigravity-acp', 'gpt-oss-120b')).inputModalities).toEqual([
      'text',
    ]);
    const noImage = adapter('no-image');
    expect(await noImage.listModels('antigravity-acp')).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: 'fake-model', inputModalities: ['text'] }),
      ]),
    );
    expect((await noImage.resolveModel('antigravity-acp', 'fake-model')).inputModalities).toEqual([
      'text',
    ]);
  });

  it('refuses images before starting a process when they cannot be delivered', async () => {
    const message = user(imageBlock(ref('x')));
    const noStore = adapter('normal');
    await expect(collect(noStore, request([message]))).rejects.toMatchObject({
      code: 'UNSUPPORTED_CONTENT',
    });
    expect(noStore.diagnostics().processStarts).toBe(0);
    const { store } = fakeStore();
    const textOnly = adapter('normal', store);
    await expect(
      collect(textOnly, request([message], { model: 'gpt-oss-120b' })),
    ).rejects.toMatchObject({ code: 'UNSUPPORTED_CONTENT' });
    expect(textOnly.diagnostics().processStarts).toBe(0);
  });

  it('refuses images when the running server did not opt in', async () => {
    const { store } = fakeStore();
    await expect(
      collect(adapter('no-image', store), request([user(imageBlock(ref('x')))])),
    ).rejects.toMatchObject({ code: 'UNSUPPORTED_CONTENT' });
  });

  it('sends the image bytes as a native ACP image block', async () => {
    const { store } = fakeStore();
    const chunks = await collect(
      adapter('image-echo', store),
      request([user({ type: 'text', text: 'What color?' }, imageBlock(ref('red')))]),
    );
    expect(chunks.at(-1)).toEqual({ type: 'finish', reason: { kind: 'stop' } });
    expect(text(chunks)).toContain('IMG=image/png:' + b64(pngBytes));
  });

  // Tool processes are counted once they close: 0 means the parked one is still in use.
  const closedProcesses = (a: AntigravityAcpAdapter) => a.diagnostics().processStarts;
  const blocksOf = (chunks: StreamChunk[]) =>
    chunks.flatMap((c) => (c.type === 'block-end' ? [c.block] : []));
  /** The DSH request that answers a parked call with text plus an image, like a cua screenshot. */
  function withScreenshot(
    o: GenerateOptions,
    parked: StreamChunk[],
    toolText: string,
    ...images: { image: ImageAttachmentRefLike; as: 'tool' | 'context' }[]
  ): GenerateOptions {
    const call = blocksOf(parked).find((b) => b.type === 'tool-call') as ToolCallBlock;
    const pick = (as: string) => images.filter((i) => i.as === as).map((i) => imageBlock(i.image));
    return {
      ...o,
      messages: [
        ...o.messages,
        createAssistantMessage({
          source: { provider: o.provider, model: o.model },
          content: blocksOf(parked),
        }),
        {
          role: 'tool',
          toolCallId: call.id,
          isError: false,
          content: [{ type: 'text', text: toolText }, ...pick('tool')],
        },
        ...(pick('context').length
          ? [{ role: 'user', source: { kind: 'ptc-mode' }, content: pick('context') }]
          : []),
      ],
    } as GenerateOptions;
  }
  const toolRequest = (id: string) =>
    request(
      [
        human('EARLIER_TURN_MARKER'),
        createAssistantMessage({
          source: { provider: 'antigravity-acp', model: 'fake-model' },
          content: [{ type: 'text', text: 'earlier answer' }],
        }),
        human('CALL_TOOL read it'),
      ],
      { sessionId: SessionId(id), tools: [readTool] },
    );
  const toolImage = ref('tool');
  const contextImage = ref('ctx');
  const toolBytes = new Uint8Array([10, 20, 30]);
  const contextBytes = new Uint8Array([40, 50, 60]);
  const screenshots = () =>
    fakeStore({
      [toolImage.attachmentId]: toolBytes,
      [contextImage.attachmentId]: contextBytes,
    }).store;

  it('sends tool-result and post-tool images to the same ACP session without resending the history', async () => {
    const a = adapter('bridge-chat', screenshots());
    const first = toolRequest('img-tools');
    const parked = await collect(a, first);
    expect(parked.at(-1)).toEqual({ type: 'finish', reason: { kind: 'tool-calls' } });
    const second = withScreenshot(
      first,
      parked,
      'loaded',
      { image: toolImage, as: 'tool' },
      { image: contextImage, as: 'context' },
    );
    const done = await collect(a, second);
    expect(done.at(-1)).toEqual({ type: 'finish', reason: { kind: 'stop' } });
    // IMG=... is emitted only for native ACP session/prompt image blocks, not MCP tool results.
    expect(text(done)).toContain('IMG=image/png:' + b64(toolBytes));
    expect(text(done)).toContain('IMG=image/png:' + b64(contextBytes));
    expect(text(done)).toContain('loaded');
    expect(text(done)).toContain('CALL_TOOL read it');
    expect(text(done)).not.toContain('EARLIER_TURN_MARKER');
    expect(closedProcesses(a)).toBe(0);

    // The next human turn keeps using that conversation.
    const next = await collect(a, {
      ...second,
      messages: [
        ...second.messages,
        createAssistantMessage({
          source: { provider: first.provider, model: first.model },
          content: blocksOf(done),
        }),
        human('and now?'),
      ],
    });
    expect(text(next)).toContain('and now?');
    expect(text(next)).not.toContain('EARLIER_TURN_MARKER');
    expect(closedProcesses(a)).toBe(0);
  });

  it('keeps one ACP session across consecutive screenshots in the same turn', async () => {
    const a = adapter('bridge-chat', screenshots());
    const first = toolRequest('img-twice');
    const second = withScreenshot(first, await collect(a, first), 'CALL_AGAIN', {
      image: toolImage,
      as: 'tool',
    });
    const parkedAgain = await collect(a, second);
    expect(parkedAgain.at(-1)).toEqual({ type: 'finish', reason: { kind: 'tool-calls' } });
    const done = await collect(
      a,
      withScreenshot(second, parkedAgain, 'last one', { image: contextImage, as: 'tool' }),
    );
    expect(text(done)).toContain('IMG=image/png:' + b64(contextBytes));
    expect(text(done)).not.toContain(b64(toolBytes));
    expect(text(done)).not.toContain('EARLIER_TURN_MARKER');
    expect(closedProcesses(a)).toBe(0);
  });

  it('rebuilds from DSH history when the server does not acknowledge the cancellation', async () => {
    const a = adapter('bridge-chat-ignore-cancel', screenshots(), { cancelGraceMs: 100 });
    const first = toolRequest('img-no-ack');
    const done = await collect(
      a,
      withScreenshot(first, await collect(a, first), 'loaded', { image: toolImage, as: 'tool' }),
    );
    expect(done.at(-1)).toEqual({ type: 'finish', reason: { kind: 'stop' } });
    expect(text(done)).toContain('EARLIER_TURN_MARKER');
    expect(text(done)).toContain('IMG=image/png:' + b64(toolBytes));
    expect(closedProcesses(a)).toBe(1);
  });

  it('rebuilds with a condensed history when the tool result exceeds the prompt budget', async () => {
    const a = adapter('bridge-chat', screenshots(), { promptBudgetBytes: 9000 });
    const first = toolRequest('img-too-large');
    const done = await collect(
      a,
      withScreenshot(first, await collect(a, first), 'z'.repeat(12000), {
        image: toolImage,
        as: 'tool',
      }),
    );
    expect(done.at(-1)).toEqual({ type: 'finish', reason: { kind: 'stop' } });
    expect(text(done)).toMatch(/truncated \d+ bytes/);
    expect(text(done)).toContain('IMG=image/png:' + b64(toolBytes));
  });

  it('stops promptly when the turn is aborted while the parked prompt is being cancelled', async () => {
    const a = adapter('bridge-chat-ignore-cancel', screenshots(), { cancelGraceMs: 2500 });
    const first = toolRequest('img-abort');
    const second = withScreenshot(first, await collect(a, first), 'loaded', {
      image: toolImage,
      as: 'tool',
    });
    const control = new AbortController();
    setTimeout(() => control.abort(), 50);
    await expect(collect(a, { ...second, signal: control.signal })).rejects.toMatchObject({
      code: 'ABORTED',
    });
    expect(closedProcesses(a)).toBe(1);
    expect(a.diagnostics().activeToolSessions).toBe(0);
  });

  it('names each finished call when parallel results arrive with images', async () => {
    const added = [
      {
        role: 'assistant',
        content: [
          { type: 'tool-call', id: 'c1', name: 'read_image', arguments: '{"path":"one.png"}' },
          { type: 'tool-call', id: 'c2', name: 'read_image', arguments: '{"path":"two.png"}' },
        ],
      },
      { role: 'tool', toolCallId: 'c1', isError: false, content: [imageBlock(toolImage)] },
      { role: 'tool', toolCallId: 'c2', isError: true, content: [{ type: 'text', text: 'gone' }] },
    ] as never;
    const prepared = await preparePromptImages(added, hostOf(screenshots()), 'm', true);
    const blocks = buildToolResultPromptBlocks(
      request([human('compare both')]),
      prepared.messages as never,
      resolveConfig(),
      prepared,
    )!;
    const prompt = (blocks[0] as { text: string }).text;
    expect(prompt).toContain('one.png');
    expect(prompt).toContain('two.png');
    expect(prompt).toContain('gone');
    expect(prompt).toContain('compare both');
    expect(prompt).toMatch(/Do not repeat those calls/);
    expect(blocks.filter((b) => b.type === 'image')).toHaveLength(1);
  });

  it('keeps JSON-escaped image markers from earlier turns and non-human messages in buildPromptBlocks', async () => {
    const earlier = ref('earlier');
    const ptc = ref('ptc');
    const earlierBytes = new Uint8Array([1, 2, 3]);
    const ptcBytes = new Uint8Array([4, 5, 6]);
    const { store } = fakeStore({
      [earlier.attachmentId]: earlierBytes,
      [ptc.attachmentId]: ptcBytes,
    });
    const msgs = [
      user(imageBlock(earlier)),
      createAssistantMessage({
        source: { provider: 'antigravity-acp', model: 'fake-model' },
        content: [{ type: 'text', text: 'ok' }],
      }),
      human('inspect the second image'),
      { role: 'user', source: { kind: 'ptc-mode' }, content: [imageBlock(ptc)] } as never,
    ] as GenerateOptions['messages'];
    const prepared = await preparePromptImages(msgs, hostOf(store), 'fake-model', true);
    const blocks = buildPromptBlocks(
      request(prepared.messages as GenerateOptions['messages']),
      resolveConfig(),
      prepared,
    );
    const images = blocks.filter((b) => b.type === 'image');
    expect(images).toEqual([
      { type: 'image', mimeType: 'image/png', data: b64(earlierBytes) },
      { type: 'image', mimeType: 'image/png', data: b64(ptcBytes) },
    ]);
  });

  it('keeps the resting session and sends only the new image on a follow-up turn', async () => {
    const { store } = fakeStore();
    const a = adapter('bridge-chat', store);
    const first = request([human('hello')], {
      sessionId: SessionId('img-rest'),
      tools: [readTool],
    });
    const one = await collect(a, first);
    const sid = /SID=(\S+)/.exec(text(one))?.[1];
    const second = {
      ...first,
      messages: [
        ...first.messages,
        createAssistantMessage({
          source: { provider: first.provider, model: first.model },
          content: one.flatMap((c) => (c.type === 'block-end' ? [c.block] : [])),
        }),
        user(imageBlock(ref('follow'))),
      ],
    } as GenerateOptions;
    const two = await collect(a, second);
    expect(/SID=(\S+)/.exec(text(two))?.[1]).toBe(sid);
    expect(text(two)).toContain('IMG=image/png:' + b64(pngBytes));
    expect(text(two)).not.toContain('hello');
  });
});
