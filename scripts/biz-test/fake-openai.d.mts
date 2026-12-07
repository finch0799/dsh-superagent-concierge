export interface WiretapRecord {
  seq: number
  at: string
  role: 'main' | 'worker' | 'subagent'
  model: string
  reasoningEffort: string | null
  toolNames: string[]
  toolCount: number
  systemChars: number
  messageCount: number
  authKeyTail: string
  authRaw: string
  scenarioTag: string
  statusCode: number
  aborted: boolean
  durationMs: number
}

export interface FakeOpenAIServer {
  port: number
  baseURL: string
  records: WiretapRecord[]
  resetFaults(): void
  abortHolds(): void
  summarizeContracts(): {
    totalRequests: number
    mainRequests: number
    workerRequests: number
    subagentRequests: number
    mainModelsSeen: string[]
    workerModelsSeen: string[]
    mainTools: string[]
    workerTools: string[]
    mainPromptCharsMax: number
    workerPromptCharsMax: number
  }
  close(): Promise<void>
}

export declare function startFakeOpenAI(options?: { models?: string[] }): Promise<FakeOpenAIServer>
