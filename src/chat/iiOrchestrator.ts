/**
 * Пресет «ИИ»: планировщик → субагенты (отдельные вызовы LLM) → краткие итоги в основной истории.
 * Тяжёлые циклы tool-call остаются во внешних массивах сообщений и не раздувают session.messages.
 */

import type { OllamaChatMessage } from '../ollama/types';

export interface IiPlanItem {
  id: string;
  title: string;
}

export interface IiWorkerReport {
  outcome: string;
  files: string[];
  checks: string[];
  risks: string[];
  handoff: string;
  rollingState: string;
  confidence: number;
}

export const II_BALANCED_PROFILE = 'balanced';
export const II_MAIN_STEP_SUMMARY_MAX_CHARS = 1000;

export const II_PLANNER_SYSTEM = [
  'Ты планировщик пресета «ИИ» в VS Code. Тебе передают задачу пользователя (возможно с вложениями файлов).',
  'Ответь ТОЛЬКО одним JSON-объектом без пояснений до и после, без markdown-обёртки.',
  'Схема: {"steps":["краткий шаг 1","краткий шаг 2",...]}',
  'Поле steps — массив строк: 1–8 элементов, каждый — одна неделимая подзадача строго по исходному запросу.',
  'План должен быть МИНИМАЛЬНЫМ: только обязательные шаги для выполнения запроса пользователя.',
  'Запрещено добавлять лишние действия: рефакторинг "на будущее", необязательные проверки, оптимизации, улучшения UX, дополнительные инициативы.',
  'Если задача тривиальная — верни один шаг.',
  'Формулируй шаги коротко и предметно; без общих фраз.',
  'Не включай в JSON ничего кроме объекта с ключом steps.',
].join('\n');

export function buildIiWorkerSystem(): string {
  return [
    'Ты субагент пресета «ИИ» в VS Code. Выполняешь ровно один пункт плана; остальная работа других субагентов тебе не поручается.',
    'Используй инструменты для фактов (файлы, поиск, терминал, git, диагностики). Не выдумывай вывод команд и содержимое файлов.',
    'Перед существенными правками кода проверь дублирование (code_search, project_file соседей) и переиспользуй существующие паттерны.',
    'После изменений проверь пункт: workspace_diagnostics и/или релевантные команды через terminal_exec.',
    'Режим сжатия: balanced (сохраняй факты и причинно-следственную связь, но пиши компактно).',
    'Верни ТОЛЬКО JSON-объект без markdown и без пояснений до/после.',
    'Строгая схема ответа:',
    '{"outcome":"строка","files":["строка"],"checks":["строка"],"risks":["строка"],"handoff":"строка","rolling_state":"строка","confidence":0.0}',
    'Требования: все ключи обязательны; массивы могут быть пустыми; confidence в диапазоне 0..1.',
    'rolling_state — компактное состояние после твоего шага для продолжения следующими субагентами.',
    'Доступные инструменты: project_file, code_search, terminal_exec, git_ops, workspace_diagnostics.',
  ].join('\n');
}

export function buildWorkerUserContent(params: {
  originalUser: string;
  stepIndex: number;
  stepTotal: number;
  stepTitle: string;
  rollingState: string;
  recentCapsules: string[];
}): string {
  const { originalUser, stepIndex, stepTotal, stepTitle, rollingState, recentCapsules } = params;
  const priorBlocks: string[] = [];
  if (rollingState.trim()) {
    priorBlocks.push(['## Rolling state (глобальный контекст)', rollingState.trim()].join('\n'));
  }
  if (recentCapsules.length > 0) {
    priorBlocks.push(
      [
        '## Последние 2 капсулы (не повторяй лишнее)',
        recentCapsules.map((s, i) => `### Capsule ${i + 1}\n${s}`).join('\n\n'),
      ].join('\n')
    );
  }
  const prior = priorBlocks.length ? `\n\n${priorBlocks.join('\n\n')}` : '';
  return [
    '## Исходная задача пользователя',
    originalUser.trim(),
    `${prior}`,
    '',
    `## Твой единственный пункт плана (${stepIndex + 1} из ${stepTotal})`,
    stepTitle,
    '',
    'Выполни этот пункт полностью (инструменты + проверка). Не расписывай план на будущие пункты.',
  ].join('\n');
}

function extractBalancedJsonObject(s: string): string | null {
  const start = s.indexOf('{');
  if (start < 0) {
    return null;
  }
  let depth = 0;
  let inStr: '"' | "'" | null = null;
  let esc = false;
  for (let i = start; i < s.length; i += 1) {
    const c = s[i];
    if (inStr) {
      if (esc) {
        esc = false;
      } else if (c === '\\') {
        esc = true;
      } else if (c === inStr) {
        inStr = null;
      }
      continue;
    }
    if (c === '"' || c === "'") {
      inStr = c;
      continue;
    }
    if (c === '{') {
      depth += 1;
    } else if (c === '}') {
      depth -= 1;
      if (depth === 0) {
        return s.slice(start, i + 1);
      }
    }
  }
  return null;
}

function normalizeStepStrings(raw: unknown): string[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item === 'string') {
      const t = item.trim();
      if (t) {
        out.push(t);
      }
    } else if (item && typeof item === 'object') {
      const o = item as Record<string, unknown>;
      const title = typeof o.title === 'string' ? o.title.trim() : typeof o.step === 'string' ? o.step.trim() : '';
      if (title) {
        out.push(title);
      }
    }
  }
  return out;
}

/** Разбор ответа планировщика → список шагов или null при ошибке. */
export function parseIiPlannerOutput(content: string): IiPlanItem[] | null {
  const text = (content ?? '').trim();
  if (!text) {
    return null;
  }
  const fenced = [...text.matchAll(/```(?:json)?\s*([\s\S]*?)```/gi)].map((m) => m[1].trim()).filter(Boolean);
  const candidates = [...fenced, text];
  for (const block of candidates) {
    const jsonSlice = extractBalancedJsonObject(block);
    if (!jsonSlice) {
      continue;
    }
    try {
      const parsed = JSON.parse(jsonSlice) as unknown;
      if (Array.isArray(parsed)) {
        const titles = normalizeStepStrings(parsed);
        if (titles.length) {
          return titles.map((title, i) => ({ id: `step-${i + 1}`, title }));
        }
        continue;
      }
      if (!parsed || typeof parsed !== 'object') {
        continue;
      }
      const o = parsed as Record<string, unknown>;
      const fromSteps = normalizeStepStrings(o.steps);
      const fromPlan = normalizeStepStrings(o.plan);
      const titles = fromSteps.length ? fromSteps : fromPlan;
      if (titles.length) {
        return titles.map((title, i) => ({ id: `step-${i + 1}`, title }));
      }
    } catch {
      // try next candidate
    }
  }
  return null;
}

export function formatPlanForMainThread(items: IiPlanItem[]): string {
  const lines = items.map((it, i) => `${i + 1}. ${it.title}`);
  return ['### План', '', ...lines, '', '_Субагенты выполняют пункты по очереди; ниже — краткие отчёты по каждому пункту._'].join('\n');
}

function normalizeStringArray(raw: unknown, maxItems: number, maxCharsPerItem: number): string[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string') {
      continue;
    }
    const t = item.trim();
    if (!t) {
      continue;
    }
    out.push(t.length > maxCharsPerItem ? `${t.slice(0, maxCharsPerItem - 1)}…` : t);
    if (out.length >= maxItems) {
      break;
    }
  }
  return out;
}

function normalizeLooseStringArray(raw: unknown, maxItems: number, maxCharsPerItem: number): string[] {
  if (Array.isArray(raw)) {
    return normalizeStringArray(raw, maxItems, maxCharsPerItem);
  }
  if (typeof raw === 'string') {
    const lines = raw
      .split(/\r?\n|;/)
      .map((s) => s.trim())
      .filter(Boolean);
    return normalizeStringArray(lines, maxItems, maxCharsPerItem);
  }
  return [];
}

function truncateSmart(s: string, maxChars: number): string {
  const t = (s ?? '').trim();
  if (t.length <= maxChars) {
    return t;
  }
  return `${t.slice(0, Math.max(1, maxChars - 1)).trimEnd()}…`;
}

export function parseIiWorkerReport(content: string): IiWorkerReport | null {
  const text = (content ?? '').trim();
  if (!text) {
    return null;
  }
  const jsonSlice = extractBalancedJsonObject(text);
  if (!jsonSlice) {
    return null;
  }
  try {
    const parsed = JSON.parse(jsonSlice) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return null;
    }
    const o = parsed as Record<string, unknown>;
    const outcome = typeof o.outcome === 'string' ? o.outcome.trim() : '';
    const handoff = typeof o.handoff === 'string' ? o.handoff.trim() : '';
    const rollingStateRaw =
      typeof o.rolling_state === 'string'
        ? o.rolling_state
        : typeof o.rollingState === 'string'
          ? o.rollingState
          : '';
    const rollingState = rollingStateRaw.trim();
    const confidence = typeof o.confidence === 'number' && Number.isFinite(o.confidence) ? o.confidence : NaN;
    if (!outcome || !handoff || !rollingState || !Number.isFinite(confidence) || confidence < 0 || confidence > 1) {
      return null;
    }
    const files = normalizeLooseStringArray(o.files, 24, 240);
    const checks = normalizeLooseStringArray(o.checks, 24, 240);
    const risks = normalizeLooseStringArray(o.risks, 24, 240);
    const hasArrayLikeFields =
      Array.isArray(o.files) ||
      Array.isArray(o.checks) ||
      Array.isArray(o.risks) ||
      typeof o.files === 'string' ||
      typeof o.checks === 'string' ||
      typeof o.risks === 'string';
    if (!hasArrayLikeFields) {
      return null;
    }
    return {
      outcome: truncateSmart(outcome, 1600),
      files,
      checks,
      risks,
      handoff: truncateSmart(handoff, 900),
      rollingState: truncateSmart(rollingState, 2400),
      confidence: Math.max(0, Math.min(1, confidence)),
    };
  } catch {
    return null;
  }
}

export function buildWorkerMainThreadSummary(
  stepIndex: number,
  report: IiWorkerReport,
  maxChars = II_MAIN_STEP_SUMMARY_MAX_CHARS
): string {
  const parts: string[] = [];
  parts.push(`### Пункт ${stepIndex + 1} ✓`);
  parts.push('');
  parts.push(`- Outcome: ${report.outcome}`);
  parts.push(`- Handoff: ${report.handoff}`);
  if (report.checks.length > 0) {
    parts.push(`- Checks: ${report.checks.slice(0, 3).join('; ')}`);
  }
  if (report.risks.length > 0) {
    parts.push(`- Risks: ${report.risks.slice(0, 2).join('; ')}`);
  }
  parts.push(`- Confidence: ${Math.round(report.confidence * 100)}%`);
  return truncateSmart(parts.join('\n'), maxChars);
}

export function lastAssistantText(messages: OllamaChatMessage[]): string {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const m = messages[i];
    if (m?.role === 'assistant' && typeof m.content === 'string' && m.content.trim()) {
      return m.content.trim();
    }
  }
  return '';
}
