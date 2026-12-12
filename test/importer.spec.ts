import { AmeyoClient } from '../src/ameyo.js';
import { formatCursor, parseCursor, type CallRecord, type DialerDb } from '../src/dialer.js';
import { Importer } from '../src/importer.js';
import { LikhoApi } from '../src/likho.js';
import { silent } from '../src/log.js';
import { Schedule } from '../src/schedule.js';
import { State } from '../src/state.js';
import { FakeAmeyo, FakeLikho, MP3 } from './fakes.js';
import { requireStack, testDb, type TestDb } from './harness.js';

const stackUp = await requireStack();
const WORKSPACE = 'wsp_01TEST0000000000000000000A';

const call = (id: string, extra: Partial<CallRecord> = {}): CallRecord => ({
  crtObjectId: id,
  callId: '1',
  callTime: '2026-10-03 09:00:00',
  campaign: 'Inbound',
  agent: 'agent-1',
  disposition: 'sale',
  talkSeconds: 60,
  phone: '9876543210',
  extra: {},
  ...extra,
});

/** A dialer database with a few calls in it. */
function dialerWith(calls: CallRecord[]): DialerDb {
  return {
    async callsSince(cursor, limit) {
      // As calls.sql: after (call_time, call_id), in that order.
      const key = (c: { callTime: string; callId: string } | { time: string; id: string }) =>
        'time' in c ? [c.time, c.id] : [c.callTime, c.callId];
      const compare = (a: string[], b: string[]) =>
        a[0]! !== b[0]! ? (a[0]! < b[0]! ? -1 : 1) : a[1]! === b[1]! ? 0 : a[1]! < b[1]! ? -1 : 1;
      return calls
        .filter((c) => compare(key(c), key(cursor)) > 0)
        .sort((a, b) => compare(key(a), key(b)))
        .slice(0, limit);
    },
    async call(id) {
      return calls.find((c) => c.crtObjectId === id) ?? null;
    },
    async crtOfCall(callId) {
      return calls.find((c) => c.callId === callId)?.crtObjectId ?? null;
    },
    async close() {},
  };
}

describe.skipIf(!stackUp)('fetching a call into Likho', () => {
  let db: TestDb;
  let state: State;
  let dialer: FakeAmeyo;
  let likho: FakeLikho;
  let importer: Importer;

  beforeAll(async () => {
    db = await testDb();
    state = new State(db.url);
    await state.migrate();
    dialer = await new FakeAmeyo().start();
    likho = await new FakeLikho().start();
    importer = new Importer(
      new AmeyoClient({ baseUrl: dialer.url, timeoutMs: 5_000 }),
      new LikhoApi(likho.url, 'lk_test'),
      state,
      dialerWith([
        call('d000-0a1b2c3d-vce-0001', { extra: { lead_source: 'tv' } }),
        call('d000-0a1b2c3d-vce-0011', { callId: 'd000-0a1b2c3d-vcall-0011', campaign: 'Sales' }),
      ]),
      { source: 'ameyo', phoneDigits: 4 },
      silent,
    );
  });
  afterAll(async () => {
    await state.close();
    await dialer.close();
    await likho.close();
    await db.drop();
  });

  it('fetches the audio, makes the recording with the details, and remembers it', async () => {
    dialer.answers.set('d000-0a1b2c3d-vce-0001', { body: MP3 });
    const outcome = await importer.run({
      externalId: 'd000-0a1b2c3d-vce-0001',
      workspaceId: WORKSPACE,
      requestedBy: 'cli',
    });
    expect(outcome).toMatchObject({ ok: true, existing: false });
    const recording = likho.recordings[0]!;
    expect(recording).toMatchObject({
      originalName: 'd000-0a1b2c3d-vce-0001.mp3',
      externalId: 'd000-0a1b2c3d-vce-0001',
      source: 'ameyo',
      status: 'ready',
      attributes: {
        campaign: 'Inbound',
        agent: 'agent-1',
        disposition: 'sale',
        talkSeconds: '60',
        phone: '…3210',
        lead_source: 'tv',
      },
    });
    expect(likho.uploads).toEqual([{ id: recording.id, bytes: MP3.length, contentType: 'audio/mpeg' }]);
    expect(await state.call('d000-0a1b2c3d-vce-0001')).toMatchObject({
      status: 'imported',
      recordingId: recording.id,
      campaign: 'Inbound',
    });

    // Asked again: nothing is fetched twice; a recording that is ready and idle gets its job.
    dialer.asked.length = 0;
    const again = await importer.run({
      externalId: 'd000-0a1b2c3d-vce-0001',
      workspaceId: WORKSPACE,
      requestedBy: 'imp_1',
    });
    expect(again).toMatchObject({ ok: true, existing: true, recordingId: recording.id });
    expect(dialer.asked).toHaveLength(0);
    expect(likho.jobs).toEqual([recording.id]);
  });

  it('takes a leg’s call id as well, and fetches the interaction it belongs to', async () => {
    dialer.answers.set('d000-0a1b2c3d-vce-0011', { body: Uint8Array.from([...MP3, 7, 7]) }); // audio of its own
    dialer.asked.length = 0;
    const outcome = await importer.run({
      externalId: 'd000-0a1b2c3d-vcall-0011',
      workspaceId: WORKSPACE,
      requestedBy: 'imp_11',
    });
    expect(outcome).toMatchObject({ ok: true, existing: false });
    expect(dialer.asked.map((a) => a.id)).toEqual(['d000-0a1b2c3d-vce-0011']); // never by the call id
    const recording = likho.recordings.find((r) => r.externalId === 'd000-0a1b2c3d-vce-0011')!;
    expect(recording).toMatchObject({
      originalName: 'd000-0a1b2c3d-vce-0011.mp3',
      attributes: { campaign: 'Sales' },
    });
    expect(await state.call('d000-0a1b2c3d-vce-0011')).toMatchObject({
      status: 'imported',
      recordingId: recording.id,
    });
  });

  it('asks the archiver by the leg’s id when the live server has no recording any more', async () => {
    const withArchive = new Importer(
      new AmeyoClient({ baseUrl: dialer.url, archiveUrl: dialer.archiveUrl, timeoutMs: 5_000 }),
      new LikhoApi(likho.url, 'lk_test'),
      state,
      dialerWith([call('d000-0a1b2c3d-vce-0009', { callId: 'd000-0a1b2c3d-vcall-0009', campaign: 'Old' })]),
      { source: 'ameyo', phoneDigits: 4 },
      silent,
    );
    // The live server answers 404; the archiver has the leg.
    dialer.archived.set('d000-0a1b2c3d-vcall-0009', { body: Uint8Array.from([...MP3, 9, 9]) });
    const outcome = await withArchive.run({
      externalId: 'd000-0a1b2c3d-vce-0009',
      workspaceId: WORKSPACE,
      requestedBy: 'cli',
    });
    expect(outcome).toMatchObject({ ok: true, existing: false });
    expect(dialer.askedArchive).toContain('d000-0a1b2c3d-vcall-0009');
    const recording = likho.recordings.find((r) => r.externalId === 'd000-0a1b2c3d-vce-0009')!;
    expect(recording.attributes).toMatchObject({ campaign: 'Old', audioFrom: 'archive' });

    // Neither has it: the failure names the live server's answer.
    expect(
      await withArchive.run({
        externalId: 'd000-0a1b2c3d-vce-0010',
        workspaceId: WORKSPACE,
        requestedBy: 'cli',
      }),
    ).toMatchObject({ ok: false, code: 'not_found' });
  });

  it('reports why a call could not be fetched, and whether to try later', async () => {
    dialer.answers.set('d000-0a1b2c3d-vce-0002', { body: '', type: 'audio/mpeg' });
    expect(
      await importer.run({
        externalId: 'd000-0a1b2c3d-vce-0002',
        workspaceId: WORKSPACE,
        requestedBy: 'cli',
      }),
    ).toMatchObject({
      ok: false,
      code: 'no_recording',
      retry: false,
    });
    expect(await state.call('d000-0a1b2c3d-vce-0002')).toMatchObject({
      status: 'failed',
      code: 'no_recording',
    });

    dialer.down = true;
    expect(
      await importer.run({
        externalId: 'd000-0a1b2c3d-vce-0003',
        workspaceId: WORKSPACE,
        requestedBy: 'cli',
      }),
    ).toMatchObject({
      ok: false,
      code: 'unavailable',
      retry: true,
    });
    dialer.down = false;

    // The same audio under another id: likho-media knows it; the earlier recording is reused.
    dialer.answers.set('d000-0a1b2c3d-vce-0004', { body: MP3 });
    const duplicate = await importer.run({
      externalId: 'd000-0a1b2c3d-vce-0004',
      workspaceId: WORKSPACE,
      requestedBy: 'cli',
    });
    expect(duplicate).toMatchObject({ ok: true, existing: true, recordingId: likho.recordings[0]!.id });
  });

  it('forgets a recording deleted in Likho, so the call can be fetched again', async () => {
    const id = likho.recordings[0]!.id;
    await state.forgetRecording(id);
    expect(await state.call('d000-0a1b2c3d-vce-0001')).toMatchObject({ status: 'deleted' });
    likho.recordings.length = 0;
    const outcome = await importer.run({
      externalId: 'd000-0a1b2c3d-vce-0001',
      workspaceId: WORKSPACE,
      requestedBy: 'cli',
    });
    expect(outcome).toMatchObject({ ok: true, existing: false });
    expect((await state.call('d000-0a1b2c3d-vce-0001'))!.attempts).toBeGreaterThan(1);
  });

  it('the schedule takes the calls the policy allows, within the budget, and keeps its cursor', async () => {
    const calls = [
      call('d000-0a1b2c3d-vce-0101', { callTime: '2026-10-04 09:00:00' }),
      call('d000-0a1b2c3d-vce-0102', { callTime: '2026-10-04 09:01:00', talkSeconds: 5 }),
      call('d000-0a1b2c3d-vce-0103', { callTime: '2026-10-04 09:02:00', campaign: 'Other' }),
      call('d000-0a1b2c3d-vce-0104', { callTime: '2026-10-04 09:03:00' }),
      call('d000-0a1b2c3d-vce-0105', { callTime: '2026-10-04 09:04:00' }),
    ];
    for (const c of calls)
      dialer.answers.set(c.crtObjectId, {
        body: Uint8Array.from([...MP3, c.crtObjectId.charCodeAt(c.crtObjectId.length - 1)]),
      });
    const schedule = new Schedule(
      dialerWith(calls),
      importer,
      state,
      {
        workspaceId: WORKSPACE,
        batchLimit: 10,
        dailyLimit: (await state.importedToday()) + 2,
        start: '2026-10-04 00:00:00',
        policy: { campaigns: ['Inbound'], minTalkSeconds: 20 },
      },
      silent,
    );
    const first = await schedule.runOnce();
    expect(first).toMatchObject({ seen: 5, taken: 2, skipped: 2, failed: 0, budgetLeft: 0 });
    expect(parseCursor((await state.cursor('schedule'))!)).toEqual({ time: '2026-10-04 09:03:00', id: '1' });
    expect(await state.call('d000-0a1b2c3d-vce-0105')).toBeNull(); // over the budget: left for tomorrow
    const second = await schedule.runOnce();
    expect(second).toMatchObject({ seen: 0, taken: 0 }); // the budget is used up
  });

  it('the schedule does not lose calls of the same second when a batch ends among them', async () => {
    const calls = ['a', 'b', 'c'].map((leg, i) =>
      call(`d000-0a1b2c3d-vce-02${i}`, { callTime: '2026-10-05 09:00:00.000000', callId: leg }),
    );
    for (const c of calls)
      dialer.answers.set(c.crtObjectId, { body: Uint8Array.from([...MP3, 2, c.callId.charCodeAt(0)]) });
    // A cursor of an earlier version: the bare call_time, before these calls.
    await state.setCursor('schedule', '2026-10-05 08:59:59');
    const schedule = new Schedule(
      dialerWith(calls),
      importer,
      state,
      {
        workspaceId: WORKSPACE,
        batchLimit: 2,
        dailyLimit: (await state.importedToday()) + 10,
        start: '',
        policy: { campaigns: [], minTalkSeconds: 0 },
      },
      silent,
    );
    expect(await schedule.runOnce()).toMatchObject({ seen: 2, taken: 2 });
    expect(await schedule.runOnce()).toMatchObject({ seen: 1, taken: 1 }); // the third of the second
    expect(await schedule.runOnce()).toMatchObject({ seen: 0 });
    for (const c of calls) expect(await state.call(c.crtObjectId)).toMatchObject({ status: 'imported' });
  });
});

describe('the schedule’s cursor', () => {
  it('reads a cursor of an earlier version (a bare call_time) as one with no call id', () => {
    expect(parseCursor('2026-10-04 09:03:00')).toEqual({ time: '2026-10-04 09:03:00', id: '' });
    expect(parseCursor('')).toEqual({ time: '', id: '' });
  });
  it('stores the call id beside the time, and a bare time when there is none', () => {
    const c = { time: '2026-10-04 09:03:00.123456', id: 'leg-7' };
    expect(parseCursor(formatCursor(c))).toEqual(c);
    expect(formatCursor({ time: '2026-10-04 09:03:00', id: '' })).toBe('2026-10-04 09:03:00');
  });
});

describe('a new schedule and the pass of the one it replaces', () => {
  it('starts its first pass only after the old pass has ended', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const order: string[] = [];
    const fakeState = {
      cursor: async () => null,
      importedToday: async () => 0,
      setCursor: async () => {},
    } as unknown as State;
    const dialerFor = (name: string, wait?: Promise<void>): DialerDb => ({
      async callsSince() {
        order.push(`${name} starts`);
        if (wait) await wait;
        order.push(`${name} ends`);
        return [];
      },
      call: async () => null,
      crtOfCall: async () => null,
      close: async () => {},
    });
    const options = {
      workspaceId: WORKSPACE,
      batchLimit: 1,
      dailyLimit: 1,
      start: '',
      policy: { campaigns: [], minTalkSeconds: 0 },
    };
    const noImporter = {} as Importer;
    const old = new Schedule(dialerFor('old', gate), noImporter, fakeState, options, silent);
    const stopOld = old.start(60_000);
    await new Promise((r) => setTimeout(r, 10));
    stopOld();
    const next = new Schedule(dialerFor('new'), noImporter, fakeState, options, silent);
    const stopNext = next.start(60_000, old.idle());
    await new Promise((r) => setTimeout(r, 10));
    expect(order).toEqual(['old starts']);
    release();
    await old.idle();
    await new Promise((r) => setTimeout(r, 10));
    stopNext();
    await next.idle();
    expect(order).toEqual(['old starts', 'old ends', 'new starts', 'new ends']);
  });
});
