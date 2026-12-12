#!/usr/bin/env node
'use strict';

const fs = require('fs');
const path = require('path');

const REPO_ROOT = path.resolve(__dirname, '../..');
const MIGRATIONS_DIR = path.join(REPO_ROOT, 'Backend', 'migrations');
const BACKEND_SRC_DIR = path.join(REPO_ROOT, 'Backend', 'src');
const DICTIONARY_PATH = path.join(REPO_ROOT, 'DOCUMENTATION', '14-DATA-DICTIONARY.md');

// Authoritative replay order:
// 1. 000_Normalize_full_schema.sql (consolidated 3NF production baseline)
// 2. Additive/delta migrations applied on top of (or reconciling) the baseline
// Note: 020_simplify_cms_settings_for_landing_content.sql is an optional alternative
// that drops cms_audit_log/cms_settings_versions/theme_presets; excluded here because
// 000_Normalize_full_schema.sql and live CMSSettingsService/ThemePresetService use all 4 tables.
const MIGRATION_ORDER = [
  '005-reference/000_Normalize_full_schema.sql',
  '002-core-features/015_add_enrollment_limit.sql',
  '002-core-features/016_add_push_subscriptions.sql',
  '002-core-features/018_add_enrollment_source.sql',
  '002-core-features/020_add_theme_presets_is_active_column.sql',
  '002-core-features/021_add_deleted_at_to_programs.sql',
  '002-core-features/022_add_program_geofences.sql',
  '002-core-features/030_create_announcements_table.sql',
  '002-core-features/031_create_messenger_tables.sql',
  '003-normalization/022_normalize_phase3_cleanup.sql',
  '003-normalization/027_add_temp_password_table.sql',
  '005-reference/FIX_ANOMALIES_SCHEMA.sql',
  '005-reference/FIX_ATTENDANCE_SCHEDULES_SCHEMA.sql',
  '005-reference/FIX_INSTRUCTORS_SCHEMA.sql',
  '005-reference/FIX_LENDINGS_SCHEMA.sql',
  '005-reference/FIX_PROGRAM_INSTRUCTORS_SCHEMA.sql',
  '005-reference/FIX_PROGRAM_SESSIONS_SCHEMA.sql',
  '005-reference/FIX_REFRESH_TOKENS_SCHEMA.sql',
  '006-field-updates/001_rename_level_to_type_of_funding.sql',
  '006-field-updates/003_make_qr_code_nullable.sql',
  '006-field-updates/002_remove_trainee_qr_code_fields.sql',
  '006-field-updates/004_create_pending_registration_usernames.sql',
  '006-field-updates/028_add_submission_idempotency.sql',
  '007-borrowing-slip/001_create_borrowing_slips_table.sql',
  '008-trainee-status/001_create_trainee_status_records.sql',
  '008-trainee-status/002_add_status_record_link_to_enrollments.sql',
  '009-requirement-definitions/001_create_requirement_definitions_table.sql',
  '010-enrollment-requirements/001_create_enrollment_requirements_table.sql',
  '011-training-requirement-files/001_create_training_requirement_files_table.sql',
  '011-training-requirement-files/002_fix_unique_constraint.sql',
  '012-trainee-remarks/001_create_trainee_remarks_table.sql',
  '013-custom-requirement-types/001_allow_custom_requirement_types.sql',
  '014-security-hardening/001_add_account_lockouts_table.sql',
  '014-security-hardening/002_add_deleted_at_to_items.sql',
  '016-user-language/001_add_preferred_language_to_users.sql',
  '017-user-soft-delete/001_add_deleted_at_to_users.sql',
  '018-cv-ocr-advisory/001_add_cv_ocr_advisory_columns.sql',
  '019-messenger-security-hardening/001_messenger_security_rls.sql',
  '020-inventory-units-and-borrowing/001_inventory_units_and_borrowing.sql',
  '020-inventory-units-and-borrowing/002_add_unit_image_path.sql',
  '021-messenger-pinned-messages/001_add_message_pinning.sql',
  '022-attendance-locations-and-client-face/001_multi_geofence_and_schedule_locations.sql',
  '024-program-capacity-enforcement/001_enforce_enrollment_limit_trigger.sql',
];

function stripSqlComments(sql) {
  let out = '';
  let i = 0;
  let inSingle = false;
  while (i < sql.length) {
    const ch = sql[i];
    const next = sql[i + 1];
    if (inSingle) {
      out += ch;
      if (ch === "'" && next === "'") {
        out += next;
        i += 2;
        continue;
      }
      if (ch === "'") inSingle = false;
      i++;
      continue;
    }
    if (ch === "'") {
      inSingle = true;
      out += ch;
      i++;
      continue;
    }
    if (ch === '-' && next === '-') {
      while (i < sql.length && sql[i] !== '\n') i++;
      continue;
    }
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < sql.length && !(sql[i] === '*' && sql[i + 1] === '/')) i++;
      i += 2;
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}

function splitTopLevel(str, delimiter) {
  const parts = [];
  let cur = '';
  let depth = 0;
  let inSingle = false;
  let dollarTag = null;

  for (let i = 0; i < str.length; i++) {
    const ch = str[i];
    const next = str[i + 1];

    if (dollarTag) {
      if (str.startsWith(dollarTag, i)) {
        cur += dollarTag;
        i += dollarTag.length - 1;
        dollarTag = null;
        continue;
      }
      cur += ch;
      continue;
    }

    if (inSingle) {
      cur += ch;
      if (ch === "'" && next === "'") {
        cur += next;
        i++;
        continue;
      }
      if (ch === "'") inSingle = false;
      continue;
    }

    if (ch === "'") {
      inSingle = true;
      cur += ch;
      continue;
    }

    if (ch === '$') {
      const m = str.slice(i).match(/^\$[A-Za-z0-9_]*\$/);
      if (m) {
        dollarTag = m[0];
        cur += dollarTag;
        i += dollarTag.length - 1;
        continue;
      }
    }

    if (ch === '(') depth++;
    else if (ch === ')') depth = Math.max(0, depth - 1);

    if (depth === 0 && ch === delimiter) {
      if (cur.trim()) parts.push(cur.trim());
      cur = '';
    } else {
      cur += ch;
    }
  }
  if (cur.trim()) parts.push(cur.trim());
  return parts;
}

function cleanIdent(id) {
  return id.replace(/^(?:public\.)/i, '').replace(/["`']/g, '').trim().toLowerCase();
}

function parseTypeAndSize(rawType) {
  const cleaned = rawType.replace(/\s+/g, ' ').trim();
  const upper = cleaned.toUpperCase();

  // Handle array types like TEXT[] or VARCHAR(50)[]
  const isArray = upper.endsWith('[]');
  const baseStr = isArray ? cleaned.slice(0, -2).trim() : cleaned;
  const baseUpper = baseStr.toUpperCase();

  const parenMatch = baseStr.match(/^([A-Za-z ]+?)\s*\(([^)]+)\)$/);
  if (parenMatch) {
    let baseType = parenMatch[1].trim().toUpperCase();
    const size = parenMatch[2].replace(/\s*,\s*/g, ', ').trim();
    if (baseType === 'CHARACTER VARYING') baseType = 'VARCHAR';
    if (baseType === 'TIMESTAMP WITH TIME ZONE') baseType = 'TIMESTAMPTZ';
    if (baseType === 'TIMESTAMP WITHOUT TIME ZONE') baseType = 'TIMESTAMP';
    return { dataType: isArray ? `${baseType}[]` : baseType, size };
  }

  let dataType = baseUpper;
  if (dataType === 'TIMESTAMP WITH TIME ZONE') dataType = 'TIMESTAMPTZ';
  else if (dataType === 'TIMESTAMP WITHOUT TIME ZONE') dataType = 'TIMESTAMP';
  else if (dataType === 'INT' || dataType === 'INT4') dataType = 'INTEGER';
  else if (dataType === 'INT8') dataType = 'BIGINT';
  else if (dataType === 'INT2') dataType = 'SMALLINT';
  else if (dataType === 'BOOL') dataType = 'BOOLEAN';
  else if (dataType === 'CHARACTER VARYING') dataType = 'VARCHAR';
  else if (dataType === 'DOUBLE PRECISION') dataType = 'DOUBLE PRECISION';

  if (isArray) dataType = `${dataType}[]`;

  let size = '—';
  if (dataType === 'UUID') size = '16 bytes (36 chars)';
  return { dataType, size };
}

function extractBalancedParens(str, openIdx) {
  let depth = 0;
  let inSingle = false;
  for (let i = openIdx; i < str.length; i++) {
    const ch = str[i];
    if (inSingle) {
      if (ch === "'" && str[i + 1] === "'") {
        i++;
        continue;
      }
      if (ch === "'") inSingle = false;
      continue;
    }
    if (ch === "'") {
      inSingle = true;
      continue;
    }
    if (ch === '(') depth++;
    else if (ch === ')') {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function parseColumnDef(def, sourceFile) {
  const trimmed = def.trim();
  const nameMatch = trimmed.match(/^("?[A-Za-z_][A-Za-z0-9_]*"?)\s+([\s\S]+)$/);
  if (!nameMatch) return null;

  const name = cleanIdent(nameMatch[1]);
  const rest = nameMatch[2].trim();

  // Match PostgreSQL data type at start of rest
  const typeMatch = rest.match(
    /^(TIMESTAMP\s+WITH(?:OUT)?\s+TIME\s+ZONE|CHARACTER\s+VARYING|DOUBLE\s+PRECISION|TIME\s+WITH(?:OUT)?\s+TIME\s+ZONE|[A-Za-z_][A-Za-z0-9_]*)(?:\s*\(([^)]+)\))?(\[\])?/i
  );
  if (!typeMatch) return null;

  const rawType = typeMatch[0].trim();
  const { dataType, size } = parseTypeAndSize(rawType);
  const tail = rest.slice(typeMatch[0].length).trim();

  const isPK = /\bPRIMARY\s+KEY\b/i.test(tail);
  const isUnique = /\bUNIQUE\b/i.test(tail);
  const notNull = isPK || /\bNOT\s+NULL\b/i.test(tail);

  let defaultVal = '—';
  const defIdx = tail.search(/\bDEFAULT\b/i);
  if (defIdx !== -1) {
    const afterDef = tail.slice(defIdx + 7).trim();
    // Read until top-level constraint keyword
    let end = afterDef.length;
    let depth = 0;
    let inSingle = false;
    for (let i = 0; i < afterDef.length; i++) {
      const ch = afterDef[i];
      if (inSingle) {
        if (ch === "'" && afterDef[i + 1] === "'") {
          i++;
          continue;
        }
        if (ch === "'") inSingle = false;
        continue;
      }
      if (ch === "'") {
        inSingle = true;
        continue;
      }
      if (ch === '(') depth++;
      else if (ch === ')') depth = Math.max(0, depth - 1);
      if (depth === 0) {
        const slice = afterDef.slice(i);
        if (/^(?:NOT\s+NULL|NULL\b|PRIMARY\s+KEY|UNIQUE\b|REFERENCES\b|CHECK\b|CONSTRAINT\b|GENERATED\b)/i.test(slice)) {
          end = i;
          break;
        }
      }
    }
    defaultVal = afterDef.slice(0, end).replace(/\s+/g, ' ').trim();
    if (defaultVal.length > 60 && defaultVal.startsWith("'{")) {
      defaultVal = "'{}'::jsonb (default object)";
    }
  }

  let fk = null;
  const fkMatch = tail.match(
    /\bREFERENCES\s+(?:public\.)?("?[A-Za-z_][A-Za-z0-9_]*"?)\s*\(\s*("?[A-Za-z_][A-Za-z0-9_]*"?)\s*\)(?:\s+ON\s+DELETE\s+(CASCADE|SET\s+NULL|RESTRICT|NO\s+ACTION|SET\s+DEFAULT))?/i
  );
  if (fkMatch) {
    fk = `${cleanIdent(fkMatch[1])}.${cleanIdent(fkMatch[2])}${fkMatch[3] ? ` (ON DELETE ${fkMatch[3].toUpperCase()})` : ''}`;
  }

  const checks = [];
  let checkSearchStart = 0;
  while (true) {
    const idx = tail.slice(checkSearchStart).search(/\bCHECK\s*\(/i);
    if (idx === -1) break;
    const openIdx = tail.indexOf('(', checkSearchStart + idx);
    const closeIdx = extractBalancedParens(tail, openIdx);
    if (closeIdx === -1) break;
    checks.push(tail.slice(openIdx + 1, closeIdx).replace(/\s+/g, ' ').trim());
    checkSearchStart = closeIdx + 1;
  }

  return {
    name,
    dataType,
    size,
    defaultVal,
    nullable: notNull ? 'NO' : 'YES',
    isPK,
    isUnique,
    fk,
    checks,
    comment: null,
    sourceFile,
  };
}

function applyStatements(sql, sourceFile, tables) {
  const clean = stripSqlComments(sql);
  const statements = splitTopLevel(clean, ';');

  for (const rawStmt of statements) {
    const stmt = rawStmt.trim();
    if (!stmt) continue;

    // Unwrap DO $$ BEGIN ... END $$; blocks recursively to capture guarded ALTER TABLE statements
    const doMatch = stmt.match(/^DO\s+(\$[A-Za-z0-9_]*\$)([\s\S]+)\1$/i);
    if (doMatch) {
      const inner = doMatch[2];
      // Extract any ALTER TABLE or CREATE TABLE statements inside the DO block
      const innerStmts = inner.match(/(?:ALTER|CREATE)\s+TABLE[\s\S]*?;/gi) || [];
      for (const s of innerStmts) {
        applyStatements(s, sourceFile, tables);
      }
      continue;
    }

    // COMMENT ON COLUMN
    const colComment = stmt.match(
      /^COMMENT\s+ON\s+COLUMN\s+(?:public\.)?([A-Za-z_][A-Za-z0-9_]*)\.([A-Za-z_][A-Za-z0-9_]*)\s+IS\s+'((?:''|[^'])*)'/i
    );
    if (colComment) {
      const tbl = tables.get(cleanIdent(colComment[1]));
      if (tbl) {
        const col = tbl.columns.get(cleanIdent(colComment[2]));
        if (col) col.comment = colComment[3].replace(/''/g, "'");
      }
      continue;
    }

    // COMMENT ON TABLE
    const tblComment = stmt.match(
      /^COMMENT\s+ON\s+TABLE\s+(?:public\.)?([A-Za-z_][A-Za-z0-9_]*)\s+IS\s+'((?:''|[^'])*)'/i
    );
    if (tblComment) {
      const tbl = tables.get(cleanIdent(tblComment[1]));
      if (tbl) tbl.comment = tblComment[2].replace(/''/g, "'");
      continue;
    }

    // CREATE TABLE ... AS SELECT ... (archive tables in 022_normalize_phase3_cleanup.sql)
    if (/^CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?(?:public\.)?[A-Za-z_][A-Za-z0-9_]*\s+AS\s+SELECT/i.test(stmt)) {
      continue;
    }

    // CREATE TABLE
    const createMatch = stmt.match(
      /^CREATE\s+TABLE\s+(IF\s+NOT\s+EXISTS\s+)?(?:public\.)?("?[A-Za-z_][A-Za-z0-9_]*"?)\s*\(/i
    );
    if (createMatch) {
      const ifNotExists = Boolean(createMatch[1]);
      const tableName = cleanIdent(createMatch[2]);
      if (ifNotExists && tables.has(tableName)) {
        continue;
      }

      const openIdx = stmt.indexOf('(');
      const closeIdx = extractBalancedParens(stmt, openIdx);
      if (closeIdx === -1) continue;

      const body = stmt.slice(openIdx + 1, closeIdx);
      const items = splitTopLevel(body, ',');

      const tableObj = {
        name: tableName,
        sourceFile,
        comment: null,
        columns: new Map(),
        tableConstraints: [],
      };

      for (const item of items) {
        const t = item.trim();
        if (!t) continue;

        if (/^(?:CONSTRAINT\s+\S+\s+)?(?:PRIMARY\s+KEY|FOREIGN\s+KEY|UNIQUE|CHECK|EXCLUDE)\b/i.test(t)) {
          tableObj.tableConstraints.push(t.replace(/\s+/g, ' '));
          const pkM = t.match(/PRIMARY\s+KEY\s*\(([^)]+)\)/i);
          if (pkM) {
            for (const c of pkM[1].split(',').map(cleanIdent)) {
              const col = tableObj.columns.get(c);
              if (col) {
                col.isPK = true;
                col.nullable = 'NO';
              }
            }
          }
          const fkM = t.match(
            /FOREIGN\s+KEY\s*\(\s*([^)]+)\s*\)\s+REFERENCES\s+(?:public\.)?("?[A-Za-z_][A-Za-z0-9_]*"?)\s*\(\s*([^)]+)\s*\)(?:\s+ON\s+DELETE\s+(CASCADE|SET\s+NULL|RESTRICT|NO\s+ACTION|SET\s+DEFAULT))?/i
          );
          if (fkM) {
            const colName = cleanIdent(fkM[1]);
            const col = tableObj.columns.get(colName);
            if (col && !col.fk) {
              col.fk = `${cleanIdent(fkM[2])}.${cleanIdent(fkM[3])}${fkM[4] ? ` (ON DELETE ${fkM[4].toUpperCase()})` : ''}`;
            }
          }
          continue;
        }

        const col = parseColumnDef(t, sourceFile);
        if (col) {
          tableObj.columns.set(col.name, col);
        }
      }

      tables.set(tableName, tableObj);
      continue;
    }

    // ALTER TABLE
    const alterMatch = stmt.match(
      /^ALTER\s+TABLE\s+(?:IF\s+EXISTS\s+)?(?:ONLY\s+)?(?:public\.)?("?[A-Za-z_][A-Za-z0-9_]*"?)\s+([\s\S]+)$/i
    );
    if (alterMatch) {
      const tableName = cleanIdent(alterMatch[1]);
      const tbl = tables.get(tableName);
      if (!tbl) continue;

      const actions = splitTopLevel(alterMatch[2], ',');
      for (const rawAct of actions) {
        const act = rawAct.trim();

        // ADD COLUMN
        const addColM = act.match(/^ADD\s+(?:COLUMN\s+)?(?:IF\s+NOT\s+EXISTS\s+)?([\s\S]+)$/i);
        if (addColM && !/^(?:CONSTRAINT|PRIMARY\s+KEY|FOREIGN\s+KEY|UNIQUE|CHECK)\b/i.test(addColM[1].trim())) {
          const col = parseColumnDef(addColM[1], sourceFile);
          if (col && !tbl.columns.has(col.name)) {
            tbl.columns.set(col.name, col);
          }
          continue;
        }

        // DROP COLUMN
        const dropColM = act.match(/^DROP\s+(?:COLUMN\s+)?(?:IF\s+EXISTS\s+)?("?[A-Za-z_][A-Za-z0-9_]*"?)/i);
        if (dropColM && !/^DROP\s+CONSTRAINT\b/i.test(act)) {
          tbl.columns.delete(cleanIdent(dropColM[1]));
          continue;
        }

        // RENAME COLUMN
        const renColM = act.match(/^RENAME\s+(?:COLUMN\s+)?("?[A-Za-z_][A-Za-z0-9_]*"?)\s+TO\s+("?[A-Za-z_][A-Za-z0-9_]*"?)/i);
        if (renColM) {
          const oldName = cleanIdent(renColM[1]);
          const newName = cleanIdent(renColM[2]);
          if (tbl.columns.has(oldName) && !tbl.columns.has(newName)) {
            const entries = Array.from(tbl.columns.entries());
            tbl.columns = new Map();
            for (const [k, v] of entries) {
              if (k === oldName) {
                v.name = newName;
                v.sourceFile = `${v.sourceFile} -> ${sourceFile}`;
                tbl.columns.set(newName, v);
              } else {
                tbl.columns.set(k, v);
              }
            }
          }
          continue;
        }

        // ALTER COLUMN
        const altColM = act.match(/^ALTER\s+(?:COLUMN\s+)?("?[A-Za-z_][A-Za-z0-9_]*"?)\s+([\s\S]+)$/i);
        if (altColM) {
          const col = tbl.columns.get(cleanIdent(altColM[1]));
          if (!col) continue;
          const op = altColM[2].trim();
          if (/^DROP\s+NOT\s+NULL\b/i.test(op)) {
            col.nullable = 'YES';
          } else if (/^SET\s+NOT\s+NULL\b/i.test(op)) {
            col.nullable = 'NO';
          } else if (/^DROP\s+DEFAULT\b/i.test(op)) {
            col.defaultVal = '—';
          } else if (/^SET\s+DEFAULT\s+([\s\S]+)$/i.test(op)) {
            col.defaultVal = op.replace(/^SET\s+DEFAULT\s+/i, '').trim();
          } else if (/^(?:SET\s+DATA\s+)?TYPE\s+([\s\S]+)$/i.test(op)) {
            const typePart = op.replace(/^(?:SET\s+DATA\s+)?TYPE\s+/i, '').split(/\bUSING\b/i)[0].trim();
            const { dataType, size } = parseTypeAndSize(typePart);
            col.dataType = dataType;
            col.size = size;
          }
          continue;
        }

        // ADD CONSTRAINT
        if (/^ADD\s+(?:CONSTRAINT|CHECK|UNIQUE|FOREIGN\s+KEY|PRIMARY\s+KEY)/i.test(act)) {
          tbl.tableConstraints.push(act.replace(/\s+/g, ' '));
        }
      }
    }
  }
}

function reconcileSchema() {
  const tables = new Map();
  for (const rel of MIGRATION_ORDER) {
    const abs = path.join(MIGRATIONS_DIR, rel);
    if (!fs.existsSync(abs)) {
      throw new Error(`Missing migration file: ${rel}`);
    }
    const sql = fs.readFileSync(abs, 'utf8');
    applyStatements(sql, rel, tables);
  }
  return tables;
}

function scanCodeTables() {
  const found = new Map();
  function walk(dir) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === '__tests__' || entry.name === 'node_modules') continue;
        walk(full);
      } else if (
        entry.name.endsWith('.ts') &&
        !entry.name.includes('.test.') &&
        !entry.name.includes('.spec.') &&
        !entry.name.includes('.backup')
      ) {
        const text = fs.readFileSync(full, 'utf8');
        const rel = path.relative(REPO_ROOT, full).replace(/\\/g, '/');
        const re = /\b(?:supabaseAdmin|supabase|client|db)\s*\.from\(\s*['"]([a-zA-Z0-9_]+)['"]/g;
        let m;
        while ((m = re.exec(text)) !== null) {
          const tbl = m[1].toLowerCase();
          if (!found.has(tbl)) found.set(tbl, new Set());
          found.get(tbl).add(rel);
        }
        // Also pick up service-level table constants (e.g. TABLE_VERSIONS = 'cms_settings_versions')
        const constRe = /\bTABLE_[A-Z0-9_]+\s*=\s*['"]([a-zA-Z0-9_]+)['"]/g;
        while ((m = constRe.exec(text)) !== null) {
          const tbl = m[1].toLowerCase();
          if (!found.has(tbl)) found.set(tbl, new Set());
          found.get(tbl).add(rel);
        }
      }
    }
  }
  walk(BACKEND_SRC_DIR);
  return found;
}

function githubSlug(heading) {
  return heading
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N} -]/gu, '')
    .replace(/ /g, '-');
}

function decodeHtml(str) {
  return str
    .replace(/<[^>]+>/g, '')
    .replace(/&quot;/g, '"')
    .replace(/&gt;/g, '>')
    .replace(/&lt;/g, '<')
    .replace(/&amp;/g, '&')
    .trim();
}

function verifyDictionary(markdownPath) {
  if (!fs.existsSync(markdownPath)) {
    throw new Error(`Data dictionary file not found: ${markdownPath}`);
  }

  const schema = reconcileSchema();
  const content = fs.readFileSync(markdownPath, 'utf8').replace(/\r\n/g, '\n').trim();

  const docTables = new Map();
  const violations = [];

  if (!content.startsWith('<table') || !content.endsWith('</table>')) {
    violations.push('Document must contain strictly a single <table>...</table> with no surrounding prose');
  }

  const expectedHeader = ['Field', 'Data Type', 'Size', 'Default', 'Null', 'Description'];
  const tbodyMatch = content.match(/<tbody>([\s\S]*)<\/tbody>/i);
  if (!tbodyMatch) {
    violations.push('Missing <tbody> section');
  } else {
    const rows = Array.from(tbodyMatch[1].matchAll(/<tr>([\s\S]*?)<\/tr>/gi));
    let currentTable = null;
    let expectColHeader = false;

    for (let i = 0; i < rows.length; i++) {
      const rowHtml = rows[i][1];

      const boundaryMatch = rowHtml.match(
        /<th\b([^>]*colspan="6"[^>]*)>([a-zA-Z0-9_]+)<\/th>/i
      );
      if (boundaryMatch) {
        if (!/background-color:\s*#FFD966/i.test(boundaryMatch[1])) {
          violations.push(`Boundary row for ${boundaryMatch[2]} missing yellow fill (#FFD966)`);
        }
        currentTable = boundaryMatch[2].toLowerCase();
        expectColHeader = true;
        if (!docTables.has(currentTable)) {
          docTables.set(currentTable, new Map());
        }
        continue;
      }

      if (expectColHeader) {
        const ths = Array.from(rowHtml.matchAll(/<th\b([^>]*)>([\s\S]*?)<\/th>/gi));
        const labels = ths.map((m) => decodeHtml(m[2]));
        if (
          labels.length !== expectedHeader.length ||
          expectedHeader.some((h, idx) => labels[idx] !== h)
        ) {
          violations.push(`Row ${i + 1} (${currentTable}): expected column header row after table boundary`);
        }
        if (ths.some((m) => !/background-color:\s*#FFD966/i.test(m[1]))) {
          violations.push(`Row ${i + 1} (${currentTable}): column headers missing yellow fill (#FFD966)`);
        }
        expectColHeader = false;
        continue;
      }

      if (!currentTable) {
        violations.push(`Row ${i + 1}: field row appeared before any table boundary row`);
        continue;
      }

      const cells = Array.from(rowHtml.matchAll(/<td\b[^>]*>([\s\S]*?)<\/td>/gi)).map((m) =>
        decodeHtml(m[1])
      );
      if (cells.length !== 6) {
        violations.push(`Row ${i + 1} (${currentTable}): expected 6 cells, found ${cells.length}`);
        continue;
      }

      const field = cells[0].toLowerCase();
      const dataType = cells[1].toUpperCase();
      const size = cells[2];
      const defaultVal = cells[3];
      const nullable = cells[4].toUpperCase();
      const description = cells[5];

      docTables.get(currentTable).set(field, {
        field,
        dataType,
        size,
        defaultVal,
        nullable,
        description,
      });
    }
  }

  for (const [tableName, tbl] of schema.entries()) {
    if (!docTables.has(tableName)) {
      violations.push(`Missing table in dictionary: ${tableName}`);
      continue;
    }
    const docCols = docTables.get(tableName);
    for (const [colName, col] of tbl.columns.entries()) {
      if (!docCols.has(colName)) {
        violations.push(`Missing column in ${tableName}: ${colName}`);
        continue;
      }
      const dc = docCols.get(colName);
      if (dc.dataType !== col.dataType) {
        violations.push(`Type mismatch on ${tableName}.${colName}: doc=${dc.dataType}, sql=${col.dataType}`);
      }
      if (dc.nullable !== col.nullable) {
        violations.push(`Nullability mismatch on ${tableName}.${colName}: doc=${dc.nullable}, sql=${col.nullable}`);
      }
      if (!dc.description || dc.description === '—') {
        violations.push(`Empty description on ${tableName}.${colName}`);
      }
    }
    for (const colName of docCols.keys()) {
      if (!tbl.columns.has(colName)) {
        violations.push(`Extra/phantom column in ${tableName}: ${colName}`);
      }
    }
  }

  for (const tableName of docTables.keys()) {
    if (!schema.has(tableName)) {
      violations.push(`Extra/phantom table in dictionary not in reconciled SQL: ${tableName}`);
    }
  }

  let totalCols = 0;
  for (const tbl of schema.values()) totalCols += tbl.columns.size;

  if (violations.length > 0) {
    console.error(`DATA DICTIONARY VERIFICATION FAILED (${violations.length} violation(s)):`);
    for (const v of violations.slice(0, 60)) {
      console.error(`  - ${v}`);
    }
    if (violations.length > 60) {
      console.error(`  ... and ${violations.length - 60} more`);
    }
    process.exit(1);
  }

  console.log(
    `VERIFIED OK: single table, ${schema.size}/${schema.size} tables, ${totalCols}/${totalCols} columns matched 100% (types, nullability, descriptions), 0 non-table lines.`
  );
}

function main() {
  const args = new Set(process.argv.slice(2));
  if (args.has('--dump-schema')) {
    const schema = reconcileSchema();
    const codeTables = scanCodeTables();
    const out = {
      tableCount: schema.size,
      totalColumns: Array.from(schema.values()).reduce((sum, t) => sum + t.columns.size, 0),
      tables: {},
      drift: {
        inCodeOnly: [],
        inSqlOnly: [],
      },
    };
    for (const [name, tbl] of schema.entries()) {
      out.tables[name] = {
        sourceFile: tbl.sourceFile,
        comment: tbl.comment,
        columns: Array.from(tbl.columns.values()),
        tableConstraints: tbl.tableConstraints,
        codeRefs: codeTables.has(name) ? Array.from(codeTables.get(name)).sort() : [],
      };
      if (!codeTables.has(name)) out.drift.inSqlOnly.push(name);
    }
    for (const [name, files] of codeTables.entries()) {
      if (!schema.has(name)) {
        out.drift.inCodeOnly.push({ table: name, files: Array.from(files).sort() });
      }
    }
    out.drift.inSqlOnly.sort();
    out.drift.inCodeOnly.sort((a, b) => a.table.localeCompare(b.table));
    console.log(
      `Reconciled ${out.tableCount} tables (${out.totalColumns} columns). Code-only drift: ${out.drift.inCodeOnly.length}, SQL-only: ${out.drift.inSqlOnly.length}.`
    );
    console.log('In code only:', out.drift.inCodeOnly.map((x) => `${x.table} (${x.files.join(', ')})`).join('; '));
    console.log('In SQL only:', out.drift.inSqlOnly.join(', '));
    return;
  }

  verifyDictionary(DICTIONARY_PATH);
}

if (require.main === module) {
  main();
}

module.exports = { reconcileSchema, scanCodeTables, verifyDictionary, githubSlug };
