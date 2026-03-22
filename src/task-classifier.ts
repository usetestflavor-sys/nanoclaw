import { readEnvFile } from './env.js';

const envConfig = readEnvFile(['MODEL_DEFAULT', 'MODEL_CODING']);

export const MODEL_DEFAULT =
  process.env.MODEL_DEFAULT || envConfig.MODEL_DEFAULT || '';
export const MODEL_CODING =
  process.env.MODEL_CODING || envConfig.MODEL_CODING || '';

export type TaskType = 'coding' | 'general';

const CODING_INDICATORS = [
  /\b(fix|debug|refactor|implement|code|function|class|bug|error|compile|build|deploy|test|PR|pull request|commit|merge|branch|git|npm|pip|cargo|docker)\b/i,
  /```/,
  /\.(ts|js|py|go|rs|java|rb|cpp|c|h|css|html|json|yaml|yml|sql|sh|tsx|jsx)\b/i,
  /\b(project\s+\w+|work\s+on|let'?s\s+code|coding|codebase|repository|repo)\b/i,
];

export function classifyTask(prompt: string): TaskType {
  for (const pattern of CODING_INDICATORS) {
    if (pattern.test(prompt)) return 'coding';
  }
  return 'general';
}

export function getModelForTask(taskType: TaskType): string {
  if (taskType === 'coding' && MODEL_CODING) return MODEL_CODING;
  return MODEL_DEFAULT;
}
