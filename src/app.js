'use strict';

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { URL } = require('node:url');

const { EXAM_CONFIG, PRACTICAL_TASKS } = require('./questions');
const { createStore } = require('./store');
const {
  hashPassword,
  verifyPassword,
  signSession,
  verifySession,
  parseCookies,
  buildCookieHeader,
  buildClearCookieHeader,
  SESSION_COOKIE,
} = require('./auth');
const { parseMultipart, isValidDocxBuffer, inspectDocxBuffer } = require('./multipart');

const MAX_JSON_BYTES = 1024 * 1024; // 1 MB
const IS_VERCEL = Boolean(process.env.VERCEL);
const MAX_UPLOAD_BYTES = IS_VERCEL ? 4 * 1024 * 1024 : 15 * 1024 * 1024;

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

function readBodyBuffer(req, maxBytes) {
  return new Promise((resolve, reject) => {
    if (Buffer.isBuffer(req.body)) {
      if (req.body.length > maxBytes) {
        return reject(Object.assign(new Error('Request payload too large'), { statusCode: 413 }));
      }
      return resolve(req.body);
    }
    if (typeof req.body === 'string') {
      const buf = Buffer.from(req.body, 'utf8');
      if (buf.length > maxBytes) {
        return reject(Object.assign(new Error('Request payload too large'), { statusCode: 413 }));
      }
      return resolve(buf);
    }
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(Object.assign(new Error('Request payload too large'), { statusCode: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

async function readJsonBody(req) {
  if (req.body && typeof req.body === 'object' && !Buffer.isBuffer(req.body)) {
    return req.body;
  }
  const buf = await readBodyBuffer(req, MAX_JSON_BYTES);
  if (buf.length === 0) return {};
  try {
    return JSON.parse(buf.toString('utf8'));
  } catch {
    throw Object.assign(new Error('Invalid JSON body'), { statusCode: 400 });
  }
}

function sendJson(res, statusCode, payload, extraHeaders = {}) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...extraHeaders,
  });
  res.end(body);
}

function sendError(res, statusCode, message) {
  sendJson(res, statusCode, { error: message });
}

function createApp({
  dbUrl,
  dbPath = path.join(__dirname, '..', 'data', 'exam.sqlite'),
  uploadDir = path.join(__dirname, '..', 'uploads'),
  publicDir = path.join(__dirname, '..', 'public'),
} = {}) {
  let storePromise = null;

  async function getStore() {
    if (IS_VERCEL && !dbUrl && !process.env.DATABASE_URL && !process.env.POSTGRES_URL) {
      throw Object.assign(
        new Error(
          'Database not configured on Vercel. Add DATABASE_URL (or POSTGRES_URL) in Vercel Project Settings -> Environment Variables.'
        ),
        { statusCode: 503 }
      );
    }
    if (!storePromise) {
      storePromise = (async () => {
        const s = await createStore({ dbUrl, dbPath, uploadDir });
        await s.ensureReady();
        return s;
      })().catch((err) => {
        storePromise = null;
        throw err;
      });
    }
    return storePromise;
  }

  async function getAuthSession(req, store) {
    const cookies = parseCookies(req.headers.cookie);
    const token = cookies[SESSION_COOKIE];
    const secret = await store.getSessionSecret();
    const data = verifySession(token, secret);
    if (!data) return null;
    if (data.role === 'student') {
      const student = await store.driver.get('SELECT id, name, roll_number FROM students WHERE id = ?', [data.userId]);
      if (!student) return null;
      return { role: 'student', user: { id: Number(student.id), name: student.name, rollNumber: student.roll_number } };
    }
    if (data.role === 'admin') {
      const admin = await store.driver.get('SELECT id, username, display_name FROM admins WHERE id = ?', [data.userId]);
      if (!admin) return null;
      return { role: 'admin', user: { id: Number(admin.id), username: admin.username, displayName: admin.display_name } };
    }
    return null;
  }

  async function sanitizeAttemptForStudentExam(store, attempt) {
    const orderIds = JSON.parse(attempt.question_order_json);
    const questions = await store.driver.all('SELECT id, code, section, prompt, options_json, marks FROM questions');
    const qById = new Map(questions.map((q) => [Number(q.id), q]));
    const ansRows = await store.driver.all(
      'SELECT question_id, selected_index FROM attempt_answers WHERE attempt_id = ?',
      [attempt.id]
    );
    const answers = {};
    for (const row of ansRows) {
      answers[Number(row.question_id)] = row.selected_index === null ? null : Number(row.selected_index);
    }

    const orderedQuestions = orderIds.map((qid, index) => {
      const q = qById.get(Number(qid));
      return {
        order: index + 1,
        id: Number(q.id),
        code: q.code,
        section: Number(q.section),
        sectionName: EXAM_CONFIG.sections[q.section].name,
        prompt: q.prompt,
        options: JSON.parse(q.options_json),
        marks: Number(q.marks),
      };
    });

    const nowMs = Date.now();
    const expiresMs = new Date(attempt.expires_at).getTime();
    const remainingSeconds = Math.max(0, Math.floor((expiresMs - nowMs) / 1000));

    return {
      summary: await store.buildAttemptSummary(attempt),
      remainingSeconds,
      questions: orderedQuestions,
      answers,
    };
  }

  async function handleApi(req, res, url) {
    const pathname = url.pathname;
    const method = req.method;

    // 1. Public Config
    if (method === 'GET' && pathname === '/api/config') {
      return sendJson(res, 200, {
        examConfig: { ...EXAM_CONFIG, maxUploadMb: Math.floor(MAX_UPLOAD_BYTES / (1024 * 1024)) },
        practicalTasks: PRACTICAL_TASKS,
      });
    }

    // Health check
    if (method === 'GET' && pathname === '/api/health') {
      const store = await getStore();
      return sendJson(res, 200, { ok: true, db: store.driver.kind });
    }

    const store = await getStore();
    const sessionSecret = await store.getSessionSecret();

    // 2. Auth Session Check
    if (method === 'GET' && pathname === '/api/auth/me') {
      const session = await getAuthSession(req, store);
      if (!session) return sendJson(res, 200, { authenticated: false, role: null, user: null });
      return sendJson(res, 200, { authenticated: true, role: session.role, user: session.user });
    }

    // 3. Student Registration
    if (method === 'POST' && pathname === '/api/auth/student/register') {
      const body = await readJsonBody(req);
      const name = String(body.name || '').trim();
      const rollNumber = String(body.rollNumber || '').trim().toUpperCase();
      const password = String(body.password || '');

      if (name.length < 2) return sendError(res, 400, 'Please enter your full name (at least 2 characters).');
      if (rollNumber.length < 2) return sendError(res, 400, 'Please enter a valid roll number.');
      if (password.length < 4) return sendError(res, 400, 'Password must be at least 4 characters.');

      const existing = await store.driver.get(
        'SELECT id FROM students WHERE UPPER(roll_number) = UPPER(?)',
        [rollNumber]
      );
      if (existing) {
        return sendError(res, 409, 'A student with this roll number is already registered.');
      }

      const id = await store.driver.insert(
        'INSERT INTO students (name, roll_number, password_hash, created_at) VALUES (?, ?, ?, ?)',
        [name, rollNumber, hashPassword(password), new Date().toISOString()]
      );

      const user = { id, name, rollNumber };
      const token = signSession({ role: 'student', userId: user.id }, sessionSecret);
      return sendJson(res, 201, { role: 'student', user }, { 'Set-Cookie': buildCookieHeader(token) });
    }

    // 4. Student Login (Name + Roll Number + Password)
    if (method === 'POST' && pathname === '/api/auth/student/login') {
      const body = await readJsonBody(req);
      const name = String(body.name || '').trim();
      const rollNumber = String(body.rollNumber || '').trim();
      const password = String(body.password || '');

      if (!name || !rollNumber || !password) {
        return sendError(res, 400, 'Name, Roll Number, and Password are all required.');
      }

      const student = await store.driver.get(
        'SELECT * FROM students WHERE LOWER(roll_number) = LOWER(?)',
        [rollNumber]
      );

      if (!student || !verifyPassword(password, student.password_hash)) {
        return sendError(res, 401, 'Invalid roll number or password.');
      }

      if (student.name.trim().toLowerCase() !== name.toLowerCase()) {
        return sendError(res, 401, 'Student name does not match the registered roll number.');
      }

      const user = { id: Number(student.id), name: student.name, rollNumber: student.roll_number };
      const token = signSession({ role: 'student', userId: user.id }, sessionSecret);
      return sendJson(res, 200, { role: 'student', user }, { 'Set-Cookie': buildCookieHeader(token) });
    }

    // 5. Admin Login
    if (method === 'POST' && pathname === '/api/auth/admin/login') {
      const body = await readJsonBody(req);
      const username = String(body.username || '').trim();
      const password = String(body.password || '');

      if (!username || !password) {
        return sendError(res, 400, 'Username and password are required.');
      }

      const admin = await store.driver.get('SELECT * FROM admins WHERE LOWER(username) = LOWER(?)', [username]);
      if (!admin || !verifyPassword(password, admin.password_hash)) {
        return sendError(res, 401, 'Invalid admin credentials.');
      }

      const user = { id: Number(admin.id), username: admin.username, displayName: admin.display_name };
      const token = signSession({ role: 'admin', userId: user.id }, sessionSecret);
      return sendJson(res, 200, { role: 'admin', user }, { 'Set-Cookie': buildCookieHeader(token) });
    }

    // 6. Logout
    if (method === 'POST' && pathname === '/api/auth/logout') {
      return sendJson(res, 200, { ok: true }, { 'Set-Cookie': buildClearCookieHeader() });
    }

    const session = await getAuthSession(req, store);
    if (!session) {
      return sendError(res, 401, 'Authentication required.');
    }

    // ---------------- STUDENT ROUTES ----------------
    if (pathname.startsWith('/api/student/')) {
      if (session.role !== 'student') {
        return sendError(res, 403, 'Student access required.');
      }

      if (method === 'GET' && pathname === '/api/student/attempts') {
        const rows = await store.driver.all(
          'SELECT * FROM attempts WHERE student_id = ? ORDER BY id DESC',
          [session.user.id]
        );
        const attempts = [];
        for (const row of rows) {
          const synced = await store.autoSubmitIfExpired(row);
          attempts.push(await store.buildAttemptSummary(synced));
        }
        return sendJson(res, 200, { attempts });
      }

      if (method === 'POST' && pathname === '/api/student/attempts/start') {
        const existingInProgress = await store.driver.get(
          "SELECT * FROM attempts WHERE student_id = ? AND status = 'in_progress' ORDER BY id DESC LIMIT 1",
          [session.user.id]
        );
        if (existingInProgress) {
          const checked = await store.autoSubmitIfExpired(existingInProgress);
          if (checked.status === 'in_progress') {
            return sendJson(res, 200, await sanitizeAttemptForStudentExam(store, checked));
          }
        }

        const sec1Rows = await store.driver.all('SELECT id FROM questions WHERE section = 1');
        const sec2Rows = await store.driver.all('SELECT id FROM questions WHERE section = 2');
        const randomizedOrder = [
          ...store.shuffleArray(sec1Rows.map((r) => Number(r.id))),
          ...store.shuffleArray(sec2Rows.map((r) => Number(r.id))),
        ];

        const now = new Date();
        const expiresAt = new Date(now.getTime() + EXAM_CONFIG.durationMinutes * 60 * 1000);

        const attemptId = await store.driver.insert(
          `
          INSERT INTO attempts (student_id, status, started_at, expires_at, question_order_json)
          VALUES (?, 'in_progress', ?, ?, ?)
          `,
          [session.user.id, now.toISOString(), expiresAt.toISOString(), JSON.stringify(randomizedOrder)]
        );

        const attempt = await store.driver.get('SELECT * FROM attempts WHERE id = ?', [attemptId]);
        return sendJson(res, 201, await sanitizeAttemptForStudentExam(store, attempt));
      }

      const attemptMatch = pathname.match(/^\/api\/student\/attempts\/(\d+)(\/.*)?$/);
      if (attemptMatch) {
        const attemptId = Number(attemptMatch[1]);
        const subRoute = attemptMatch[2] || '';
        let attempt = await store.driver.get(
          'SELECT * FROM attempts WHERE id = ? AND student_id = ?',
          [attemptId, session.user.id]
        );
        if (!attempt) return sendError(res, 404, 'Exam attempt not found.');
        attempt = await store.autoSubmitIfExpired(attempt);

        if (method === 'GET' && subRoute === '') {
          if (attempt.status === 'submitted') {
            return sendJson(res, 200, { submitted: true, ...(await store.buildAttemptReport(attempt)) });
          }
          return sendJson(res, 200, { submitted: false, ...(await sanitizeAttemptForStudentExam(store, attempt)) });
        }

        if (method === 'PUT' && subRoute === '/answer') {
          if (attempt.status !== 'in_progress') {
            return sendError(res, 409, 'Exam has already been submitted or time has expired.');
          }
          const body = await readJsonBody(req);
          const questionId = Number(body.questionId);
          const selectedIndex =
            body.selectedIndex === null || body.selectedIndex === undefined ? null : Number(body.selectedIndex);

          const orderIds = JSON.parse(attempt.question_order_json).map(Number);
          if (!orderIds.includes(questionId)) {
            return sendError(res, 400, 'Question does not belong to this attempt.');
          }
          if (selectedIndex !== null && (!Number.isInteger(selectedIndex) || selectedIndex < 0 || selectedIndex > 3)) {
            return sendError(res, 400, 'Invalid option index.');
          }

          if (selectedIndex === null) {
            await store.driver.run(
              'DELETE FROM attempt_answers WHERE attempt_id = ? AND question_id = ?',
              [attemptId, questionId]
            );
          } else {
            await store.driver.run(
              `
              INSERT INTO attempt_answers (attempt_id, question_id, selected_index, updated_at)
              VALUES (?, ?, ?, ?)
              ON CONFLICT(attempt_id, question_id) DO UPDATE SET
                selected_index = excluded.selected_index,
                updated_at = excluded.updated_at
              `,
              [attemptId, questionId, selectedIndex, new Date().toISOString()]
            );
          }

          const cntRow = await store.driver.get(
            'SELECT COUNT(*) AS cnt FROM attempt_answers WHERE attempt_id = ?',
            [attemptId]
          );
          return sendJson(res, 200, { ok: true, attemptedCount: Number(cntRow.cnt) });
        }

        if (method === 'PUT' && subRoute === '/practical-checklist') {
          if (attempt.practical_status === 'graded') {
            return sendError(res, 409, 'Practical work has already been graded.');
          }
          const body = await readJsonBody(req);
          const checklist = {};
          for (const task of PRACTICAL_TASKS) {
            checklist[task.id] = Boolean(body.checklist && body.checklist[task.id]);
          }
          await store.driver.run('UPDATE attempts SET practical_checklist_json = ? WHERE id = ?', [
            JSON.stringify(checklist),
            attemptId,
          ]);
          return sendJson(res, 200, { ok: true, checklist });
        }

        if (method === 'POST' && subRoute === '/practical-upload') {
          if (attempt.practical_status === 'graded') {
            return sendError(res, 409, 'Practical work has already been graded by the examiner.');
          }
          const bodyBuf = await readBodyBuffer(req, MAX_UPLOAD_BYTES + 1024 * 64);
          const { files } = parseMultipart(bodyBuf, req.headers['content-type'] || '');
          const uploaded = files.file;
          if (!uploaded || !uploaded.filename) {
            return sendError(res, 400, 'No DOCX file provided.');
          }
          const baseName = path.basename(uploaded.filename).replace(/[^a-zA-Z0-9._-]/g, '_');
          if (!baseName.toLowerCase().endsWith('.docx')) {
            return sendError(res, 400, 'Only .docx MS Word documents are accepted.');
          }
          if (uploaded.data.length === 0 || uploaded.data.length > MAX_UPLOAD_BYTES) {
            return sendError(
              res,
              400,
              `File size must be between 1 byte and ${Math.floor(MAX_UPLOAD_BYTES / (1024 * 1024))} MB.`
            );
          }
          if (!isValidDocxBuffer(uploaded.data)) {
            return sendError(res, 400, 'Uploaded file is not a valid DOCX document.');
          }

          const updated = await store.savePracticalFile(attempt, baseName, uploaded.data);
          return sendJson(res, 200, { ok: true, summary: await store.buildAttemptSummary(updated) });
        }

        if (method === 'POST' && subRoute === '/submit') {
          const graded = attempt.status === 'submitted' ? attempt : await store.gradeAttemptMcqs(attemptId);
          return sendJson(res, 200, await store.buildAttemptReport(graded));
        }

        if (method === 'GET' && subRoute === '/report') {
          if (attempt.status !== 'submitted') {
            return sendError(res, 400, 'Exam is still in progress. Submit first to view the report.');
          }
          return sendJson(res, 200, await store.buildAttemptReport(attempt));
        }

        if (method === 'GET' && subRoute === '/practical-file') {
          const fileData = await store.readPracticalFile(attempt);
          if (!fileData) return sendError(res, 404, 'No practical file uploaded.');
          res.writeHead(200, {
            'Content-Type': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
            'Content-Disposition': `attachment; filename="${fileData.fileName}"`,
            'Content-Length': fileData.buffer.length,
          });
          return res.end(fileData.buffer);
        }
      }
    }

    // ---------------- ADMIN / EXAMINER ROUTES ----------------
    if (pathname.startsWith('/api/admin/')) {
      if (session.role !== 'admin') {
        return sendError(res, 403, 'Admin / Examiner access required.');
      }

      if (method === 'GET' && pathname === '/api/admin/overview') {
        const rawAttempts = await store.driver.all('SELECT * FROM attempts ORDER BY id DESC');
        const studentRows = await store.driver.all(
          'SELECT id, name, roll_number, created_at FROM students ORDER BY id DESC'
        );
        const studentMap = new Map(studentRows.map((s) => [Number(s.id), s]));

        const attempts = [];
        for (const a of rawAttempts) {
          const synced = await store.autoSubmitIfExpired(a);
          attempts.push(await store.buildAttemptSummary(synced, studentMap));
        }
        const students = studentRows.map((s) => ({
          id: Number(s.id),
          name: s.name,
          rollNumber: s.roll_number,
          createdAt: s.created_at,
        }));

        const submitted = attempts.filter((a) => a.status === 'submitted');
        const pendingPractical = submitted.filter((a) => a.practicalStatus === 'pending').length;
        const gradedPractical = submitted.filter((a) => a.practicalStatus === 'graded').length;
        const avgTotal =
          gradedPractical > 0
            ? Number(
                (
                  submitted
                    .filter((a) => a.practicalStatus === 'graded')
                    .reduce((acc, a) => acc + a.totalScore, 0) / gradedPractical
                ).toFixed(2)
              )
            : 0;

        return sendJson(res, 200, {
          stats: {
            totalStudents: students.length,
            totalAttempts: attempts.length,
            submittedAttempts: submitted.length,
            pendingPractical,
            gradedPractical,
            averageFinalScore: avgTotal,
          },
          attempts,
          students,
        });
      }

      if (method === 'GET' && pathname === '/api/admin/export-csv') {
        const rawAttempts = await store.driver.all('SELECT * FROM attempts ORDER BY id DESC');
        const studentRows = await store.driver.all('SELECT id, name, roll_number FROM students');
        const studentMap = new Map(studentRows.map((s) => [Number(s.id), s]));
        const attempts = [];
        for (const a of rawAttempts) {
          const synced = await store.autoSubmitIfExpired(a);
          attempts.push(await store.buildAttemptSummary(synced, studentMap));
        }

        const csvCell = (val) => `"${String(val ?? '').replace(/"/g, '""')}"`;
        const header = [
          'Attempt ID',
          'Student Name',
          'Roll Number',
          'Status',
          'Started At',
          'Submitted At',
          'Attempted MCQs',
          'Correct MCQs',
          'Wrong MCQs',
          'Section 1 (20)',
          'Section 2 (40)',
          'MCQ Total (60)',
          'Practical Status',
          'Practical Score (40)',
          'Final Total (100)',
          'Percentage',
          'Grade',
          'Result',
          'DOCX File',
          'Examiner Remarks',
        ];
        const rows = attempts.map((a) => [
          a.id,
          a.studentName,
          a.rollNumber,
          a.status,
          a.startedAt,
          a.submittedAt || '',
          a.attemptedCount,
          a.correctCount,
          a.wrongCount,
          a.section1Score,
          a.section2Score,
          a.mcqScore,
          a.practicalStatus,
          a.practicalStatus === 'graded' ? a.practicalScore : '',
          a.status === 'submitted' ? a.totalScore : '',
          a.percentage ?? '',
          a.grade,
          a.result,
          a.practicalFileName || '',
          a.practicalRemarks || '',
        ]);
        const csvContent = [header, ...rows].map((r) => r.map(csvCell).join(',')).join('\r\n');
        res.writeHead(200, {
          'Content-Type': 'text/csv; charset=utf-8',
          'Content-Disposition': 'attachment; filename="nextgen_exam_records.csv"',
        });
        return res.end('\uFEFF' + csvContent);
      }

      if (method === 'POST' && pathname === '/api/admin/students') {
        const body = await readJsonBody(req);
        const name = String(body.name || '').trim();
        const rollNumber = String(body.rollNumber || '').trim().toUpperCase();
        const password = String(body.password || '');
        if (name.length < 2 || rollNumber.length < 2 || password.length < 4) {
          return sendError(res, 400, 'Valid name, roll number, and password (min 4 chars) are required.');
        }
        const exists = await store.driver.get(
          'SELECT id FROM students WHERE UPPER(roll_number) = UPPER(?)',
          [rollNumber]
        );
        if (exists) return sendError(res, 409, 'Roll number already exists.');
        const id = await store.driver.insert(
          'INSERT INTO students (name, roll_number, password_hash, created_at) VALUES (?, ?, ?, ?)',
          [name, rollNumber, hashPassword(password), new Date().toISOString()]
        );
        return sendJson(res, 201, { student: { id, name, rollNumber } });
      }

      const adminAttemptMatch = pathname.match(/^\/api\/admin\/attempts\/(\d+)(\/.*)?$/);
      if (adminAttemptMatch) {
        const attemptId = Number(adminAttemptMatch[1]);
        const subRoute = adminAttemptMatch[2] || '';
        let attempt = await store.driver.get('SELECT * FROM attempts WHERE id = ?', [attemptId]);
        if (!attempt) return sendError(res, 404, 'Attempt not found.');
        attempt = await store.autoSubmitIfExpired(attempt);

        if (method === 'GET' && subRoute === '') {
          const report = await store.buildAttemptReport(attempt);
          const fileData = await store.readPracticalFile(attempt);
          const docxInspection = fileData ? inspectDocxBuffer(fileData.buffer) : null;
          return sendJson(res, 200, { ...report, docxInspection });
        }

        if (method === 'GET' && subRoute === '/practical-file') {
          const fileData = await store.readPracticalFile(attempt);
          if (!fileData) return sendError(res, 404, 'No practical file uploaded.');
          res.writeHead(200, {
            'Content-Type': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
            'Content-Disposition': `attachment; filename="${fileData.fileName}"`,
            'Content-Length': fileData.buffer.length,
          });
          return res.end(fileData.buffer);
        }

        if (method === 'POST' && subRoute === '/grade-practical') {
          if (attempt.status !== 'submitted') {
            return sendError(res, 400, 'Student has not submitted this exam attempt yet.');
          }
          const body = await readJsonBody(req);
          const breakdownInput = body.breakdown || {};
          const remarks = String(body.remarks || '').trim();

          const breakdown = {};
          let practicalScore = 0;
          for (const task of PRACTICAL_TASKS) {
            const val = Number(breakdownInput[task.id] ?? 0);
            if (Number.isNaN(val) || val < 0 || val > task.maxMarks) {
              return sendError(res, 400, `Marks for ${task.id} must be between 0 and ${task.maxMarks}.`);
            }
            const rounded = Math.round(val * 2) / 2;
            breakdown[task.id] = rounded;
            practicalScore += rounded;
          }

          const totalScore = Number(attempt.mcq_score) + practicalScore;
          const gradedAt = new Date().toISOString();

          await store.driver.run(
            `
            UPDATE attempts
            SET practical_status = 'graded',
                practical_breakdown_json = ?,
                practical_score = ?,
                practical_remarks = ?,
                graded_by = ?,
                graded_at = ?,
                total_score = ?
            WHERE id = ?
            `,
            [
              JSON.stringify(breakdown),
              practicalScore,
              remarks,
              session.user.displayName,
              gradedAt,
              totalScore,
              attemptId,
            ]
          );

          const updated = await store.driver.get('SELECT * FROM attempts WHERE id = ?', [attemptId]);
          return sendJson(res, 200, { ok: true, summary: await store.buildAttemptSummary(updated) });
        }
      }
    }

    return sendError(res, 404, 'API endpoint not found.');
  }

  function serveStatic(req, res, url) {
    let relPath = decodeURIComponent(url.pathname);
    if (relPath === '/') relPath = '/index.html';
    const safePath = path.normalize(relPath).replace(/^(\.\.[/\\])+/, '');
    let fullPath = path.join(publicDir, safePath);

    if (!fullPath.startsWith(publicDir) || !fs.existsSync(fullPath) || fs.statSync(fullPath).isDirectory()) {
      fullPath = path.join(publicDir, 'index.html');
    }
    const ext = path.extname(fullPath).toLowerCase();
    const contentType = MIME_TYPES[ext] || 'application/octet-stream';
    const data = fs.readFileSync(fullPath);
    res.writeHead(200, { 'Content-Type': contentType });
    res.end(data);
  }

  async function requestHandler(req, res) {
    try {
      const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
      if (url.pathname.startsWith('/api/')) {
        await handleApi(req, res, url);
      } else {
        serveStatic(req, res, url);
      }
    } catch (err) {
      const status = err.statusCode || 500;
      if (!res.headersSent) {
        sendError(res, status, err.message || 'Internal server error');
      }
    }
  }

  const server = http.createServer(requestHandler);
  return { server, requestHandler, getStore };
}

module.exports = { createApp };
