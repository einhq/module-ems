/**
 * Unit tests for the EMS client. Fast tier: no VFS, no models — a stub EMS on loopback stands in
 * for the service (see stub-ems.ts).
 *
 * What matters here is the three-way outcome everything downstream depends on: unreachable (or
 * busy, or a worker still loading) is `EmsUnavailableError` and the step retries; an answered
 * failure is `EmsError` carrying the API's `permanent`; and a `null` result means "nothing
 * found", not "no service".
 */

import { assert, assertAlmostEquals, assertEquals, assertRejects, assertStringIncludes } from '@std/assert';
import { type Command, NodeNotFoundError, STEP_EXIT_TEMPORARY } from '@ein/client';
import type { DetectVideoFacesResult } from '../lib/client.ts';
import {
  activeSpeakers,
  apiAtLeast,
  clipBody,
  deleteWatch,
  detectFaces,
  detectVideoFaces,
  documentAssemble,
  documentThumbnails,
  dropClip,
  embedImage,
  embedImageText,
  embedTexts,
  EmsError,
  EmsNotServedError,
  EmsUnavailableError,
  extractText,
  findDamage,
  fingerprint,
  generations,
  health,
  isFileFault,
  listWatches,
  putWatch,
  requestClip,
  stepExitCode,
  streamVideo,
  transcodeVideo,
  transcribe,
  voiceprint,
  type WatchEvent,
  watchEvents,
} from '../lib/client.ts';
import { filesState } from '../lib/files.ts';
import { startStubEms } from './stub-ems.ts';

/**
 * Minimal Command: env, a VFS with no nodes (every path is already a host path, and no key is set).
 * `progress` holds what it was told of how much is done.
 */
const makeCmd = (env: Record<string, string>, interrupted = false) => {
  const stderr: string[] = [];
  const progress: number[] = [];
  const noNode = () => Promise.reject(new NodeNotFoundError('stub'));
  const cmd = {
    env,
    access: {},
    interrupted,
    sys: { vfs: { stat: noNode, open: noNode, children: noNode } },
    execute: () => Promise.resolve({ code: 1, stdout: '', stderr: '' }),
    writeError: (text: string) => {
      stderr.push(text);
      return Promise.resolve();
    },
    progress: (fraction: number) => {
      progress.push(fraction);
    },
  } as unknown as Command;
  return { cmd, stderr, progress };
};

Deno.test('transcribe forwards the whisper settings that are set and derives model and signature', async () => {
  const stub = startStubEms({
    ops: {
      'speech.transcribe': {
        result: { speech: true, text: 'hej', segments: [{ start: 0, end: 1, text: 'hej' }], language: 'sv', language_probability: 0.9, duration: 1.2 },
        producer: 'whisper-large-v3:vad=0.2/400/500,nospeech=0.6,lang=sv,words=0',
      },
    },
  });
  try {
    const { cmd } = makeCmd({ CFG_EMS_URL: stub.url, CFG_WHISPER_LANGUAGE: 'sv', CFG_WHISPER_VAD_MIN_SILENCE_MS: '500', CFG_WHISPER_WORD_TIMESTAMPS: '' });
    const result = await transcribe(cmd, '/tmp/audio.wav');
    assertEquals(result.model, 'whisper-large-v3');
    assertEquals(result.signature, 'whisper-large-v3:vad=0.2/400/500,nospeech=0.6,lang=sv,words=0');
    assertEquals(result.segments.length, 1);
    assertEquals(result.language, 'sv');
    assertEquals(result.languageProbability, 0.9);
    assertEquals(result.duration, 1.2);
    assertEquals(stub.requests[0].body, { file: { path: '/tmp/audio.wav', angle: 0, mirror: false }, language: 'sv', vad: { min_silence_ms: 500 } });
  } finally {
    await stub.close();
  }
});

Deno.test('a streamed request hands over EMS progress before returning its result', async () => {
  const result = { speech: false, audio: true, duration: 1, turns: [], speakers: [] };
  const stub = startStubEms({
    ops: { 'speech.voiceprint': { result, producer: 'diar_sortformer_4spk-v1+titanet' } },
    progress: { 'speech.voiceprint': ['diarize'] },
  });
  try {
    const { cmd } = makeCmd({ CFG_EMS_URL: stub.url });
    const phases: string[] = [];
    const answer = await voiceprint(cmd, '/f/a.wav', {
      onProgress: (phase) => {
        phases.push(phase);
      },
    });
    assertEquals(phases, ['diarize']);
    assertEquals(answer.duration, 1);
  } finally {
    await stub.close();
  }
});

Deno.test('embedTexts returns the vectors and their producer; an interactive caller gives EMS a minute of deadline', async () => {
  const stub = startStubEms({ ops: { 'text.embed': { result: { embeddings: [[0.1, 0.2]], dimension: 2 }, producer: 'bge-m3' } } });
  try {
    const { cmd } = makeCmd({ CFG_EMS_URL: stub.url });
    assertEquals(await embedTexts(cmd, ['hello']), { vectors: [[0.1, 0.2]], producer: 'bge-m3' });
    assertEquals(stub.requests[0].body, { texts: ['hello'], model: 'current', role: 'document' });
    await embedTexts(cmd, ['hello'], { interactive: true, role: 'query' });
    const options = stub.requests[1].body.options as { priority: string; deadline: number };
    assertEquals(options.priority, 'interactive');
    assertAlmostEquals(options.deadline - Date.now() / 1000, 60, 2);
  } finally {
    await stub.close();
  }
});

Deno.test('detectFaces keeps EMS fractions, numbers the faces and names their producer', async () => {
  const stub = startStubEms({
    ops: {
      'faces.detect': {
        producer: 'detector+recogniser',
        result: {
          frame: { width: 200, height: 100 },
          faces: [{ box: { x: 0.1, y: 0.1, width: 0.2, height: 0.2 }, confidence: 0.9, embedding: [1], landmarks: [[0.15, 0.15]], pose: { pitch: 1, yaw: -20, roll: 3 } }],
        },
      },
    },
  });
  try {
    const { cmd } = makeCmd({ CFG_EMS_URL: stub.url });
    const found = await detectFaces(cmd, '/f/a.jpg', 270, false);
    assertEquals(found.frame, { width: 200, height: 100 });
    assertEquals(found.faces, [{
      index: 0,
      box: { x: 0.1, y: 0.1, width: 0.2, height: 0.2 },
      confidence: 0.9,
      embedding: [1],
      landmarks: [[0.15, 0.15]],
      pose: { pitch: 1, yaw: -20, roll: 3 },
    }]);
    assertEquals(found.producer, 'detector+recogniser');
    assertEquals(stub.requests[0].body, { file: { path: '/f/a.jpg', angle: 270, mirror: false } });
  } finally {
    await stub.close();
  }
});

Deno.test('the speech ops map EMS shapes onto the client types', async () => {
  const face = { id: 'speaker_0', score: 0.8, t: 1.2, box: { x: 0, y: 0, width: 0.5, height: 0.5 }, confidence: 0.9, embedding: [0.5, 0.5] };
  const stub = startStubEms({
    ops: {
      'speech.voiceprint': {
        result: {
          speech: true,
          audio: true,
          duration: 10,
          turns: [{ start: 0, end: 2, speaker: 'speaker_0', embedding: [1, 2], dimension: 2 }, { start: 5, end: 5.4, speaker: null, embedding: null, dimension: null }],
          speakers: [{ id: 'speaker_0', turns: [[0, 2]], talkSeconds: 2, vector: [0.4, 0.9], dimension: 2 }],
        },
        producer: 'diar_sortformer_4spk-v1+titanet',
      },
      'speech.active_speakers': { result: { speakers: [face], windows: 1, frames: 50 } },
    },
  });
  try {
    const { cmd } = makeCmd({ CFG_EMS_URL: stub.url });
    assertEquals(await voiceprint(cmd, '/f/a.mp4'), {
      turns: [{ start: 0, end: 2, speaker: 'speaker_0' }, { start: 5, end: 5.4, speaker: null }],
      speakers: [{ id: 'speaker_0', turns: [[0, 2]], talkSeconds: 2, vector: [0.4, 0.9] }],
      speech: true,
      audio: true,
      duration: 10,
      model: 'diar_sortformer_4spk-v1+titanet',
    });
    assertEquals(stub.requests[0].body, { file: { path: '/f/a.mp4', angle: 0, mirror: false } });
    assertEquals(await activeSpeakers(cmd, '/f/a.mp4', 90, false, [{ id: 'speaker_0', turns: [[0, 2]] }]), [face]);
    assertEquals(stub.requests[1].body, {
      file: { path: '/f/a.mp4', angle: 90, mirror: false },
      speakers: [{ id: 'speaker_0', turns: [[0, 2]] }],
    });
  } finally {
    await stub.close();
  }
});

Deno.test('apiAtLeast compares versions, and what is no version is never late enough', () => {
  assertEquals(['0.6.12', '0.6.13', '0.7.0', '0.6.9', '', undefined, 'x'].map((api) => apiAtLeast(api, '0.6.12')), [true, true, true, false, false, false, false]);
});

Deno.test('detectVideoFaces sends the sampling and the gate, says how far EMS has come, and keeps the answer as EMS gave it', async () => {
  const face = {
    appearances: [[0.5, 9.5]] as [number, number][],
    detections: 9,
    t: 4,
    box: { x: 0.4, y: 0.2, width: 0.1, height: 0.18 },
    confidence: 0.93,
    embedding: [0.6, 0.8],
    track: [[4, 0.4, 0.2, 0.1, 0.18]] as [number, number, number, number, number][],
  };
  const result: Omit<DetectVideoFacesResult, 'producer' | 'api'> = { frame: { width: 1920, height: 1080 }, duration: 63.2, interval: 1, samples: 63, faces: [face] };
  const stub = startStubEms({
    ops: { 'faces.detect_video': { result, producer: 'detector+recogniser', meta: { api: '0.6.12' } } },
    progress: { 'faces.detect_video': ['detect', { phase: 'detect', fraction: 0.4 }, { phase: 'detect', fraction: 0.9 }] },
  });
  try {
    const { cmd, progress } = makeCmd({ CFG_EMS_URL: stub.url });
    assertEquals(await detectVideoFaces(cmd, '/f/a.mp4', 90, true, { minSize: 0.02, minConfidence: 0.7 }), { ...result, producer: 'detector+recogniser', api: '0.6.12' });
    assertEquals(stub.requests[0].body, { file: { path: '/f/a.mp4', angle: 90, mirror: true }, min_size: 0.02, min_confidence: 0.7 });
    assertEquals(progress, [0.4, 0.9], 'how much is done reaches the command');
  } finally {
    await stub.close();
  }
});

Deno.test('fingerprint and extractText translate field names', async () => {
  const stub = startStubEms({
    ops: {
      'fingerprint.compute': { result: { fingerprints: [{ kind: 'sscd-image', dimension: 2, vector: [0.6, 0.8], label: 'primary' }] }, producer: 'sscd_disc_mixup' },
      'document.extract': { result: { text: 'hello world', pages: 2, method: 'pdf-text', word_count: 2 } },
    },
  });
  try {
    const { cmd } = makeCmd({ CFG_EMS_URL: stub.url });
    assertEquals(await fingerprint(cmd, '/f/a.jpg', { angle: 90, mirror: true, mimetype: 'image/jpeg' }), {
      fingerprints: [{ type: 'sscd-image', dimension: 2, vector: [0.6, 0.8], label: 'primary' }],
      producer: 'sscd_disc_mixup',
    });
    assertEquals(stub.requests[0].body, { file: { path: '/f/a.jpg', angle: 90, mirror: true, mimetype: 'image/jpeg' } });
    assertEquals(await extractText(cmd, '/f/a.pdf', 'application/pdf'), { text: 'hello world', pages: 2, method: 'pdf-text', wordCount: 2 });
    assertEquals(stub.requests[1].body, { file: { path: '/f/a.pdf', mimetype: 'application/pdf' } });
  } finally {
    await stub.close();
  }
});

Deno.test('documentAssemble names each PDF and the pages taken of it, documentThumbnails says how to read its sheet', async () => {
  const sheet = { count: 2, tile: { width: 170, height: 240 }, columns: 2, rows: 1, pages: [{ width: 170, height: 240 }, { width: 170, height: 120 }] };
  const stub = startStubEms({
    ops: {
      'document.assemble': { result: { path: 'x', pages: 2, bytes: 9 }, producer: 'pypdfium2/5' },
      'document.thumbnails': { result: { path: 'x', width: 340, height: 240, bytes: 9, ...sheet }, producer: 'pypdfium2/5+magick/7' },
    },
  });
  try {
    const { cmd } = makeCmd({ CFG_EMS_URL: stub.url });
    const pages = [{ document: 1, page: 3, turn: 90 as const }, { document: 0, page: 1, turn: 0 as const }];
    assertEquals(await documentAssemble(cmd, ['/f/a.pdf', '/f/b.pdf'], pages, '/f/c.pdf'), { pages: 2, producer: 'pypdfium2/5' });
    const file = (path: string) => ({ file: { path, mimetype: 'application/pdf' } });
    assertEquals(stub.requests[0].body, { documents: [file('/f/a.pdf'), file('/f/b.pdf')], pages, output: { path: '/f/c.pdf' } });
    assertEquals(await documentThumbnails(cmd, '/f/a.pdf', '/f/a.pdf/pages.avif'), { ...sheet, producer: 'pypdfium2/5+magick/7' });
    assertEquals(stub.requests[1].body, { ...file('/f/a.pdf'), output: { path: '/f/a.pdf/pages.avif', format: 'avif' } });
  } finally {
    await stub.close();
  }
});

Deno.test('a chromaprint comes back as its values, not a vector', async () => {
  const stub = startStubEms({
    ops: { 'fingerprint.compute': { result: { fingerprints: [{ kind: 'chromaprint', fingerprint: [1, 4294967295], label: 'primary' }] } } },
  });
  try {
    const { cmd } = makeCmd({ CFG_EMS_URL: stub.url });
    assertEquals((await fingerprint(cmd, '/f/a.m4a', { mimetype: 'audio/mp4' })).fingerprints, [{ type: 'chromaprint', fingerprint: [1, 4294967295], label: 'primary' }]);
  } finally {
    await stub.close();
  }
});

Deno.test('an answered failure is EmsError with the API permanence; busy and a loading worker are unavailability', async () => {
  const stub = startStubEms({
    ops: {
      'faces.detect': { error: { code: 'unsupported', message: 'could not load image', permanent: true }, status: 415 },
      'text.embed': { error: { code: 'busy', message: 'models: queue is full', permanent: false }, status: 503 },
      'speech.transcribe': { error: { code: 'model_unavailable', message: 'model worker is not answering', permanent: false }, status: 503 },
    },
  });
  try {
    const { cmd } = makeCmd({ CFG_EMS_URL: stub.url });
    const error = await assertRejects(() => detectFaces(cmd, '/f/a.jpg'), EmsError);
    assertEquals(error.code, 'unsupported');
    assertEquals(error.permanent, true);
    assertEquals(error.status, 415);
    assertStringIncludes(error.message, 'faces.detect: could not load image');
    await assertRejects(() => embedTexts(cmd, ['x']), EmsUnavailableError, 'busy');
    await assertRejects(() => transcribe(cmd, '/f/a.wav'), EmsUnavailableError, 'model_unavailable');
  } finally {
    await stub.close();
  }
});

Deno.test('an op the instance does not serve, or a file endpoint it cannot reach, is unavailability: another may do it', async () => {
  const stub = startStubEms({
    ops: {
      'faces.detect': { error: { code: 'op_not_served', message: 'faces.detect is not served by this instance (laptop)', permanent: true }, status: 404 },
      'speech.transcribe': { error: { code: 'http_404', message: 'Not Found' }, status: 404 },
      'text.embed': { error: { code: 'files_unavailable', message: 'could not mount the caller', permanent: false }, status: 502 },
    },
  });
  try {
    const { cmd } = makeCmd({ CFG_EMS_URL: stub.url });
    const notServed = await assertRejects(() => detectFaces(cmd, '/f/a.jpg'), EmsNotServedError, 'op_not_served');
    assertEquals(stepExitCode(notServed), STEP_EXIT_TEMPORARY);
    assertEquals(isFileFault(notServed), false);
    await assertRejects(() => transcribe(cmd, '/f/a.wav'), EmsNotServedError, 'http_404');
    const files = await assertRejects(() => embedTexts(cmd, ['x']), EmsUnavailableError, 'files_unavailable');
    assertEquals(stepExitCode(files), STEP_EXIT_TEMPORARY);
  } finally {
    await stub.close();
  }
});

Deno.test("only undecodable, unsupported and refused are the file's own fault", () => {
  const failure = (code: string, permanent = true) => new EmsError('ocr.read', code, 'x', permanent, 422);
  for (const code of ['undecodable', 'unsupported', 'refused']) assertEquals(isFileFault(failure(code)), true, code);
  for (const code of ['invalid_request', 'path_not_granted', 'not_found', 'tool_failed']) assertEquals(isFileFault(failure(code)), false, code);
  assertEquals(isFileFault(failure('undecodable', false)), false);
  assertEquals(isFileFault(new EmsUnavailableError('down')), false);
});

Deno.test('no EMS at all is unavailability, never an exception of another shape', async () => {
  // CFG_EMS_CONNECT_RETRY=0: a batch call would otherwise wait out the restart budget first.
  const { cmd } = makeCmd({ CFG_EMS_URL: 'http://127.0.0.1:1', CFG_EMS_CONNECT_RETRY: '0' });
  await assertRejects(() => embedTexts(cmd, ['x']), EmsUnavailableError, 'unreachable');
  assertEquals(await health(cmd), null);
  assertEquals(await generations(cmd), null);
});

Deno.test('a refused connection is retried until EMS is back, for batch calls only', async () => {
  // Nothing listens until the stub starts a few seconds in — a restart, as the client sees it.
  const listener = Deno.listen({ hostname: '127.0.0.1', port: 0 });
  const port = (listener.addr as Deno.NetAddr).port;
  listener.close();
  const { cmd } = makeCmd({ CFG_EMS_URL: `http://127.0.0.1:${port}`, CFG_EMS_CONNECT_RETRY: '30' });

  // Interactive callers do not wait: a search box has a name half to answer from.
  await assertRejects(() => embedTexts(cmd, ['x'], { interactive: true }), EmsUnavailableError, 'unreachable');

  let stub: ReturnType<typeof startStubEms> | undefined;
  const later = setTimeout(() => {
    stub = Deno.serve(
      { port, hostname: '127.0.0.1', onListen: () => {} },
      () => Response.json({ ok: true, result: { embeddings: [[7]], dimension: 1 }, meta: {} }),
    ) as unknown as ReturnType<typeof startStubEms>;
  }, 3000);
  try {
    const started = Date.now();
    assertEquals((await embedTexts(cmd, ['x'])).vectors, [[7]]);
    assert(Date.now() - started >= 4000, 'the answer came from the retry, not the first attempt');
  } finally {
    clearTimeout(later);
    await (stub as unknown as Deno.HttpServer | undefined)?.shutdown();
  }
});

Deno.test('a batch request waits for a slow EMS, a caller with a timeout gives up at it', async () => {
  const stub = startStubEms({ ops: { 'text.embed': { result: { embeddings: [[1]], dimension: 1 } } }, delayMs: 400 });
  try {
    const { cmd } = makeCmd({ CFG_EMS_URL: stub.url });
    assertEquals((await embedTexts(cmd, ['x'])).vectors, [[1]]);
    await assertRejects(() => embedTexts(cmd, ['x'], { interactive: true, timeoutSeconds: 0.1 }), EmsUnavailableError, 'timed out after 0.1s');
  } finally {
    await stub.close();
  }
});

Deno.test('an interrupted command drops its request', async () => {
  const stub = startStubEms({ ops: { 'text.embed': { result: { embeddings: [[1]], dimension: 1 } } }, delayMs: 60_000 });
  try {
    const { cmd } = makeCmd({ CFG_EMS_URL: stub.url }, true);
    const started = Date.now();
    await assertRejects(() => embedTexts(cmd, ['x']), EmsUnavailableError, 'interrupted');
    assert(Date.now() - started < 30_000, 'gave up before the answer would have arrived');
  } finally {
    await stub.close();
  }
});

Deno.test('health and the generations come from the system endpoints', async () => {
  const stub = startStubEms({
    health: { models: { whisper: { loaded: true, device: 'cuda' } }, degraded: [{ what: 'gpu', reason: 'sticky CUDA error' }] },
    capabilities: { signatures: { transcribe: 'whisper-large-v3:vad=0.2/400/500,nospeech=0.6,lang=auto,words=0' } },
  });
  try {
    const { cmd } = makeCmd({ CFG_EMS_URL: stub.url });
    const status = await health(cmd);
    assertEquals(status?.models.whisper, { loaded: true, device: 'cuda' });
    assertEquals(status?.degraded?.[0].what, 'gpu');
    assertEquals(await generations(cmd), {
      transcribe: 'whisper-large-v3:vad=0.2/400/500,nospeech=0.6,lang=auto,words=0',
      transcribeCurrent: ['whisper-large-v3:vad=0.2/400/500,nospeech=0.6,lang=auto,words=0'],
      cpuBudget: null,
      imageEmbed: null,
      faces: null,
      ocr: null,
      damage: null,
      voiceprint: null,
      textEmbed: null,
    });
  } finally {
    await stub.close();
  }
});

Deno.test('how damaged a picture is comes back with its measures, and the damage generation with image.damage', async () => {
  const result = {
    width: 400,
    height: 300,
    faded: 0.8,
    dusty: 0.1,
    scratched: 0,
    blurred: 0.7,
    shaken: 0,
    measures: { change: 18.8, specks: 30, scratches: 0, length: 0, marked: 0.002, edge: 1.62, shake: 1.1 },
  };
  const stub = startStubEms({
    ops: { 'image.damage': { result, producer: 'damage/1+bopb-detection' } },
    capabilities: { models: { damage: 'damage/1+bopb-detection' } },
  });
  try {
    const { cmd } = makeCmd({ CFG_EMS_URL: stub.url });
    assertEquals(await findDamage(cmd, '/tmp/print.jpg'), { ...result, producer: 'damage/1+bopb-detection' });
    assertEquals(stub.requests[0].body.file, { path: '/tmp/print.jpg', angle: 0, mirror: false });
    assertEquals((await generations(cmd))?.damage, 'damage/1+bopb-detection');
  } finally {
    await stub.close();
  }
});

Deno.test('the face models are the ones capabilities names, and none without faces.detect', async () => {
  const running = startStubEms({ ops: { 'faces.detect': { result: {} } }, capabilities: { models: { faces: 'detector+recogniser' } } });
  const without = startStubEms({ capabilities: { models: { faces: 'detector+recogniser' } } });
  try {
    assertEquals((await generations(makeCmd({ CFG_EMS_URL: running.url }).cmd))?.faces, 'detector+recogniser');
    assertEquals((await generations(makeCmd({ CFG_EMS_URL: without.url }).cmd))?.faces, null);
  } finally {
    await running.close();
    await without.close();
  }
});

/** A Command whose VFS holds instance nodes under `/etc/ems.d`, by name. */
const withInstances = (env: Record<string, string>, nodes: Record<string, Record<string, unknown>>) => {
  const { cmd } = makeCmd(env);
  const at = (path: string) => nodes[path.replace('/etc/ems.d/', '')];
  (cmd as unknown as { sys: { vfs: Record<string, unknown> } }).sys.vfs = {
    stat: () => Promise.reject(new NodeNotFoundError('stub')),
    children: (_access: unknown, path: string) =>
      path === '/etc/ems.d' ? Promise.resolve(Object.keys(nodes).map((name) => ({ name }))) : Promise.reject(new NodeNotFoundError('stub')),
    open: (_access: unknown, path: string) => {
      const node = at(path);
      if (!node) return Promise.reject(new NodeNotFoundError('stub'));
      return Promise.resolve({ readable: new Response(JSON.stringify(node)).body, close: () => Promise.resolve() });
    },
  };
  return cmd;
};

Deno.test("a command calls the instance CFG_EMS_INSTANCE names, with its key, and the generations stay the primary's", async () => {
  const primary = startStubEms({ capabilities: { ops: ['vision.embed'], models: { image_embed: 'siglip2' } } });
  const laptop = startStubEms({
    ops: { 'vision.embed': { result: { embedding: [1], dimension: 1 }, producer: 'siglip2' } },
    capabilities: { ops: ['vision.embed'], models: { image_embed: 'other' } },
  });
  try {
    const cmd = withInstances({ CFG_EMS_URL: primary.url, CFG_EMS_INSTANCE: 'laptop' }, { laptop: { url: `${laptop.url}/`, key: 'laptop-key' } });
    assertEquals((await embedImage(cmd, '/f/a.jpg')).embedding, [1]);
    assertEquals(laptop.requests.map((r) => [r.op, r.authorization]), [['vision.embed', 'Bearer laptop-key']]);
    assertEquals(primary.requests.length, 0);
    assertEquals((await generations(cmd))?.imageEmbed, 'siglip2');

    const nobody = withInstances({ CFG_EMS_URL: primary.url, CFG_EMS_INSTANCE: 'desktop' }, {});
    await assertRejects(() => embedImage(nobody, '/f/a.jpg'), EmsUnavailableError, 'no instance called desktop');
  } finally {
    await primary.close();
    await laptop.close();
  }
});

Deno.test("a video's transcode asks only for the options named", async () => {
  const stub = startStubEms({
    ops: {
      'video.transcode': { result: { width: 720, height: 576, duration: 9, bytes: 1, video_codec: 'av1', audio_codec: null }, producer: 'ffmpeg/9/av1_nvenc/opencl+steady/1' },
    },
  });
  try {
    const cmd = withInstances({ CFG_EMS_URL: stub.url }, {});
    await transcodeVideo(cmd, '/f/a.dv', { output: '/f/a.mp4' });
    const made = await transcodeVideo(cmd, '/f/a.dv', { output: '/f/a.mp4', deinterlace: 'auto', denoise: 0.4, steady: true });
    assertEquals(made.producer, 'ffmpeg/9/av1_nvenc/opencl+steady/1');
    assertEquals(stub.requests.map((r) => r.body?.video), [{}, { deinterlace: 'auto', denoise: 0.4, steady: true }]);
  } finally {
    await stub.close();
  }
});

Deno.test("a second instance's refusal is not the source's: the work goes back for another", async () => {
  const laptop = startStubEms({ ops: { 'video.transcode': { error: { code: 'refused', message: 'over the CPU budget', permanent: true }, status: 422 } } });
  try {
    const cmd = withInstances({ CFG_EMS_INSTANCE: 'laptop' }, { laptop: { url: laptop.url } });
    const error = await assertRejects(() => transcodeVideo(cmd, '/f/a.mov', { output: '/f/a.mp4' }), EmsUnavailableError, 'refused');
    assertEquals(stepExitCode(error), STEP_EXIT_TEMPORARY);
  } finally {
    await laptop.close();
  }
});

Deno.test('a search the primary cannot answer goes to an instance that stamps its op the same, and to no other', async () => {
  const primary = startStubEms({
    ops: { 'vision.embed_text': { error: { code: 'model_unavailable', message: 'loading', permanent: false }, status: 503 } },
    capabilities: { ops: ['vision.embed_text'], models: { image_embed: 'siglip2' } },
  });
  const same = startStubEms({
    ops: { 'vision.embed_text': { result: { embedding: [3] }, producer: 'siglip2' } },
    capabilities: { ops: ['vision.embed_text'], models: { image_embed: 'siglip2' } },
  });
  const other = startStubEms({
    ops: { 'vision.embed_text': { result: { embedding: [9] }, producer: 'clip' } },
    capabilities: { ops: ['vision.embed_text'], models: { image_embed: 'clip' } },
  });
  try {
    const cmd = withInstances({ CFG_EMS_URL: primary.url }, { a: { url: other.url }, b: { url: same.url } });
    // What the primary stamps with is learned while it answers.
    await generations(cmd);
    assertEquals((await embedImageText(cmd, 'a sailboat', { interactive: true })).embedding, [3]);
    assertEquals(other.requests.length, 0);
    // Batch work waits for the primary instead.
    await assertRejects(() => embedImageText(cmd, 'a sailboat'), EmsUnavailableError, 'model_unavailable');
  } finally {
    await primary.close();
    await same.close();
    await other.close();
  }
});

Deno.test('a video stream passes on what EMS makes and keeps the file granted until it is read or cancelled', async () => {
  const chunks = [new Uint8Array([1, 2]), new Uint8Array([3])];
  const stub = startStubEms({ ops: { 'video.stream': { bytes: chunks, producer: 'ffmpeg/9.0.1/h264_nvenc/cuda' } } });
  try {
    const { cmd } = makeCmd({ CFG_EMS_URL: stub.url });
    const before = filesState().names.size;
    const stream = await streamVideo(cmd, '/tmp/clip.mov', { angle: 90, start: 12.5, audioBitrate: null, sourceCodec: 'hevc' });
    assertEquals(stream.producer, 'ffmpeg/9.0.1/h264_nvenc/cuda');
    assertEquals(stub.requests[0].body, { file: { path: '/tmp/clip.mov', angle: 90, mirror: false }, audio: null, start: 12.5, hints: { source_codec: 'hevc' } });
    assertEquals(filesState().names.size, before + 1);
    assertEquals(new Uint8Array(await new Response(stream.body).arrayBuffer()), new Uint8Array([1, 2, 3]));
    assertEquals(filesState().names.size, before);

    const cancelled = await streamVideo(cmd, '/tmp/clip.mov');
    assertEquals(stub.requests[1].body, { file: { path: '/tmp/clip.mov', angle: 0, mirror: false } });
    await cancelled.body.cancel();
    assertEquals(filesState().names.size, before);

    const segment = await streamVideo(cmd, '/tmp/clip.mov', { start: 8, duration: 4, sourceClock: true, format: 'mpegts', deinterlace: 'auto' });
    assertEquals(stub.requests[2].body, {
      file: { path: '/tmp/clip.mov', angle: 0, mirror: false },
      video: { deinterlace: 'auto' },
      start: 8,
      duration: 4,
      source_clock: true,
      format: 'mpegts',
    });
    await segment.body.cancel();
  } finally {
    await stub.close();
  }
});

Deno.test('an EMS that cannot deinterlace a stream gives it as it is', async () => {
  const stub = startStubEms({
    ops: {
      'video.stream': (body) =>
        body.video ? { error: { code: 'invalid_request', message: 'video.deinterlace: extra inputs are not permitted' }, status: 400 } : { bytes: [new Uint8Array([1])] },
    },
  });
  try {
    const { cmd } = makeCmd({ CFG_EMS_URL: stub.url });
    const before = filesState().names.size;
    const stream = await streamVideo(cmd, '/tmp/tape.avi', { deinterlace: 'auto' });
    assertEquals(new Uint8Array(await new Response(stream.body).arrayBuffer()), new Uint8Array([1]));
    assertEquals(stub.requests.length, 2);
    assertEquals(filesState().names.size, before);
  } finally {
    await stub.close();
  }
});

Deno.test('a video stream EMS refuses or cannot start is thrown as for any op, and lets the file go', async () => {
  const stub = startStubEms({
    ops: {
      'video.stream': (body) =>
        (body.file as { angle: number }).angle
          ? { error: { code: 'busy', message: 'at most 2 streams' }, status: 503 }
          : { error: { code: 'refused', message: 'the file has no picture to stream', permanent: true }, status: 422 },
    },
  });
  try {
    const { cmd } = makeCmd({ CFG_EMS_URL: stub.url });
    const before = filesState().names.size;
    await assertRejects(() => streamVideo(cmd, '/tmp/song.m4a'), EmsError, 'no picture');
    await assertRejects(() => streamVideo(cmd, '/tmp/clip.mov', { angle: 90 }), EmsUnavailableError, 'busy');
    assertEquals(filesState().names.size, before);
  } finally {
    await stub.close();
  }
});

Deno.test("a watch's clip is asked for, fetched and dropped, and one EMS lacks is refused", async () => {
  const stub = startStubEms();
  try {
    const { cmd } = makeCmd({ CFG_EMS_URL: stub.url });
    await putWatch(cmd, 'ein-porch-sub', { source: { path: '/dev/porch/sub.ts' }, clips: { on: ['face'], source: { path: '/dev/porch/main.ts' } } });
    const asked = await requestClip(cmd, 'ein-porch-sub', 5);
    stub.clips.set(`ein-porch-sub/${asked}`, new Uint8Array([1, 2, 3]));
    assertEquals(new Uint8Array(await new Response(await clipBody(cmd, 'ein-porch-sub', asked)).arrayBuffer()), new Uint8Array([1, 2, 3]));
    await dropClip(cmd, 'ein-porch-sub', asked);
    assertEquals(stub.clips.size, 0);
    await assertRejects(() => clipBody(cmd, 'ein-porch-sub', asked), EmsError, 'no clip');
  } finally {
    await stub.close();
  }
});

Deno.test('a watch is put, listed and followed until it is deleted, and one EMS lacks is refused', async () => {
  const stub = startStubEms();
  try {
    const { cmd } = makeCmd({ CFG_EMS_URL: stub.url });
    const spec = { source: { path: '/dev/front-door/sub.ts' }, faces: { fps: 3 } };
    assertEquals((await putWatch(cmd, 'ein-front-door-sub', spec)).made, true);
    // Its stream goes by a name granted for as long as it runs, the same each time it is stated.
    const name = (stub.watches.get('ein-front-door-sub')!.source as { path: string }).path;
    assert(name.endsWith('/0-sub.ts') && filesState().names.has(name), name);
    assertEquals((await putWatch(cmd, 'ein-front-door-sub', spec)).made, false);
    assertEquals((stub.watches.get('ein-front-door-sub')!.source as { path: string }).path, name);
    // Another spec is granted names of its own, and the old end.
    assertEquals((await putWatch(cmd, 'ein-front-door-sub', { ...spec, motion: false })).made, true);
    const renamed = (stub.watches.get('ein-front-door-sub')!.source as { path: string }).path;
    assert(renamed !== name && filesState().names.has(renamed) && !filesState().names.has(name));
    assertEquals((await listWatches(cmd)).map((watch) => watch.id), ['ein-front-door-sub']);

    const heard: WatchEvent[] = [];
    const following = (async () => {
      for await (const event of watchEvents(cmd, 'ein-front-door-sub', new AbortController().signal)) heard.push(event);
    })();
    while (stub.tell('ein-front-door-sub', { type: 'motion' }) === 0) await new Promise((resolve) => setTimeout(resolve, 10));
    stub.tell('ein-front-door-sub', { type: 'face', track: 1, box: { x: 0.1, y: 0.1, width: 0.2, height: 0.2 }, confidence: 0.9, embedding: [1, 0] });
    await deleteWatch(cmd, 'ein-front-door-sub');
    await following;
    assertEquals(heard.map((event) => event.type), ['motion', 'face']);
    assertEquals(stub.watches.size, 0);
    assert(!filesState().names.has(renamed));
    await assertRejects(() => clipBody(cmd, 'ein-front-door-sub', 'gone'), EmsError, 'no watch');
    await assertRejects(
      () =>
        (async () => {
          for await (const _ of watchEvents(cmd, 'gone', new AbortController().signal)) { /* nothing */ }
        })(),
      EmsError,
      'no watch',
    );
  } finally {
    await stub.close();
  }
});
