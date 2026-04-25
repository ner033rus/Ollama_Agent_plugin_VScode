import * as path from 'path';
import * as vscode from 'vscode';
import type { OllamaToolDefinition } from '../ollama/types';

type FileToolAction = 'read' | 'create' | 'edit' | 'delete' | 'history';

interface EditHistoryEntry {
  path: string;
  at: string;
  diff: string;
}

export const FILE_TOOL_DEFINITION: OllamaToolDefinition = {
  type: 'function',
  function: {
    name: 'project_file',
    description: 'Read, create, edit, delete files inside the current workspace and return edit history.',
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['read', 'create', 'edit', 'delete', 'history'],
        },
        path: {
          type: 'string',
          description: 'Workspace-relative path. Example: src/app.ts',
        },
        content: {
          type: 'string',
          description: 'Full file content for create/edit actions.',
        },
        oldText: {
          type: 'string',
          description: 'Text to replace during edit action.',
        },
        newText: {
          type: 'string',
          description: 'Replacement text for edit action.',
        },
        replaceAll: {
          type: 'boolean',
          description: 'Replace all matches when oldText is used.',
        },
      },
      required: ['action'],
    },
  },
};

export class ProjectFileTool {
  private readonly root: string;
  private readonly history: EditHistoryEntry[] = [];

  constructor() {
    const root = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
    if (!root) {
      throw new Error('No workspace folder is open.');
    }
    this.root = root;
  }

  async execute(rawArgs: unknown): Promise<string> {
    const args = this.parseArgs(rawArgs);
    switch (args.action) {
      case 'read':
        return this.readFile(args.path);
      case 'create':
        return this.createFile(args.path, args.content);
      case 'edit':
        return this.editFile(args.path, args.content, args.oldText, args.newText, args.replaceAll ?? false);
      case 'delete':
        return this.deleteFile(args.path);
      case 'history':
        return this.renderHistory();
      default:
        return 'Unsupported action.';
    }
  }

  private parseArgs(rawArgs: unknown): {
    action: FileToolAction;
    path?: string;
    content?: string;
    oldText?: string;
    newText?: string;
    replaceAll?: boolean;
  } {
    const obj = typeof rawArgs === 'object' && rawArgs ? (rawArgs as Record<string, unknown>) : {};
    const action = String(obj.action ?? '').trim() as FileToolAction;
    const p = typeof obj.path === 'string' ? obj.path.trim() : undefined;
    const content = typeof obj.content === 'string' ? obj.content : undefined;
    const oldText = typeof obj.oldText === 'string' ? obj.oldText : undefined;
    const newText = typeof obj.newText === 'string' ? obj.newText : undefined;
    const replaceAll = Boolean(obj.replaceAll);
    return { action, path: p, content, oldText, newText, replaceAll };
  }

  private toUri(relPath: string | undefined): vscode.Uri {
    if (!relPath) {
      throw new Error('Path is required for this action.');
    }
    const cleanRel = relPath.replace(/\\/g, '/').replace(/^\/+/, '');
    const abs = path.resolve(this.root, cleanRel);
    const rel = path.relative(this.root, abs);
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
      throw new Error('Path must point to a file inside the workspace.');
    }
    return vscode.Uri.file(abs);
  }

  private async readFile(relPath: string | undefined): Promise<string> {
    const uri = this.toUri(relPath);
    const bytes = await vscode.workspace.fs.readFile(uri);
    return `Read file: ${relPath}\n\n${Buffer.from(bytes).toString('utf8')}`;
  }

  private async createFile(relPath: string | undefined, content: string | undefined): Promise<string> {
    const uri = this.toUri(relPath);
    const parentDir = path.dirname(uri.fsPath);
    await vscode.workspace.fs.createDirectory(vscode.Uri.file(parentDir));
    const bytes = Buffer.from(content ?? '', 'utf8');
    await vscode.workspace.fs.writeFile(uri, bytes);
    return `Created file: ${relPath} (${bytes.length} bytes).`;
  }

  private async editFile(
    relPath: string | undefined,
    content: string | undefined,
    oldText: string | undefined,
    newText: string | undefined,
    replaceAll: boolean
  ): Promise<string> {
    const uri = this.toUri(relPath);
    const before = Buffer.from(await vscode.workspace.fs.readFile(uri)).toString('utf8');
    let after = before;

    if (typeof content === 'string') {
      after = content;
    } else if (typeof oldText === 'string' && typeof newText === 'string') {
      if (replaceAll) {
        after = before.split(oldText).join(newText);
      } else {
        after = before.replace(oldText, newText);
      }
    } else {
      throw new Error('Edit requires either `content` or (`oldText` + `newText`).');
    }

    await vscode.workspace.fs.writeFile(uri, Buffer.from(after, 'utf8'));
    const diff = makeSimpleDiff(before, after);
    this.history.push({
      path: relPath ?? '',
      at: new Date().toISOString(),
      diff,
    });
    return `Edited file: ${relPath}\n\n${diff}`;
  }

  private async deleteFile(relPath: string | undefined): Promise<string> {
    const uri = this.toUri(relPath);
    await vscode.workspace.fs.delete(uri, { recursive: false, useTrash: true });
    return `Deleted file: ${relPath}`;
  }

  private renderHistory(): string {
    if (!this.history.length) {
      return 'No file edits recorded in this chat yet.';
    }
    return this.history
      .slice(-10)
      .map((item, idx) => `#${idx + 1} ${item.at} ${item.path}\n${item.diff}`)
      .join('\n\n');
  }
}

function makeSimpleDiff(before: string, after: string): string {
  const beforeLines = before.split('\n');
  const afterLines = after.split('\n');
  const max = Math.max(beforeLines.length, afterLines.length);
  const out: string[] = ['--- change history (red removed / green added) ---'];
  let changed = 0;
  for (let i = 0; i < max; i += 1) {
    const a = beforeLines[i];
    const b = afterLines[i];
    if (a === b) {
      continue;
    }
    if (typeof a === 'string') {
      out.push(`RED - ${a}`);
      changed += 1;
    }
    if (typeof b === 'string') {
      out.push(`GREEN + ${b}`);
      changed += 1;
    }
  }
  if (changed === 0) {
    out.push('(no line-level differences)');
  }
  return out.join('\n');
}
