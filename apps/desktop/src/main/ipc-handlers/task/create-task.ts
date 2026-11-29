import { AUTO_BUILD_PATHS, VALID_THINKING_LEVELS, sanitizeThinkingLevel } from '../../../shared/constants';
import type { ImplementationPlan, IPCResult, Task, TaskMetadata } from '../../../shared/types';
import path from 'path';
import { writeFileSync, mkdirSync, readFileSync } from 'fs';
import { applyDefaultTaskAgent } from '../../utils/default-task-agent';
import { readSettingsFile } from '../../settings-utils';
import { projectStore } from '../../project-store';
import { buildQueuedPlan, createScheduledOccurrenceSpec, type OccurrenceKey, type ScheduleTrigger } from '../../schedule-occurrence';
import { mapPersistedTaskFields, parseSpecMarkdown } from '../../task-record-fields';
import { titleGenerator } from '../../title-generator';
import { safeBreadcrumb } from '../../sentry';
import { allocateSpecDir } from '../../utils/spec-number-lock';
import { normalizeTaskTokenBudget } from '../../../shared/utils/token-budget';
import { NEW_TASK_PLACEHOLDER_ID, validateDependenciesForSave } from './dependency-validation';

/**
 * zeenha fork: normalise the per-task token budget in place. 0 means "no limit
 * for this task"; invalid or missing values are removed so the task inherits
 * the project default.
 */
export function applyTokenBudget(metadata: TaskMetadata): void {
  const normalized = normalizeTaskTokenBudget(metadata.tokenBudget);
  if (normalized === undefined) {
    delete metadata.tokenBudget;
  } else {
    metadata.tokenBudget = normalized;
  }
}

/**
 * Sanitize thinking levels in task metadata in-place.
 * Maps legacy values (e.g. 'ultrathink' → 'high') and defaults unknown values to 'medium'.
 */
export function sanitizeThinkingLevels(metadata: TaskMetadata): void {
  const isValid = (val: string): boolean => VALID_THINKING_LEVELS.includes(val as typeof VALID_THINKING_LEVELS[number]);

  if (metadata.thinkingLevel && !isValid(metadata.thinkingLevel)) {
    const mapped = sanitizeThinkingLevel(metadata.thinkingLevel);
    console.warn(`[TASK_CRUD] Sanitized invalid thinkingLevel "${metadata.thinkingLevel}" to "${mapped}"`);
    metadata.thinkingLevel = mapped as TaskMetadata['thinkingLevel'];
  }

  if (metadata.phaseThinking) {
    for (const phase of Object.keys(metadata.phaseThinking) as Array<keyof typeof metadata.phaseThinking>) {
      if (!isValid(metadata.phaseThinking[phase])) {
        const mapped = sanitizeThinkingLevel(metadata.phaseThinking[phase]);
        console.warn(`[TASK_CRUD] Sanitized invalid phaseThinking.${phase} "${metadata.phaseThinking[phase]}" to "${mapped}"`);
        metadata.phaseThinking[phase] = mapped as typeof metadata.phaseThinking[typeof phase];
      }
    }
  }
}

/**
 * Generate a title from a description using AI, with Sentry breadcrumbs and fallback.
 * Shared between TASK_CREATE and TASK_UPDATE handlers.
 */
export async function generateTitleWithFallback(
  description: string,
  handler: string,
  taskId?: string,
): Promise<string> {
  const breadcrumbData = taskId ? { handler, taskId } : { handler };

  safeBreadcrumb({
    category: 'task-crud',
    message: 'Title generation invoked (empty title detected)',
    level: 'info',
    data: { ...breadcrumbData, descriptionLength: description.length },
  });

  try {
    const generatedTitle = await titleGenerator.generateTitle(description);
    if (generatedTitle) {
      console.warn(`[${handler}] Generated title:`, generatedTitle);
      safeBreadcrumb({
        category: 'task-crud',
        message: 'Title generation succeeded',
        level: 'info',
        data: { ...breadcrumbData, generatedTitleLength: generatedTitle.length },
      });
      return generatedTitle;
    }

    // Fallback: create title from first line of description
    const fallback = truncateToTitle(description);
    console.warn(`[${handler}] AI generation failed, using fallback:`, fallback);
    safeBreadcrumb({
      category: 'task-crud',
      message: 'Title generation returned null, using description truncation fallback',
      level: 'warning',
      data: { ...breadcrumbData, fallbackTitle: fallback },
    });
    return fallback;
  } catch (err) {
    console.error(`[${handler}] Title generation error:`, err);
    const fallback = truncateToTitle(description);
    safeBreadcrumb({
      category: 'task-crud',
      message: 'Title generation error, using description truncation fallback',
      level: 'error',
      data: { ...breadcrumbData, error: err instanceof Error ? err.message : String(err) },
    });
    return fallback;
  }
}

/**
 * Truncate a description to a short title (first line, max 60 chars).
 */
function truncateToTitle(description: string): string {
  let title = description.split('\n')[0].substring(0, 60);
  if (title.length === 60) title += '...';
  return title;
}

function buildTaskMetadata(metadata: TaskMetadata | undefined, validatedDeps: string[] | undefined): TaskMetadata {
  const taskMetadata = applyDefaultTaskAgent({ sourceType: 'manual', ...metadata }, readSettingsFile());
  if (validatedDeps !== undefined) taskMetadata.taskDependencies = validatedDeps;
  return taskMetadata;
}

function buildRequirements(description: string, metadata: TaskMetadata): Record<string, unknown> {
  const requirements: Record<string, unknown> = {
    task_description: description,
    workflow_type: metadata.category || 'feature'
  };

  // Add attached images to requirements if present
  if (metadata.attachedImages && metadata.attachedImages.length > 0) {
    requirements.attached_images = metadata.attachedImages.map(img => ({
      filename: img.filename,
      path: img.path,
      description: '' // User can add descriptions later
    }));
  }
  return requirements;
}

// zeenha fork: ProjectStore scans can persist stale-status corrections.
// Read only the matching spec so reusing an occurrence never writes files.
function readReusedTask(task: Task, specDir: string): Task {
  function readJson<T>(file: string): T | null | undefined {
    try {
      return JSON.parse(readFileSync(path.join(specDir, file), 'utf-8')) as T;
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === 'ENOENT' ? undefined : null;
    }
  }

  const metadata = readJson<TaskMetadata>('task_metadata.json') ?? undefined;
  const plan = readJson<ImplementationPlan>(AUTO_BUILD_PATHS.IMPLEMENTATION_PLAN);
  try {
    return {
      ...task,
      metadata,
      ...mapPersistedTaskFields({
        specId: task.specId,
        plan: plan ?? null,
        planUnreadable: plan === null,
        requirements: readJson(AUTO_BUILD_PATHS.REQUIREMENTS),
        getSpecMarkdown: () => {
          try {
            return parseSpecMarkdown(readFileSync(path.join(specDir, AUTO_BUILD_PATHS.SPEC_FILE), 'utf-8'));
          } catch {
            return undefined;
          }
        },
        now: task.createdAt
      })
    };
  } catch {
    // A progressed spec may be reused even with malformed plan fields.
    return { ...task, metadata, status: 'human_review', reviewReason: 'errors' };
  }
}

/**
 * Create a new task spec on disk. Shared by the TASK_CREATE IPC handler and the scheduler.
 */
export async function createTaskSpec(
  projectId: string,
  title: string,
  description: string,
  metadata?: TaskMetadata,
  options?: { scheduleOccurrence?: OccurrenceKey & { trigger: ScheduleTrigger } }
): Promise<IPCResult<Task> & { outcome?: 'created' | 'reused' | 'repaired' }> {
  const project = projectStore.getProject(projectId);
  if (!project) {
    return { success: false, error: 'Project not found' };
  }

  // zeenha fork: validate task dependencies before writing anything. The
  // new task has no id in the graph yet, so only unknown/duplicates apply.
  let validatedDeps: string[] | undefined;
  if (metadata?.taskDependencies !== undefined) {
    const validation = validateDependenciesForSave(
      NEW_TASK_PLACEHOLDER_ID,
      metadata.taskDependencies,
      projectStore.getTasks(projectId)
    );
    if (!validation.ok) {
      console.warn(`[TASK_CREATE] Rejected task dependencies: ${validation.error}`);
      return { success: false, error: validation.error };
    }
    validatedDeps = validation.deps;
  }

  // Auto-generate title if empty using Claude AI
  let finalTitle = title;
  if (!title || !title.trim()) {
    console.warn('[TASK_CREATE] Title is empty, generating with Claude AI...');
    finalTitle = await generateTitleWithFallback(description, 'TASK_CREATE');
  }

  // zeenha fork: commit scheduled tasks in queue under the shared occurrence lock.
  if (options?.scheduleOccurrence) {
    const { scheduleId, scheduledFor, trigger } = options.scheduleOccurrence;
    const taskMetadata = buildTaskMetadata({
      ...metadata,
      sourceType: 'schedule',
      scheduleId,
      scheduledFor,
      scheduleTrigger: trigger
    }, validatedDeps);
    sanitizeThinkingLevels(taskMetadata);
    applyTokenBudget(taskMetadata);

    const now = new Date();
    const { specId, specDir, outcome } = await createScheduledOccurrenceSpec(project, finalTitle, () => ({
      metadata: { ...taskMetadata },
      requirements: buildRequirements(description, taskMetadata),
      plan: buildQueuedPlan(finalTitle, description, now.toISOString())
    }), { occurrence: trigger === 'auto' ? { scheduleId, scheduledFor } : undefined });

    const task: Task = {
      id: specId,
      specId,
      projectId,
      title: finalTitle,
      description,
      status: 'queue',
      subtasks: [],
      logs: [],
      metadata: taskMetadata,
      specsPath: specDir,
      createdAt: now,
      updatedAt: now
    };
    return { success: true, data: outcome === 'reused' ? readReusedTask(task, specDir) : task, outcome };
  }

  // Allocate the spec number and directory under the cross-process lock
  const { specId, specDir } = await allocateSpecDir(project, finalTitle);

  // Build metadata with source type
  const taskMetadata = buildTaskMetadata(metadata, validatedDeps);

  // Process and save attached images
  if (taskMetadata.attachedImages && taskMetadata.attachedImages.length > 0) {
    const attachmentsDir = path.join(specDir, 'attachments');
    mkdirSync(attachmentsDir, { recursive: true });
    const resolvedAttachmentsDir = path.resolve(attachmentsDir);

    // MIME type allowlist (defense in depth - frontend also validates)
    const ALLOWED_MIME_TYPES = ['image/png', 'image/jpeg', 'image/jpg', 'image/gif', 'image/webp', 'image/svg+xml'];

    const savedImages: typeof taskMetadata.attachedImages = [];

    for (const image of taskMetadata.attachedImages) {
      if (image.data) {
        // Validate MIME type
        if (!image.mimeType || !ALLOWED_MIME_TYPES.includes(image.mimeType)) {
          console.warn(`[TASK_CREATE] Skipping image with missing or disallowed MIME type: ${image.mimeType}`);
          continue;
        }

        // Sanitize filename to prevent path traversal attacks
        const sanitizedFilename = path.basename(image.filename);
        if (!sanitizedFilename || sanitizedFilename === '.' || sanitizedFilename === '..') {
          console.warn(`[TASK_CREATE] Skipping image with invalid filename: ${image.filename}`);
          continue;
        }

        // Validate resolved path stays within attachments directory
        const imagePath = path.join(attachmentsDir, sanitizedFilename);
        const resolvedPath = path.resolve(imagePath);
        if (!resolvedPath.startsWith(resolvedAttachmentsDir + path.sep)) {
          console.warn(`[TASK_CREATE] Skipping image with path traversal attempt: ${image.filename}`);
          continue;
        }

        try {
          // Decode base64 and save to file
          const buffer = Buffer.from(image.data, 'base64');
          writeFileSync(imagePath, buffer);

          // Store relative path instead of base64 data
          savedImages.push({
            id: image.id,
            filename: sanitizedFilename,
            mimeType: image.mimeType,
            size: image.size,
            path: `attachments/${sanitizedFilename}`
            // Don't include data or thumbnail to save space
          });
        } catch (err) {
          console.error(`Failed to save image ${sanitizedFilename}:`, err);
        }
      }
    }

    // Update metadata with saved image paths (without base64 data)
    taskMetadata.attachedImages = savedImages;
  }

  // Create initial implementation_plan.json (task is created but not started)
  const now = new Date().toISOString();
  const implementationPlan = {
    feature: finalTitle,
    description: description,
    created_at: now,
    updated_at: now,
    status: 'pending',
    phases: []
  };

  const planPath = path.join(specDir, AUTO_BUILD_PATHS.IMPLEMENTATION_PLAN);
  writeFileSync(planPath, JSON.stringify(implementationPlan, null, 2), 'utf-8');

  // Save task metadata if provided (sanitize thinking levels before writing)
  if (taskMetadata) {
    sanitizeThinkingLevels(taskMetadata);
    applyTokenBudget(taskMetadata);
    const metadataPath = path.join(specDir, 'task_metadata.json');
    writeFileSync(metadataPath, JSON.stringify(taskMetadata, null, 2), 'utf-8');
    console.warn(`[TASK_CREATE] [Fast Mode] ${taskMetadata.fastMode ? 'ENABLED' : 'disabled'} — written to task_metadata.json for spec ${specId}`);
  }

  // Create requirements.json with attached images
  const requirements = buildRequirements(description, taskMetadata);
  const requirementsPath = path.join(specDir, AUTO_BUILD_PATHS.REQUIREMENTS);
  writeFileSync(requirementsPath, JSON.stringify(requirements, null, 2), 'utf-8');

  // Create the task object
  const task: Task = {
    id: specId,
    specId: specId,
    projectId,
    title: finalTitle,
    description,
    status: 'backlog',
    subtasks: [],
    logs: [],
    metadata: taskMetadata,
    specsPath: specDir,
    createdAt: new Date(),
    updatedAt: new Date()
  };

  // Invalidate cache since a new task was created
  projectStore.invalidateTasksCache(projectId);

  return { success: true, data: task };
}
