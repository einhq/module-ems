/**
 * `GET /v0/health` as `ems-status` answers it: camelCase, `families` as a list, and the two
 * views of the card under one `gpu`.
 */
import type { HealthCheck } from '@ein/client';
import type { EmsFamily, EmsModelSize, EmsStatus, EmsWorkerMemory } from '@ems/api';
import type { HealthResult } from '@ems/client';
import { parse, parseRange, satisfies } from '@std/semver';

/**
 * The versions of EMS's API this module speaks, as `services.ems` in mod.json names them, which is
 * the image line an installation pulls.
 */
export const EMS_API_RANGE = '^0.6.10';

/** Seconds as a compact age. */
export const age = (seconds: number): string => {
  if (seconds < 60) return `${Math.round(seconds)}s`;
  if (seconds < 3600) return `${Math.round(seconds / 60)}m`;
  return `${(seconds / 3600).toFixed(1)}h`;
};

const sizeOf = (size: { vram_mb?: number; ram_mb?: number; load_seconds?: number }): EmsModelSize => ({
  ...(size.vram_mb !== undefined ? { vramMb: size.vram_mb } : {}),
  ...(size.ram_mb !== undefined ? { ramMb: size.ram_mb } : {}),
  ...(size.load_seconds !== undefined ? { loadSeconds: size.load_seconds } : {}),
});

const memoryOf = (process: { rss_mb?: number; max_rss_mb?: number; recycles?: number }): EmsWorkerMemory => ({
  ...(process.rss_mb !== undefined ? { rssMb: process.rss_mb } : {}),
  ...(process.max_rss_mb !== undefined ? { maxRssMb: process.max_rss_mb } : {}),
  ...(process.recycles ? { recycles: process.recycles } : {}),
});

/** EMS's `families` map as a list, in camelCase, the way every other command answers. */
const familiesOf = (result: HealthResult): EmsFamily[] =>
  Object.entries(result.families).map(([name, family]) => {
    const plan = result.card?.plan?.[name];
    return {
      name,
      ...(family.model ? { model: family.model } : {}),
      ...(family.device ? { device: family.device } : {}),
      ...(family.card_need_mb !== undefined ? { cardNeedMb: family.card_need_mb } : {}),
      ...(family.purpose ? { purpose: family.purpose } : {}),
      ...(family.ops ? { ops: family.ops } : {}),
      pinned: family.pinned ?? false,
      running: family.running ?? false,
      waiting: family.waiting ?? 0,
      copies: (family.copies ?? []).map((copy) => ({
        key: copy.key,
        state: copy.state,
        ...(copy.device ? { device: copy.device } : {}),
        ...(copy.since ? { since: copy.since } : {}),
        ...(copy.last_used ? { lastUsed: copy.last_used } : {}),
        ...(copy.worker ? { worker: copy.worker } : {}),
        ...sizeOf(copy),
      })),
      ...(family.measured ? { measured: Object.fromEntries(Object.entries(family.measured).map(([key, size]) => [key, sizeOf(size)])) } : {}),
      ...(plan ? { plan: { busy: plan.busy, quiet: plan.quiet, ...(plan.why ? { why: plan.why } : {}) } } : {}),
    };
  });

export const statusFromHealth = (result: HealthResult, url: string, instance?: string): Extract<EmsStatus, { running: true }> => {
  const loaded = Object.entries(result.models).map(([family, m]) => (m.device ? `${family}:${m.device}` : family));
  const gpu = result.gpu;
  return {
    running: true as const,
    url,
    ...(instance ? { instance } : {}),
    api: result.api,
    ...(result.build ? { build: result.build } : {}),
    uptime: result.uptime,
    worker: result.worker,
    loaded,
    degraded: result.degraded ?? [],
    families: familiesOf(result),
    requests: result.requests,
    ...(result.card
      ? {
        card: {
          mode: result.card.mode,
          ...(result.card.since !== undefined ? { since: result.card.since } : {}),
          ...(result.card.quiet_after !== undefined ? { quietAfter: result.card.quiet_after } : {}),
          ...(result.card.last_batch !== undefined ? { lastBatch: result.card.last_batch } : {}),
          ...(result.card.batch_in_flight !== undefined ? { batchInFlight: result.card.batch_in_flight } : {}),
          searchOnCard: result.card.search_on_card ?? [],
          ...(result.card.share_mb !== undefined ? { shareMb: result.card.share_mb } : {}),
        },
      }
      : {}),
    gpu: {
      present: gpu.present,
      ...(gpu.name ? { name: gpu.name } : {}),
      ...(gpu.driver ? { driver: gpu.driver } : {}),
      ...(gpu.util_pct !== undefined ? { utilPct: gpu.util_pct } : {}),
      ...(gpu.dec_pct !== undefined ? { decPct: gpu.dec_pct } : {}),
      ...(gpu.enc_pct !== undefined ? { encPct: gpu.enc_pct } : {}),
      ...(gpu.mem_used_mb !== undefined ? { memUsedMb: gpu.mem_used_mb } : {}),
      ...(gpu.mem_total_mb !== undefined ? { memTotalMb: gpu.mem_total_mb } : {}),
      ...(gpu.temp_c !== undefined ? { tempC: gpu.temp_c } : {}),
      ...(gpu.power_w !== undefined ? { powerW: gpu.power_w } : {}),
      ...(gpu.power_limit_w !== undefined ? { powerLimitW: gpu.power_limit_w } : {}),
      ...(gpu.processes ? { processes: gpu.processes.map((p) => ({ pid: p.pid, usedMb: p.used_mb, ...(p.worker ? { worker: p.worker } : {}) })) } : {}),
    },
    ...(result.gpu.vram_allocated_mb !== undefined ? { vramAllocatedMb: result.gpu.vram_allocated_mb } : {}),
    ...(result.gpu.vram_reserved_mb !== undefined ? { vramReservedMb: result.gpu.vram_reserved_mb } : {}),
    ...(result.process?.rss_mb !== undefined ? { rssMb: result.process.rss_mb } : {}),
    ...(result.process?.max_rss_mb !== undefined ? { maxRssMb: result.process.max_rss_mb } : {}),
    ...(result.process?.recycles ? { recycles: result.process.recycles } : {}),
    ...(result.process?.query ? { queryWorker: memoryOf(result.process.query) } : {}),
    ...(result.queues ? { queues: result.queues } : {}),
    ...(result.memory
      ? {
        memory: {
          totalMb: result.memory.total_mb,
          ...(result.memory.available_mb !== undefined ? { availableMb: result.memory.available_mb } : {}),
          ...(result.memory.used_mb !== undefined ? { usedMb: result.memory.used_mb } : {}),
          ...(result.memory.limit_mb !== undefined ? { limitMb: result.memory.limit_mb } : {}),
        },
      }
      : {}),
    ...(result.callers
      ? {
        callers: Object.fromEntries(
          Object.entries(result.callers).map(([name, c]) => [name, { weight: c.weight, usedSeconds: c.used_seconds, running: c.running, waiting: c.waiting }]),
        ),
      }
      : {}),
    ...(result.warnings?.length ? { warnings: result.warnings } : {}),
  };
};

/**
 * Why EMS's API `api` is not one this module speaks, or undefined when it is: a service older than
 * the range is updated with the installation's services, a newer one waits for this module's update.
 */
export const apiCheck = (api: string): string | undefined => {
  let version;
  try {
    version = parse(api);
  } catch {
    return `EMS reports API ${JSON.stringify(api)}, not a version; this module speaks ${EMS_API_RANGE}`;
  }
  const range = parseRange(EMS_API_RANGE);
  if (satisfies(version, range)) return undefined;
  const older = satisfies(version, parseRange(`<${EMS_API_RANGE.slice(1)}`));
  return older
    ? `EMS speaks API ${api}, older than the ${EMS_API_RANGE} this module needs: update the media service`
    : `EMS speaks API ${api}, newer than the ${EMS_API_RANGE} this module knows: update the ems module`;
};

/**
 * What `health` asks about one instance of EMS (`ems-status --checks`, the `ems-link` service's
 * `checkCommand`): whether it answers, speaks an API this module knows, and its model worker runs,
 * each degradation, and the card.
 * Nothing fails while EMS merely restarts or is busy — the steps that need it wait — except a card
 * the host is meant to have and does not see, or an API this module does not speak, which a person
 * has to put right. Another instance's
 * checks carry its name (`ems laptop`, `ems laptop worker`); the primary's carry none.
 */
export const checksOf = (status: EmsStatus, other?: string): HealthCheck[] => {
  const ems = other ? `ems ${other}` : 'ems';
  if (!status.running) {
    const waits = other ? 'its work goes to the other instances' : 'work that needs it waits';
    return [{ name: ems, state: 'warn', reason: `${status.url} is not answering; ${waits}` }];
  }
  const build = status.build?.commit ? ` ${status.build.commit.slice(0, 7)}` : '';
  const checks: HealthCheck[] = [{ name: ems, state: 'ok', reason: `EMS${build} answering, up ${age(status.uptime)}` }];
  const api = apiCheck(status.api);
  if (api) checks.push({ name: `${ems} api`, state: 'fail', reason: api });
  if (!status.worker.running) checks.push({ name: `${ems} worker`, state: 'warn', reason: 'the model worker is down; EMS starts it again' });
  for (const d of status.degraded) {
    const since = d.since ? ` for ${age(Date.now() / 1000 - d.since)}` : '';
    const state = d.what === 'gpu' ? 'fail' : 'warn';
    checks.push({ name: `${ems} ${d.what}`, state, reason: `${d.reason}${since}` });
  }
  if (status.card && status.card.mode !== 'off') {
    const search = status.card.searchOnCard.length > 0 ? `, search on it: ${status.card.searchOnCard.join(', ')}` : '';
    checks.push({ name: `${ems} card`, state: 'ok', reason: `${status.card.mode}${search}` });
  }
  return checks;
};
