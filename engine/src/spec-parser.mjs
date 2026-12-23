// Compatible spec.md parser for @pathguided/pi-modulator.
// Zero dependencies, pure Node.js ESM.

const RE_H1 = /^#\s+(.+?)\s*$/;
const RE_HEADING = /^(#{1,6})\s+(.+?)\s*$/;
const RE_FENCE = /^(\s*)(`{3,}|~{3,})(.*)$/;

const RE_REQ_HEADING = /^#{2,6}\s+(?:\*\*|__)?(?:\[)?(REQ-[A-Za-z0-9._-]+)(?:\])?\s*(?:[:—–-])?(?:\*\*|__)?\s*(?:[:—–-]\s*)?(.*)$/i;
const RE_REQ_BULLET = /^(?:[-*+]|\d+\.)\s+(?:\*\*|__)?(?:\[)?(REQ-[A-Za-z0-9._-]+)(?:\])?\s*(?:[:—–-])?(?:\*\*|__)?\s*(?:[:—–-]\s*)?(.*)$/i;

const RE_OVERVIEW_SECTION = /^(?:overview(?:\s*(?:&|and)\s*scope)?|scope)\b/i;
const RE_CONTRACTS_SECTION = /^(?:shared\s+contracts?|contracts?|api\s+contracts?|interfaces?)\b/i;
const RE_ACCEPTANCE_SECTION = /^(?:acceptance(?:\s*(?:&|and)\s*verification)?|verification(?:\s*(?:&|and)\s*acceptance)?|testing(?:\s*(?:&|and)\s*verification)?)\b/i;
const RE_TARGET_FILES_HEADER = /\btarget\s+files?\b|\bfiles?\s+(?:to\s+)?(?:create|modify|touch|change)\b/i;

const SHELL_FENCE_LANGS = new Set(['', 'sh', 'bash', 'zsh', 'shell', 'console']);
const COMMAND_PREFIX_RE = /^(?:(?:[A-Z_][A-Z0-9_]*=\S+\s+)*)(?:npm|npx|pnpm|yarn|node|deno|bun|cargo|go|pytest|python|python3|mix|elixir|make|bash|sh|zsh|git|tsc|tsx|eslint|vitest|jest|mocha|rspec|bundle|ruby|dotnet|mvn|gradle|ctest|cmake|gcc|clang|rustc|swift|uv|poetry|pip|just|\.\.?\/[A-Za-z0-9._/-]+)\b/;

function stripMarkdownFormatting(text) {
  return text
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/__([^_]+)__/g, '$1')
    .replace(/^(?:\*\*|__)|(?:\*\*|__)$/g, '')
    .replace(/\s+#+\s*$/, '')
    .trim();
}

function normalizeFilePath(candidate) {
  let cleaned = candidate.trim();
  cleaned = cleaned.replace(/^[`'"]+|[`'",;:.)\]]+$/g, '');
  cleaned = cleaned.replace(/^\.\//, '');
  if (!cleaned) return null;
  if (/^[a-z]+:\/\//i.test(cleaned)) return null;
  if (cleaned.startsWith('-') || cleaned.includes(' ')) return null;
  if (cleaned.includes('*') && !cleaned.includes('/')) return null;

  // Must look like a repo-relative path (has a slash or a file extension)
  const hasSlash = cleaned.includes('/');
  const hasExt = /\.[a-zA-Z0-9]{1,10}$/.test(cleaned);
  if (!hasSlash && !hasExt) return null;
  if (/^\d+(\.\d+)+$/.test(cleaned)) return null; // version numbers like 1.2.3
  if (!/^[A-Za-z0-9._@/-]+$/.test(cleaned)) return null;
  return cleaned;
}

function extractTargetFilesFromLines(lines) {
  const found = [];
  const seen = new Set();

  const addPath = (raw) => {
    const norm = normalizeFilePath(raw);
    if (norm && !seen.has(norm)) {
      seen.add(norm);
      found.push(norm);
    }
  };

  let inCodeFence = false;
  let fenceChar = '';
  let fenceLen = 0;

  for (const line of lines) {
    const fenceMatch = line.match(RE_FENCE);
    if (fenceMatch) {
      const marker = fenceMatch[2];
      if (!inCodeFence) {
        inCodeFence = true;
        fenceChar = marker[0];
        fenceLen = marker.length;
      } else if (marker[0] === fenceChar && marker.length >= fenceLen) {
        inCodeFence = false;
      }
      continue;
    }
    if (inCodeFence) continue;

    // Backticked spans in Overview & Scope / Target files lines
    const backtickRe = /`([^`]+)`/g;
    let m;
    while ((m = backtickRe.exec(line)) !== null) {
      addPath(m[1]);
    }

    // Plain bullet paths like "- src/foo.mjs — description" or "- extensions/modulator.ts (new)"
    const bulletPath = line.match(/^\s*(?:[-*+]|\d+\.)\s+([A-Za-z0-9._@-]+\/[A-Za-z0-9._@/-]+)(?:\s|$|[—–:(,-])/);
    if (bulletPath) {
      addPath(bulletPath[1]);
    }
  }

  return found;
}

function extractCommandsFromLines(lines) {
  const commands = [];
  const seen = new Set();

  const addCmd = (raw) => {
    const cleaned = raw.replace(/^\$\s+/, '').trim();
    if (!cleaned || cleaned.startsWith('#')) return;
    if (!seen.has(cleaned)) {
      seen.add(cleaned);
      commands.push(cleaned);
    }
  };

  let inCodeFence = false;
  let fenceChar = '';
  let fenceLen = 0;
  let fenceLang = '';
  let continuation = '';

  for (const line of lines) {
    const fenceMatch = line.match(RE_FENCE);
    if (fenceMatch) {
      const marker = fenceMatch[2];
      if (!inCodeFence) {
        inCodeFence = true;
        fenceChar = marker[0];
        fenceLen = marker.length;
        fenceLang = fenceMatch[3].trim().split(/\s+/)[0].toLowerCase();
        continuation = '';
      } else if (marker[0] === fenceChar && marker.length >= fenceLen) {
        if (continuation) {
          addCmd(continuation);
          continuation = '';
        }
        inCodeFence = false;
        fenceLang = '';
      }
      continue;
    }

    if (inCodeFence) {
      if (!SHELL_FENCE_LANGS.has(fenceLang)) continue;
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      if (trimmed.endsWith('\\')) {
        continuation += (continuation ? ' ' : '') + trimmed.slice(0, -1).trim();
      } else {
        const full = continuation ? `${continuation} ${trimmed}` : trimmed;
        continuation = '';
        if (fenceLang !== '' || COMMAND_PREFIX_RE.test(full.replace(/^\$\s+/, ''))) {
          addCmd(full);
        }
      }
      continue;
    }

    // Outside fences: extract backticked runnable commands on bullets or command lines
    const backtickRe = /`([^`]+)`/g;
    let m;
    while ((m = backtickRe.exec(line)) !== null) {
      const candidate = m[1].replace(/^\$\s+/, '').trim();
      if (COMMAND_PREFIX_RE.test(candidate)) {
        addCmd(candidate);
      }
    }
  }

  return commands;
}

function computeDifficulty({ charCount, requirementCount, targetFilesCount }) {
  if (
    (charCount >= 4000 && requirementCount >= 5) ||
    requirementCount >= 8 ||
    charCount >= 8000 ||
    targetFilesCount >= 6
  ) {
    return 'hard';
  }
  if (charCount >= 1500 || requirementCount >= 3 || targetFilesCount >= 3) {
    return 'medium';
  }
  return 'easy';
}

export function parseSpecMarkdown(markdown, filePath = null) {
  if (typeof markdown !== 'string') {
    throw new TypeError('parseSpecMarkdown expects markdown to be a string');
  }

  const normalized = markdown.replace(/\r\n/g, '\n');
  const lines = normalized.split('\n');
  const charCount = markdown.length;
  const warnings = [];

  let title = '';
  let hasAcceptanceSection = false;
  let hasContractsSection = false;

  // Split document into H2 sections (tracking fenced code blocks)
  const h2Sections = [];
  let currentSection = null;
  let inFence = false;
  let fenceChar = '';
  let fenceLen = 0;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const fenceMatch = line.match(RE_FENCE);
    if (fenceMatch) {
      const marker = fenceMatch[2];
      if (!inFence) {
        inFence = true;
        fenceChar = marker[0];
        fenceLen = marker.length;
      } else if (marker[0] === fenceChar && marker.length >= fenceLen) {
        inFence = false;
      }
      if (currentSection) currentSection.lines.push(line);
      continue;
    }

    if (!inFence) {
      if (!title) {
        const h1 = line.match(RE_H1);
        if (h1) {
          title = stripMarkdownFormatting(h1[1]);
          continue;
        }
      }

      const hMatch = line.match(RE_HEADING);
      if (hMatch && hMatch[1].length === 2) {
        const headingText = stripMarkdownFormatting(hMatch[2]);
        currentSection = { heading: headingText, lines: [] };
        h2Sections.push(currentSection);
        if (RE_CONTRACTS_SECTION.test(headingText)) hasContractsSection = true;
        if (RE_ACCEPTANCE_SECTION.test(headingText)) hasAcceptanceSection = true;
        continue;
      }
    }

    if (currentSection) currentSection.lines.push(line);
  }

  if (!title) {
    warnings.push('Missing top-level # Title heading');
  }
  if (!hasContractsSection) {
    warnings.push('Missing ## Shared Contracts section');
  }
  if (!hasAcceptanceSection) {
    warnings.push('Missing ## Acceptance & Verification section');
  }

  // Extract REQ-* items (both heading-style and bullet-style), ignoring fenced code blocks
  const requirements = [];
  const seenReqIds = new Set();

  inFence = false;
  fenceChar = '';
  fenceLen = 0;

  let activeReq = null;
  let activeReqKind = null; // 'heading' | 'bullet'
  let activeReqHeadingLevel = 0;

  const flushReq = () => {
    if (!activeReq) return;
    activeReq.body = activeReq.bodyLines.join('\n').trim();
    delete activeReq.bodyLines;
    requirements.push(activeReq);
    activeReq = null;
    activeReqKind = null;
    activeReqHeadingLevel = 0;
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const fenceMatch = line.match(RE_FENCE);
    if (fenceMatch) {
      const marker = fenceMatch[2];
      if (!inFence) {
        inFence = true;
        fenceChar = marker[0];
        fenceLen = marker.length;
      } else if (marker[0] === fenceChar && marker.length >= fenceLen) {
        inFence = false;
      }
      if (activeReq) activeReq.bodyLines.push(line);
      continue;
    }

    if (!inFence) {
      const reqHeadingMatch = line.match(RE_REQ_HEADING);
      if (reqHeadingMatch) {
        flushReq();
        const id = reqHeadingMatch[1].toUpperCase();
        const headingLevel = line.match(/^(#{2,6})/)[1].length;
        if (seenReqIds.has(id)) {
          warnings.push(`Duplicate requirement ID: ${id}`);
          continue;
        }
        seenReqIds.add(id);
        activeReq = {
          id,
          title: stripMarkdownFormatting(reqHeadingMatch[2] || id),
          bodyLines: [],
        };
        activeReqKind = 'heading';
        activeReqHeadingLevel = headingLevel;
        continue;
      }

      const headingMatch = line.match(RE_HEADING);
      if (headingMatch && activeReq) {
        const level = headingMatch[1].length;
        if (activeReqKind === 'bullet' || level <= activeReqHeadingLevel) {
          flushReq();
        }
      }

      const reqBulletMatch = line.match(RE_REQ_BULLET);
      if (reqBulletMatch) {
        flushReq();
        const id = reqBulletMatch[1].toUpperCase();
        if (seenReqIds.has(id)) {
          warnings.push(`Duplicate requirement ID: ${id}`);
          continue;
        }
        seenReqIds.add(id);
        const rest = stripMarkdownFormatting(reqBulletMatch[2] || '');
        activeReq = {
          id,
          title: rest || id,
          bodyLines: rest ? [rest] : [],
        };
        activeReqKind = 'bullet';
        activeReqHeadingLevel = 0;
        continue;
      }

      if (activeReq && activeReqKind === 'bullet') {
        // End bullet requirement on non-indented blank-separated or new top-level bullet
        if (/^(?:[-*+]|\d+\.)\s+/.test(line)) {
          flushReq();
          continue;
        }
        if (line.trim() === '') {
          // Peek ahead: if next non-empty line is indented, keep going; otherwise flush
          const next = lines[i + 1];
          if (!next || !/^\s{2,}\S/.test(next)) {
            flushReq();
            continue;
          }
        }
      }
    }

    if (activeReq) {
      activeReq.bodyLines.push(line);
    }
  }
  flushReq();

  if (requirements.length === 0) {
    warnings.push('No REQ-* requirements found');
  }

  // Extract targetFiles from Overview & Scope sections and any explicit "Target files" subsections
  const targetFileLines = [];
  for (const sec of h2Sections) {
    if (RE_OVERVIEW_SECTION.test(sec.heading) || RE_TARGET_FILES_HEADER.test(sec.heading)) {
      targetFileLines.push(...sec.lines);
    } else {
      // Also scan any subsection or inline "Target files:" block inside other sections
      let capturing = false;
      for (const line of sec.lines) {
        if (/^#{3,6}\s+/.test(line)) {
          capturing = RE_TARGET_FILES_HEADER.test(line);
          continue;
        }
        if (RE_TARGET_FILES_HEADER.test(line)) {
          capturing = true;
          targetFileLines.push(line);
          continue;
        }
        if (capturing) {
          if (line.trim() === '' || /^(?:[-*+]|\d+\.)\s+/.test(line) || /^\s+/.test(line)) {
            targetFileLines.push(line);
          } else {
            capturing = false;
          }
        }
      }
    }
  }
  const targetFiles = extractTargetFilesFromLines(targetFileLines);

  // Extract verifyCommands from Acceptance & Verification sections
  const verifyLines = [];
  for (const sec of h2Sections) {
    if (RE_ACCEPTANCE_SECTION.test(sec.heading)) {
      verifyLines.push(...sec.lines);
    }
  }
  const verifyCommands = extractCommandsFromLines(verifyLines);
  if (hasAcceptanceSection && verifyCommands.length === 0) {
    warnings.push('No runnable verification commands found in Acceptance & Verification');
  }

  const requirementCount = requirements.length;
  const difficulty = computeDifficulty({
    charCount,
    requirementCount,
    targetFilesCount: targetFiles.length,
  });

  return {
    path: filePath ?? null,
    title,
    charCount,
    sectionCount: h2Sections.length,
    requirements,
    requirementCount,
    targetFiles,
    verifyCommands,
    hasAcceptanceSection,
    hasContractsSection,
    difficulty,
    warnings,
  };
}
