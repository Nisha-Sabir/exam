'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { QUESTIONS, EXAM_CONFIG, PRACTICAL_TASKS } = require('./questions');
const { hashPassword } = require('./auth');

function convertPlaceholdersToPg(sql) {
  let idx = 0;
  return sql.replace(/\?/g, () => {
    idx += 1;
    return `$${idx}`;
  });
}

function createSqliteDriver(dbPath) {
  const { DatabaseSync } = require('node:sqlite');
  const dir = path.dirname(dbPath);
  if (dir && dir !== '.' && !fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec('PRAGMA foreign_keys = ON;');

  return {
    kind: 'sqlite',
    raw: db,
    async initSchema() {
      db.exec(`
        CREATE TABLE IF NOT EXISTS settings (
          key TEXT PRIMARY KEY,
          value TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS students (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          name TEXT NOT NULL,
          roll_number TEXT NOT NULL UNIQUE,
          password_hash TEXT NOT NULL,
          created_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS admins (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          username TEXT NOT NULL UNIQUE,
          display_name TEXT NOT NULL,
          password_hash TEXT NOT NULL,
          created_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS questions (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          code TEXT NOT NULL UNIQUE,
          section INTEGER NOT NULL,
          prompt TEXT NOT NULL,
          options_json TEXT NOT NULL,
          correct_index INTEGER NOT NULL,
          marks REAL NOT NULL
        );
        CREATE TABLE IF NOT EXISTS attempts (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          student_id INTEGER NOT NULL,
          status TEXT NOT NULL DEFAULT 'in_progress',
          started_at TEXT NOT NULL,
          expires_at TEXT NOT NULL,
          submitted_at TEXT,
          question_order_json TEXT NOT NULL,
          practical_checklist_json TEXT NOT NULL DEFAULT '{}',
          practical_file_name TEXT,
          practical_file_path TEXT,
          practical_file_size INTEGER,
          practical_uploaded_at TEXT,
          section1_score REAL NOT NULL DEFAULT 0,
          section2_score REAL NOT NULL DEFAULT 0,
          mcq_score REAL NOT NULL DEFAULT 0,
          attempted_count INTEGER NOT NULL DEFAULT 0,
          correct_count INTEGER NOT NULL DEFAULT 0,
          wrong_count INTEGER NOT NULL DEFAULT 0,
          practical_status TEXT NOT NULL DEFAULT 'pending',
          practical_breakdown_json TEXT NOT NULL DEFAULT '{}',
          practical_score REAL NOT NULL DEFAULT 0,
          practical_remarks TEXT NOT NULL DEFAULT '',
          graded_by TEXT,
          graded_at TEXT,
          total_score REAL NOT NULL DEFAULT 0,
          FOREIGN KEY (student_id) REFERENCES students(id) ON DELETE CASCADE
        );
        CREATE TABLE IF NOT EXISTS attempt_answers (
          attempt_id INTEGER NOT NULL,
          question_id INTEGER NOT NULL,
          selected_index INTEGER,
          updated_at TEXT NOT NULL,
          PRIMARY KEY (attempt_id, question_id),
          FOREIGN KEY (attempt_id) REFERENCES attempts(id) ON DELETE CASCADE,
          FOREIGN KEY (question_id) REFERENCES questions(id) ON DELETE CASCADE
        );
      `);
    },
    async get(sql, params = []) {
      return db.prepare(sql).get(...params);
    },
    async all(sql, params = []) {
      return db.prepare(sql).all(...params);
    },
    async run(sql, params = []) {
      return db.prepare(sql).run(...params);
    },
    async insert(sql, params = []) {
      const info = db.prepare(sql).run(...params);
      return Number(info.lastInsertRowid);
    },
    async close() {
      db.close();
    },
  };
}

function sanitizePgConnectionString(raw) {
  let s = String(raw || '').trim();
  // Strip accidental key= prefix
  s = s.replace(/^(?:DATABASE_URL|POSTGRES_URL)\s*=\s*/i, '').trim();
  // Strip Neon's `psql '...'` wrapper
  if (/^psql\s+/i.test(s)) {
    s = s.replace(/^psql\s+/i, '').trim();
  }
  // Strip surrounding single or double quotes
  if ((s.startsWith("'") && s.endsWith("'")) || (s.startsWith('"') && s.endsWith('"'))) {
    s = s.slice(1, -1).trim();
  }
  // Extract postgres(ql):// URL if surrounded by extra CLI tokens
  const urlMatch = s.match(/postgres(?:ql)?:\/\/[^\s'"]+/i);
  if (urlMatch) {
    s = urlMatch[0];
  }
  // Safely encode special characters (@, #, ?, /) in user/password using last '@' before host
  const schemeMatch = s.match(/^(postgres(?:ql)?:\/\/)(.+)$/i);
  if (schemeMatch) {
    const scheme = schemeMatch[1];
    const rest = schemeMatch[2];
    const lastAt = rest.lastIndexOf('@');
    if (lastAt > 0) {
      const userInfo = rest.slice(0, lastAt);
      const hostAndPath = rest.slice(lastAt + 1);
      const colonIdx = userInfo.indexOf(':');
      if (colonIdx > 0) {
        const rawUser = userInfo.slice(0, colonIdx);
        const rawPass = userInfo.slice(colonIdx + 1);
        const safeDecode = (v) => {
          try {
            return decodeURIComponent(v);
          } catch {
            return v;
          }
        };
        s = `${scheme}${encodeURIComponent(safeDecode(rawUser))}:${encodeURIComponent(safeDecode(rawPass))}@${hostAndPath}`;
      }
    }
  }
  return s;
}

function createPgDriver(rawConnectionString) {
  const { Pool } = require('pg');
  const { parse: parsePgUrl } = require('pg-connection-string');
  const connectionString = sanitizePgConnectionString(rawConnectionString);
  const parsed = parsePgUrl(connectionString);
  if (!parsed || !parsed.host || parsed.host === 'base') {
    throw Object.assign(
      new Error(
        'Invalid DATABASE_URL / POSTGRES_URL format. Paste only the postgresql://... URL (without "psql" or quotes).'
      ),
      { statusCode: 500 }
    );
  }
  const needsSsl = !/sslmode=disable/i.test(connectionString) && !/localhost|127\.0\.0\.1/i.test(connectionString);
  const pool = new Pool({
    connectionString,
    ssl: needsSsl ? { rejectUnauthorized: false } : false,
    max: 5,
  });

  return {
    kind: 'postgres',
    raw: pool,
    async initSchema() {
      await pool.query(`
        CREATE TABLE IF NOT EXISTS settings (
          key TEXT PRIMARY KEY,
          value TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS students (
          id SERIAL PRIMARY KEY,
          name TEXT NOT NULL,
          roll_number TEXT NOT NULL UNIQUE,
          password_hash TEXT NOT NULL,
          created_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS admins (
          id SERIAL PRIMARY KEY,
          username TEXT NOT NULL UNIQUE,
          display_name TEXT NOT NULL,
          password_hash TEXT NOT NULL,
          created_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS questions (
          id SERIAL PRIMARY KEY,
          code TEXT NOT NULL UNIQUE,
          section INTEGER NOT NULL,
          prompt TEXT NOT NULL,
          options_json TEXT NOT NULL,
          correct_index INTEGER NOT NULL,
          marks DOUBLE PRECISION NOT NULL
        );
        CREATE TABLE IF NOT EXISTS attempts (
          id SERIAL PRIMARY KEY,
          student_id INTEGER NOT NULL REFERENCES students(id) ON DELETE CASCADE,
          status TEXT NOT NULL DEFAULT 'in_progress',
          started_at TEXT NOT NULL,
          expires_at TEXT NOT NULL,
          submitted_at TEXT,
          question_order_json TEXT NOT NULL,
          practical_checklist_json TEXT NOT NULL DEFAULT '{}',
          practical_file_name TEXT,
          practical_file_path TEXT,
          practical_file_size INTEGER,
          practical_uploaded_at TEXT,
          section1_score DOUBLE PRECISION NOT NULL DEFAULT 0,
          section2_score DOUBLE PRECISION NOT NULL DEFAULT 0,
          mcq_score DOUBLE PRECISION NOT NULL DEFAULT 0,
          attempted_count INTEGER NOT NULL DEFAULT 0,
          correct_count INTEGER NOT NULL DEFAULT 0,
          wrong_count INTEGER NOT NULL DEFAULT 0,
          practical_status TEXT NOT NULL DEFAULT 'pending',
          practical_breakdown_json TEXT NOT NULL DEFAULT '{}',
          practical_score DOUBLE PRECISION NOT NULL DEFAULT 0,
          practical_remarks TEXT NOT NULL DEFAULT '',
          graded_by TEXT,
          graded_at TEXT,
          total_score DOUBLE PRECISION NOT NULL DEFAULT 0
        );
        CREATE TABLE IF NOT EXISTS attempt_answers (
          attempt_id INTEGER NOT NULL REFERENCES attempts(id) ON DELETE CASCADE,
          question_id INTEGER NOT NULL REFERENCES questions(id) ON DELETE CASCADE,
          selected_index INTEGER,
          updated_at TEXT NOT NULL,
          PRIMARY KEY (attempt_id, question_id)
        );
        CREATE TABLE IF NOT EXISTS practical_files (
          attempt_id INTEGER PRIMARY KEY REFERENCES attempts(id) ON DELETE CASCADE,
          file_name TEXT NOT NULL,
          file_data BYTEA NOT NULL,
          uploaded_at TEXT NOT NULL
        );
      `);
    },
    async get(sql, params = []) {
      const res = await pool.query(convertPlaceholdersToPg(sql), params);
      return res.rows[0];
    },
    async all(sql, params = []) {
      const res = await pool.query(convertPlaceholdersToPg(sql), params);
      return res.rows;
    },
    async run(sql, params = []) {
      return pool.query(convertPlaceholdersToPg(sql), params);
    },
    async insert(sql, params = []) {
      const pgSql = `${convertPlaceholdersToPg(sql)} RETURNING id`;
      const res = await pool.query(pgSql, params);
      return Number(res.rows[0].id);
    },
    async close() {
      await pool.end();
    },
  };
}

function shuffleArray(items) {
  const copy = [...items];
  for (let i = copy.length - 1; i > 0; i -= 1) {
    const j = crypto.randomInt(0, i + 1);
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy;
}

function computeGrade(totalScore, practicalStatus) {
  if (practicalStatus !== 'graded') {
    return { percentage: null, grade: 'Pending', result: 'Pending Practical Review' };
  }
  const pct = Number(((totalScore / EXAM_CONFIG.totalMarks) * 100).toFixed(2));
  let grade = 'F';
  if (pct >= 90) grade = 'A+';
  else if (pct >= 80) grade = 'A';
  else if (pct >= 70) grade = 'B';
  else if (pct >= 60) grade = 'C';
  else if (pct >= EXAM_CONFIG.passPercentage) grade = 'D';
  const result = pct >= EXAM_CONFIG.passPercentage ? 'PASS' : 'FAIL';
  return { percentage: pct, grade, result };
}

async function createStore({ dbUrl, dbPath, uploadDir } = {}) {
  const connectionString = dbUrl !== undefined ? dbUrl : process.env.DATABASE_URL || process.env.POSTGRES_URL || '';
  const driver = connectionString ? createPgDriver(connectionString) : createSqliteDriver(dbPath);

  if (driver.kind === 'sqlite' && uploadDir && !fs.existsSync(uploadDir)) {
    fs.mkdirSync(uploadDir, { recursive: true });
  }

  let initialized = false;
  let initPromise = null;

  async function ensureReady() {
    if (initialized) return;
    if (!initPromise) {
      initPromise = (async () => {
        await driver.initSchema();

        const existingSecret = await driver.get('SELECT value FROM settings WHERE key = ?', ['session_secret']);
        if (!existingSecret) {
          const secret = process.env.SESSION_SECRET || crypto.randomBytes(32).toString('hex');
          await driver.run(
            'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO NOTHING',
            ['session_secret', secret]
          );
        }

        for (const q of QUESTIONS) {
          await driver.run(
            `
            INSERT INTO questions (code, section, prompt, options_json, correct_index, marks)
            VALUES (?, ?, ?, ?, ?, ?)
            ON CONFLICT(code) DO UPDATE SET
              section = excluded.section,
              prompt = excluded.prompt,
              options_json = excluded.options_json,
              correct_index = excluded.correct_index,
              marks = excluded.marks
            `,
            [q.code, q.section, q.prompt, JSON.stringify(q.options), q.correctIndex, q.marks]
          );
        }

        const adminRow = await driver.get('SELECT COUNT(*) AS cnt FROM admins');
        if (Number(adminRow.cnt) === 0) {
          const adminPass = process.env.ADMIN_PASSWORD || 'nextgen2026';
          await driver.run(
            'INSERT INTO admins (username, display_name, password_hash, created_at) VALUES (?, ?, ?, ?)',
            ['admin', 'Examiner / Admin', hashPassword(adminPass), new Date().toISOString()]
          );
        }

        const studentRow = await driver.get('SELECT COUNT(*) AS cnt FROM students');
        if (Number(studentRow.cnt) === 0) {
          await driver.run(
            'INSERT INTO students (name, roll_number, password_hash, created_at) VALUES (?, ?, ?, ?)',
            ['Aarav Khan', 'NG-101', hashPassword('student123'), new Date().toISOString()]
          );
        }

        initialized = true;
      })().catch((err) => {
        initPromise = null;
        throw err;
      });
    }
    await initPromise;
  }

  async function getSessionSecret() {
    await ensureReady();
    if (process.env.SESSION_SECRET) return process.env.SESSION_SECRET;
    const row = await driver.get('SELECT value FROM settings WHERE key = ?', ['session_secret']);
    return row.value;
  }

  async function gradeAttemptMcqs(attemptId, submittedAtIso = new Date().toISOString()) {
    const attempt = await driver.get('SELECT * FROM attempts WHERE id = ?', [attemptId]);
    if (!attempt) return null;

    const orderIds = JSON.parse(attempt.question_order_json);
    const questions = await driver.all('SELECT * FROM questions');
    const qById = new Map(questions.map((q) => [Number(q.id), q]));
    const answerRows = await driver.all(
      'SELECT question_id, selected_index FROM attempt_answers WHERE attempt_id = ?',
      [attemptId]
    );
    const ansByQid = new Map(answerRows.map((a) => [Number(a.question_id), a.selected_index]));

    let section1Score = 0;
    let section2Score = 0;
    let attemptedCount = 0;
    let correctCount = 0;
    let wrongCount = 0;

    for (const qid of orderIds) {
      const q = qById.get(Number(qid));
      if (!q) continue;
      const sel = ansByQid.has(Number(qid)) ? ansByQid.get(Number(qid)) : null;
      if (sel !== null && sel !== undefined) {
        attemptedCount += 1;
        if (Number(sel) === Number(q.correct_index)) {
          correctCount += 1;
          if (Number(q.section) === 1) section1Score += Number(q.marks);
          else if (Number(q.section) === 2) section2Score += Number(q.marks);
        } else {
          wrongCount += 1;
        }
      }
    }

    const mcqScore = section1Score + section2Score;
    const totalScore = mcqScore + (attempt.practical_status === 'graded' ? Number(attempt.practical_score) : 0);

    await driver.run(
      `
      UPDATE attempts
      SET status = 'submitted',
          submitted_at = COALESCE(submitted_at, ?),
          section1_score = ?,
          section2_score = ?,
          mcq_score = ?,
          attempted_count = ?,
          correct_count = ?,
          wrong_count = ?,
          total_score = ?
      WHERE id = ?
      `,
      [submittedAtIso, section1Score, section2Score, mcqScore, attemptedCount, correctCount, wrongCount, totalScore, attemptId]
    );

    return driver.get('SELECT * FROM attempts WHERE id = ?', [attemptId]);
  }

  async function autoSubmitIfExpired(attempt) {
    if (!attempt || attempt.status !== 'in_progress') return attempt;
    const now = Date.now();
    const expiresAtMs = new Date(attempt.expires_at).getTime();
    if (now >= expiresAtMs) {
      return gradeAttemptMcqs(attempt.id, attempt.expires_at);
    }
    return attempt;
  }

  async function buildAttemptSummary(attempt, studentMap = null) {
    const student = studentMap
      ? studentMap.get(Number(attempt.student_id))
      : await driver.get('SELECT id, name, roll_number FROM students WHERE id = ?', [attempt.student_id]);
    const totalScore = Number(attempt.total_score || 0);
    const gradeInfo = computeGrade(totalScore, attempt.practical_status);
    return {
      id: Number(attempt.id),
      studentId: Number(attempt.student_id),
      studentName: student ? student.name : 'Unknown',
      rollNumber: student ? student.roll_number : '-',
      status: attempt.status,
      startedAt: attempt.started_at,
      expiresAt: attempt.expires_at,
      submittedAt: attempt.submitted_at,
      attemptedCount: Number(attempt.attempted_count || 0),
      correctCount: Number(attempt.correct_count || 0),
      wrongCount: Number(attempt.wrong_count || 0),
      unansweredCount:
        EXAM_CONFIG.sections[1].questionCount +
        EXAM_CONFIG.sections[2].questionCount -
        Number(attempt.attempted_count || 0),
      section1Score: Number(attempt.section1_score || 0),
      section1Total: EXAM_CONFIG.sections[1].totalMarks,
      section2Score: Number(attempt.section2_score || 0),
      section2Total: EXAM_CONFIG.sections[2].totalMarks,
      mcqScore: Number(attempt.mcq_score || 0),
      mcqTotal: EXAM_CONFIG.mcqTotalMarks,
      practicalStatus: attempt.practical_status,
      practicalScore: Number(attempt.practical_score || 0),
      practicalTotal: EXAM_CONFIG.practicalTotalMarks,
      practicalBreakdown: JSON.parse(attempt.practical_breakdown_json || '{}'),
      practicalChecklist: JSON.parse(attempt.practical_checklist_json || '{}'),
      practicalRemarks: attempt.practical_remarks || '',
      practicalFileName: attempt.practical_file_name || null,
      practicalFileSize: attempt.practical_file_size ? Number(attempt.practical_file_size) : null,
      practicalUploadedAt: attempt.practical_uploaded_at || null,
      gradedBy: attempt.graded_by || null,
      gradedAt: attempt.graded_at || null,
      totalScore,
      totalPossible: EXAM_CONFIG.totalMarks,
      percentage: gradeInfo.percentage,
      grade: gradeInfo.grade,
      result: gradeInfo.result,
      practicalTasks: PRACTICAL_TASKS,
    };
  }

  async function buildAttemptReport(attempt) {
    const summary = await buildAttemptSummary(attempt);
    const orderIds = JSON.parse(attempt.question_order_json);
    const questions = await driver.all('SELECT * FROM questions');
    const qById = new Map(questions.map((q) => [Number(q.id), q]));
    const answerRows = await driver.all(
      'SELECT question_id, selected_index FROM attempt_answers WHERE attempt_id = ?',
      [attempt.id]
    );
    const ansByQid = new Map(answerRows.map((a) => [Number(a.question_id), a.selected_index]));

    const items = orderIds.map((qid, idx) => {
      const q = qById.get(Number(qid));
      const options = JSON.parse(q.options_json);
      const selectedIndex = ansByQid.has(Number(qid)) ? ansByQid.get(Number(qid)) : null;
      const isAnswered = selectedIndex !== null && selectedIndex !== undefined;
      const isCorrect = isAnswered && Number(selectedIndex) === Number(q.correct_index);
      const marksPossible = Number(q.marks);
      return {
        order: idx + 1,
        id: Number(q.id),
        code: q.code,
        section: Number(q.section),
        sectionName: EXAM_CONFIG.sections[q.section].name,
        prompt: q.prompt,
        options,
        selectedIndex: isAnswered ? Number(selectedIndex) : null,
        selectedText: isAnswered ? options[Number(selectedIndex)] : null,
        correctIndex: Number(q.correct_index),
        correctText: options[Number(q.correct_index)],
        isAnswered,
        isCorrect,
        marksPossible,
        marksAwarded: isCorrect ? marksPossible : 0,
      };
    });

    return { summary, items };
  }

  async function savePracticalFile(attempt, baseName, buffer) {
    const uploadedAt = new Date().toISOString();
    if (driver.kind === 'postgres') {
      await driver.run(
        `
        INSERT INTO practical_files (attempt_id, file_name, file_data, uploaded_at)
        VALUES (?, ?, ?, ?)
        ON CONFLICT(attempt_id) DO UPDATE SET
          file_name = excluded.file_name,
          file_data = excluded.file_data,
          uploaded_at = excluded.uploaded_at
        `,
        [attempt.id, baseName, buffer, uploadedAt]
      );
      await driver.run(
        `
        UPDATE attempts
        SET practical_file_name = ?,
            practical_file_path = ?,
            practical_file_size = ?,
            practical_uploaded_at = ?
        WHERE id = ?
        `,
        [baseName, `pg:${attempt.id}`, buffer.length, uploadedAt, attempt.id]
      );
    } else {
      if (attempt.practical_file_path) {
        const oldFull = path.join(uploadDir, attempt.practical_file_path);
        if (fs.existsSync(oldFull)) {
          try {
            fs.unlinkSync(oldFull);
          } catch {}
        }
      }
      const storedName = `attempt_${attempt.id}_${crypto.randomBytes(6).toString('hex')}_${baseName}`;
      fs.writeFileSync(path.join(uploadDir, storedName), buffer);
      await driver.run(
        `
        UPDATE attempts
        SET practical_file_name = ?,
            practical_file_path = ?,
            practical_file_size = ?,
            practical_uploaded_at = ?
        WHERE id = ?
        `,
        [baseName, storedName, buffer.length, uploadedAt, attempt.id]
      );
    }
    return driver.get('SELECT * FROM attempts WHERE id = ?', [attempt.id]);
  }

  async function readPracticalFile(attempt) {
    if (!attempt.practical_file_path) return null;
    if (driver.kind === 'postgres') {
      const row = await driver.get('SELECT file_name, file_data FROM practical_files WHERE attempt_id = ?', [attempt.id]);
      if (!row) return null;
      return { fileName: row.file_name, buffer: Buffer.from(row.file_data) };
    }
    const fullPath = path.join(uploadDir, attempt.practical_file_path);
    if (!fs.existsSync(fullPath)) return null;
    return { fileName: attempt.practical_file_name, buffer: fs.readFileSync(fullPath) };
  }

  return {
    driver,
    ensureReady,
    getSessionSecret,
    shuffleArray,
    gradeAttemptMcqs,
    autoSubmitIfExpired,
    buildAttemptSummary,
    buildAttemptReport,
    savePracticalFile,
    readPracticalFile,
    close: () => driver.close(),
  };
}

module.exports = { createStore, sanitizePgConnectionString };
