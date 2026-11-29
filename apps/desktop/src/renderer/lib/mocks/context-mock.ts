/**
 * Mock implementation for context and memory operations
 */

export const contextMock = {
  getProjectContext: async () => ({
    success: true,
    data: {
      projectIndex: null,
      memoryStatus: null,
      memoryState: null,
      recentMemories: [],
      isLoading: false
    }
  }),

  refreshProjectIndex: async () => ({
    success: false,
    error: 'Not available in browser mock'
  }),

  getMemoryStatus: async (_projectId: string, _options?: { detect?: boolean }) => ({
    success: true,
    data: {
      enabled: false,
      available: false,
      retrievalMode: 'disabled' as const
    }
  }),

  getOllamaContainerStatus: async () => ({
    success: true,
    data: { docker: 'unavailable' as const, container: 'unknown' as const, detail: 'Browser mock environment' }
  }),

  startOllamaContainer: async () => ({
    success: false,
    error: 'Not available in browser mock'
  }),

  searchMemories: async () => ({
    success: true,
    data: []
  }),

  getRecentMemories: async () => ({
    success: true,
    data: []
  }),

  // Memory Management
  verifyMemory: async (_memoryId: string) => ({
    success: true
  }),

  pinMemory: async (_memoryId: string, _pinned: boolean) => ({
    success: true
  }),

  deprecateMemory: async (_memoryId: string) => ({
    success: true
  }),

  deleteMemory: async (_memoryId: string) => ({
    success: true
  })
};
