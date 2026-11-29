import { ipcMain } from "electron";
import type { BrowserWindow } from "electron";
import {
  IPC_CHANNELS,
  AUTO_BUILD_PATHS,
  getSpecsDir,
} from "../../shared/constants";
import type {
  IPCResult,
  ImplementationPlan,
  Roadmap,
  RoadmapFeatureStatus,
  RoadmapGenerationStatus,
  PersistedRoadmapProgress,
  Task,
  TaskMetadata,
  CompetitorAnalysis,
} from "../../shared/types";
import type { RoadmapConfig } from "../agent/types";
import path from "path";
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, rmSync, unlinkSync } from "fs";
import { projectStore } from "../project-store";
import { mapPersistedTaskFields, parseSpecMarkdown } from "../task-record-fields";
import { AgentManager } from "../agent";
import { debugLog, debugError } from "../../shared/utils/debug-logger";
import { safeSendToRenderer } from "./utils";
import { writeFileWithRetry, readFileWithRetry } from "../utils/atomic-file";
import { withFileLock } from "../utils/file-lock";
import { getActiveProviderFeatureSettings } from "./feature-settings-helper";
import { allocateSpecDir } from "../utils/spec-number-lock";
import { applyDefaultTaskAgent } from "../utils/default-task-agent";
import { readSettingsFile } from "../settings-utils";
import { loadRoadmapFromDisk } from "./roadmap/transformers";

/**
 * Read roadmap feature settings using per-provider resolution
 */
function getFeatureSettings(): { model?: string; thinkingLevel?: string } {
  return getActiveProviderFeatureSettings('roadmap');
}

// zeenha fork: a persisted link must name a child of the project's specs directory.
export function isSafeSpecId(id: unknown): id is string {
  return typeof id === 'string' && id.length > 0 && id !== '.' &&
    path.basename(id) === id && !id.includes('..') && !id.includes('/') && !id.includes('\\');
}

// zeenha fork: matching metadata is the commit point for a roadmap conversion.
export function readRoadmapSpecMetadata(specDir: string, featureId: string): TaskMetadata | null {
  try {
    if (!lstatSync(specDir).isDirectory()) return null;
    const metadata = JSON.parse(readFileSync(path.join(specDir, 'task_metadata.json'), 'utf-8')) as TaskMetadata | null;
    if (metadata && typeof metadata === 'object' && metadata.sourceType === 'roadmap' && metadata.featureId === featureId) {
      return metadata;
    }
  } catch {
    // Missing, unreadable or malformed metadata does not mark a complete conversion.
  }
  return null;
}

// zeenha fork: recover the lowest-numbered complete spec, including archived specs.
export function findExistingRoadmapSpec(specsDir: string, featureId: string): string | null {
  let names: string[];
  try {
    names = readdirSync(specsDir, { withFileTypes: true })
      .filter(entry => entry.isDirectory())
      .map(entry => entry.name);
  } catch {
    return null;
  }

  names.sort((a, b) => {
    const aNumber = Number.parseInt(a, 10);
    const bNumber = Number.parseInt(b, 10);
    if (Number.isNaN(aNumber)) return Number.isNaN(bNumber) ? a.localeCompare(b) : 1;
    if (Number.isNaN(bNumber)) return -1;
    return aNumber - bNumber || a.localeCompare(b);
  });

  return names.find(name => readRoadmapSpecMetadata(path.join(specsDir, name), featureId)) ?? null;
}

// zeenha fork: return persisted state on replay, rather than resetting the task to backlog.
export function loadConvertedTask(projectId: string, specId: string, specDir: string, metadata: TaskMetadata): Task {
  try {
    projectStore.invalidateTasksCache(projectId);
    const task = projectStore.getTasks(projectId).find(t => t.specId === specId || t.id === specId);
    if (task) return task;
  } catch {
    // If the store can't load the task, read the spec directly.
  }

  function readJson(filename: string): unknown {
    try {
      return JSON.parse(readFileSync(path.join(specDir, filename), 'utf-8'));
    } catch {
      return null;
    }
  }

  const fields = mapPersistedTaskFields({
    specId,
    plan: readJson(AUTO_BUILD_PATHS.IMPLEMENTATION_PLAN) as ImplementationPlan | null,
    requirements: readJson(AUTO_BUILD_PATHS.REQUIREMENTS),
    getSpecMarkdown: () => {
      try {
        return parseSpecMarkdown(readFileSync(path.join(specDir, AUTO_BUILD_PATHS.SPEC_FILE), 'utf-8'));
      } catch {
        return undefined;
      }
    },
    now: Date.now(),
  });
  return { id: specId, specId, projectId, ...fields, logs: [], metadata };
}

/**
 * Register all roadmap-related IPC handlers
 */
export function registerRoadmapHandlers(
  agentManager: AgentManager,
  getMainWindow: () => BrowserWindow | null
): void {
  // ============================================
  // Roadmap Operations
  // ============================================

  // roadmap.json is parsed only in roadmap/transformers.ts (shared with other consumers)
  ipcMain.handle(
    IPC_CHANNELS.ROADMAP_GET,
    async (_, projectId: string): Promise<IPCResult<Roadmap | null>> => {
      const project = projectStore.getProject(projectId);
      if (!project) {
        return { success: false, error: "Project not found" };
      }

      try {
        const roadmap = await loadRoadmapFromDisk(project.path, projectId, project.name);
        return { success: true, data: roadmap };
      } catch (error) {
        return {
          success: false,
          error: error instanceof Error ? error.message : "Failed to read roadmap",
        };
      }
    }
  );

  // Get roadmap generation status - allows frontend to query if generation is running
  ipcMain.handle(
    IPC_CHANNELS.ROADMAP_GET_STATUS,
    async (_, projectId: string): Promise<IPCResult<{ isRunning: boolean }>> => {
      const isRunning = agentManager.isRoadmapRunning(projectId);
      debugLog("[Roadmap Handler] Get status:", { projectId, isRunning });
      return { success: true, data: { isRunning } };
    }
  );

  ipcMain.on(
    IPC_CHANNELS.ROADMAP_GENERATE,
    (
      _,
      projectId: string,
      enableCompetitorAnalysis?: boolean,
      refreshCompetitorAnalysis?: boolean
    ) => {
      // Get feature settings for roadmap
      const featureSettings = getFeatureSettings();
      const config: RoadmapConfig = {
        model: featureSettings.model,
        thinkingLevel: featureSettings.thinkingLevel,
      };

      debugLog("[Roadmap Handler] Generate request:", {
        projectId,
        enableCompetitorAnalysis,
        refreshCompetitorAnalysis,
        config,
      });

      const mainWindow = getMainWindow();
      if (!mainWindow) return;

      const project = projectStore.getProject(projectId);
      if (!project) {
        debugError("[Roadmap Handler] Project not found:", projectId);
        safeSendToRenderer(
          getMainWindow,
          IPC_CHANNELS.ROADMAP_ERROR,
          projectId,
          "Project not found"
        );
        return;
      }

      debugLog("[Roadmap Handler] Starting agent manager generation:", {
        projectId,
        projectPath: project.path,
        config,
      });

      // Start roadmap generation via agent manager
      agentManager.startRoadmapGeneration(
        projectId,
        project.path,
        false, // refresh (not a refresh operation)
        enableCompetitorAnalysis ?? false,
        refreshCompetitorAnalysis ?? false,
        config
      );

      // Send initial progress
      safeSendToRenderer(getMainWindow, IPC_CHANNELS.ROADMAP_PROGRESS, projectId, {
        phase: "analyzing",
        progress: 10,
        message: "Analyzing project structure...",
      } as RoadmapGenerationStatus);
    }
  );

  ipcMain.on(
    IPC_CHANNELS.ROADMAP_REFRESH,
    (
      _,
      projectId: string,
      enableCompetitorAnalysis?: boolean,
      refreshCompetitorAnalysis?: boolean
    ) => {
      // Get feature settings for roadmap
      const featureSettings = getFeatureSettings();
      const config: RoadmapConfig = {
        model: featureSettings.model,
        thinkingLevel: featureSettings.thinkingLevel,
      };

      debugLog("[Roadmap Handler] Refresh request:", {
        projectId,
        enableCompetitorAnalysis,
        refreshCompetitorAnalysis,
        config,
      });

      const mainWindow = getMainWindow();
      if (!mainWindow) return;

      const project = projectStore.getProject(projectId);
      if (!project) {
        safeSendToRenderer(
          getMainWindow,
          IPC_CHANNELS.ROADMAP_ERROR,
          projectId,
          "Project not found"
        );
        return;
      }

      // Start roadmap regeneration with refresh flag
      agentManager.startRoadmapGeneration(
        projectId,
        project.path,
        true, // refresh (this is a refresh operation)
        enableCompetitorAnalysis ?? false,
        refreshCompetitorAnalysis ?? false,
        config
      );

      // Send initial progress
      safeSendToRenderer(getMainWindow, IPC_CHANNELS.ROADMAP_PROGRESS, projectId, {
        phase: "analyzing",
        progress: 10,
        message: "Refreshing roadmap...",
      } as RoadmapGenerationStatus);
    }
  );

  ipcMain.handle(IPC_CHANNELS.ROADMAP_STOP, async (_, projectId: string): Promise<IPCResult> => {
    debugLog("[Roadmap Handler] Stop generation request:", { projectId });

    // Stop roadmap generation for this project
    const wasStopped = agentManager.stopRoadmap(projectId);

    debugLog("[Roadmap Handler] Stop result:", { projectId, wasStopped });

    if (wasStopped) {
      debugLog("[Roadmap Handler] Sending stopped event to renderer");
      safeSendToRenderer(getMainWindow, IPC_CHANNELS.ROADMAP_STOPPED, projectId);
    }

    return { success: wasStopped };
  });

  // ============================================
  // Roadmap Save (full state persistence for drag-and-drop)
  // ============================================

  ipcMain.handle(
    IPC_CHANNELS.ROADMAP_SAVE,
    async (_, projectId: string, roadmapData: Roadmap): Promise<IPCResult> => {
      const project = projectStore.getProject(projectId);
      if (!project) {
        return { success: false, error: "Project not found" };
      }

      const roadmapPath = path.join(
        project.path,
        AUTO_BUILD_PATHS.ROADMAP_DIR,
        AUTO_BUILD_PATHS.ROADMAP_FILE
      );

      try {
        return await withFileLock(roadmapPath, async () => {
          let content: string;
          try {
            content = await readFileWithRetry(roadmapPath, { encoding: "utf-8" }) as string;
          } catch (readErr: unknown) {
            if ((readErr as NodeJS.ErrnoException).code === 'ENOENT') {
              return { success: false, error: "Roadmap not found" };
            }
            throw readErr;
          }
          const existingRoadmap = JSON.parse(content);

          // Transform camelCase features back to snake_case for JSON file
          existingRoadmap.features = roadmapData.features.map((feature) => ({
            id: feature.id,
            title: feature.title,
            description: feature.description,
            rationale: feature.rationale || "",
            priority: feature.priority,
            complexity: feature.complexity,
            impact: feature.impact,
            phase_id: feature.phaseId,
            dependencies: feature.dependencies || [],
            status: feature.status,
            acceptance_criteria: feature.acceptanceCriteria || [],
            user_stories: feature.userStories || [],
            linked_spec_id: feature.linkedSpecId,
            task_outcome: feature.taskOutcome,
            previous_status: feature.previousStatus,
            competitor_insight_ids: feature.competitorInsightIds,
          }));

          // Update metadata timestamp
          existingRoadmap.metadata = existingRoadmap.metadata || {};
          existingRoadmap.metadata.updated_at = new Date().toISOString();

          await writeFileWithRetry(roadmapPath, JSON.stringify(existingRoadmap, null, 2), { encoding: 'utf-8' });

          return { success: true };
        });
      } catch (error) {
        return {
          success: false,
          error: error instanceof Error ? error.message : "Failed to save roadmap",
        };
      }
    }
  );

  ipcMain.handle(
    IPC_CHANNELS.ROADMAP_UPDATE_FEATURE,
    async (
      _,
      projectId: string,
      featureId: string,
      status: RoadmapFeatureStatus
    ): Promise<IPCResult> => {
      const project = projectStore.getProject(projectId);
      if (!project) {
        return { success: false, error: "Project not found" };
      }

      const roadmapPath = path.join(
        project.path,
        AUTO_BUILD_PATHS.ROADMAP_DIR,
        AUTO_BUILD_PATHS.ROADMAP_FILE
      );

      try {
        return await withFileLock(roadmapPath, async () => {
          let content: string;
          try {
            content = await readFileWithRetry(roadmapPath, { encoding: "utf-8" }) as string;
          } catch (readErr: unknown) {
            if ((readErr as NodeJS.ErrnoException).code === 'ENOENT') {
              return { success: false, error: "Roadmap not found" };
            }
            throw readErr;
          }
          const roadmap = JSON.parse(content);

          // Find and update the feature
          const feature = roadmap.features?.find((f: { id: string }) => f.id === featureId);
          if (!feature) {
            return { success: false, error: "Feature not found" };
          }

          feature.status = status;
          if (status !== 'done') {
            delete feature.task_outcome;
            delete feature.previous_status;
          }
          roadmap.metadata = roadmap.metadata || {};
          roadmap.metadata.updated_at = new Date().toISOString();

          await writeFileWithRetry(roadmapPath, JSON.stringify(roadmap, null, 2), { encoding: 'utf-8' });

          return { success: true };
        });
      } catch (error) {
        return {
          success: false,
          error: error instanceof Error ? error.message : "Failed to update feature",
        };
      }
    }
  );

  ipcMain.handle(
    IPC_CHANNELS.ROADMAP_CONVERT_TO_SPEC,
    async (_, projectId: string, featureId: string): Promise<IPCResult<Task>> => {
      const project = projectStore.getProject(projectId);
      if (!project) {
        return { success: false, error: "Project not found" };
      }

      const roadmapPath = path.join(
        project.path,
        AUTO_BUILD_PATHS.ROADMAP_DIR,
        AUTO_BUILD_PATHS.ROADMAP_FILE
      );

      try {
        return await withFileLock(roadmapPath, async () => {
          // zeenha fork: readFileWithRetry wraps every error in AtomicFileError without
          // the errno code, so an ENOENT check on its error never matches. Check first.
          if (!existsSync(roadmapPath)) {
            return { success: false, error: "Roadmap not found" };
          }
          let content: string;
          try {
            content = await readFileWithRetry(roadmapPath, { encoding: "utf-8" }) as string;
          } catch (readErr: unknown) {
            if ((readErr as NodeJS.ErrnoException).code === 'ENOENT') {
              return { success: false, error: "Roadmap not found" };
            }
            throw readErr;
          }
          const roadmap = JSON.parse(content);

          // Find the feature
          const feature = roadmap.features?.find((f: { id: string }) => f.id === featureId);
          if (!feature) {
            return { success: false, error: "Feature not found" };
          }

          // zeenha fork: check the link and recover any committed spec under the roadmap lock
          // before allocating. A valid link is a replay: no roadmap update is needed.
          const specsDir = path.join(project.path, getSpecsDir(project.autoBuildPath));
          const linkedId = feature.linked_spec_id ?? feature.linkedSpecId;
          if (isSafeSpecId(linkedId)) {
            const linkedDir = path.join(specsDir, linkedId);
            const metadata = readRoadmapSpecMetadata(linkedDir, feature.id);
            if (metadata) {
              return { success: true, data: loadConvertedTask(projectId, linkedId, linkedDir, metadata) };
            }
          }

          const match = findExistingRoadmapSpec(specsDir, feature.id);
          if (match !== null) {
            const matchedDir = path.join(specsDir, match);
            const metadata = readRoadmapSpecMetadata(matchedDir, feature.id);
            if (metadata) {
              // zeenha fork: repair a missing or stale link without downgrading feature status.
              feature.linked_spec_id = match;
              if (Object.hasOwn(feature, 'linkedSpecId')) feature.linkedSpecId = match;
              if (!feature.status || feature.status === 'under_review') feature.status = 'planned';
              roadmap.metadata = roadmap.metadata || {};
              roadmap.metadata.updated_at = new Date().toISOString();
              await writeFileWithRetry(roadmapPath, JSON.stringify(roadmap, null, 2), { encoding: 'utf-8' });
              return { success: true, data: loadConvertedTask(projectId, match, matchedDir, metadata) };
            }
          }

          // Build task description from feature
          const taskDescription = `# ${feature.title}

${feature.description}

## Rationale
${feature.rationale || "N/A"}

## User Stories
${(feature.user_stories || []).map((s: string) => `- ${s}`).join("\n") || "N/A"}

## Acceptance Criteria
${(feature.acceptance_criteria || []).map((c: string) => `- [ ] ${c}`).join("\n") || "N/A"}
`;

          // Allocate the spec number and directory under the cross-process lock
          const { specId, specDir } = await allocateSpecDir(project, feature.title);

          // zeenha fork: remove only this new allocation on a pre-commit failure.
          let metadata: TaskMetadata;
          try {
            // Create initial implementation_plan.json
            const now = new Date().toISOString();
            const implementationPlan = {
              feature: feature.title,
              description: taskDescription,
              created_at: now,
              updated_at: now,
              status: "pending",
              phases: [],
            };
            await writeFileWithRetry(
              path.join(specDir, AUTO_BUILD_PATHS.IMPLEMENTATION_PLAN),
              JSON.stringify(implementationPlan, null, 2),
              { encoding: 'utf-8' }
            );

            // Create requirements.json
            const requirements = {
              task_description: taskDescription,
              workflow_type: "feature",
            };
            await writeFileWithRetry(
              path.join(specDir, AUTO_BUILD_PATHS.REQUIREMENTS),
              JSON.stringify(requirements, null, 2),
              { encoding: 'utf-8' }
            );

            // Create a stub spec.md from the feature. launchTask still runs spec creation for a
            // roadmap task (see needsSpecFromStub), which replaces this stub with a full spec.
            await writeFileWithRetry(path.join(specDir, AUTO_BUILD_PATHS.SPEC_FILE), taskDescription, { encoding: 'utf-8' });

            // Build metadata
            // zeenha fork: tasks created here get the Settings default task agent, like tasks created by hand.
            metadata = applyDefaultTaskAgent({
              sourceType: "roadmap",
              featureId: feature.id,
              category: "feature",
            }, readSettingsFile());
            await writeFileWithRetry(path.join(specDir, "task_metadata.json"), JSON.stringify(metadata, null, 2), { encoding: 'utf-8' });
          } catch (error) {
            try {
              rmSync(specDir, { recursive: true, force: true });
            } catch (cleanupError) {
              debugError("[Roadmap Handler] Failed to remove incomplete spec:", cleanupError);
            }
            throw error;
          }

          // NOTE: We do NOT auto-start spec creation here - user should explicitly start the task
          // from the kanban board when they're ready

          // zeenha fork: metadata is committed; keep the spec if the roadmap write fails
          // so a retry can find it and repair the link.
          feature.status = "planned";
          feature.linked_spec_id = specId;
          roadmap.metadata = roadmap.metadata || {};
          roadmap.metadata.updated_at = new Date().toISOString();
          await writeFileWithRetry(roadmapPath, JSON.stringify(roadmap, null, 2), { encoding: 'utf-8' });

          return { success: true, data: loadConvertedTask(projectId, specId, specDir, metadata) };
        });
      } catch (error) {
        return {
          success: false,
          error: error instanceof Error ? error.message : "Failed to convert feature to spec",
        };
      }
    }
  );

  // ============================================
  // Roadmap Progress Persistence
  // Note: SAVE and CLEAR handlers are exposed for API completeness and future use.
  // Currently, progress is saved internally by agent-queue.ts and cleared when
  // generation completes. The LOAD handler is used by the renderer to restore
  // persisted progress state on app restart or project switch.
  // ============================================

  ipcMain.handle(
    IPC_CHANNELS.ROADMAP_PROGRESS_SAVE,
    async (
      _,
      projectId: string,
      progressData: PersistedRoadmapProgress
    ): Promise<IPCResult> => {
      const project = projectStore.getProject(projectId);
      if (!project) {
        return { success: false, error: "Project not found" };
      }

      const roadmapDir = path.join(project.path, AUTO_BUILD_PATHS.ROADMAP_DIR);
      const progressPath = path.join(roadmapDir, AUTO_BUILD_PATHS.GENERATION_PROGRESS);

      try {
        // Ensure roadmap directory exists
        if (!existsSync(roadmapDir)) {
          mkdirSync(roadmapDir, { recursive: true });
        }

        // Derive isRunning from phase (active phases are running)
        const isRunning = progressData.phase !== 'idle' && progressData.phase !== 'complete' && progressData.phase !== 'error';

        // Transform camelCase to snake_case for JSON file
        const fileData = {
          phase: progressData.phase,
          progress: progressData.progress,
          message: progressData.message,
          started_at: progressData.startedAt || new Date().toISOString(),
          last_update_at: progressData.lastActivityAt || new Date().toISOString(),
          is_running: isRunning,
        };

        await writeFileWithRetry(progressPath, JSON.stringify(fileData, null, 2), { encoding: 'utf-8' });
        debugLog("[Roadmap Handler] Saved progress checkpoint:", { projectId, phase: progressData.phase });

        return { success: true };
      } catch (error) {
        debugError("[Roadmap Handler] Failed to save progress:", error);
        return {
          success: false,
          error: error instanceof Error ? error.message : "Failed to save progress",
        };
      }
    }
  );

  ipcMain.handle(
    IPC_CHANNELS.ROADMAP_PROGRESS_LOAD,
    async (
      _,
      projectId: string
    ): Promise<IPCResult<PersistedRoadmapProgress | null>> => {
      const project = projectStore.getProject(projectId);
      if (!project) {
        return { success: false, error: "Project not found" };
      }

      const progressPath = path.join(
        project.path,
        AUTO_BUILD_PATHS.ROADMAP_DIR,
        AUTO_BUILD_PATHS.GENERATION_PROGRESS
      );

      if (!existsSync(progressPath)) {
        return { success: true, data: null };
      }

      try {
        const content = await readFileWithRetry(progressPath, { encoding: "utf-8" }) as string;
        const rawData = JSON.parse(content);

        // Valid phase values that the frontend expects
        const validPhases = ['idle', 'analyzing', 'discovering', 'generating', 'complete', 'error'];

        // Validate required fields exist and phase is valid
        if (!rawData.phase || typeof rawData.progress !== 'number' || !validPhases.includes(rawData.phase)) {
          debugLog("[Roadmap Handler] Invalid progress file structure or phase, ignoring:", { projectId, phase: rawData.phase });
          return { success: true, data: null };
        }

        // Transform snake_case to camelCase for frontend
        const progressData: PersistedRoadmapProgress = {
          phase: rawData.phase,
          progress: rawData.progress,
          message: rawData.message || '',
          startedAt: rawData.started_at,
          lastActivityAt: rawData.last_update_at,
        };

        debugLog("[Roadmap Handler] Loaded progress checkpoint:", { projectId, phase: progressData.phase });

        return { success: true, data: progressData };
      } catch (error) {
        debugError("[Roadmap Handler] Failed to load progress:", error);
        return {
          success: false,
          error: error instanceof Error ? error.message : "Failed to load progress",
        };
      }
    }
  );

  ipcMain.handle(
    IPC_CHANNELS.ROADMAP_PROGRESS_CLEAR,
    async (_, projectId: string): Promise<IPCResult> => {
      const project = projectStore.getProject(projectId);
      if (!project) {
        return { success: false, error: "Project not found" };
      }

      const progressPath = path.join(
        project.path,
        AUTO_BUILD_PATHS.ROADMAP_DIR,
        AUTO_BUILD_PATHS.GENERATION_PROGRESS
      );

      try {
        if (existsSync(progressPath)) {
          unlinkSync(progressPath);
          debugLog("[Roadmap Handler] Cleared progress checkpoint:", { projectId });
        }
        return { success: true };
      } catch (error) {
        debugError("[Roadmap Handler] Failed to clear progress:", error);
        return {
          success: false,
          error: error instanceof Error ? error.message : "Failed to clear progress",
        };
      }
    }
  );

  // ============================================
  // Competitor Analysis Save
  // ============================================

  ipcMain.handle(
    IPC_CHANNELS.COMPETITOR_ANALYSIS_SAVE,
    async (
      _,
      projectId: string,
      competitorAnalysis: CompetitorAnalysis
    ): Promise<IPCResult> => {
      const project = projectStore.getProject(projectId);
      if (!project) {
        return { success: false, error: "Project not found" };
      }

      const roadmapDir = path.join(project.path, AUTO_BUILD_PATHS.ROADMAP_DIR);
      const competitorAnalysisPath = path.join(
        roadmapDir,
        AUTO_BUILD_PATHS.COMPETITOR_ANALYSIS
      );

      try {
        // Ensure roadmap directory exists
        if (!existsSync(roadmapDir)) {
          mkdirSync(roadmapDir, { recursive: true });
        }

        await withFileLock(competitorAnalysisPath, async () => {
          // Transform camelCase to snake_case for JSON file
          const serialized = {
            project_context: {
              project_name: competitorAnalysis.projectContext.projectName,
              project_type: competitorAnalysis.projectContext.projectType,
              target_audience: competitorAnalysis.projectContext.targetAudience,
            },
            competitors: competitorAnalysis.competitors.map((c) => ({
              id: c.id,
              name: c.name,
              url: c.url,
              description: c.description,
              relevance: c.relevance,
              pain_points: c.painPoints.map((p) => ({
                id: p.id,
                description: p.description,
                source: p.source,
                severity: p.severity,
                frequency: p.frequency,
                opportunity: p.opportunity,
              })),
              strengths: c.strengths,
              market_position: c.marketPosition,
              source: c.source,
            })),
            market_gaps: competitorAnalysis.marketGaps.map((g) => ({
              id: g.id,
              description: g.description,
              affected_competitors: g.affectedCompetitors,
              opportunity_size: g.opportunitySize,
              suggested_feature: g.suggestedFeature,
            })),
            insights_summary: {
              top_pain_points: competitorAnalysis.insightsSummary.topPainPoints,
              differentiator_opportunities:
                competitorAnalysis.insightsSummary.differentiatorOpportunities,
              market_trends: competitorAnalysis.insightsSummary.marketTrends,
            },
            research_metadata: {
              search_queries_used:
                competitorAnalysis.researchMetadata.searchQueriesUsed,
              sources_consulted:
                competitorAnalysis.researchMetadata.sourcesConsulted,
              limitations: competitorAnalysis.researchMetadata.limitations,
            },
            metadata: {
              created_at: competitorAnalysis.createdAt
                ? new Date(competitorAnalysis.createdAt).toISOString()
                : new Date().toISOString(),
              updated_at: new Date().toISOString(),
            },
          };

          await writeFileWithRetry(
            competitorAnalysisPath,
            JSON.stringify(serialized, null, 2),
            { encoding: 'utf-8' }
          );
        });

        // Also persist manual competitors to a separate file that the backend
        // agent never overwrites, preventing data loss during concurrent analysis
        const manualCompetitors = competitorAnalysis.competitors.filter(
          (c) => c.source === "manual"
        );
        if (manualCompetitors.length > 0) {
          const manualCompetitorsPath = path.join(
            roadmapDir,
            AUTO_BUILD_PATHS.MANUAL_COMPETITORS
          );
          const manualSerialized = {
            competitors: manualCompetitors.map((c) => ({
              id: c.id,
              name: c.name,
              url: c.url,
              description: c.description,
              relevance: c.relevance,
              pain_points: c.painPoints.map((p) => ({
                id: p.id,
                description: p.description,
                source: p.source,
                severity: p.severity,
                frequency: p.frequency,
                opportunity: p.opportunity,
              })),
              strengths: c.strengths,
              market_position: c.marketPosition,
              source: c.source,
            })),
            updated_at: new Date().toISOString(),
          };
          await writeFileWithRetry(
            manualCompetitorsPath,
            JSON.stringify(manualSerialized, null, 2),
            { encoding: "utf-8" }
          );
        }

        debugLog("[Roadmap Handler] Saved competitor analysis:", { projectId });
        return { success: true };
      } catch (error) {
        debugError("[Roadmap Handler] Failed to save competitor analysis:", error);
        return {
          success: false,
          error:
            error instanceof Error
              ? error.message
              : "Failed to save competitor analysis",
        };
      }
    }
  );

  // ============================================
  // Roadmap Agent Events → Renderer
  // ============================================

  agentManager.on("roadmap-progress", (projectId: string, status: RoadmapGenerationStatus) => {
    safeSendToRenderer(getMainWindow, IPC_CHANNELS.ROADMAP_PROGRESS, projectId, status);
  });

  agentManager.on("roadmap-complete", (projectId: string, roadmap: Roadmap) => {
    safeSendToRenderer(getMainWindow, IPC_CHANNELS.ROADMAP_COMPLETE, projectId, roadmap);
  });

  agentManager.on("roadmap-error", (projectId: string, error: string) => {
    safeSendToRenderer(getMainWindow, IPC_CHANNELS.ROADMAP_ERROR, projectId, error);
  });
}
