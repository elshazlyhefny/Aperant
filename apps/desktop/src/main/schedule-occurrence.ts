// zeenha fork: create at most one runnable spec per automatic occurrence, even
// after a crash, by looking up and committing the spec under the numbering lock.
import { existsSync, readFileSync, readdirSync, unlinkSync } from 'fs';
import path from 'path';
import { AUTO_BUILD_PATHS, getSpecsDir } from '../shared/constants';
import { mapStatusToPlanStatus } from '../shared/utils/plan-status';
import { writeFileAtomicSync } from './utils/atomic-file';
import { allocateSpecDir, type AllocatedSpecDir } from './utils/spec-number-lock';
import { findTaskWorktree } from './worktree-paths';

export type ScheduleTrigger = 'auto' | 'manual';
export type OccurrenceFaultPoint = 'after-allocate' | 'after-metadata' | 'after-requirements' | 'after-commit';
export type OccurrenceState = 'usable' | 'partial';

export interface OccurrenceKey {
  scheduleId: string;
  scheduledFor: number;
}

export interface ScheduledOccurrenceFiles {
  metadata: Record<string, unknown>;
  requirements: Record<string, unknown>;
  plan: Record<string, unknown>;
}

type OccurrenceProject = { path: string; autoBuildPath?: string };
type OccurrenceSpec = AllocatedSpecDir & { state: OccurrenceState };
type OccurrenceResult = AllocatedSpecDir & { outcome: 'created' | 'reused' | 'repaired' };

const METADATA_FILE = 'task_metadata.json';

function readJson(file: string): unknown {
  try {
    // A truncated file is not proof of a committed occurrence; do not repair it on read.
    return JSON.parse(readFileSync(file, 'utf-8'));
  } catch {
    return undefined;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function specNumber(specId: string): number {
  const prefix = /^\d+(?=-)/.exec(specId);
  return prefix ? Number(prefix[0]) : Number.POSITIVE_INFINITY;
}

export function findOccurrenceSpec(project: OccurrenceProject, key: OccurrenceKey): OccurrenceSpec | undefined {
  const specsDir = path.join(project.path, getSpecsDir(project.autoBuildPath));
  let specIds: string[];
  try {
    specIds = readdirSync(specsDir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name);
  } catch {
    return undefined;
  }
  specIds.sort((a, b) => specNumber(a) - specNumber(b) || a.localeCompare(b));

  let firstPartial: OccurrenceSpec | undefined;
  for (const specId of specIds) {
    const specDir = path.join(specsDir, specId);
    const metadata = readJson(path.join(specDir, METADATA_FILE));
    if (!isRecord(metadata) || metadata.scheduleId !== key.scheduleId ||
        metadata.scheduledFor !== key.scheduledFor || metadata.scheduleTrigger === 'manual') {
      continue;
    }

    const plan = readJson(path.join(specDir, AUTO_BUILD_PATHS.IMPLEMENTATION_PLAN));
    const progressed = existsSync(path.join(specDir, AUTO_BUILD_PATHS.SPEC_FILE)) ||
      (isRecord(plan) && Array.isArray(plan.phases) && plan.phases.length > 0) ||
      findTaskWorktree(project.path, specId) !== null;
    if (progressed) return { specId, specDir, state: 'usable' };

    const status = isRecord(plan) ? plan.status : undefined;
    // Only a legacy creation could leave a pending plan before the commit.
    // A complete auto-marked task in backlog was parked by the user.
    const parked = status === 'pending' || status === 'backlog';
    if (typeof status === 'string' && status && (!parked || metadata.scheduleTrigger === 'auto') &&
        readJson(path.join(specDir, AUTO_BUILD_PATHS.REQUIREMENTS)) !== undefined) {
      return { specId, specDir, state: 'usable' };
    }
    firstPartial ??= { specId, specDir, state: 'partial' };
  }
  return firstPartial;
}

/** Build the queued plan shared by the desktop and daemon scheduled creation paths. */
export function buildQueuedPlan(title: string, description: string, nowIso: string): Record<string, unknown> {
  return {
    feature: title,
    description,
    created_at: nowIso,
    updated_at: nowIso,
    status: 'queue',
    planStatus: mapStatusToPlanStatus('queue'),
    phases: []
  };
}

export async function createScheduledOccurrenceSpec(
  project: OccurrenceProject,
  title: string,
  buildFiles: () => ScheduledOccurrenceFiles,
  options: {
    occurrence?: OccurrenceKey;
    onFaultPoint?: (point: OccurrenceFaultPoint) => void;
    onFileWritten?: (file: string) => void;
  }
): Promise<OccurrenceResult> {
  const { occurrence, onFaultPoint, onFileWritten } = options;

  function writeFiles(specDir: string): void {
    const { metadata, requirements, plan } = buildFiles();
    function write(name: string, data: Record<string, unknown>, point: OccurrenceFaultPoint): void {
      const file = path.join(specDir, name);
      writeFileAtomicSync(file, JSON.stringify(data, null, 2));
      onFileWritten?.(file);
      onFaultPoint?.(point);
    }

    write(METADATA_FILE, metadata, 'after-metadata');
    write(AUTO_BUILD_PATHS.REQUIREMENTS, requirements, 'after-requirements');
    // The queued plan is the commit point: it must not appear before the occurrence key.
    write(AUTO_BUILD_PATHS.IMPLEMENTATION_PLAN, plan, 'after-commit');
  }

  const result = await allocateSpecDir<OccurrenceResult, void>(project, title, {
    beforeAllocate: occurrence ? () => {
      const existing = findOccurrenceSpec(project, occurrence);
      if (!existing) return undefined;
      const { specId, specDir, state } = existing;
      if (state === 'usable') return { skip: { specId, specDir, outcome: 'reused' } };

      // Remove the old plan before writing auto metadata. Otherwise an interrupted
      // repair of a legacy pending plan could look like a user-parked occurrence.
      try {
        unlinkSync(path.join(specDir, AUTO_BUILD_PATHS.IMPLEMENTATION_PLAN));
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
      }
      writeFiles(specDir);
      return { skip: { specId, specDir, outcome: 'repaired' } };
    } : undefined,
    afterCreate: ({ specDir }) => {
      onFaultPoint?.('after-allocate');
      writeFiles(specDir);
    }
  });

  if ('skipped' in result) return result.skipped;
  return { specId: result.specId, specDir: result.specDir, outcome: 'created' };
}
