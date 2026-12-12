#!/usr/bin/env node
'use strict';

const fs = require('fs');
const path = require('path');
const assert = require('assert');
const ts = require(path.resolve(__dirname, '../node_modules/typescript'));

const REPO_ROOT = path.resolve(__dirname, '../..');
const OUTPUT_PATH = path.join(REPO_ROOT, 'DOCUMENTATION', 'CORE_SOURCE_CODE.md');

const DOMAINS = [
  {
    title: '1. Trainees, Registration, Enrollment, Requirements & OCR',
    files: [
      'Backend/src/services/traineeService.ts',
      'Backend/src/services/traineeStatusService.ts',
      'Backend/src/services/registrationService.ts',
      'Backend/src/services/enrollmentRequirementService.ts',
      'Backend/src/services/trainingRequirementService.ts',
      'Backend/src/services/documentOcrService.ts',
      'Backend/src/lib/duplicateSubmissionDetection.ts',
      'Backend/src/lib/resolveTraineeId.ts',
      'Backend/src/lib/enrollment-event-bus.ts',
      'Backend/src/lib/validation/validateStep.ts',
    ],
  },
  {
    title: '2. Attendance & Geofencing/GPS',
    files: [
      'Backend/src/services/attendanceService.ts',
      'Backend/src/services/attendanceFinalizationService.ts',
      'Backend/src/services/attendanceReminderService.ts',
      'Backend/src/services/attendanceReportService.ts',
      'Backend/src/services/nonAttendanceDateService.ts',
      'Backend/src/lib/reverseGeocode.ts',
      'Backend/src/lib/traineeAttendanceStatus.ts',
      'Backend/src/lib/timezone.ts',
    ],
  },
  {
    title: '3. Inventory, Lending & Borrowing Slips',
    files: [
      'Backend/src/services/itemService.ts',
      'Backend/src/services/lendingService.ts',
      'Backend/src/services/borrowingSlipService.ts',
    ],
  },
  {
    title: '4. Messaging, Notifications & Alerts',
    files: [
      'Backend/src/services/messengerService.ts',
      'Backend/src/services/notificationService.ts',
      'Backend/src/services/emailService.ts',
      'Backend/src/services/emailBatchService.ts',
      'Backend/src/services/pushService.ts',
      'Backend/src/services/whatsappService.ts',
      'Backend/src/services/reviewAlertService.ts',
    ],
  },
];

const STRIPPED_LOGGER_METHODS = new Set(['debug', 'info', 'warn']);

function unwrapExpression(expr) {
  let current = expr;
  while (
    ts.isParenthesizedExpression(current) ||
    ts.isAwaitExpression(current)
  ) {
    current = current.expression;
  }
  return current;
}

function isForbiddenDebugCall(node) {
  if (!ts.isCallExpression(node)) return false;
  const callee = node.expression;
  if (!ts.isPropertyAccessExpression(callee)) return false;
  if (!ts.isIdentifier(callee.expression)) return false;

  const target = callee.expression.text;
  const method = callee.name.text;
  if (target === 'console') return true;
  if (target === 'logger' && STRIPPED_LOGGER_METHODS.has(method)) return true;
  return false;
}

function isForbiddenDebugStatement(stmt) {
  if (!ts.isExpressionStatement(stmt)) return false;
  const expr = unwrapExpression(stmt.expression);
  if (isForbiddenDebugCall(expr)) return true;
  if (
    ts.isBinaryExpression(expr) &&
    (expr.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken ||
      expr.operatorToken.kind === ts.SyntaxKind.BarBarToken) &&
    isForbiddenDebugCall(unwrapExpression(expr.right))
  ) {
    return true;
  }
  return false;
}

function stripDebugLogsTransformer(context) {
  const { factory } = context;

  function sanitizeSingleBody(stmt) {
    if (!stmt) return stmt;
    if (isForbiddenDebugStatement(stmt)) {
      return factory.createBlock([]);
    }
    return ts.visitNode(stmt, visit);
  }

  function filterStatements(statements) {
    const out = [];
    for (const stmt of statements) {
      if (isForbiddenDebugStatement(stmt)) continue;
      const visited = ts.visitNode(stmt, visit);
      if (visited) out.push(visited);
    }
    return factory.createNodeArray(out);
  }

  function visit(node) {
    if (ts.isSourceFile(node)) {
      return factory.updateSourceFile(node, filterStatements(node.statements));
    }
    if (ts.isBlock(node)) {
      return factory.updateBlock(node, filterStatements(node.statements));
    }
    if (ts.isModuleBlock(node)) {
      return factory.updateModuleBlock(node, filterStatements(node.statements));
    }
    if (ts.isCaseClause(node)) {
      return factory.updateCaseClause(
        node,
        ts.visitNode(node.expression, visit),
        filterStatements(node.statements)
      );
    }
    if (ts.isDefaultClause(node)) {
      return factory.updateDefaultClause(node, filterStatements(node.statements));
    }
    if (ts.isIfStatement(node)) {
      return factory.updateIfStatement(
        node,
        ts.visitNode(node.expression, visit),
        sanitizeSingleBody(node.thenStatement),
        sanitizeSingleBody(node.elseStatement)
      );
    }
    if (ts.isForStatement(node)) {
      return factory.updateForStatement(
        node,
        node.initializer ? ts.visitNode(node.initializer, visit) : undefined,
        node.condition ? ts.visitNode(node.condition, visit) : undefined,
        node.incrementor ? ts.visitNode(node.incrementor, visit) : undefined,
        sanitizeSingleBody(node.statement)
      );
    }
    if (ts.isForInStatement(node)) {
      return factory.updateForInStatement(
        node,
        ts.visitNode(node.initializer, visit),
        ts.visitNode(node.expression, visit),
        sanitizeSingleBody(node.statement)
      );
    }
    if (ts.isForOfStatement(node)) {
      return factory.updateForOfStatement(
        node,
        node.awaitModifier,
        ts.visitNode(node.initializer, visit),
        ts.visitNode(node.expression, visit),
        sanitizeSingleBody(node.statement)
      );
    }
    if (ts.isWhileStatement(node)) {
      return factory.updateWhileStatement(
        node,
        ts.visitNode(node.expression, visit),
        sanitizeSingleBody(node.statement)
      );
    }
    if (ts.isDoStatement(node)) {
      return factory.updateDoStatement(
        node,
        sanitizeSingleBody(node.statement),
        ts.visitNode(node.expression, visit)
      );
    }
    if (ts.isArrowFunction(node)) {
      if (
        !ts.isBlock(node.body) &&
        isForbiddenDebugCall(unwrapExpression(node.body))
      ) {
        return factory.updateArrowFunction(
          node,
          node.modifiers,
          node.typeParameters,
          node.parameters,
          node.type,
          node.equalsGreaterThanToken,
          factory.createBlock([])
        );
      }
    }
    return ts.visitEachChild(node, visit, context);
  }

  return (sourceFile) => ts.visitNode(sourceFile, visit);
}

function stripSourceCode(sourceText, fileName) {
  const sourceFile = ts.createSourceFile(
    fileName,
    sourceText,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TS
  );

  const result = ts.transform(sourceFile, [stripDebugLogsTransformer]);
  const transformed = result.transformed[0];

  const printer = ts.createPrinter({
    removeComments: true,
    newLine: ts.NewLineKind.LineFeed,
  });

  const printed = printer.printFile(transformed);
  result.dispose();

  return printed
    .replace(/\r\n/g, '\n')
    .replace(/[ \t]+$/gm, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function githubSlug(heading) {
  return heading
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N} -]/gu, '')
    .replace(/ /g, '-');
}

function generateMarkdown() {
  const lines = ['# BMDC 1.1 — Core System Source Code', '', '## Table of Contents', ''];

  for (const domain of DOMAINS) {
    lines.push(`- [${domain.title}](#${githubSlug(domain.title)})`);
    for (const relPath of domain.files) {
      lines.push(`  - [${relPath}](#${githubSlug(relPath)})`);
    }
  }

  for (const domain of DOMAINS) {
    lines.push('', `## ${domain.title}`);
    for (const relPath of domain.files) {
      const absPath = path.join(REPO_ROOT, relPath);
      if (!fs.existsSync(absPath)) {
        throw new Error(`Manifest file missing on disk: ${relPath}`);
      }
      const raw = fs.readFileSync(absPath, 'utf8');
      const pureCode = stripSourceCode(raw, relPath);
      lines.push('', `### ${relPath}`, '', '```ts', pureCode, '```');
    }
  }

  return lines.join('\n') + '\n';
}

function inspectBlock(filePath, code) {
  const errors = [];

  if (!code.trim()) {
    errors.push(`${filePath}: empty code block`);
    return errors;
  }

  const sf = ts.createSourceFile(
    filePath,
    code,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TS
  );

  const parseDiagnostics = sf.parseDiagnostics || [];
  if (parseDiagnostics.length > 0) {
    const first = parseDiagnostics[0];
    const msg = ts.flattenDiagnosticMessageText(first.messageText, ' ');
    errors.push(`${filePath}: TypeScript syntax error (${msg})`);
  }

  let foundComment = false;
  function checkTrivia(node) {
    if (foundComment) return;
    if (node.getChildCount(sf) === 0) {
      const leading = ts.getLeadingCommentRanges(code, node.getFullStart()) || [];
      const trailing = ts.getTrailingCommentRanges(code, node.getEnd()) || [];
      const first = leading[0] || trailing[0];
      if (first) {
        const { line } = sf.getLineAndCharacterOfPosition(first.pos);
        errors.push(`${filePath}:${line + 1}: remaining comment token`);
        foundComment = true;
      }
      return;
    }
    for (const child of node.getChildren(sf)) {
      checkTrivia(child);
      if (foundComment) return;
    }
  }
  checkTrivia(sf);

  function walk(node) {
    if (isForbiddenDebugCall(node)) {
      const { line } = sf.getLineAndCharacterOfPosition(node.getStart(sf));
      errors.push(
        `${filePath}:${line + 1}: forbidden debug call (${node.expression.getText(sf)})`
      );
    }
    ts.forEachChild(node, walk);
  }
  walk(sf);

  return errors;
}

function verifyMarkdown(markdownPath) {
  if (!fs.existsSync(markdownPath)) {
    throw new Error(`Markdown file not found: ${markdownPath}`);
  }

  const content = fs.readFileSync(markdownPath, 'utf8').replace(/\r\n/g, '\n');
  const lines = content.split('\n');
  const expectedFiles = DOMAINS.flatMap((d) => d.files);

  const headings = new Set();
  const tocAnchors = [];
  const blocks = [];
  let currentFile = null;
  let inCode = false;
  let codeLines = [];

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (inCode) {
      if (line === '```') {
        blocks.push({ filePath: currentFile, code: codeLines.join('\n') });
        inCode = false;
        codeLines = [];
        currentFile = null;
      } else {
        codeLines.push(line);
      }
      continue;
    }

    if (line.startsWith('## ')) {
      headings.add(githubSlug(line.slice(3)));
    } else if (line.startsWith('### ')) {
      currentFile = line.slice(4).trim();
      headings.add(githubSlug(currentFile));
    } else if (line === '```ts') {
      if (!currentFile) {
        throw new Error(`Line ${i + 1}: found fenced ts block without preceding file heading`);
      }
      inCode = true;
      codeLines = [];
    } else {
      const tocMatch = line.match(/^\s*-\s+\[.+?\]\(#([^)]+)\)$/);
      if (tocMatch) {
        tocAnchors.push(tocMatch[1]);
      }
    }
  }

  const violations = [];
  if (inCode) {
    violations.push('Unclosed fenced code block at end of file');
  }

  for (const anchor of tocAnchors) {
    if (!headings.has(anchor)) {
      violations.push(`Broken TOC anchor: #${anchor}`);
    }
  }

  const foundFiles = blocks.map((b) => b.filePath);
  if (
    foundFiles.length !== expectedFiles.length ||
    foundFiles.some((f, idx) => f !== expectedFiles[idx])
  ) {
    violations.push(
      `Manifest mismatch: expected ${expectedFiles.length} files, found ${foundFiles.length}`
    );
  }

  const forbiddenPathPattern = /(\.backup|\.test\.|\.spec\.|\.env|\/middleware\/|\/app\/api\/|\/lib\/security\/)/i;
  for (const filePath of foundFiles) {
    if (forbiddenPathPattern.test(filePath)) {
      violations.push(`Forbidden path leaked into output: ${filePath}`);
    }
  }

  let totalLines = 0;
  for (const block of blocks) {
    totalLines += block.code.split('\n').length;
    violations.push(...inspectBlock(block.filePath, block.code));
  }

  if (violations.length > 0) {
    console.error(`VERIFICATION FAILED (${violations.length} violation(s)):`);
    for (const v of violations) {
      console.error(`  - ${v}`);
    }
    process.exit(1);
  }

  console.log(
    `VERIFIED OK: ${blocks.length}/${expectedFiles.length} files, ${totalLines} pure-code lines, 0 comments, 0 syntax errors, 0 forbidden debug calls, ${tocAnchors.length}/${tocAnchors.length} TOC links valid.`
  );
}

function runSelfTest() {
  const sample = [
    '/// <reference types="node" />',
    '/** JSDoc header */',
    'export async function demo(/* inline param comment */ flag: boolean) {',
    '  // line comment',
    '  const url = "https://example.com//not-a-comment";',
    '  const tmpl = `https://nominatim.openstreetmap.org/${encodeURIComponent("a")}//path`;',
    '  const pattern = /^\\/uploads\\//;',
    '  /* multi-line',
    '     block comment */',
    '  console.log(',
    '    "multi-line debug",',
    '    url',
    '  );',
    '  if (flag) console.warn("unbraced");',
    '  flag && console.debug("guarded");',
    '  logger.info("strip info");',
    '  logger.debug("strip debug");',
    '  logger.warn("strip warn");',
    '  await Promise.resolve().catch((e) => console.error(e));',
    '  try {',
    '    return { url, tmpl, pattern };',
    '  } catch (err) {',
    '    logger.error("keep error", err);',
    '    throw err;',
    '  }',
    '} // trailing eof comment',
  ].join('\n');

  const stripped = stripSourceCode(sample, 'self-test.ts');
  const issues = inspectBlock('self-test.ts', stripped);
  assert.deepStrictEqual(issues, [], `Self-test block violations: ${issues.join('; ')}`);
  assert(stripped.includes('https://example.com//not-a-comment'), 'URL string was corrupted');
  assert(stripped.includes('https://nominatim.openstreetmap.org/${encodeURIComponent("a")}//path'), 'Template literal was corrupted');
  assert(stripped.includes('/^\\/uploads\\//'), 'Regex literal was corrupted');
  assert(stripped.includes('logger.error("keep error", err)'), 'logger.error was wrongly stripped');
  assert(!stripped.includes('console.'), 'console.* call remained');
  assert(!stripped.includes('logger.info'), 'logger.info remained');
  assert(!stripped.includes('logger.debug'), 'logger.debug remained');
  assert(!stripped.includes('logger.warn'), 'logger.warn remained');
  assert(!stripped.includes('/// <reference'), 'Triple-slash directive remained');
  assert(inspectBlock('neg-test.ts', 'export const x = 1; /* sneaky */').length > 0, 'Verifier failed to catch inline comment');
  assert(inspectBlock('neg-test-eof.ts', 'export const x = 1;\n// eof').length > 0, 'Verifier failed to catch EOF comment');
  console.log('SELF-TEST OK: all AST comment/debug-log edge cases passed.');
}

function main() {
  const args = new Set(process.argv.slice(2));
  if (args.has('--self-test')) {
    runSelfTest();
    return;
  }
  if (args.has('--verify')) {
    verifyMarkdown(OUTPUT_PATH);
    return;
  }

  const markdown = generateMarkdown();
  fs.mkdirSync(path.dirname(OUTPUT_PATH), { recursive: true });
  fs.writeFileSync(OUTPUT_PATH, markdown, 'utf8');
  console.log(`Generated ${path.relative(REPO_ROOT, OUTPUT_PATH)} (${Buffer.byteLength(markdown, 'utf8')} bytes)`);
  verifyMarkdown(OUTPUT_PATH);
}

main();
