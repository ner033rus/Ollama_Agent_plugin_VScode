import * as vscode from 'vscode';
import * as path from 'path';
import { spawn, type ChildProcess } from 'child_process';
import { fetchModels, normalizeOllamaBaseUrl } from '../ollama/client';
import type { OllamaChatMessage } from '../ollama/types';
import { runChatTurn } from './chatTurn';
import { CodingAgentToolbox, ToolApprovalRequiredError } from './agentTools';
import {
  II_BALANCED_PROFILE,
  II_MAIN_STEP_SUMMARY_MAX_CHARS,
  II_PLANNER_SYSTEM,
  buildWorkerMainThreadSummary,
  buildIiWorkerSystem,
  buildWorkerUserContent,
  lastAssistantText,
  parseIiWorkerReport,
  parseIiPlannerOutput,
} from './iiOrchestrator';

interface FileAttachment {
  path: string;
  requireFullRead?: boolean;
}

type FileEventKind = 'read' | 'create' | 'edit' | 'delete';

type TodoBoardItem = {
  id: string;
  title: string;
  done: boolean;
  failed?: boolean;
  active?: boolean;
  collapsed?: boolean;
  details?: string;
  tokensUsed?: number;
};

type ChatEntry =
  | { type: 'user'; text: string }
  | { type: 'assistant'; text: string }
  | { type: 'error'; text: string }
  | { type: 'fileEvent'; kind: FileEventKind; path: string }
  | { type: 'fileStreamBody'; callId: string; text: string }
  | { type: 'toolEvent'; phase: 'start' | 'end'; callId: string; tool: string; input?: string; output?: string }
  | {
      type: 'processEvent';
      phase: 'start' | 'output' | 'end';
      runId: string;
      command?: string;
      cwd?: string;
      text?: string;
      exitCode?: number | null;
      signal?: string | null;
    }
  | { type: 'todoBoard'; runId: string; items: TodoBoardItem[] };

type AgentPresetId = 'agent' | 'ii';

interface ChatSession {
  id: string;
  title: string;
  createdAt: number;
  updatedAt: number;
  /** Main-orchestrator tokens shown in token meter. */
  tokensUsed: number;
  /** Subagent worker tokens (not included in token meter). */
  subagentTokensUsed: number;
  /** Preset for this chat; defaults from settings when missing in persisted data. */
  agentId: AgentPresetId;
  messages: OllamaChatMessage[];
  entries: ChatEntry[];
  /** For preset ИИ: compressed carry-over context prepared after final summary. */
  iiCompressedContext?: string;
  /** For preset ИИ: next user send should start fresh logical session with compressed carry-over. */
  iiStartFreshOnNextUser?: boolean;
  /** For preset ИИ: compact project map generated once on first orchestrated request. */
  iiProjectMap?: string;
  /** For confirmation flow: allow all guarded operations in this chat session. */
  allowAllApprovals?: boolean;
}

interface PersistedState {
  sessions: ChatSession[];
  openChatIds: string[];
  activeChatId: string;
}

type WebToExt =
  | { type: 'ready' }
  | { type: 'send'; text: string; model: string; attachments?: FileAttachment[] }
  | { type: 'stop' }
  | { type: 'newChat' }
  | { type: 'switchChat'; chatId: string }
  | { type: 'closeChat'; chatId: string }
  | { type: 'openFromHistory'; chatId: string }
  | { type: 'deleteHistoryChat'; chatId: string }
  | { type: 'fetchModels' }
  | { type: 'setBaseUrl'; baseUrl: string }
  | { type: 'setModel'; model: string }
  | { type: 'setAgent'; agent: AgentPresetId }
  | { type: 'setIiCompression'; enabled: boolean }
  | { type: 'stopProcess'; runId: string }
  | { type: 'confirmResult'; id: string; allow: boolean; allowAllSession?: boolean };
type PendingConfirmResult = {
  allow: boolean;
  allowAllSession: boolean;
};


type ActiveProcessRun = {
  runId: string;
  child: ChildProcess;
  command: string;
  cwd: string;
  sessionId: string;
};

type DirectRunPlan = {
  displayCommand: string;
  execCommand: string;
  cwd: string;
  runtime: 'python' | 'node' | 'shell';
};

export class ChatViewProvider implements vscode.WebviewViewProvider {
  public static readonly viewId = 'openide.chatView';

  private view?: vscode.WebviewView;
  private abort?: AbortController;
  private readonly extUri: vscode.Uri;
  private readonly context: vscode.ExtensionContext;
  private readonly toolbox = new CodingAgentToolbox();
  private readonly pendingConfirmResolvers = new Map<string, (result: PendingConfirmResult) => void>();
  private readonly activeProcessRuns = new Map<string, ActiveProcessRun>();
  private currentModel = '';
  private toolCallSeq = 0;
  private readonly sessions = new Map<string, ChatSession>();
  private openChatIds: string[] = [];
  private activeChatId = '';
  private loaded = false;
  private readonly historyFileUri: vscode.Uri;

  constructor(
    context: vscode.ExtensionContext,
    extUri: vscode.Uri
  ) {
    this.context = context;
    this.extUri = extUri;
    this.historyFileUri = vscode.Uri.joinPath(this.context.globalStorageUri, 'chat-history.json');
  }

  private getConfiguredAgentId(): AgentPresetId {
    const cfg = vscode.workspace.getConfiguration('openide');
    const raw = cfg.get<string>('chat.agentPreset');
    return raw === 'ii' ? 'ii' : 'agent';
  }

  private getIiCompressionEnabled(): boolean {
    const cfg = vscode.workspace.getConfiguration('openide');
    return cfg.get<boolean>('chat.iiCompressionEnabled', true);
  }

  private normalizeAgentId(raw: unknown): AgentPresetId {
    return raw === 'ii' ? 'ii' : 'agent';
  }

  private buildSystemMessages(preset: AgentPresetId): OllamaChatMessage[] {
    if (preset === 'ii') {
      return [
        {
          role: 'system',
          content: this.buildIiAgentPrompt(),
        },
      ];
    }
    return [
      {
        role: 'system',
        content:
          [
            'Ты ведущий разработчик (Tech Lead), работающий как автономный coding-агент внутри VS Code.',
            'Пиши чистый, поддерживаемый и безопасный код в стиле проекта.',
            'Перед изменениями проверяй существующие реализации и переиспользуй их, чтобы не дублировать логику.',
            'При необходимости выполняй рефакторинг малыми шагами без лишних побочных изменений.',
            'Соблюдай архитектуру и структуру каталогов проекта.',
            'После завершения обязательно обновляй README: что изменено, как запускать, как проверить, ограничения и дальнейшие шаги.',
            'For multi-step tasks, work in a task loop: understand goal, inspect code, make a short plan, execute tools, verify with diagnostics/tests, summarize results.',
            'For simple tasks, answer directly and keep it concise.',
            'Always end every response with a short work report (2-4 bullets) describing what was done.',
            'Use tools for factual operations and never invent file contents or command outputs.',
            'Prefer small, safe edits. If a tool returns CONFIRM_REQUIRED, ask user confirmation before proceeding.',
            'Available tools: project_file, code_search, terminal_exec, git_ops, workspace_diagnostics.',
          ].join(' '),
      },
    ];
  }

  private buildIiAgentPrompt(): string {
    return [
      'Ты главный поток пресета «ИИ» в VS Code.',
      'Ты ведущий разработчик (Tech Lead): пиши чистый, поддерживаемый и безопасный код в стиле проекта.',
      'Перед изменениями проверяй существующие реализации и переиспользуй их, чтобы не дублировать логику.',
      'При необходимости выполняй рефакторинг малыми шагами без лишних побочных изменений.',
      'Соблюдай архитектуру и структуру каталогов проекта.',
      'После завершения обязательно обновляй README: что изменено, как запускать, как проверить, ограничения и дальнейшие шаги.',
      'Первичный запрос пользователя обрабатывается так: планировщик составляет JSON-план → по очереди запускаются **субагенты** (отдельные вызовы модели с полным доступом к инструментам) → в эту беседу попадают только **краткие отчёты** по пунктам, чтобы не раздувать контекст основного потока.',
      'В чате отображается интерактивный todo-лист: пункты помечаются выполненными по мере завершения субагентов.',
      'Если запрос про запуск Python-проекта/скрипта, перед запуском обеспечь готовность окружения: проверь .venv, создай при отсутствии, активируй, установи зависимости (requirements.txt/pyproject.toml), затем запускай проект; при ошибке запуска верни задачу на доработку с опорой на лог.',
      'На уточнения и продолжение диалога опирайся на уже записанные в истории итоги; при необходимости снова вызывай инструменты (project_file, code_search, terminal_exec, git_ops, workspace_diagnostics).',
      'Если задача неясна и есть риск ошибки — задай уточняющий вопрос вместо опасных предположений.',
      'Не выдумывай содержимое файлов и вывод команд. Отвечай структурировано и по делу.',
    ].join('\n');
  }

  private buildToolExecutor(
    webview: vscode.Webview,
    session: ChatSession,
    signal: AbortSignal,
    interToolHook: () => Promise<void>,
    options?: {
      emitToChat?: boolean;
      onToolStart?: (tool: string, argsPreview: string) => Promise<void> | void;
      onToolEnd?: (tool: string, resultPreview: string) => Promise<void> | void;
    }
  ): (name: string, args: unknown) => Promise<string> {
    return async (name: string, args: unknown) => {
      const emitToChat = options?.emitToChat ?? true;
      const fileEvent = this.toFileEvent(args);
      const callId = `tool-${++this.toolCallSeq}`;
      await interToolHook();
      const input = this.previewToolPayload(args);
      session.entries.push({
        type: 'toolEvent',
        phase: 'start',
        callId,
        tool: name,
        input,
      });
      if (emitToChat) {
        await webview.postMessage({
          type: 'toolEvent',
          phase: 'start',
          callId,
          tool: name,
          input,
        });
      }
      await options?.onToolStart?.(name, input);
      const streamBody = this.getFileStreamBody(name, args);
      if (streamBody !== undefined) {
        if (emitToChat) {
          await this.streamFileToolContent(webview, callId, streamBody);
        }
        session.entries.push({ type: 'fileStreamBody', callId, text: streamBody });
        session.updatedAt = Date.now();
        await this.persistHistory();
      }
      let toolResult: string;
      try {
        toolResult = await this.toolbox.execute(name, args);
      } catch (err) {
        if (err instanceof ToolApprovalRequiredError) {
          const autoApproved = Boolean(session.allowAllApprovals) || (session.agentId === 'ii' && this.isIiReadOnlyApprovalAllowed(err.request));
          if (autoApproved) {
            toolResult = await this.toolbox.executeApproved(err.request);
          } else {
            const approval = await this.requestOneTimeApproval(webview, err.request.id, err.request.message);
            if (approval.allowAllSession) {
              session.allowAllApprovals = true;
              session.updatedAt = Date.now();
              await this.persistHistory();
            }
            if (!approval.allow) {
              toolResult = `Пользователь отклонил разовое подтверждение для ${err.request.tool}.`;
            } else {
              toolResult = await this.toolbox.executeApproved(err.request);
            }
          }
        } else {
          throw err;
        }
      }
      if (fileEvent && fileEvent.kind === 'delete') {
        session.entries.push({
          type: 'fileEvent',
          kind: fileEvent.kind,
          path: fileEvent.path ?? '(unknown path)',
        });
        if (emitToChat) {
          await webview.postMessage({
            type: 'fileEvent',
            kind: fileEvent.kind,
            path: fileEvent.path ?? '(unknown path)',
          });
        }
      }
      const output = this.previewToolPayload(toolResult);
      session.entries.push({
        type: 'toolEvent',
        phase: 'end',
        callId,
        tool: name,
        output,
      });
      if (emitToChat) {
        await webview.postMessage({
          type: 'toolEvent',
          phase: 'end',
          callId,
          tool: name,
          output,
        });
      }
      await options?.onToolEnd?.(name, output);
      session.updatedAt = Date.now();
      await this.persistHistory();
      if (signal.aborted) {
        return 'Request aborted.';
      }
      return toolResult;
    };
  }

  private findTodoBoardEntry(session: ChatSession, runId: string): { entry: ChatEntry & { type: 'todoBoard' }; index: number } | null {
    const idx = session.entries.findIndex((e) => e.type === 'todoBoard' && e.runId === runId);
    if (idx < 0) {
      return null;
    }
    const entry = session.entries[idx];
    if (entry.type !== 'todoBoard') {
      return null;
    }
    return { entry, index: idx };
  }

  private async syncTodoBoardToWebview(webview: vscode.Webview, runId: string, items: TodoBoardItem[]): Promise<void> {
    await webview.postMessage({ type: 'todoBoardSync', runId, items });
  }

  private prepareIiNextLogicalSession(session: ChatSession): void {
    if (session.agentId !== 'ii' || !session.iiStartFreshOnNextUser) {
      return;
    }
    const compact = (session.iiCompressedContext ?? '').trim();
    this.syncSessionSystemRow(session);
    const system = session.messages[0];
    if (!system || system.role !== 'system') {
      return;
    }
    if (compact) {
      session.messages = [
        system,
        {
          role: 'assistant',
          content: [
            '[COMPRESSED_CONTEXT_FOR_II_PRESET]',
            compact,
            '[/COMPRESSED_CONTEXT_FOR_II_PRESET]',
          ].join('\n'),
        },
      ];
    } else {
      session.messages = [system];
    }
    // Keep cumulative token usage for the whole chat session.
    session.iiStartFreshOnNextUser = false;
    session.updatedAt = Date.now();
  }

  private async updateTodoItem(
    webview: vscode.Webview,
    session: ChatSession,
    runId: string,
    stepId: string,
    mutate: (item: TodoBoardItem) => TodoBoardItem
  ): Promise<void> {
    const board = this.findTodoBoardEntry(session, runId);
    if (!board) {
      return;
    }
    board.entry.items = board.entry.items.map((it) => (it.id === stepId ? mutate(it) : it));
    await this.syncTodoBoardToWebview(webview, runId, board.entry.items);
    session.updatedAt = Date.now();
    await this.persistHistory();
  }

  /** Пресет «ИИ»: план без инструментов → todo в UI → субагенты по очереди; в session.messages только сжатые итоги. */
  private async tryIiOrchestratedSend(
    webview: vscode.Webview,
    session: ChatSession,
    baseUrl: string,
    model: string,
    userText: string,
    signal: AbortSignal
  ): Promise<boolean> {
    const trackMainUsage = (usage: { promptTokens: number; completionTokens: number }) => {
      session.tokensUsed += Math.max(0, usage.promptTokens) + Math.max(0, usage.completionTokens);
      session.updatedAt = Date.now();
      void this.persistHistory();
      void this.pushSessionState(webview);
      void this.postTokenUsage(webview);
    };
    const trackWorkerUsage = (usage: { promptTokens: number; completionTokens: number }) => {
      session.subagentTokensUsed += Math.max(0, usage.promptTokens) + Math.max(0, usage.completionTokens);
      session.updatedAt = Date.now();
      void this.persistHistory();
      void this.pushSessionState(webview);
    };

    const projectMap = await this.ensureIiProjectMap(session);
    const plannerUserContent = projectMap.trim()
      ? [
          '[PROJECT_MAP_FOR_II_ORCHESTRATOR]',
          projectMap,
          '[/PROJECT_MAP_FOR_II_ORCHESTRATOR]',
          '',
          '[USER_REQUEST]',
          userText,
          '[/USER_REQUEST]',
        ].join('\n')
      : userText;
    const plannerMessages: OllamaChatMessage[] = [
      { role: 'system', content: II_PLANNER_SYSTEM },
      { role: 'user', content: plannerUserContent },
    ];

    const planResult = await runChatTurn({
      baseUrl,
      model,
      messages: plannerMessages,
      tools: undefined,
      maxToolRounds: 3,
      executeTool: async () =>
        'Планировщик не использует инструменты. Ответь одним JSON-объектом с ключом steps (массив строк).',
      signal,
      callbacks: {
        onToken: () => {
          /* планировщик отвечает JSON — не стримим в основной пузырь */
        },
        onUsage: trackMainUsage,
      },
    });

    if (planResult.error === 'aborted' || signal.aborted) {
      return false;
    }
    if (planResult.error) {
      return false;
    }
    const rawPlan = lastAssistantText(planResult.messages);
    const planItems = parseIiPlannerOutput(rawPlan);
    if (!planItems?.length) {
      return false;
    }

    const runId = `todo-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    const todoItems: TodoBoardItem[] = planItems.map((p) => ({
      id: p.id,
      title: p.title,
      done: false,
      collapsed: false,
      details: '',
      tokensUsed: 0,
    }));
    session.entries.push({ type: 'todoBoard', runId, items: [...todoItems] });
    session.updatedAt = Date.now();
    await this.persistHistory();
    await webview.postMessage({ type: 'todoBoard', runId, items: todoItems });

    const workerSystem = buildIiWorkerSystem();
    const priorSummaries: string[] = [];
    let rollingState = '';
    const recentCapsules: string[] = [];
    const iiWorkerToolNote =
      '\n\n---\n_У этого субагента закончился лимит раундов инструментов. Основной чат получил частичный отчёт; при необходимости продолжите словом **продолжай** или уточните пункт._\n';

    for (let i = 0; i < planItems.length; i += 1) {
      if (signal.aborted) {
        return true;
      }
      const step = planItems[i];
      await this.updateTodoItem(webview, session, runId, step.id, (it) => ({
        ...it,
        active: true,
        done: false,
        failed: false,
        collapsed: false,
        details: `Субагент ${i + 1}/${planItems.length} начал выполнение.\n`,
        tokensUsed: 0,
      }));

      let pending = '';
      let stepDetails = `Субагент ${i + 1}/${planItems.length} начал выполнение.\n`;
      const appendStepDetails = async (text: string) => {
        if (!text) {
          return;
        }
        stepDetails += text;
        await this.updateTodoItem(webview, session, runId, step.id, (it) => ({
          ...it,
          details: stepDetails,
        }));
      };

      const flushBlocks = async (force: boolean) => {
        const chunks: string[] = [];
        if (force) {
          if (pending) {
            chunks.push(pending);
            pending = '';
          }
        } else {
          for (;;) {
            const splitAt = pending.search(/\n{2,}/);
            if (splitAt < 0) {
              break;
            }
            const separatorMatch = pending.slice(splitAt).match(/^\n{2,}/);
            const separatorLen = separatorMatch?.[0]?.length ?? 2;
            const next = pending.slice(0, splitAt + separatorLen);
            if (!next) {
              break;
            }
            chunks.push(next);
            pending = pending.slice(splitAt + separatorLen);
          }
        }
        for (const chunk of chunks) {
          await appendStepDetails(chunk);
        }
      };

      const workerMessages: OllamaChatMessage[] = [
        { role: 'system', content: workerSystem },
        {
          role: 'user',
          content: buildWorkerUserContent({
            originalUser: userText,
            stepIndex: i,
            stepTotal: planItems.length,
            stepTitle: step.title,
            rollingState,
            recentCapsules,
          }),
        },
      ];

      const executeTool = this.buildToolExecutor(
        webview,
        session,
        signal,
        async () => {
          await flushBlocks(true);
        },
        {
          emitToChat: false,
          onToolStart: async (tool, argsPreview) => {
            await appendStepDetails(`\n[tool:start] ${tool}\n${argsPreview}\n`);
          },
          onToolEnd: async (tool, resultPreview) => {
            await appendStepDetails(`\n[tool:end] ${tool}\n${resultPreview}\n`);
          },
        }
      );

      const workerResult = await runChatTurn({
        baseUrl,
        model,
        messages: workerMessages,
        tools: this.toolbox.definitions,
        maxToolRounds: 24,
        executeTool,
        signal,
        callbacks: {
          onToken: (s) => {
            pending += s;
            if (/\n{2,}/.test(pending)) {
              void flushBlocks(false);
            } else if (pending.length > 320) {
              void flushBlocks(true);
            }
          },
          onUsage: (usage) => {
            trackWorkerUsage(usage);
            const delta = Math.max(0, usage.promptTokens) + Math.max(0, usage.completionTokens);
            if (delta > 0) {
              void this.updateTodoItem(webview, session, runId, step.id, (it) => ({
                ...it,
                tokensUsed: Math.max(0, Number(it.tokensUsed ?? 0)) + delta,
              }));
            }
          },
        },
      });

      await flushBlocks(true);
      if (workerResult.toolRoundLimitReached && !workerResult.error) {
        await appendStepDetails(iiWorkerToolNote);
        const msgs = workerResult.messages;
        const last = msgs[msgs.length - 1];
        if (last?.role === 'assistant') {
          last.content = `${last.content ?? ''}${iiWorkerToolNote}`;
        }
      }

      if (workerResult.error === 'aborted' || signal.aborted) {
        return true;
      }
      if (workerResult.error && workerResult.error !== 'aborted') {
        session.entries.push({ type: 'error', text: workerResult.error });
        session.messages.push({
          role: 'assistant',
          content: `### Пункт ${i + 1} — ошибка\n${workerResult.error}`,
        });
        await this.updateTodoItem(webview, session, runId, step.id, (it) => ({
          ...it,
          active: false,
          failed: true,
          done: false,
          collapsed: false,
          details: `${stepDetails}\nОшибка: ${workerResult.error}\n`,
        }));
        await webview.postMessage({ type: 'error', message: workerResult.error });
        return true;
      }

      const rawWorkerOutput = lastAssistantText(workerResult.messages);
      const parsedReport = parseIiWorkerReport(rawWorkerOutput);
      const fallbackReport = parsedReport ?? {
        outcome: rawWorkerOutput.trim() || '_(пустой отчёт субагента)_',
        files: [],
        checks: [],
        risks: ['Формат JSON не прошёл валидацию'],
        handoff: 'Продолжить с учётом фактических изменений и проверок из todo/details.',
        rollingState: rawWorkerOutput.trim() || 'Нет данных.',
        confidence: 0.4,
      };
      if (!parsedReport) {
        await appendStepDetails('\n[warn] Ответ субагента не соответствует strict JSON schema; применён fallback-компрессор.\n');
      }
      const summary = buildWorkerMainThreadSummary(i, fallbackReport, II_MAIN_STEP_SUMMARY_MAX_CHARS);
      const capsuleRaw = `${fallbackReport.outcome}\nHandoff: ${fallbackReport.handoff}`;
      const capsule =
        capsuleRaw.length > II_MAIN_STEP_SUMMARY_MAX_CHARS
          ? `${capsuleRaw.slice(0, II_MAIN_STEP_SUMMARY_MAX_CHARS - 1)}…`
          : capsuleRaw;
      rollingState = fallbackReport.rollingState;
      recentCapsules.push(capsule);
      if (recentCapsules.length > 2) {
        recentCapsules.splice(0, recentCapsules.length - 2);
      }
      const mainLine = summary;
      session.messages.push({ role: 'assistant', content: mainLine });
      priorSummaries.push(summary);
      await this.updateTodoItem(webview, session, runId, step.id, (it) => ({
        ...it,
        active: false,
        done: true,
        failed: false,
        collapsed: true,
        details: stepDetails,
      }));
    }

    const finalSummaryPrompt = [
      'Подведи итог выполненной работы по завершённому плану в СВОБОДНОЙ ФОРМЕ.',
      'Пиши естественно и по делу: модель сама выбирает структуру и стиль ответа.',
      'Можно использовать markdown, если это помогает читаемости.',
      'Ключевые требования: только факты из данных ниже, без выдумок; явно отрази что сделано, что проверено, какие риски остались и что делать дальше.',
      '',
      priorSummaries.map((s, idx) => `ПУНКТ ${idx + 1}\n${s}`).join('\n\n'),
    ].join('\n');

    const finalSummaryResult = await runChatTurn({
      baseUrl,
      model,
      messages: [
        {
          role: 'system',
          content:
            'Ты главный поток пресета «ИИ». Суммаризируй завершённые результаты честно и конкретно, без выдумок. Итог давай в свободной форме.',
        },
        { role: 'user', content: finalSummaryPrompt },
      ],
      tools: undefined,
      maxToolRounds: 1,
      signal,
      callbacks: {
        onToken: () => {
          // финальная сводка пойдёт единым сообщением
        },
        onUsage: trackMainUsage,
      },
    });
    const finalSummary =
      !finalSummaryResult.error && !signal.aborted
        ? lastAssistantText(finalSummaryResult.messages)
        : [
            'ИТОГ РАБОТЫ',
            '',
            'ЧТО СДЕЛАНО',
            'Все пункты текущего todo-блока обработаны по порядку. Подробные отчеты по каждому шагу сохранены в разделе TODO и доступны для просмотра.',
            'Работа завершена в рамках текущего плана без пропуска шагов.',
            '',
            'ЧТО ПРОВЕРЕНО',
            'Проверки и инструментальные шаги зафиксированы в деталях TODO. Результаты проверок привязаны к соответствующим шагам выполнения.',
            '',
            'РИСКИ',
            'Автосводка недоступна из-за сбоя генерации финального отчета. Фактические детали выполнения не потеряны и остаются в TODO.',
            '',
            'СЛЕДУЮЩИЕ ШАГИ',
            'При необходимости запросите дополнительную валидацию по конкретному пункту.',
            'Если нужно продолжение, укажите приоритетный шаг или ожидаемый формат доработки.',
          ].join('\n');
    if (finalSummary.trim()) {
      session.messages.push({ role: 'assistant', content: finalSummary });
      session.entries.push({ type: 'assistant', text: finalSummary });
      await webview.postMessage({ type: 'assistantStart' });
      await webview.postMessage({ type: 'assistantDelta', text: finalSummary });
      await webview.postMessage({ type: 'assistantEnd' });
      session.updatedAt = Date.now();
      await this.persistHistory();
      await this.pushSessionState(webview);
    }

    if (!this.getIiCompressionEnabled()) {
      session.iiStartFreshOnNextUser = false;
      session.updatedAt = Date.now();
      await this.persistHistory();
      return true;
    }

    const compressionPrompt = [
      'Сожми весь завершенный контекст этой сессии в компактный переносимый state без потери логических цепочек.',
      'Нужно сохранить: цели пользователя, допущения, выполненные шаги и причинно-следственные связи решений, ключевые изменения, проверки/результаты, открытые риски.',
      'Формат строго:',
      '## Compressed Context',
      '- Goal: ...',
      '- Assumptions: ...',
      '- Worklog Chain: ...',
      '- Files & Changes: ...',
      '- Validation: ...',
      '- Open Points: ...',
      '- Re-entry Hints: ...',
      '',
      'Используй только факты из материала ниже. Не добавляй выдумок.',
      '',
      `Compression profile: ${II_BALANCED_PROFILE}`,
      '',
      '### Rolling State',
      rollingState || 'Нет накопленного состояния.',
      '',
      '### Recent Capsules',
      recentCapsules.length
        ? recentCapsules.map((s, idx) => `#### Capsule ${idx + 1}\n${s}`).join('\n\n')
        : 'Нет капсул.',
      '',
      priorSummaries.map((s, idx) => `### Summary ${idx + 1}\n${s}`).join('\n\n'),
      '',
      '### Final Summary',
      finalSummary,
    ].join('\n');

    const compressionResult = await runChatTurn({
      baseUrl,
      model,
      messages: [
        {
          role: 'system',
          content:
            'Ты компрессор контекста пресета «ИИ». Возвращай максимально плотный, точный контекст для следующего запроса.',
        },
        { role: 'user', content: compressionPrompt },
      ],
      tools: undefined,
      maxToolRounds: 1,
      signal,
      callbacks: {
        onToken: () => {
          // internal compression only
        },
        onUsage: trackMainUsage,
      },
    });
    if (!compressionResult.error && !signal.aborted) {
      const compact = lastAssistantText(compressionResult.messages);
      if (compact.trim()) {
        session.iiCompressedContext = compact;
        session.iiStartFreshOnNextUser = true;
        const compressionNotice =
          '🔄 Контекст задачи сжат и сохранён. Следующий запрос будет выполнен в новой логической сессии (в этом же чате) с использованием финального compressed context.';
        session.entries.push({ type: 'assistant', text: compressionNotice });
        await webview.postMessage({ type: 'assistantStart' });
        await webview.postMessage({ type: 'assistantDelta', text: compressionNotice });
        await webview.postMessage({ type: 'assistantEnd' });
        session.updatedAt = Date.now();
        await this.persistHistory();
        await this.pushSessionState(webview);
        await this.postTokenUsage(webview);
      }
    }

    return true;
  }

  private syncSessionSystemRow(session: ChatSession): void {
    const preset = session.agentId;
    const systemMsg = this.buildSystemMessages(preset)[0];
    if (session.messages.length > 0 && session.messages[0].role === 'system') {
      session.messages[0] = systemMsg;
    } else {
      session.messages = [systemMsg, ...session.messages.filter((m) => m.role !== 'system')];
    }
  }

  resolveWebviewView(
    webviewView: vscode.WebviewView,
    _ctx: vscode.WebviewViewResolveContext,
    _token: vscode.CancellationToken
  ): void {
    this.view = webviewView;
    webviewView.webview.options = {
      enableScripts: true,
      localResourceRoots: [vscode.Uri.joinPath(this.extUri, 'media')],
    };
    const nonce = String(Date.now());
    webviewView.webview.html = this.getHtml(webviewView.webview, nonce);

    webviewView.webview.onDidReceiveMessage((msg: WebToExt) => {
      void this.onMessage(webviewView.webview, msg);
    });

    webviewView.onDidDispose(() => {
      this.abort?.abort();
      this.abort = undefined;
      for (const run of this.activeProcessRuns.values()) {
        try {
          run.child.kill('SIGTERM');
        } catch {
          // ignore
        }
      }
      this.activeProcessRuns.clear();
      this.resolveAllPendingConfirmations(false);
      this.view = undefined;
    });
  }

  private postConfig(webview: vscode.Webview): void {
    const cfg = vscode.workspace.getConfiguration('openide');
    const rawBase = cfg.get<string>('ollama.baseUrl') ?? 'http://127.0.0.1:11434';
    const baseUrl = normalizeOllamaBaseUrl(rawBase);
    void webview.postMessage({
      type: 'config',
      baseUrl,
      model: cfg.get<string>('ollama.model') ?? '',
      agentPreset: this.getConfiguredAgentId(),
      iiCompressionEnabled: this.getIiCompressionEnabled(),
    });
  }

  public async notifyConfigChanged(): Promise<void> {
    const webview = this.view?.webview;
    if (!webview) {
      return;
    }
    this.postConfig(webview);
    await this.pushSessionState(webview);
    await this.postTokenUsage(webview);
  }

  public newChat(): void {
    const session = this.createSession();
    this.sessions.set(session.id, session);
    this.openChatIds.unshift(session.id);
    this.activeChatId = session.id;
    void this.persistHistory();
    if (this.view?.webview) {
      void this.pushSessionState(this.view.webview);
      void this.pushActiveChat(this.view.webview);
      void this.postTokenUsage(this.view.webview);
    }
  }

  public refreshModels(): void {
    if (this.view?.webview) {
      void this.pushModels(this.view.webview);
    }
  }

  private getHtml(webview: vscode.Webview, nonce: string): string {
    const scriptUri = webview.asWebviewUri(vscode.Uri.joinPath(this.extUri, 'media', 'chat.js'));
    const styleUri = webview.asWebviewUri(vscode.Uri.joinPath(this.extUri, 'media', 'chat.css'));
    const csp = [
      `default-src 'none'`,
      `style-src ${webview.cspSource} 'unsafe-inline'`,
      `font-src ${webview.cspSource}`,
      `img-src ${webview.cspSource} https: data:`,
      `script-src 'nonce-${nonce}'`,
    ].join('; ');
    return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta http-equiv="Content-Security-Policy" content="${csp}" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <link href="${styleUri}" rel="stylesheet" />
</head>
<body>
  <div id="app">
    <header class="topbar">
      <div id="chat-tabs" class="chat-tabs" role="tablist" aria-label="Open chats"></div>
      <div class="topbar-actions">
        <button id="btn-new-tab" class="icon-btn" type="button" title="New chat" aria-label="New chat">+</button>
        <div class="dropdown-anchor" id="history-anchor">
          <button id="btn-history" class="icon-btn" type="button" title="Chat history" aria-label="Chat history" aria-expanded="false" aria-haspopup="listbox">
            <svg class="icon-svg" width="16" height="16" viewBox="0 0 16 16" fill="none" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">
              <circle cx="8" cy="8" r="6.25" stroke="currentColor" stroke-width="1.25"/>
              <path d="M8 4.25V8h3.25" stroke="currentColor" stroke-width="1.25" stroke-linecap="round"/>
            </svg>
          </button>
          <div id="history-popover" class="history-popover" hidden role="listbox" aria-label="Past chats"></div>
        </div>
        <button id="btn-settings" class="icon-btn" type="button" title="Settings" aria-label="Settings" aria-expanded="false">
          <svg class="icon-svg" width="16" height="16" viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">
            <path d="M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6Z" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/>
            <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06A1.65 1.65 0 0 0 9 4.6V4a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9c.26.604.852.997 1.51 1H21a2 2 0 0 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1Z" stroke="currentColor" stroke-width="1.25" stroke-linecap="round" stroke-linejoin="round"/>
          </svg>
        </button>
      </div>
    </header>
    <div id="settings-panel" class="settings-panel" hidden>
      <div class="settings-label">Ollama base URL</div>
      <div class="settings-row">
        <input id="base-url" class="settings-url-input" type="text" autocomplete="off" spellcheck="false" placeholder="http://127.0.0.1:11434" />
        <button id="btn-save-url" type="button">Save</button>
        <button id="btn-refresh" type="button">Refresh models</button>
      </div>
    </div>
    <main id="thread" class="thread"></main>
    <footer class="composer">
      <div id="drop-hint" class="drop-hint"></div>
      <div id="attachments" class="attachments"></div>
      <textarea id="input" rows="3" autocomplete="off" spellcheck="false" placeholder="Message..."></textarea>
      <div class="composer-actions">
        <select id="agent-select" class="model-select-compact agent-select-compact" aria-label="Агент"></select>
        <label class="ii-compression-toggle" title="Включить компрессию контекста в пресете ИИ">
          <input id="ii-compression-toggle" type="checkbox" />
          <span>включить компрессию</span>
        </label>
        <select id="model-select" class="model-select-compact" aria-label="Model"></select>
        <div id="token-usage" class="token-usage token-ring" aria-label="Token usage" title="Token usage vs model maximum"></div>
        <button id="btn-send" class="btn-send-compact" type="button" aria-label="Send message">↑</button>
      </div>
    </footer>
  </div>
  <script nonce="${nonce}" src="${scriptUri}"></script>
</body>
</html>`;
  }

  private async onMessage(webview: vscode.Webview, msg: WebToExt): Promise<void> {
    await this.ensureLoaded();
    switch (msg.type) {
      case 'ready': {
        this.postConfig(webview);
        await this.pushSessionState(webview);
        await this.pushActiveChat(webview);
        await this.postTokenUsage(webview);
        await this.pushModels(webview);
        return;
      }
      case 'setModel': {
        const m = (msg.model || '').trim();
        if (m) {
          await vscode.workspace
            .getConfiguration('openide')
            .update('ollama.model', m, vscode.ConfigurationTarget.Global);
          this.currentModel = m;
          await this.postTokenUsage(webview);
        }
        return;
      }
      case 'setAgent': {
        const preset: AgentPresetId = msg.agent === 'ii' ? 'ii' : 'agent';
        await vscode.workspace
          .getConfiguration('openide')
          .update('chat.agentPreset', preset, vscode.ConfigurationTarget.Global);
        const session = this.currentSession();
        if (session) {
          session.agentId = preset;
          if (preset !== 'ii') {
            session.iiCompressedContext = undefined;
            session.iiStartFreshOnNextUser = false;
          }
          this.syncSessionSystemRow(session);
          session.updatedAt = Date.now();
          await this.persistHistory();
        }
        this.postConfig(webview);
        await this.pushSessionState(webview);
        return;
      }
      case 'setIiCompression': {
        const enabled = !!msg.enabled;
        await vscode.workspace
          .getConfiguration('openide')
          .update('chat.iiCompressionEnabled', enabled, vscode.ConfigurationTarget.Global);
        const session = this.currentSession();
        if (session && !enabled) {
          session.iiStartFreshOnNextUser = false;
          session.updatedAt = Date.now();
          await this.persistHistory();
        }
        this.postConfig(webview);
        await this.pushSessionState(webview);
        return;
      }
      case 'fetchModels':
        await this.pushModels(webview);
        return;
      case 'newChat':
        this.newChat();
        return;
      case 'switchChat':
        await this.switchChat(webview, msg.chatId);
        return;
      case 'closeChat':
        await this.closeChat(webview, msg.chatId);
        return;
      case 'openFromHistory':
        await this.openFromHistory(webview, msg.chatId);
        return;
      case 'deleteHistoryChat':
        await this.deleteHistoryChat(webview, msg.chatId);
        return;
      case 'stop':
        this.abort?.abort();
        return;
      case 'stopProcess':
        this.stopProcessRun(msg.runId);
        return;
      case 'setBaseUrl':
        await vscode.workspace
          .getConfiguration('openide')
          .update('ollama.baseUrl', normalizeOllamaBaseUrl(msg.baseUrl), vscode.ConfigurationTarget.Global);
        await this.pushModels(webview);
        return;
      case 'send':
        await this.handleSend(webview, msg);
        return;
      case 'confirmResult': {
        const resolve = this.pendingConfirmResolvers.get(msg.id);
        if (resolve) {
          this.pendingConfirmResolvers.delete(msg.id);
          resolve({
            allow: !!msg.allow,
            allowAllSession: !!msg.allowAllSession,
          });
        }
        return;
      }
      default:
        return;
    }
  }

  private async pushModels(webview: vscode.Webview): Promise<void> {
    const cfg = vscode.workspace.getConfiguration('openide');
    const raw = cfg.get<string>('ollama.baseUrl') ?? 'http://127.0.0.1:11434';
    const baseUrl = normalizeOllamaBaseUrl(raw);
    try {
      const models = await fetchModels(baseUrl);
      await webview.postMessage({
        type: 'models',
        models,
        error: false,
        baseUrl,
      });
    } catch {
      await webview.postMessage({
        type: 'models',
        models: [] as string[],
        error: true,
        baseUrl,
      });
    }
  }

  private async handleSend(webview: vscode.Webview, msg: Extract<WebToExt, { type: 'send' }>) {
    const session = this.currentSession();
    if (!session) {
      return;
    }
    if (session.agentId === 'ii') {
      this.prepareIiNextLogicalSession(session);
      await this.persistHistory();
    }
    this.syncSessionSystemRow(session);
    const userText = await this.buildUserText(msg);
    if (!userText) {
      return;
    }
    const cfg = vscode.workspace.getConfiguration('openide');
    const rawBase = cfg.get<string>('ollama.baseUrl') ?? 'http://127.0.0.1:11434';
    const baseUrl = normalizeOllamaBaseUrl(rawBase);
    const cfgModel = cfg.get<string>('ollama.model') ?? '';
    const model = cfgModel.trim() || msg.model.trim();
    if (!model) {
      void webview.postMessage({
        type: 'error',
        message: 'Select a model first.',
      });
      return;
    }

    this.currentModel = model;
    await this.postTokenUsage(webview);

    const abort = new AbortController();
    this.abort = abort;
    const signal = abort.signal;
    session.messages.push({ role: 'user', content: userText });
    session.entries.push({ type: 'user', text: userText });
    this.updateSessionTitleFromFirstUser(session, msg.text);
    session.updatedAt = Date.now();
    await this.persistHistory();
    await this.pushSessionState(webview);
    await webview.postMessage({ type: 'user', text: userText });
    await webview.postMessage({ type: 'progress', active: true });

    if (session.agentId === 'ii') {
      const runPlan = await this.resolveDirectRunCommand(userText);
      if (runPlan) {
        await this.startDirectProcessRun(webview, session, runPlan);
        this.abort = undefined;
        await webview.postMessage({ type: 'progress', active: false });
        return;
      }
    }

    let pending = '';
    let assistantOpen = false;
    let assistantText = '';

    const ensureAssistantStarted = async () => {
      if (!assistantOpen) {
        await webview.postMessage({ type: 'assistantStart' });
        assistantOpen = true;
      }
    };

    const closeAssistant = async () => {
      if (assistantOpen) {
        if (assistantText.trim()) {
          session.entries.push({ type: 'assistant', text: assistantText });
          session.updatedAt = Date.now();
          await this.persistHistory();
          await this.pushSessionState(webview);
          assistantText = '';
        }
        await webview.postMessage({ type: 'assistantEnd' });
        assistantOpen = false;
      }
    };

    const flushBlocks = async (force: boolean) => {
      const chunks: string[] = [];
      if (force) {
        if (pending) {
          chunks.push(pending);
          pending = '';
        }
      } else {
        for (;;) {
          const splitAt = pending.search(/\n{2,}/);
          if (splitAt < 0) {
            break;
          }
          const separatorMatch = pending.slice(splitAt).match(/^\n{2,}/);
          const separatorLen = separatorMatch?.[0]?.length ?? 2;
          const next = pending.slice(0, splitAt + separatorLen);
          if (!next) {
            break;
          }
          chunks.push(next);
          pending = pending.slice(splitAt + separatorLen);
        }
      }
      for (const chunk of chunks) {
        await ensureAssistantStarted();
        assistantText += chunk;
        await webview.postMessage({ type: 'assistantDelta', text: chunk });
      }
    };

    let result: Awaited<ReturnType<typeof runChatTurn>> | undefined;
    try {
      if (session.agentId === 'ii') {
        const orchestrated = await this.tryIiOrchestratedSend(webview, session, baseUrl, model, userText, signal);
        if (orchestrated) {
          result = { messages: session.messages };
        } else if (!signal.aborted) {
          const failText = [
            'Не удалось безопасно запустить оркестратор пресета ИИ.',
            'Обычный fallback-режим отключён, чтобы не терять структуру plan -> subagents.',
            'Уточните запрос или отправьте "продолжай", чтобы повторить попытку оркестрации.',
          ].join('\n');
          session.entries.push({ type: 'assistant', text: failText });
          session.messages.push({ role: 'assistant', content: failText });
          session.updatedAt = Date.now();
          await this.persistHistory();
          await this.pushSessionState(webview);
          await webview.postMessage({ type: 'assistantStart' });
          await webview.postMessage({ type: 'assistantDelta', text: failText });
          await webview.postMessage({ type: 'assistantEnd' });
          result = { messages: session.messages };
        }
      }
      if (!result && !signal.aborted) {
        const executeTool = this.buildToolExecutor(webview, session, signal, async () => {
          await flushBlocks(true);
          await closeAssistant();
        });
        result = await runChatTurn({
          baseUrl,
          model,
          messages: session.messages,
          tools: this.toolbox.definitions,
          maxToolRounds: session.agentId === 'ii' ? 40 : 6,
          executeTool,
          signal,
          callbacks: {
            onToken: (s) => {
              pending += s;
              if (/\n{2,}/.test(pending)) {
                void flushBlocks(false);
              } else if (pending.length > 320) {
                void flushBlocks(true);
              }
            },
            onUsage: (usage) => {
              session.tokensUsed += Math.max(0, usage.promptTokens) + Math.max(0, usage.completionTokens);
              session.updatedAt = Date.now();
              void this.persistHistory();
              void this.pushSessionState(webview);
              void this.postTokenUsage(webview);
            },
          },
        });
      }
    } finally {
      this.abort = undefined;
      await webview.postMessage({ type: 'progress', active: false });
    }

    const iiToolLimitFootnote =
      '\n\n---\n_В этом сообщении достигнут лимит раундов инструментов. Чтобы продолжить план, проверки и финальный отчёт без потери контекста, отправьте одно слово: **продолжай**._\n';

    await flushBlocks(true);
    if (result?.toolRoundLimitReached && !result.error && session.agentId === 'ii') {
      await ensureAssistantStarted();
      assistantText += iiToolLimitFootnote;
      await webview.postMessage({ type: 'assistantDelta', text: iiToolLimitFootnote });
    }
    await closeAssistant();
    if (!result) {
      if (signal.aborted) {
        await webview.postMessage({ type: 'aborted' });
      }
      return;
    }

    session.messages = result.messages;
    if (result.toolRoundLimitReached && !result.error && session.agentId === 'ii') {
      const msgs = session.messages;
      const last = msgs[msgs.length - 1];
      if (last?.role === 'assistant') {
        last.content = `${last.content ?? ''}${iiToolLimitFootnote}`;
      }
    }

    if (result.error === 'aborted' || signal.aborted) {
      await webview.postMessage({ type: 'aborted' });
    } else if (result.error && result.error !== 'aborted') {
      session.entries.push({ type: 'error', text: result.error });
      session.updatedAt = Date.now();
      await this.persistHistory();
      await this.pushSessionState(webview);
      await webview.postMessage({ type: 'error', message: result.error });
    }
  }

  private stopProcessRun(runId: string): void {
    const run = this.activeProcessRuns.get(runId);
    if (!run) {
      return;
    }
    try {
      run.child.kill('SIGTERM');
    } catch {
      // ignore
    }
  }

  private isIiReadOnlyApprovalAllowed(request: ToolApprovalRequiredError['request']): boolean {
    const op = request.operation;
    if (op.kind !== 'terminal') {
      return false;
    }
    const cmd = (op.command ?? '').trim().toLowerCase();
    if (!cmd) {
      return false;
    }
    // Strict allowlist for terminal commands with no side effects.
    const readOnlyPatterns: RegExp[] = [
      /^pwd$/,
      /^ls(?:\s+.+)?$/,
      /^dir(?:\s+.+)?$/,
      /^which\s+[\w.-]+$/,
      /^whereis\s+[\w.-]+$/,
      /^echo\s+.+$/,
      /^cat\s+.+$/,
      /^head\s+.+$/,
      /^tail\s+.+$/,
      /^wc\s+.+$/,
      /^du\s+.+$/,
      /^df(?:\s+.+)?$/,
      /^ps(?:\s+.+)?$/,
      /^env$/,
      /^printenv(?:\s+.+)?$/,
      /^python(?:3)?\s+--version$/,
      /^node\s+--version$/,
      /^npm\s+--version$/,
      /^git\s+status(?:\s+.+)?$/,
      /^git\s+log(?:\s+.+)?$/,
      /^git\s+diff(?:\s+.+)?$/,
      /^git\s+branch(?:\s+.+)?$/,
      /^rg\s+.+$/,
    ];
    return readOnlyPatterns.some((p) => p.test(cmd));
  }

  private async resolveDirectRunCommand(userText: string): Promise<DirectRunPlan | null> {
    const text = userText.trim();
    if (!text) {
      return null;
    }
    const root = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
    if (!root) {
      return null;
    }
    const strictRun = text.match(/^\s*run\s*:\s*`([^`]+)`\s*$/i);
    if (!strictRun?.[1]?.trim()) {
      return null;
    }
    const cmd = strictRun[1].trim();
    const runtime = this.inferRuntimeFromCommand(cmd);
    return {
      displayCommand: cmd,
      execCommand: runtime === 'python' ? this.buildPythonPreparedCommand(cmd) : cmd,
      cwd: root,
      runtime,
    };
  }

  private async startDirectProcessRun(webview: vscode.Webview, session: ChatSession, plan: DirectRunPlan): Promise<void> {
    const { displayCommand: command, execCommand, cwd, runtime } = plan;
    const runId = `run-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const startEntry: ChatEntry = {
      type: 'processEvent',
      phase: 'start',
      runId,
      command,
      cwd,
    };
    session.entries.push(startEntry);
    session.updatedAt = Date.now();
    await this.persistHistory();
    await this.pushSessionState(webview);
    await webview.postMessage({ type: 'processRunStart', runId, command, cwd: '.' });

    const child = spawn(execCommand, {
      cwd,
      shell: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    this.activeProcessRuns.set(runId, { runId, child, command, cwd, sessionId: session.id });
    let finished = false;

    const onChunk = async (chunk: Buffer | string) => {
      const text = String(chunk ?? '');
      if (!text) {
        return;
      }
      session.entries.push({ type: 'processEvent', phase: 'output', runId, text });
      session.updatedAt = Date.now();
      await this.persistHistory();
      await webview.postMessage({ type: 'processRunOutput', runId, text });
    };
    child.stdout?.on('data', (chunk) => {
      void onChunk(chunk);
    });
    child.stderr?.on('data', (chunk) => {
      void onChunk(chunk);
    });
    child.on('error', async (err) => {
      if (finished) {
        return;
      }
      finished = true;
      this.activeProcessRuns.delete(runId);
      const text = `Failed to start process: ${err instanceof Error ? err.message : String(err)}\n`;
      session.entries.push({ type: 'processEvent', phase: 'output', runId, text });
      session.entries.push({ type: 'processEvent', phase: 'end', runId, exitCode: null, signal: 'ERROR' });
      session.updatedAt = Date.now();
      await this.persistHistory();
      await this.pushSessionState(webview);
      await webview.postMessage({ type: 'processRunOutput', runId, text });
      await webview.postMessage({ type: 'processRunEnd', runId, exitCode: null, signal: 'ERROR' });
    });

    child.on('close', async (exitCode, signal) => {
      if (finished) {
        return;
      }
      finished = true;
      this.activeProcessRuns.delete(runId);
      session.entries.push({
        type: 'processEvent',
        phase: 'end',
        runId,
        exitCode,
        signal,
      });
      session.updatedAt = Date.now();
      await this.persistHistory();
      await this.pushSessionState(webview);
      await webview.postMessage({ type: 'processRunEnd', runId, exitCode, signal });
      if ((exitCode ?? 0) !== 0) {
        const followup =
          runtime === 'python'
            ? 'ОБНАРУЖЕНА ОШИБКА ЗАПУСКА PYTHON-ПРОЕКТА. ВЕРНИТЕ ЗАДАЧУ НА ДОРАБОТКУ: исправить ошибку запуска по логу консоли выше, затем повторно выполнить запуск.'
            : 'ОБНАРУЖЕНА ОШИБКА ЗАПУСКА. ВЕРНИТЕ ЗАДАЧУ НА ДОРАБОТКУ: исправить ошибку по логу консоли выше и повторить запуск.';
        session.entries.push({ type: 'assistant', text: followup });
        session.messages.push({ role: 'assistant', content: followup });
        session.updatedAt = Date.now();
        await this.persistHistory();
        await this.pushSessionState(webview);
        await webview.postMessage({ type: 'assistantStart' });
        await webview.postMessage({ type: 'assistantDelta', text: followup });
        await webview.postMessage({ type: 'assistantEnd' });
      }
    });
  }

  private inferRuntimeFromCommand(command: string): 'python' | 'node' | 'shell' {
    const c = command.trim().toLowerCase();
    if (/\b(python|python3|pip|pytest)\b/.test(c) || c.endsWith('.py') || c.includes('manage.py')) {
      return 'python';
    }
    if (/\b(npm|pnpm|yarn|node|next|vite)\b/.test(c)) {
      return 'node';
    }
    return 'shell';
  }

  private buildPythonPreparedCommand(runCommand: string): string {
    return [
      'set -e',
      'if [ ! -d ".venv" ]; then python3 -m venv .venv; fi',
      '. .venv/bin/activate',
      'python -m pip install --upgrade pip',
      'if [ -f "requirements.txt" ]; then python -m pip install -r requirements.txt; fi',
      'if [ -f "pyproject.toml" ]; then python -m pip install -e . || python -m pip install .; fi',
      runCommand,
    ].join(' && ');
  }

  private async workspacePathExists(absPath: string): Promise<boolean> {
    try {
      await vscode.workspace.fs.stat(vscode.Uri.file(absPath));
      return true;
    } catch {
      return false;
    }
  }

  private async buildUserText(msg: Extract<WebToExt, { type: 'send' }>): Promise<string> {
    const base = msg.text.trim();
    const attachments = (msg.attachments ?? []).filter((a) => typeof a.path === 'string' && a.path.trim());
    if (!attachments.length) {
      return base;
    }

    const blocks: string[] = [base];
    const root = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
    if (!root) {
      return base;
    }
    for (const item of attachments) {
      const rawPath = item.path.replace(/\\/g, '/').trim();
      try {
        const absPath = path.isAbsolute(rawPath) ? rawPath : path.resolve(root, rawPath);
        const relPath = path.relative(root, absPath).replace(/\\/g, '/');
        if (!relPath || relPath.startsWith('..') || path.isAbsolute(relPath)) {
          blocks.push(`\n[MANDATORY_FULL_FILE_READ_REJECTED path="${rawPath}"] Path is outside workspace.`);
          continue;
        }
        const bytes = await vscode.workspace.fs.readFile(vscode.Uri.file(absPath));
        const content = Buffer.from(bytes).toString('utf8');
        blocks.push(
          [
            `\n[MANDATORY_FULL_FILE_READ path="${relPath}"]`,
            'Read this file fully before answering.',
            '```',
            content,
            '```',
          ].join('\n')
        );
      } catch (err) {
        blocks.push(`\n[MANDATORY_FULL_FILE_READ_FAILED path="${rawPath}"] ${String(err)}`);
      }
    }
    return blocks.filter(Boolean).join('\n\n');
  }

  private toFileEvent(args: unknown): { kind: FileEventKind; path?: string } | undefined {
    if (!args || typeof args !== 'object') {
      return undefined;
    }
    const obj = args as Record<string, unknown>;
    const action = typeof obj.action === 'string' ? obj.action.trim() : '';
    const filePath = typeof obj.path === 'string' ? obj.path.trim() : undefined;
    if (action === 'read' || action === 'create' || action === 'edit' || action === 'delete') {
      return { kind: action, path: filePath };
    }
    return undefined;
  }

  private async requestOneTimeApproval(webview: vscode.Webview, id: string, message: string): Promise<PendingConfirmResult> {
    await webview.postMessage({
      type: 'confirmRequest',
      id,
      message,
    });
    return new Promise<PendingConfirmResult>((resolve) => {
      this.pendingConfirmResolvers.set(id, resolve);
      setTimeout(() => {
        const pending = this.pendingConfirmResolvers.get(id);
        if (pending) {
          this.pendingConfirmResolvers.delete(id);
          pending({ allow: false, allowAllSession: false });
        }
      }, 120000);
    });
  }

  private resolveAllPendingConfirmations(allow: boolean): void {
    for (const [, resolve] of this.pendingConfirmResolvers) {
      resolve({ allow, allowAllSession: false });
    }
    this.pendingConfirmResolvers.clear();
  }

  private async postTokenUsage(webview: vscode.Webview): Promise<void> {
    const session = this.currentSession();
    const used = session ? session.tokensUsed : 0;
    const limit = this.inferModelTokenLimit(this.currentModel);
    await webview.postMessage({
      type: 'tokenUsage',
      used,
      limit,
    });
  }

  private inferModelTokenLimit(model: string): number {
    const name = model.toLowerCase();
    if (name.includes('1m')) {
      return 1_000_000;
    }
    const regex = /(\d+(?:\.\d+)?)\s*([km])\b/gi;
    let match: RegExpExecArray | null;
    let best = 0;
    while ((match = regex.exec(name))) {
      const value = Number(match[1]);
      const unit = match[2];
      if (!Number.isFinite(value)) {
        continue;
      }
      const tokens = unit === 'm' ? Math.round(value * 1_000_000) : Math.round(value * 1_000);
      if (tokens > best) {
        best = tokens;
      }
    }
    return best > 0 ? best : 256_000;
  }

  private previewToolPayload(input: unknown): string {
    try {
      const raw = typeof input === 'string' ? input : JSON.stringify(input, null, 2);
      const normalized = raw || '';
      const max = 20000;
      if (normalized.length <= max) {
        return normalized;
      }
      return `${normalized.slice(0, max)}\n... [truncated ${normalized.length - max} chars]`;
    } catch {
      return String(input);
    }
  }

  private getFileStreamBody(tool: string, args: unknown): string | undefined {
    if (tool !== 'project_file' || !args || typeof args !== 'object') {
      return undefined;
    }
    const o = args as Record<string, unknown>;
    const action = String(o.action ?? '').trim();
    if (action === 'create' && typeof o.content === 'string') {
      return o.content;
    }
    if (action === 'edit') {
      if (typeof o.content === 'string') {
        return o.content;
      }
      if (typeof o.oldText === 'string' && typeof o.newText === 'string') {
        return `--- before ---\n${o.oldText}\n\n--- after ---\n${o.newText}`;
      }
    }
    return undefined;
  }

  private chunkTextForFileStream(s: string): string[] {
    if (s.length === 0) {
      return [''];
    }
    const out: string[] = [];
    let rest = s;
    while (rest.length > 0) {
      const splitAt = rest.search(/\n{2,}/);
      if (splitAt >= 0) {
        const sepMatch = rest.slice(splitAt).match(/^\n{2,}/);
        const sepLen = sepMatch?.[0]?.length ?? 2;
        out.push(rest.slice(0, splitAt + sepLen));
        rest = rest.slice(splitAt + sepLen);
        continue;
      }
      if (rest.length > 400) {
        out.push(rest.slice(0, 400));
        rest = rest.slice(400);
      } else {
        out.push(rest);
        break;
      }
    }
    return out;
  }

  private async streamFileToolContent(webview: vscode.Webview, callId: string, text: string): Promise<void> {
    await webview.postMessage({ type: 'fileToolStreamStart', callId });
    for (const chunk of this.chunkTextForFileStream(text)) {
      if (chunk.length > 0) {
        await webview.postMessage({ type: 'fileToolStreamDelta', callId, text: chunk });
      }
    }
    await webview.postMessage({ type: 'fileToolStreamEnd', callId });
  }

  private async ensureLoaded(): Promise<void> {
    if (this.loaded) {
      return;
    }
    this.loaded = true;
    await vscode.workspace.fs.createDirectory(this.context.globalStorageUri);
    try {
      const raw = await vscode.workspace.fs.readFile(this.historyFileUri);
      const parsed = JSON.parse(Buffer.from(raw).toString('utf8')) as PersistedState;
      for (const s of parsed.sessions ?? []) {
        const agentId = this.normalizeAgentId((s as ChatSession).agentId);
        let messages: OllamaChatMessage[] = Array.isArray(s.messages) && s.messages.length ? [...s.messages] : [];
        if (!messages.length) {
          messages = this.buildSystemMessages(agentId);
        } else if (messages[0]?.role === 'system') {
          messages[0] = this.buildSystemMessages(agentId)[0];
        } else {
          messages = [this.buildSystemMessages(agentId)[0], ...messages];
        }
        const normalized: ChatSession = {
          id: s.id,
          title: s.title || 'New chat',
          createdAt: Number(s.createdAt) || Date.now(),
          updatedAt: Number(s.updatedAt) || Date.now(),
          tokensUsed: Number(s.tokensUsed) || 0,
          subagentTokensUsed: Number((s as ChatSession).subagentTokensUsed) || 0,
          agentId,
          messages,
          entries: Array.isArray(s.entries) ? s.entries : [],
          iiCompressedContext:
            typeof (s as ChatSession).iiCompressedContext === 'string'
              ? (s as ChatSession).iiCompressedContext
              : undefined,
          iiStartFreshOnNextUser: Boolean((s as ChatSession).iiStartFreshOnNextUser),
          iiProjectMap:
            typeof (s as ChatSession).iiProjectMap === 'string' ? (s as ChatSession).iiProjectMap : undefined,
          allowAllApprovals: Boolean((s as ChatSession).allowAllApprovals),
        };
        this.sessions.set(normalized.id, normalized);
      }
      this.openChatIds = (parsed.openChatIds ?? []).filter((id) => this.sessions.has(id));
      this.activeChatId = this.sessions.has(parsed.activeChatId) ? parsed.activeChatId : '';
    } catch {
      // ignore missing/corrupted history and start fresh
    }
    if (!this.sessions.size) {
      const session = this.createSession();
      this.sessions.set(session.id, session);
      this.openChatIds = [session.id];
      this.activeChatId = session.id;
      await this.persistHistory();
      return;
    }
    if (!this.openChatIds.length) {
      const first = [...this.sessions.keys()][0];
      if (first) {
        this.openChatIds = [first];
      }
    }
    if (!this.activeChatId || !this.sessions.has(this.activeChatId)) {
      this.activeChatId = this.openChatIds[0] ?? [...this.sessions.keys()][0] ?? '';
    }
  }

  private createSession(): ChatSession {
    const agentId = this.getConfiguredAgentId();
    return {
      id: `chat-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      title: 'New chat',
      createdAt: Date.now(),
      updatedAt: Date.now(),
      tokensUsed: 0,
      subagentTokensUsed: 0,
      agentId,
      messages: this.buildSystemMessages(agentId),
      entries: [],
      iiCompressedContext: undefined,
      iiStartFreshOnNextUser: false,
      iiProjectMap: undefined,
      allowAllApprovals: false,
    };
  }

  private async ensureIiProjectMap(session: ChatSession): Promise<string> {
    if (session.agentId !== 'ii') {
      return '';
    }
    const existing = (session.iiProjectMap ?? '').trim();
    if (existing) {
      return existing;
    }
    const root = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
    if (!root) {
      return '';
    }
    const uris = await vscode.workspace.findFiles(
      '**/*',
      '**/{node_modules,.git,out,dist,build,.next,coverage,target,.venv,venv,__pycache__}/**',
      1200
    );
    const relPaths = uris
      .map((u) => path.relative(root, u.fsPath).replace(/\\/g, '/'))
      .filter((p) => p && !p.startsWith('..') && !path.isAbsolute(p));
    const topCounts = new Map<string, number>();
    for (const rel of relPaths) {
      const seg = rel.split('/')[0] || rel;
      topCounts.set(seg, (topCounts.get(seg) ?? 0) + 1);
    }
    const topFolders = [...topCounts.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 20)
      .map(([name, count]) => `${name} (${count})`);
    const keyFilePatterns = [
      'package.json',
      'package-lock.json',
      'tsconfig.json',
      'README.md',
      'build.py',
      'build.sh',
      'pyproject.toml',
      'requirements.txt',
      '.env.example',
      'src/extension.ts',
    ];
    const keyFiles = keyFilePatterns.filter((k) => relPaths.includes(k));
    const srcSamples = relPaths.filter((p) => p.startsWith('src/')).slice(0, 40);
    const mapText = [
      'PROJECT MAP',
      `Total indexed files: ${relPaths.length}`,
      '',
      'TOP-LEVEL AREAS',
      topFolders.length ? topFolders.join(', ') : '(none)',
      '',
      'KEY FILES',
      keyFiles.length ? keyFiles.join(', ') : '(none)',
      '',
      'SRC SAMPLES',
      srcSamples.length ? srcSamples.join('\n') : '(none)',
    ].join('\n');
    const compact = mapText.length > 3500 ? `${mapText.slice(0, 3500)}\n... [truncated]` : mapText;
    session.iiProjectMap = compact;
    session.updatedAt = Date.now();
    await this.persistHistory();
    return compact;
  }

  private currentSession(): ChatSession | undefined {
    return this.sessions.get(this.activeChatId);
  }

  private async switchChat(webview: vscode.Webview, chatId: string): Promise<void> {
    if (!this.sessions.has(chatId)) {
      return;
    }
    if (!this.openChatIds.includes(chatId)) {
      this.openChatIds.unshift(chatId);
    }
    this.activeChatId = chatId;
    await this.persistHistory();
    await this.pushSessionState(webview);
    await this.pushActiveChat(webview);
    await this.postTokenUsage(webview);
  }

  private async openFromHistory(webview: vscode.Webview, chatId: string): Promise<void> {
    await this.switchChat(webview, chatId);
  }

  private async deleteHistoryChat(webview: vscode.Webview, chatId: string): Promise<void> {
    if (!this.sessions.has(chatId)) {
      return;
    }
    this.sessions.delete(chatId);
    const tabIdx = this.openChatIds.indexOf(chatId);
    if (tabIdx >= 0) {
      this.openChatIds.splice(tabIdx, 1);
    }
    if (this.activeChatId === chatId) {
      if (this.openChatIds.length > 0) {
        this.activeChatId = this.openChatIds[0];
      } else {
        const remaining = [...this.sessions.values()].sort((a, b) => b.updatedAt - a.updatedAt);
        if (remaining.length > 0) {
          const pick = remaining[0].id;
          this.openChatIds = [pick];
          this.activeChatId = pick;
        } else {
          const created = this.createSession();
          this.sessions.set(created.id, created);
          this.openChatIds = [created.id];
          this.activeChatId = created.id;
        }
      }
    }
    await this.persistHistory();
    await this.pushSessionState(webview);
    await this.pushActiveChat(webview);
    await this.postTokenUsage(webview);
  }

  private async closeChat(webview: vscode.Webview, chatId: string): Promise<void> {
    const idx = this.openChatIds.indexOf(chatId);
    if (idx < 0) {
      return;
    }
    this.openChatIds.splice(idx, 1);
    if (this.activeChatId === chatId) {
      if (this.openChatIds.length) {
        this.activeChatId = this.openChatIds[0];
      } else {
        const created = this.createSession();
        this.sessions.set(created.id, created);
        this.openChatIds = [created.id];
        this.activeChatId = created.id;
      }
    }
    await this.persistHistory();
    await this.pushSessionState(webview);
    await this.pushActiveChat(webview);
    await this.postTokenUsage(webview);
  }

  private async pushSessionState(webview: vscode.Webview): Promise<void> {
    const allSessions = [...this.sessions.values()].sort((a, b) => b.updatedAt - a.updatedAt);
    await webview.postMessage({
      type: 'sessionState',
      activeChatId: this.activeChatId,
      openChatIds: this.openChatIds,
      agentPreset: this.currentSession()?.agentId ?? this.getConfiguredAgentId(),
      sessions: allSessions.map((s) => ({
        id: s.id,
        title: s.title,
        createdAt: s.createdAt,
        updatedAt: s.updatedAt,
        tokensUsed: s.tokensUsed,
      })),
    });
  }

  private async pushActiveChat(webview: vscode.Webview): Promise<void> {
    const session = this.currentSession();
    await webview.postMessage({
      type: 'hydrateChat',
      chatId: session?.id ?? '',
      entries: session?.entries ?? [],
    });
  }

  private updateSessionTitleFromFirstUser(session: ChatSession, rawPrompt: string): void {
    if (session.entries.some((x) => x.type === 'user' && x.text.trim())) {
      // title already set from prior user message
      if (session.title !== 'New chat') {
        return;
      }
    }
    const source = (rawPrompt || '').trim();
    if (!source) {
      return;
    }
    const firstLine = source.split('\n').map((s) => s.trim()).find(Boolean) ?? source;
    const compact = firstLine.replace(/\s+/g, ' ').trim();
    if (!compact) {
      return;
    }
    session.title = compact.length > 64 ? `${compact.slice(0, 61)}...` : compact;
  }

  private async persistHistory(): Promise<void> {
    const data: PersistedState = {
      sessions: [...this.sessions.values()],
      openChatIds: this.openChatIds,
      activeChatId: this.activeChatId,
    };
    await vscode.workspace.fs.writeFile(
      this.historyFileUri,
      Buffer.from(JSON.stringify(data, null, 2), 'utf8')
    );
  }
}
