import { normalizePath } from '@frontagent/shared';
import { createHash } from 'crypto';
import type { WorkspaceFileMap } from './types.js';

const CODE_FENCE_REGEX = /```([^\r\n`]*)\r?\n([\s\S]*?)```/g;
const HEADER_FILE_ATTR_REGEX = /(?:file|path|filename)\s*=\s*["']?([^\s"']+)["']?/i;
const HEADER_PATH_TOKEN_REGEX = /(?:^|\s)([A-Za-z0-9_./-]+\.[A-Za-z0-9]+)(?:\s|$)/;
const LEADING_COMMENT_FILE_REGEX =
  /^\s*(?:\/\/|#|\/\*+|<!--)\s*(?:file|filepath|path)\s*:\s*([^\s*>-]+)\s*(?:\*\/|-->)?\s*\r?\n/i;

export function normalizeWorkspacePath(filePath: string): string {
  return normalizePath(filePath.trim()).replace(/^\.\//, '').replace(/^\/+/, '');
}

export function cloneWorkspaceSnapshot(files: WorkspaceFileMap): WorkspaceFileMap {
  const snapshot: WorkspaceFileMap = {};
  for (const [rawPath, content] of Object.entries(files)) {
    const cleanPath = normalizeWorkspacePath(rawPath);
    if (cleanPath) {
      snapshot[cleanPath] = content;
    }
  }
  return snapshot;
}

export function applyWorkspaceUpdates(
  base: WorkspaceFileMap,
  updates: WorkspaceFileMap,
): WorkspaceFileMap {
  const next = cloneWorkspaceSnapshot(base);
  for (const [rawPath, content] of Object.entries(updates)) {
    const cleanPath = normalizeWorkspacePath(rawPath);
    if (cleanPath) {
      next[cleanPath] = content;
    }
  }
  return next;
}

/**
 * Deterministic SHA-256 tree digest over sorted workspace paths and contents.
 */
export function computeWorkspaceTreeSha256(files: WorkspaceFileMap): string {
  const normalized = cloneWorkspaceSnapshot(files);
  const hash = createHash('sha256');
  const sortedPaths = Object.keys(normalized).sort();
  for (const filePath of sortedPaths) {
    const content = normalized[filePath] ?? '';
    hash.update(filePath);
    hash.update('\0');
    hash.update(String(Buffer.byteLength(content, 'utf8')));
    hash.update('\0');
    hash.update(content);
    hash.update('\0');
  }
  return hash.digest('hex');
}

/**
 * Lenient file-update extractor addressing Stage-1 code-fence header drop loss:
 * 1. Extracts any fenced code blocks annotated with a file path in the fence info
 *    string (` ```tsx src/App.tsx `, ` ```ts file="src/App.tsx" `) or in a leading
 *    `// File: src/App.tsx` comment inside the block.
 * 2. When a single unlabeled code fence (or unfenced body) is returned for a known
 *    `fallbackTargetPath`, binds it to `fallbackTargetPath` instead of discarding it.
 */
export function parseLenientFileUpdates(
  rawOutput: string | undefined,
  fallbackTargetPath?: string,
): WorkspaceFileMap {
  if (!rawOutput?.trim()) {
    return {};
  }

  const updates: WorkspaceFileMap = {};
  const unlabeledBodies: string[] = [];

  for (const match of rawOutput.matchAll(CODE_FENCE_REGEX)) {
    const info = (match[1] ?? '').trim();
    const rawBody = match[2] ?? '';
    const extracted = extractPathAndBody(info, rawBody);
    if (extracted.filePath) {
      updates[normalizeWorkspacePath(extracted.filePath)] = extracted.body;
    } else {
      unlabeledBodies.push(rawBody);
    }
  }

  if (Object.keys(updates).length > 0) {
    return updates;
  }

  if (fallbackTargetPath) {
    const cleanTarget = normalizeWorkspacePath(fallbackTargetPath);
    if (cleanTarget) {
      if (unlabeledBodies.length === 1) {
        updates[cleanTarget] = unlabeledBodies[0] ?? '';
        return updates;
      }
      if (unlabeledBodies.length === 0) {
        const commentMatch = LEADING_COMMENT_FILE_REGEX.exec(rawOutput);
        const body = commentMatch ? rawOutput.slice(commentMatch[0].length) : rawOutput;
        updates[cleanTarget] = body;
        return updates;
      }
    }
  }

  return updates;
}

function extractPathAndBody(
  fenceInfo: string,
  rawBody: string,
): { filePath?: string; body: string } {
  const attrMatch = HEADER_FILE_ATTR_REGEX.exec(fenceInfo);
  if (attrMatch?.[1]) {
    return { filePath: attrMatch[1], body: stripMatchingLeadingFileComment(rawBody, attrMatch[1]) };
  }

  const tokenMatch = HEADER_PATH_TOKEN_REGEX.exec(fenceInfo);
  if (tokenMatch?.[1]) {
    return {
      filePath: tokenMatch[1],
      body: stripMatchingLeadingFileComment(rawBody, tokenMatch[1]),
    };
  }

  const commentMatch = LEADING_COMMENT_FILE_REGEX.exec(rawBody);
  if (commentMatch?.[1]) {
    return {
      filePath: commentMatch[1],
      body: rawBody.slice(commentMatch[0].length),
    };
  }

  return { body: rawBody };
}

function stripMatchingLeadingFileComment(rawBody: string, expectedPath: string): string {
  const commentMatch = LEADING_COMMENT_FILE_REGEX.exec(rawBody);
  if (!commentMatch?.[1]) {
    return rawBody;
  }
  if (normalizeWorkspacePath(commentMatch[1]) === normalizeWorkspacePath(expectedPath)) {
    return rawBody.slice(commentMatch[0].length);
  }
  return rawBody;
}
