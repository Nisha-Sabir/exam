'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createApp } = require('../src/app');
const { sanitizePgConnectionString } = require('../src/store');
const { QUESTIONS, EXAM_CONFIG, PRACTICAL_TASKS } = require('../src/questions');

function buildMinimalZip(files) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;

  for (const [name, contentStr] of Object.entries(files)) {
    const nameBuf = Buffer.from(name, 'utf8');
    const dataBuf = Buffer.from(contentStr, 'utf8');

    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4);
    localHeader.writeUInt16LE(0, 6);
    localHeader.writeUInt16LE(0, 8); // stored
    localHeader.writeUInt16LE(0, 10);
    localHeader.writeUInt16LE(0, 12);
    localHeader.writeUInt32LE(0, 14);
    localHeader.writeUInt32LE(dataBuf.length, 18);
    localHeader.writeUInt32LE(dataBuf.length, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localHeader.writeUInt16LE(0, 28);

    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0);
    centralHeader.writeUInt16LE(20, 4);
    centralHeader.writeUInt16LE(20, 6);
    centralHeader.writeUInt16LE(0, 8);
    centralHeader.writeUInt16LE(0, 10);
    centralHeader.writeUInt16LE(0, 12);
    centralHeader.writeUInt16LE(0, 14);
    centralHeader.writeUInt32LE(0, 16);
    centralHeader.writeUInt32LE(dataBuf.length, 20);
    centralHeader.writeUInt32LE(dataBuf.length, 24);
    centralHeader.writeUInt16LE(nameBuf.length, 28);
    centralHeader.writeUInt16LE(0, 30);
    centralHeader.writeUInt16LE(0, 32);
    centralHeader.writeUInt16LE(0, 34);
    centralHeader.writeUInt16LE(0, 36);
    centralHeader.writeUInt32LE(0, 38);
    centralHeader.writeUInt32LE(offset, 42);

    localParts.push(localHeader, nameBuf, dataBuf);
    centralParts.push(centralHeader, nameBuf);
    offset += localHeader.length + nameBuf.length + dataBuf.length;
  }

  const centralDir = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(Object.keys(files).length, 8);
  eocd.writeUInt16LE(Object.keys(files).length, 10);
  eocd.writeUInt32LE(centralDir.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, centralDir, eocd]);
}

function makeClient(baseUrl) {
  let cookie = '';
  return {
    async req(urlPath, { method = 'GET', json, rawBody, headers = {} } = {}) {
      const reqHeaders = { ...headers };
      if (cookie) reqHeaders.Cookie = cookie;
      let body = rawBody;
      if (json !== undefined) {
        reqHeaders['Content-Type'] = 'application/json';
        body = JSON.stringify(json);
      }
      const res = await fetch(`${baseUrl}${urlPath}`, { method, headers: reqHeaders, body });
      const setCookie = res.headers.get('set-cookie');
      if (setCookie) {
        cookie = setCookie.split(';')[0];
      }
      const ct = res.headers.get('content-type') || '';
      const data = ct.includes('application/json') ? await res.json() : await res.text();
      return { status: res.status, data, headers: res.headers };
    },
  };
}

test('sanitizePgConnectionString strips psql wrapper, quotes, env prefix, and encodes password specials', () => {
  assert.equal(
    sanitizePgConnectionString("psql 'postgresql://user:pass@ep-cool.neon.tech/neondb?sslmode=require'"),
    'postgresql://user:pass@ep-cool.neon.tech/neondb?sslmode=require'
  );
  assert.equal(
    sanitizePgConnectionString('DATABASE_URL="postgresql://user:pass@db.example.com:5432/postgres"'),
    'postgresql://user:pass@db.example.com:5432/postgres'
  );
  assert.equal(
    sanitizePgConnectionString('postgresql://postgres:p@ss#1?2/3@db.abc.supabase.co:5432/postgres'),
    'postgresql://postgres:p%40ss%231%3F2%2F3@db.abc.supabase.co:5432/postgres'
  );
});

test('Question bank integrity: 40 questions, 4 distinct options, 100 total marks', () => {
  assert.equal(QUESTIONS.length, 40);
  const sec1 = QUESTIONS.filter((q) => q.section === 1);
  const sec2 = QUESTIONS.filter((q) => q.section === 2);
  assert.equal(sec1.length, 20);
  assert.equal(sec2.length, 20);
  assert.equal(sec1.reduce((a, q) => a + q.marks, 0), 20);
  assert.equal(sec2.reduce((a, q) => a + q.marks, 0), 40);
  assert.equal(PRACTICAL_TASKS.reduce((a, t) => a + t.maxMarks, 0), 40);
  assert.equal(EXAM_CONFIG.totalMarks, 100);

  for (const q of QUESTIONS) {
    assert.equal(q.options.length, 4, `${q.code} must have 4 options`);
    assert.equal(new Set(q.options).size, 4, `${q.code} options must be distinct`);
    assert.ok(q.correctIndex >= 0 && q.correctIndex <= 3, `${q.code} valid correctIndex`);
  }
});

test('Full end-to-end exam flow: auth, randomized MCQs, DOCX upload, auto-grading, admin grading, timer expiry', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nextgen-exam-test-'));
  const dbPath = path.join(tmpDir, 'exam.sqlite');
  const uploadDir = path.join(tmpDir, 'uploads');

  const { server, getStore } = createApp({ dbUrl: '', dbPath, uploadDir });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  t.after(async () => {
    server.close();
    const store = await getStore();
    await store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const student = makeClient(baseUrl);
  const admin = makeClient(baseUrl);

  // 1. Register new student
  const reg = await student.req('/api/auth/student/register', {
    method: 'POST',
    json: { name: 'Zara Ahmed', rollNumber: 'NG-501', password: 'mypassword' },
  });
  assert.equal(reg.status, 201);
  assert.equal(reg.data.user.rollNumber, 'NG-501');

  // Logout & verify student login enforces Name + Roll Number + Password
  await student.req('/api/auth/logout', { method: 'POST' });
  const badNameLogin = await student.req('/api/auth/student/login', {
    method: 'POST',
    json: { name: 'Wrong Name', rollNumber: 'NG-501', password: 'mypassword' },
  });
  assert.equal(badNameLogin.status, 401);

  const goodLogin = await student.req('/api/auth/student/login', {
    method: 'POST',
    json: { name: 'zara ahmed', rollNumber: 'ng-501', password: 'mypassword' },
  });
  assert.equal(goodLogin.status, 200);

  // 2. Start exam attempt
  const startRes = await student.req('/api/student/attempts/start', { method: 'POST' });
  assert.equal(startRes.status, 201);
  const attemptId = startRes.data.summary.id;
  assert.equal(startRes.data.questions.length, 40);
  assert.ok(startRes.data.remainingSeconds > 3500 && startRes.data.remainingSeconds <= 3600);

  // Verify correctIndex is NOT leaked before submission
  for (const q of startRes.data.questions) {
    assert.equal(q.correctIndex, undefined);
    assert.equal(q.correct_index, undefined);
  }

  // Verify Section 1 questions come in Section 1 (first 20) and Section 2 in second 20
  assert.ok(startRes.data.questions.slice(0, 20).every((q) => q.section === 1));
  assert.ok(startRes.data.questions.slice(20, 40).every((q) => q.section === 2));

  // 3. Answer 39 correctly and Q1 (1 mark) wrongly -> expected MCQ score = 59/60
  const byCode = new Map(QUESTIONS.map((q) => [q.code, q]));
  for (const q of startRes.data.questions) {
    const master = byCode.get(q.code);
    const chosen = q.code === 'Q1' ? (master.correctIndex + 1) % 4 : master.correctIndex;
    const ansRes = await student.req(`/api/student/attempts/${attemptId}/answer`, {
      method: 'PUT',
      json: { questionId: q.id, selectedIndex: chosen },
    });
    assert.equal(ansRes.status, 200);
  }

  // 4. Tick practical checklist -> verify practical marks remain 0 (not auto-awarded)
  const checklistRes = await student.req(`/api/student/attempts/${attemptId}/practical-checklist`, {
    method: 'PUT',
    json: { checklist: { P1: true, P2: true, P3: true } },
  });
  assert.equal(checklistRes.status, 200);

  // 5. Reject invalid non-DOCX upload
  const boundary = '----NextGenBoundary123';
  const badMultipart = Buffer.from(
    `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="notes.txt"\r\nContent-Type: text/plain\r\n\r\nHello\r\n--${boundary}--\r\n`
  );
  const badUpload = await student.req(`/api/student/attempts/${attemptId}/practical-upload`, {
    method: 'POST',
    headers: { 'Content-Type': `multipart/form-data; boundary=${boundary}` },
    rawBody: badMultipart,
  });
  assert.equal(badUpload.status, 400);

  // 6. Upload valid DOCX zip
  const docxBuffer = buildMinimalZip({
    '[Content_Types].xml': '<?xml version="1.0"?><Types></Types>',
    'word/document.xml':
      '<w:document><w:body><w:p><w:pPr><w:jc w:val="center"/></w:pPr><w:r><w:rPr><w:b/><w:sz w:val="36"/><w:rFonts w:ascii="Times New Roman"/></w:rPr><w:t>NextGen AI Practical</w:t></w:r></w:p><w:tbl><w:tr></w:tr></w:tbl></w:body></w:document>',
  });
  const goodMultipart = Buffer.concat([
    Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="Zara_Practical.docx"\r\nContent-Type: application/vnd.openxmlformats-officedocument.wordprocessingml.document\r\n\r\n`
    ),
    docxBuffer,
    Buffer.from(`\r\n--${boundary}--\r\n`),
  ]);
  const goodUpload = await student.req(`/api/student/attempts/${attemptId}/practical-upload`, {
    method: 'POST',
    headers: { 'Content-Type': `multipart/form-data; boundary=${boundary}` },
    rawBody: goodMultipart,
  });
  assert.equal(goodUpload.status, 200);
  assert.equal(goodUpload.data.summary.practicalFileName, 'Zara_Practical.docx');
  assert.equal(goodUpload.data.summary.practicalScore, 0);

  // 7. Submit exam & verify automatic MCQ scoring + correct/wrong report
  const submitRes = await student.req(`/api/student/attempts/${attemptId}/submit`, { method: 'POST' });
  assert.equal(submitRes.status, 200);
  assert.equal(submitRes.data.summary.section1Score, 19);
  assert.equal(submitRes.data.summary.section2Score, 40);
  assert.equal(submitRes.data.summary.mcqScore, 59);
  assert.equal(submitRes.data.summary.correctCount, 39);
  assert.equal(submitRes.data.summary.wrongCount, 1);
  assert.equal(submitRes.data.summary.practicalStatus, 'pending');
  assert.equal(submitRes.data.items.length, 40);

  // 8. Admin login, inspect DOCX & grade practical
  const adminLogin = await admin.req('/api/auth/admin/login', {
    method: 'POST',
    json: { username: 'admin', password: 'nextgen2026' },
  });
  assert.equal(adminLogin.status, 200);

  const adminAttempt = await admin.req(`/api/admin/attempts/${attemptId}`);
  assert.equal(adminAttempt.status, 200);
  assert.equal(adminAttempt.data.docxInspection.valid, true);
  assert.ok(adminAttempt.data.docxInspection.fonts.includes('Times New Roman'));
  assert.ok(adminAttempt.data.docxInspection.fontSizesPt.includes(18));
  assert.equal(adminAttempt.data.docxInspection.tableCount, 1);

  const gradeRes = await admin.req(`/api/admin/attempts/${attemptId}/grade-practical`, {
    method: 'POST',
    json: {
      breakdown: { P1: 5, P2: 5, P3: 5, P4: 5, P5: 4, P6: 5, P7: 4, P8: 5 },
      remarks: 'Well formatted Word document.',
    },
  });
  assert.equal(gradeRes.status, 200);
  assert.equal(gradeRes.data.summary.practicalScore, 38);
  assert.equal(gradeRes.data.summary.totalScore, 97);
  assert.equal(gradeRes.data.summary.grade, 'A+');
  assert.equal(gradeRes.data.summary.result, 'PASS');

  // 9. Verify student history reflects final 97/100 score & admin CSV export includes it
  const historyRes = await student.req('/api/student/attempts');
  assert.equal(historyRes.status, 200);
  assert.equal(historyRes.data.attempts.length, 1);
  assert.equal(historyRes.data.attempts[0].totalScore, 97);

  const csvRes = await admin.req('/api/admin/export-csv');
  assert.equal(csvRes.status, 200);
  assert.ok(csvRes.data.includes('Zara Ahmed'));
  assert.ok(csvRes.data.includes('NG-501'));
  assert.ok(csvRes.data.includes('97'));

  // 10. Timer expiration test on second attempt
  const attempt2 = await student.req('/api/student/attempts/start', { method: 'POST' });
  assert.equal(attempt2.status, 201);
  const id2 = attempt2.data.summary.id;
  const store = await getStore();
  await store.driver.run('UPDATE attempts SET expires_at = ? WHERE id = ?', [
    new Date(Date.now() - 5000).toISOString(),
    id2,
  ]);
  const expiredPut = await student.req(`/api/student/attempts/${id2}/answer`, {
    method: 'PUT',
    json: { questionId: attempt2.data.questions[0].id, selectedIndex: 0 },
  });
  assert.equal(expiredPut.status, 409);

  const checkExpired = await student.req(`/api/student/attempts/${id2}`);
  assert.equal(checkExpired.data.submitted, true);
});
