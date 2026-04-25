import * as path from 'path';
import * as vscode from 'vscode';
import { exec } from 'child_process';
import { promisify } from 'util';
import type { OllamaToolDefinition } from '../ollama/types';
import { FILE_TOOL_DEFINITION, ProjectFileTool } from './fileTools';

const execAsync = promisify(exec);

type ApprovalOperation =
  | { kind: 'terminal'; command: string; cwd: string; timeoutMs: number }
  | { kind: 'git_add'; pathspec?: string }
  | { kind: 'git_commit'; message: string };

export interface ToolApprovalRequest {
  id: string;
  tool: string;
  message: string;
  operation: ApprovalOperation;
}

export class ToolApprovalRequiredError extends Error {
  constructor(public readonly request: ToolApprovalRequest) {
    super(request.message);
    this.name = 'ToolApprovalRequiredError';
  }
}

const SEARCH_TOOL_DEFINITION: OllamaToolDefinition = {
  type: 'function',
  function: {
    name: 'code_search',
    description: 'Find files and search text in workspace code.',
    parameters: {
      type: 'object',
      properties: {
        mode: { type: 'string', enum: ['files', 'text'] },
        query: { type: 'string', description: 'Glob or text/regex query.' },
        glob: { type: 'string', description: 'Optional include glob for text search.' },
        maxResults: { type: 'number', description: 'Maximum returned items, default 20.' },
      },
      required: ['mode', 'query'],
    },
  },
};

const TERMINAL_TOOL_DEFINITION: OllamaToolDefinition = {
  type: 'function',
  function: {
    name: 'terminal_exec',
    description:
      'Run a shell command from the workspace root. Use for tests/build/lint and safe inspection commands.',
    parameters: {
      type: 'object',
      properties: {
        command: { type: 'string', description: 'Shell command to execute.' },
        cwd: { type: 'string', description: 'Optional workspace-relative directory.' },
        timeoutMs: { type: 'number', description: 'Timeout in ms, max 120000.' },
      },
      required: ['command'],
    },
  },
};

const GIT_TOOL_DEFINITION: OllamaToolDefinition = {
  type: 'function',
  function: {
    name: 'git_ops',
    description: 'Run common git operations. Mutating operations require explicit user confirmation.',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['status', 'diff', 'log', 'branch', 'add', 'commit'] },
        pathspec: { type: 'string', description: 'Optional git add pathspec. Default is "."' },
        message: { type: 'string', description: 'Commit message for action=commit.' },
      },
      required: ['action'],
    },
  },
};

const DIAGNOSTICS_TOOL_DEFINITION: OllamaToolDefinition = {
  type: 'function',
  function: {
    name: 'workspace_diagnostics',
    description: 'Read VS Code diagnostics for files in workspace.',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Optional workspace-relative path filter.' },
        maxItems: { type: 'number', description: 'Maximum diagnostics to return, default 50.' },
      },
    },
  },
};

const DANGEROUS_TERMINAL_PATTERNS = [
  /\brm\s+-rf\b/i,
  /\bmkfs\b/i,
  /\bshutdown\b/i,
  /\breboot\b/i,
  /\bgit\s+reset\s+--hard\b/i,
  /\bgit\s+clean\s+-fd\b/i,
  /\bgit\s+push\s+--force\b/i,
  /\bchmod\s+-R\s+777\b/i,
];

function truncate(s: string, max = 6000): string {
  return s.length <= max ? s : `${s.slice(0, max)}\n... [truncated ${s.length - max} chars]`;
}

function getWorkspaceRoot(): string {
  const root = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
  if (!root) {
    throw new Error('No workspace folder is open.');
  }
  return root;
}

function resolveWorkspacePath(root: string, relOrAbs: string | undefined): string {
  if (!relOrAbs || !relOrAbs.trim()) {
    return root;
  }
  const normalized = relOrAbs.replace(/\\/g, '/').trim();
  const absolute = path.isAbsolute(normalized) ? normalized : path.resolve(root, normalized);
  const rel = path.relative(root, absolute);
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error('Path must be inside workspace.');
  }
  return absolute;
}

async function runSafeCommand(command: string, cwd: string, timeoutMs: number): Promise<string> {
  const trimmed = command.trim();
  if (!trimmed) {
    throw new Error('Command cannot be empty.');
  }
  const { stdout, stderr } = await execAsync(trimmed, {
    cwd,
    timeout: timeoutMs,
    maxBuffer: 1024 * 1024 * 4,
  });
  return truncate([stdout, stderr].filter(Boolean).join('\n').trim() || '(no output)');
}

function createApprovalId(): string {
  return `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

async function searchFiles(root: string, query: string, maxResults: number): Promise<string> {
  const matches = await vscode.workspace.findFiles(query, '**/{node_modules,.git,out,dist,build}/**', maxResults);
  if (!matches.length) {
    return `No files found for glob: ${query}`;
  }
  const rel = matches.map((u) => path.relative(root, u.fsPath).replace(/\\/g, '/'));
  return `Found ${rel.length} file(s):\n${rel.join('\n')}`;
}

async function searchText(root: string, query: string, glob: string | undefined, maxResults: number): Promise<string> {
  const includeGlob = glob?.trim() || '**/*';
  const candidates = await vscode.workspace.findFiles(
    includeGlob,
    '**/{node_modules,.git,out,dist,build}/**',
    Math.min(Math.max(maxResults * 4, 40), 600)
  );
  let re: RegExp;
  try {
    re = new RegExp(query, 'i');
  } catch {
    re = new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
  }
  const lines: string[] = [];
  for (const uri of candidates) {
    if (lines.length >= maxResults) {
      break;
    }
    try {
      const bytes = await vscode.workspace.fs.readFile(uri);
      const text = Buffer.from(bytes).toString('utf8');
      const split = text.split('\n');
      for (let i = 0; i < split.length; i += 1) {
        if (!re.test(split[i] ?? '')) {
          continue;
        }
        const rel = path.relative(root, uri.fsPath).replace(/\\/g, '/');
        lines.push(`${rel}:${i + 1}: ${split[i]}`);
        if (lines.length >= maxResults) {
          break;
        }
      }
    } catch {
      // Ignore unreadable/binary files
    }
  }
  if (!lines.length) {
    return `No matches for "${query}" in ${includeGlob}`;
  }
  return truncate(lines.join('\n'));
}

function renderDiagnostics(root: string, relPath: string | undefined, maxItems: number): string {
  const all = vscode.languages.getDiagnostics();
  const filtered = all.flatMap(([uri, diagnostics]) => {
    const rel = path.relative(root, uri.fsPath).replace(/\\/g, '/');
    if (rel.startsWith('..') || path.isAbsolute(rel)) {
      return [];
    }
    if (relPath && !rel.includes(relPath.replace(/\\/g, '/'))) {
      return [];
    }
    return diagnostics.map((d) => ({ rel, d }));
  });
  if (!filtered.length) {
    return 'No diagnostics.';
  }
  const shown = filtered.slice(0, maxItems).map((item) => {
    const sev =
      item.d.severity === vscode.DiagnosticSeverity.Error
        ? 'error'
        : item.d.severity === vscode.DiagnosticSeverity.Warning
          ? 'warning'
          : item.d.severity === vscode.DiagnosticSeverity.Information
            ? 'info'
            : 'hint';
    const line = item.d.range.start.line + 1;
    return `${sev} ${item.rel}:${line} ${item.d.message}`;
  });
  return truncate(
    shown.join('\n') + (filtered.length > shown.length ? `\n... and ${filtered.length - shown.length} more` : '')
  );
}

export class CodingAgentToolbox {
  private readonly root = getWorkspaceRoot();
  private readonly fileTool = new ProjectFileTool();

  readonly definitions: OllamaToolDefinition[] = [
    FILE_TOOL_DEFINITION,
    SEARCH_TOOL_DEFINITION,
    TERMINAL_TOOL_DEFINITION,
    GIT_TOOL_DEFINITION,
    DIAGNOSTICS_TOOL_DEFINITION,
  ];

  async execute(name: string, args: unknown): Promise<string> {
    switch (name) {
      case FILE_TOOL_DEFINITION.function.name:
        return this.fileTool.execute(args);
      case 'code_search':
        return this.executeSearch(args);
      case 'terminal_exec':
        return this.executeTerminal(args);
      case 'git_ops':
        return this.executeGit(args);
      case 'workspace_diagnostics':
        return this.executeDiagnostics(args);
      default:
        throw new Error(`Unknown tool: ${name}`);
    }
  }

  async executeApproved(request: ToolApprovalRequest): Promise<string> {
    switch (request.operation.kind) {
      case 'terminal':
        return runSafeCommand(
          request.operation.command,
          request.operation.cwd,
          request.operation.timeoutMs
        );
      case 'git_add': {
        const pathspec = request.operation.pathspec?.trim() || '.';
        return runSafeCommand(`git add ${pathspec}`, this.root, 20000);
      }
      case 'git_commit': {
        const message = request.operation.message.trim();
        return runSafeCommand(`git commit -m ${JSON.stringify(message)}`, this.root, 20000);
      }
      default:
        throw new Error('Unknown approval operation.');
    }
  }

  private async executeSearch(rawArgs: unknown): Promise<string> {
    const args = typeof rawArgs === 'object' && rawArgs ? (rawArgs as Record<string, unknown>) : {};
    const mode = String(args.mode ?? '').trim();
    const query = String(args.query ?? '').trim();
    const maxResults = Number(args.maxResults ?? 20);
    const safeMax = Number.isFinite(maxResults) ? Math.max(1, Math.min(100, Math.floor(maxResults))) : 20;
    if (!query) {
      throw new Error('query is required');
    }
    if (mode === 'files') {
      return searchFiles(this.root, query, safeMax);
    }
    if (mode === 'text') {
      const glob = typeof args.glob === 'string' ? args.glob : undefined;
      return searchText(this.root, query, glob, safeMax);
    }
    throw new Error('mode must be files or text');
  }

  private async executeTerminal(rawArgs: unknown): Promise<string> {
    const args = typeof rawArgs === 'object' && rawArgs ? (rawArgs as Record<string, unknown>) : {};
    const command = String(args.command ?? '');
    const cwdInput = typeof args.cwd === 'string' ? args.cwd : undefined;
    const timeout = Number(args.timeoutMs ?? 30000);
    const timeoutMs = Number.isFinite(timeout) ? Math.max(1000, Math.min(120000, Math.floor(timeout))) : 30000;
    const cwd = resolveWorkspacePath(this.root, cwdInput);
    if (DANGEROUS_TERMINAL_PATTERNS.some((p) => p.test(command))) {
      throw new ToolApprovalRequiredError({
        id: createApprovalId(),
        tool: 'terminal_exec',
        message: `Разрешить потенциально опасную команду один раз?\n${command}`,
        operation: { kind: 'terminal', command, cwd, timeoutMs },
      });
    }
    return runSafeCommand(command, cwd, timeoutMs);
  }

  private async executeGit(rawArgs: unknown): Promise<string> {
    const args = typeof rawArgs === 'object' && rawArgs ? (rawArgs as Record<string, unknown>) : {};
    const action = String(args.action ?? '').trim();
    if (action === 'status') {
      return runSafeCommand('git status --short --branch', this.root, 20000);
    }
    if (action === 'diff') {
      return runSafeCommand('git diff -- .', this.root, 20000);
    }
    if (action === 'log') {
      return runSafeCommand('git log --oneline -n 15', this.root, 20000);
    }
    if (action === 'branch') {
      return runSafeCommand('git branch --show-current', this.root, 20000);
    }
    if (action === 'add') {
      const pathspec = typeof args.pathspec === 'string' ? args.pathspec.trim() : '.';
      throw new ToolApprovalRequiredError({
        id: createApprovalId(),
        tool: 'git_ops',
        message: `Разрешить git add один раз?\npathspec: ${pathspec || '.'}`,
        operation: { kind: 'git_add', pathspec: pathspec || '.' },
      });
    }
    if (action === 'commit') {
      const message = typeof args.message === 'string' ? args.message.trim() : '';
      if (!message) {
        throw new Error('commit action requires non-empty message');
      }
      throw new ToolApprovalRequiredError({
        id: createApprovalId(),
        tool: 'git_ops',
        message: `Разрешить git commit один раз?\nmessage: ${message}`,
        operation: { kind: 'git_commit', message },
      });
    }
    throw new Error('action must be one of: status, diff, log, branch, add, commit');
  }

  private async executeDiagnostics(rawArgs: unknown): Promise<string> {
    const args = typeof rawArgs === 'object' && rawArgs ? (rawArgs as Record<string, unknown>) : {};
    const relPath = typeof args.path === 'string' ? args.path.trim() : undefined;
    const maxItems = Number(args.maxItems ?? 50);
    const safeMax = Number.isFinite(maxItems) ? Math.max(1, Math.min(200, Math.floor(maxItems))) : 50;
    return renderDiagnostics(this.root, relPath, safeMax);
  }
}

