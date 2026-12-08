'use strict';

(function () {
  const appRoot = document.getElementById('appRoot');
  const topbarActions = document.getElementById('topbarActions');
  const modalRoot = document.getElementById('modalRoot');
  const toastRoot = document.getElementById('toastRoot');
  const brandHome = document.getElementById('brandHome');

  const state = {
    config: null,
    practicalTasks: [],
    auth: { authenticated: false, role: null, user: null },
    authTab: 'student-login', // student-login | student-register | admin-login
    view: 'auth', // auth | student-dashboard | exam | report | print-card | admin-dashboard | admin-grade
    studentAttempts: [],
    activeExam: null, // { summary, questions, answers, remainingSeconds, currentSection }
    activeReport: null, // { summary, items }
    reportFilter: 'all', // all | correct | wrong | unanswered
    adminOverview: null,
    adminTab: 'attempts', // attempts | students
    adminFilter: 'all', // all | pending | graded
    adminSearch: '',
    adminGrading: null, // { summary, items, docxInspection, breakdown, remarks }
    timerInterval: null,
  };

  function escapeHtml(str) {
    return String(str ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function formatDate(iso) {
    if (!iso) return '—';
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return iso;
    return d.toLocaleString(undefined, {
      year: 'numeric',
      month: 'short',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
    });
  }

  function formatBytes(bytes) {
    if (!bytes) return '0 B';
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  }

  function formatTimer(sec) {
    const s = Math.max(0, Math.floor(sec));
    const mm = String(Math.floor(s / 60)).padStart(2, '0');
    const ss = String(s % 60).padStart(2, '0');
    return `${mm}:${ss}`;
  }

  function showToast(message, isError = false) {
    const el = document.createElement('div');
    el.className = `toast ${isError ? 'error' : ''}`;
    el.textContent = message;
    toastRoot.appendChild(el);
    setTimeout(() => {
      el.remove();
    }, 3500);
  }

  function stopExamTimer() {
    if (state.timerInterval) {
      clearInterval(state.timerInterval);
      state.timerInterval = null;
    }
  }

  function startExamTimer() {
    stopExamTimer();
    state.timerInterval = setInterval(async () => {
      if (!state.activeExam || state.view !== 'exam') {
        stopExamTimer();
        return;
      }
      state.activeExam.remainingSeconds -= 1;
      const timerEl = document.getElementById('examTimerPill');
      if (timerEl) {
        const rem = state.activeExam.remainingSeconds;
        timerEl.textContent = formatTimer(rem);
        timerEl.className = `timer-pill ${rem <= 300 ? 'danger' : rem <= 600 ? 'warn' : ''}`;
      }
      if (state.activeExam.remainingSeconds <= 0) {
        stopExamTimer();
        showToast('Time is up! Automatically submitting your MCQ exam...');
        await submitActiveExam(true);
      }
    }, 1000);
  }

  async function api(url, options = {}) {
    const opts = { ...options };
    if (opts.body && !(opts.body instanceof FormData) && typeof opts.body !== 'string') {
      opts.headers = { 'Content-Type': 'application/json', ...(opts.headers || {}) };
      opts.body = JSON.stringify(opts.body);
    }
    const res = await fetch(url, opts);
    const contentType = res.headers.get('content-type') || '';
    const data = contentType.includes('application/json') ? await res.json() : null;
    if (!res.ok) {
      throw new Error((data && data.error) || `Request failed (${res.status})`);
    }
    return data;
  }

  function renderTopbar() {
    if (!state.auth.authenticated) {
      topbarActions.innerHTML = `<span class="user-pill">Online Exam &bull; Login Required</span>`;
      return;
    }
    if (state.auth.role === 'student') {
      topbarActions.innerHTML = `
        <span class="user-pill">Student: ${escapeHtml(state.auth.user.name)} (${escapeHtml(state.auth.user.rollNumber)})</span>
        <button class="btn btn-ghost-light btn-sm" id="navDashboardBtn">Dashboard</button>
        <button class="btn btn-ghost-light btn-sm" id="logoutBtn">Logout</button>
      `;
      document.getElementById('navDashboardBtn').onclick = () => loadStudentDashboard();
    } else {
      topbarActions.innerHTML = `
        <span class="user-pill">Examiner: ${escapeHtml(state.auth.user.displayName)}</span>
        <button class="btn btn-ghost-light btn-sm" id="navAdminBtn">Admin Dashboard</button>
        <button class="btn btn-ghost-light btn-sm" id="logoutBtn">Logout</button>
      `;
      document.getElementById('navAdminBtn').onclick = () => loadAdminDashboard();
    }
    document.getElementById('logoutBtn').onclick = async () => {
      stopExamTimer();
      await api('/api/auth/logout', { method: 'POST' });
      state.auth = { authenticated: false, role: null, user: null };
      state.activeExam = null;
      state.activeReport = null;
      state.view = 'auth';
      render();
    };
  }

  function renderAuthView() {
    const tab = state.authTab;
    appRoot.innerHTML = `
      <div class="auth-layout">
        <section class="card hero-card">
          <span class="badge badge-blue">MS Word Certification Assessment</span>
          <h1>NextGen AI Institute &ndash; MS Word Online Examination</h1>
          <p style="color:#cbd5e1; margin:0 0 12px;">
            Complete 3-section assessment with randomized MCQs, 60-minute timer, automatic objective scoring, DOCX practical submission, and printable result cards.
          </p>
          <div class="hero-badges">
            <div class="hero-stat">
              <div class="hero-stat-label">Section 1: Shortcut Keys</div>
              <div class="hero-stat-value">20 Marks</div>
              <div class="hero-stat-label">20 MCQs &times; 1 mark</div>
            </div>
            <div class="hero-stat">
              <div class="hero-stat-label">Section 2: MS Word Theory</div>
              <div class="hero-stat-value">40 Marks</div>
              <div class="hero-stat-label">20 MCQs &times; 2 marks</div>
            </div>
            <div class="hero-stat">
              <div class="hero-stat-label">Section 3: Practical</div>
              <div class="hero-stat-value">40 Marks</div>
              <div class="hero-stat-label">8 Tasks + DOCX Upload</div>
            </div>
          </div>
          <ul class="hero-list">
            <li><strong>Total Marks:</strong> 100 Marks (60 MCQ + 40 Practical) &bull; Pass: 50%</li>
            <li><strong>Exam Duration:</strong> 60 Minutes with server-enforced timer &amp; auto-save</li>
            <li><strong>Question Order:</strong> 40 MCQs shuffled randomly per exam attempt</li>
            <li><strong>Practical Grading:</strong> Examiner verifies your uploaded <code>.docx</code> document before awarding practical marks</li>
          </ul>
        </section>

        <section class="card">
          <div class="tabs">
            <button class="tab-btn ${tab === 'student-login' ? 'active' : ''}" data-auth-tab="student-login">Student Login</button>
            <button class="tab-btn ${tab === 'student-register' ? 'active' : ''}" data-auth-tab="student-register">Register Student</button>
            <button class="tab-btn ${tab === 'admin-login' ? 'active' : ''}" data-auth-tab="admin-login">Admin / Examiner</button>
          </div>
          <div id="authErrorBox"></div>
          ${
            tab === 'student-login'
              ? `
            <h2 class="card-title">Student Portal Login</h2>
            <p class="muted" style="margin-top:0;">Sign in using your registered Name, Roll Number, and Password.</p>
            <form id="studentLoginForm">
              <div class="form-group">
                <label class="form-label" for="slName">Student Full Name</label>
                <input class="form-control" id="slName" name="name" placeholder="e.g. Aarav Khan" required />
              </div>
              <div class="form-group">
                <label class="form-label" for="slRoll">Roll Number</label>
                <input class="form-control" id="slRoll" name="rollNumber" placeholder="e.g. NG-101" required />
              </div>
              <div class="form-group">
                <label class="form-label" for="slPass">Password</label>
                <input class="form-control" type="password" id="slPass" name="password" placeholder="Enter password" required />
              </div>
              <button class="btn btn-primary" type="submit" style="width:100%;">Login to Student Portal</button>
            </form>
            <div class="demo-box">
              <div><strong>Demo Student:</strong> Aarav Khan &bull; <code>NG-101</code> &bull; <code>student123</code></div>
              <button class="btn btn-outline btn-sm" id="fillDemoStudentBtn" type="button">Auto-fill</button>
            </div>
          `
              : tab === 'student-register'
              ? `
            <h2 class="card-title">Register New Student</h2>
            <p class="muted" style="margin-top:0;">Create your student examination account with Name, Roll Number, and Password.</p>
            <form id="studentRegisterForm">
              <div class="form-group">
                <label class="form-label" for="srName">Full Name</label>
                <input class="form-control" id="srName" name="name" placeholder="Enter your full name" required />
              </div>
              <div class="form-group">
                <label class="form-label" for="srRoll">Roll Number</label>
                <input class="form-control" id="srRoll" name="rollNumber" placeholder="e.g. NG-205" required />
              </div>
              <div class="form-group">
                <label class="form-label" for="srPass">Password (min 4 characters)</label>
                <input class="form-control" type="password" id="srPass" name="password" minlength="4" placeholder="Create a password" required />
              </div>
              <button class="btn btn-emerald" type="submit" style="width:100%;">Create Account &amp; Enter Portal</button>
            </form>
          `
              : `
            <h2 class="card-title">Examiner / Admin Login</h2>
            <p class="muted" style="margin-top:0;">Inspect uploaded DOCX practicals, award marks out of 40, and manage results.</p>
            <form id="adminLoginForm">
              <div class="form-group">
                <label class="form-label" for="alUser">Admin Username</label>
                <input class="form-control" id="alUser" name="username" placeholder="admin" required />
              </div>
              <div class="form-group">
                <label class="form-label" for="alPass">Password</label>
                <input class="form-control" type="password" id="alPass" name="password" placeholder="Enter admin password" required />
              </div>
              <button class="btn btn-primary" type="submit" style="width:100%;">Login as Examiner</button>
            </form>
            <div class="demo-box">
              <div><strong>Demo Admin:</strong> <code>admin</code> &bull; <code>nextgen2026</code></div>
              <button class="btn btn-outline btn-sm" id="fillDemoAdminBtn" type="button">Auto-fill</button>
            </div>
          `
          }
        </section>
      </div>
    `;

    document.querySelectorAll('[data-auth-tab]').forEach((btn) => {
      btn.onclick = () => {
        state.authTab = btn.getAttribute('data-auth-tab');
        renderAuthView();
      };
    });

    const showErr = (msg) => {
      document.getElementById('authErrorBox').innerHTML = `<div class="alert alert-danger">${escapeHtml(msg)}</div>`;
    };

    if (tab === 'student-login') {
      document.getElementById('fillDemoStudentBtn').onclick = () => {
        document.getElementById('slName').value = 'Aarav Khan';
        document.getElementById('slRoll').value = 'NG-101';
        document.getElementById('slPass').value = 'student123';
      };
      document.getElementById('studentLoginForm').onsubmit = async (e) => {
        e.preventDefault();
        const form = new FormData(e.target);
        try {
          const data = await api('/api/auth/student/login', {
            method: 'POST',
            body: {
              name: form.get('name'),
              rollNumber: form.get('rollNumber'),
              password: form.get('password'),
            },
          });
          state.auth = { authenticated: true, role: data.role, user: data.user };
          showToast(`Welcome back, ${data.user.name}!`);
          await loadStudentDashboard();
        } catch (err) {
          showErr(err.message);
        }
      };
    } else if (tab === 'student-register') {
      document.getElementById('studentRegisterForm').onsubmit = async (e) => {
        e.preventDefault();
        const form = new FormData(e.target);
        try {
          const data = await api('/api/auth/student/register', {
            method: 'POST',
            body: {
              name: form.get('name'),
              rollNumber: form.get('rollNumber'),
              password: form.get('password'),
            },
          });
          state.auth = { authenticated: true, role: data.role, user: data.user };
          showToast('Registration successful!');
          await loadStudentDashboard();
        } catch (err) {
          showErr(err.message);
        }
      };
    } else {
      document.getElementById('fillDemoAdminBtn').onclick = () => {
        document.getElementById('alUser').value = 'admin';
        document.getElementById('alPass').value = 'nextgen2026';
      };
      document.getElementById('adminLoginForm').onsubmit = async (e) => {
        e.preventDefault();
        const form = new FormData(e.target);
        try {
          const data = await api('/api/auth/admin/login', {
            method: 'POST',
            body: {
              username: form.get('username'),
              password: form.get('password'),
            },
          });
          state.auth = { authenticated: true, role: data.role, user: data.user };
          showToast('Logged in to Examiner Dashboard.');
          await loadAdminDashboard();
        } catch (err) {
          showErr(err.message);
        }
      };
    }
  }

  async function loadStudentDashboard() {
    stopExamTimer();
    const data = await api('/api/student/attempts');
    state.studentAttempts = data.attempts || [];
    state.view = 'student-dashboard';
    render();
  }

  function renderStudentDashboard() {
    const attempts = state.studentAttempts;
    const inProgress = attempts.find((a) => a.status === 'in_progress');
    const submittedCount = attempts.filter((a) => a.status === 'submitted').length;
    const bestScore = attempts
      .filter((a) => a.status === 'submitted')
      .reduce((max, a) => Math.max(max, a.totalScore), 0);

    appRoot.innerHTML = `
      <div class="grid-3" style="margin-bottom:20px;">
        <div class="stat-card">
          <div class="stat-label">Student Profile</div>
          <div class="stat-value" style="font-size:20px;">${escapeHtml(state.auth.user.name)}</div>
          <div class="muted">Roll No: <strong>${escapeHtml(state.auth.user.rollNumber)}</strong></div>
        </div>
        <div class="stat-card">
          <div class="stat-label">Submitted Exams</div>
          <div class="stat-value">${submittedCount}</div>
          <div class="muted">Exam Pattern: 40 MCQs + 1 Practical</div>
        </div>
        <div class="stat-card">
          <div class="stat-label">Best Total Score</div>
          <div class="stat-value">${bestScore} <span style="font-size:15px;font-weight:600;color:var(--text-muted);">/ 100</span></div>
          <div class="muted">Pass Requirement: 50 / 100</div>
        </div>
      </div>

      <div class="card" style="margin-bottom:22px; display:flex; align-items:center; justify-content:space-between; gap:18px; flex-wrap:wrap;">
        <div>
          <h2 class="card-title">MS Word Online Examination (100 Marks &bull; 60 Minutes)</h2>
          <p class="muted" style="margin:0;">
            Section 1: Shortcut Keys (20 Marks) &bull; Section 2: MS Word Theory (40 Marks) &bull; Section 3: Practical DOCX Upload (40 Marks)
          </p>
        </div>
        <div>
          ${
            inProgress
              ? `<button class="btn btn-emerald" id="startExamBtn">Resume Active Exam (#${inProgress.id})</button>`
              : `<button class="btn btn-primary" id="startExamBtn">Start New Examination</button>`
          }
        </div>
      </div>

      <div class="card">
        <h3 class="card-title">My Examination &amp; Result History</h3>
        ${
          attempts.length === 0
            ? `<p class="muted">You have not attempted the examination yet. Click <strong>Start New Examination</strong> above to begin.</p>`
            : `
          <div class="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Attempt</th>
                  <th>Started</th>
                  <th>MCQ Score</th>
                  <th>Practical</th>
                  <th>Final Total</th>
                  <th>Status / Grade</th>
                  <th>Actions</th>
                </tr>
              </thead>
              <tbody>
                ${attempts
                  .map(
                    (a) => `
                  <tr>
                    <td><strong>#${a.id}</strong></td>
                    <td>${escapeHtml(formatDate(a.startedAt))}</td>
                    <td>${a.status === 'submitted' ? `<strong>${a.mcqScore}</strong> / 60` : 'In Progress'}</td>
                    <td>
                      ${
                        a.practicalStatus === 'graded'
                          ? `<strong>${a.practicalScore}</strong> / 40`
                          : a.practicalFileName
                          ? `<span class="badge badge-amber">Uploaded &bull; Pending Review</span>`
                          : `<span class="badge badge-slate">No DOCX</span>`
                      }
                    </td>
                    <td><strong>${a.status === 'submitted' ? `${a.totalScore} / 100` : '—'}</strong></td>
                    <td>
                      ${
                        a.status === 'in_progress'
                          ? `<span class="badge badge-blue">In Progress</span>`
                          : a.practicalStatus === 'graded'
                          ? `<span class="badge ${a.result === 'PASS' ? 'badge-green' : 'badge-red'}">${escapeHtml(a.result)} (${escapeHtml(a.grade)})</span>`
                          : `<span class="badge badge-amber">Pending Practical</span>`
                      }
                    </td>
                    <td>
                      <div style="display:flex; gap:6px; flex-wrap:wrap;">
                        ${
                          a.status === 'in_progress'
                            ? `<button class="btn btn-emerald btn-sm" data-resume-id="${a.id}">Resume</button>`
                            : `
                              <button class="btn btn-outline btn-sm" data-report-id="${a.id}">Answer Report</button>
                              <button class="btn btn-primary btn-sm" data-card-id="${a.id}">Result Card</button>
                            `
                        }
                      </div>
                    </td>
                  </tr>
                `
                  )
                  .join('')}
              </tbody>
            </table>
          </div>
        `
        }
      </div>
    `;

    document.getElementById('startExamBtn').onclick = () => startOrResumeExam();
    document.querySelectorAll('[data-resume-id]').forEach((btn) => {
      btn.onclick = () => startOrResumeExam(Number(btn.getAttribute('data-resume-id')));
    });
    document.querySelectorAll('[data-report-id]').forEach((btn) => {
      btn.onclick = () => loadReport(Number(btn.getAttribute('data-report-id')), 'report');
    });
    document.querySelectorAll('[data-card-id]').forEach((btn) => {
      btn.onclick = () => loadReport(Number(btn.getAttribute('data-card-id')), 'print-card');
    });
  }

  async function startOrResumeExam(attemptId = null) {
    try {
      const data = attemptId
        ? await api(`/api/student/attempts/${attemptId}`)
        : await api('/api/student/attempts/start', { method: 'POST' });

      if (data.submitted) {
        state.activeReport = { summary: data.summary, items: data.items };
        state.view = 'report';
        render();
        return;
      }

      state.activeExam = {
        summary: data.summary,
        questions: data.questions,
        answers: data.answers || {},
        remainingSeconds: data.remainingSeconds,
        currentSection: 1,
      };
      state.view = 'exam';
      render();
      startExamTimer();
    } catch (err) {
      showToast(err.message, true);
    }
  }

  function renderExamView() {
    const exam = state.activeExam;
    const sec = exam.currentSection;
    const attemptedCount = Object.keys(exam.answers).filter(
      (k) => exam.answers[k] !== null && exam.answers[k] !== undefined
    ).length;

    const secQuestions = exam.questions.filter((q) => q.section === sec);
    const rem = exam.remainingSeconds;
    const timerCls = rem <= 300 ? 'danger' : rem <= 600 ? 'warn' : '';

    appRoot.innerHTML = `
      <div class="exam-sticky-bar">
        <div>
          <div style="font-weight:700; font-size:15px;">Attempt #${exam.summary.id} &bull; ${escapeHtml(state.auth.user.name)}</div>
          <div class="muted" id="attemptedCounter">Attempted Questions: <strong>${attemptedCount}/40</strong> &bull; Practical DOCX: <strong>${exam.summary.practicalFileName ? 'Uploaded' : 'Not Uploaded'}</strong></div>
        </div>

        <div class="section-pills">
          <button class="section-pill ${sec === 1 ? 'active' : ''}" data-sec="1">Section 1: Shortcut Keys (20)</button>
          <button class="section-pill ${sec === 2 ? 'active' : ''}" data-sec="2">Section 2: Theory (40)</button>
          <button class="section-pill ${sec === 3 ? 'active' : ''}" data-sec="3">Section 3: Practical (40)</button>
        </div>

        <div style="display:flex; align-items:center; gap:10px;">
          <div id="examTimerPill" class="timer-pill ${timerCls}">${formatTimer(rem)}</div>
          <button class="btn btn-emerald" id="openSubmitModalBtn">Submit Exam &amp; View Result</button>
        </div>
      </div>

      <div class="exam-grid">
        <div>
          ${
            sec === 1 || sec === 2
              ? `
            <div class="card" style="margin-bottom:14px;">
              <h2 class="card-title">Section ${sec} &ndash; ${sec === 1 ? 'Shortcut Keys (20 MCQs &bull; 1 Mark Each)' : 'MS Word Theory (20 MCQs &bull; 2 Marks Each)'}</h2>
              <p class="muted" style="margin:0;">Questions are displayed in randomized order. Your selected answers auto-save immediately.</p>
            </div>
            ${secQuestions
              .map((q) => {
                const chosen = exam.answers[q.id];
                return `
                  <div class="question-card" id="q-card-${q.order}">
                    <div class="question-head">
                      <div class="question-title">Q${q.order}. ${escapeHtml(q.prompt)}</div>
                      <div style="display:flex; align-items:center; gap:8px; flex-shrink:0;">
                        <span class="badge badge-blue">${q.marks} ${q.marks === 1 ? 'Mark' : 'Marks'}</span>
                        ${
                          chosen !== null && chosen !== undefined
                            ? `<button class="btn btn-outline btn-sm" data-clear-q="${q.id}" type="button">Clear</button>`
                            : ''
                        }
                      </div>
                    </div>
                    <div class="options-grid">
                      ${q.options
                        .map(
                          (opt, idx) => `
                        <label class="option-label ${chosen === idx ? 'selected' : ''}">
                          <input type="radio" name="q_${q.id}" value="${idx}" ${chosen === idx ? 'checked' : ''} data-qid="${q.id}" />
                          <span><strong>${String.fromCharCode(65 + idx)}.</strong> ${escapeHtml(opt)}</span>
                        </label>
                      `
                        )
                        .join('')}
                    </div>
                  </div>
                `;
              })
              .join('')}
            <div style="display:flex; justify-content:space-between; margin-top:16px;">
              ${sec === 2 ? `<button class="btn btn-outline" data-sec="1">&larr; Back to Section 1</button>` : `<div></div>`}
              ${sec === 1 ? `<button class="btn btn-primary" data-sec="2">Next: Section 2 (Theory) &rarr;</button>` : `<button class="btn btn-primary" data-sec="3">Next: Section 3 (Practical) &rarr;</button>`}
            </div>
          `
              : renderPracticalSectionHtml(exam.summary, true)
          }
        </div>

        <aside class="card palette-card">
          <h3 class="card-title" style="font-size:16px;">Question Navigator</h3>
          <div class="muted" style="font-size:12.5px;">Green = Answered &bull; Click to jump</div>

          <div style="margin-top:12px; font-weight:700; font-size:13px;">Section 1: Shortcut Keys</div>
          <div class="palette-grid">
            ${exam.questions
              .filter((q) => q.section === 1)
              .map((q) => {
                const isAns = exam.answers[q.id] !== null && exam.answers[q.id] !== undefined;
                return `<button class="pal-btn ${isAns ? 'answered' : ''}" data-jump-sec="1" data-jump-order="${q.order}">${q.order}</button>`;
              })
              .join('')}
          </div>

          <div style="margin-top:12px; font-weight:700; font-size:13px;">Section 2: MS Word Theory</div>
          <div class="palette-grid">
            ${exam.questions
              .filter((q) => q.section === 2)
              .map((q) => {
                const isAns = exam.answers[q.id] !== null && exam.answers[q.id] !== undefined;
                return `<button class="pal-btn ${isAns ? 'answered' : ''}" data-jump-sec="2" data-jump-order="${q.order}">${q.order}</button>`;
              })
              .join('')}
          </div>

          <div style="margin-top:14px; padding-top:12px; border-top:1px solid var(--border);">
            <button class="btn btn-outline" style="width:100%; margin-bottom:8px;" data-sec="3">
              Go to Practical Upload (40 Marks)
            </button>
            <button class="btn btn-emerald" style="width:100%;" id="sideSubmitBtn">
              Submit Exam (${attemptedCount}/40)
            </button>
          </div>
        </aside>
      </div>
    `;

    // Section switching
    document.querySelectorAll('[data-sec]').forEach((btn) => {
      btn.onclick = () => {
        state.activeExam.currentSection = Number(btn.getAttribute('data-sec'));
        render();
        window.scrollTo({ top: 0, behavior: 'smooth' });
      };
    });

    // Palette jump
    document.querySelectorAll('[data-jump-order]').forEach((btn) => {
      btn.onclick = () => {
        const targetSec = Number(btn.getAttribute('data-jump-sec'));
        const order = Number(btn.getAttribute('data-jump-order'));
        if (state.activeExam.currentSection !== targetSec) {
          state.activeExam.currentSection = targetSec;
          render();
        }
        const el = document.getElementById(`q-card-${order}`);
        if (el) el.scrollIntoView({ behavior: 'smooth', block: 'center' });
      };
    });

    // Save radio selection
    document.querySelectorAll('input[type="radio"][data-qid]').forEach((input) => {
      input.onchange = async () => {
        const qid = Number(input.getAttribute('data-qid'));
        const val = Number(input.value);
        state.activeExam.answers[qid] = val;
        render();
        try {
          await api(`/api/student/attempts/${exam.summary.id}/answer`, {
            method: 'PUT',
            body: { questionId: qid, selectedIndex: val },
          });
        } catch (err) {
          showToast(err.message, true);
        }
      };
    });

    // Clear selection
    document.querySelectorAll('[data-clear-q]').forEach((btn) => {
      btn.onclick = async () => {
        const qid = Number(btn.getAttribute('data-clear-q'));
        delete state.activeExam.answers[qid];
        render();
        try {
          await api(`/api/student/attempts/${exam.summary.id}/answer`, {
            method: 'PUT',
            body: { questionId: qid, selectedIndex: null },
          });
        } catch (err) {
          showToast(err.message, true);
        }
      };
    });

    if (sec === 3) {
      bindPracticalHandlers(exam.summary.id, true);
    }

    document.getElementById('openSubmitModalBtn').onclick = () => openSubmitConfirmModal();
    document.getElementById('sideSubmitBtn').onclick = () => openSubmitConfirmModal();
  }

  function renderPracticalSectionHtml(summary, showBackButton) {
    const checklist = summary.practicalChecklist || {};
    return `
      <div class="card">
        <h2 class="card-title">Section 3 &ndash; Practical Examination (40 Marks)</h2>
        <div class="alert alert-amber">
          <strong>Important:</strong> Practical marks are awarded by the examiner after checking your submitted <code>.docx</code> file.
          Checking the boxes below is for your self-verification only and does <strong>not</strong> automatically award marks.
        </div>

        ${state.practicalTasks
          .map(
            (task) => `
          <div class="checklist-item">
            <label>
              <input type="checkbox" data-practical-check="${task.id}" ${checklist[task.id] ? 'checked' : ''} ${summary.practicalStatus === 'graded' ? 'disabled' : ''} />
              <span>${escapeHtml(task.title)}</span>
            </label>
            <span class="badge badge-slate">${task.maxMarks} Marks</span>
          </div>
        `
          )
          .join('')}

        <div class="upload-zone">
          <h3 style="margin:0 0 6px;">Upload MS Word Practical Document (.docx)</h3>
          <p class="muted" style="margin:0 0 14px;">Save your document with your name in <code>.docx</code> format (max ${state.config && state.config.maxUploadMb ? state.config.maxUploadMb : 4} MB) and upload it here.</p>
          ${
            summary.practicalFileName
              ? `
            <div class="alert alert-green" style="text-align:left;">
              <strong>Uploaded File:</strong> ${escapeHtml(summary.practicalFileName)} (${formatBytes(summary.practicalFileSize)}) &bull; Uploaded ${escapeHtml(formatDate(summary.practicalUploadedAt))}
              <div style="margin-top:8px;">
                <a class="btn btn-outline btn-sm" href="/api/student/attempts/${summary.id}/practical-file">Download Uploaded DOCX</a>
              </div>
            </div>
          `
              : ''
          }
          ${
            summary.practicalStatus !== 'graded'
              ? `
            <div style="display:flex; align-items:center; justify-content:center; gap:10px; flex-wrap:wrap;">
              <input type="file" id="docxFileInput" accept=".docx,application/vnd.openxmlformats-officedocument.wordprocessingml.document" />
              <button class="btn btn-primary" id="uploadDocxBtn" type="button">${summary.practicalFileName ? 'Replace DOCX File' : 'Upload DOCX File'}</button>
            </div>
          `
              : `<div class="muted">Practical grading is complete; file upload is locked.</div>`
          }
        </div>

        ${
          showBackButton
            ? `<div style="display:flex; justify-content:space-between; margin-top:18px;">
                <button class="btn btn-outline" data-sec="2">&larr; Back to Section 2</button>
                <button class="btn btn-emerald" id="practicalSubmitBtn">Submit Exam &amp; View Result</button>
              </div>`
            : ''
        }
      </div>
    `;
  }

  function bindPracticalHandlers(attemptId, inExam) {
    document.querySelectorAll('[data-practical-check]').forEach((cb) => {
      cb.onchange = async () => {
        const checklist = {};
        document.querySelectorAll('[data-practical-check]').forEach((box) => {
          checklist[box.getAttribute('data-practical-check')] = box.checked;
        });
        try {
          await api(`/api/student/attempts/${attemptId}/practical-checklist`, {
            method: 'PUT',
            body: { checklist },
          });
          if (inExam && state.activeExam) state.activeExam.summary.practicalChecklist = checklist;
          if (!inExam && state.activeReport) state.activeReport.summary.practicalChecklist = checklist;
        } catch (err) {
          showToast(err.message, true);
        }
      };
    });

    const uploadBtn = document.getElementById('uploadDocxBtn');
    if (uploadBtn) {
      uploadBtn.onclick = async () => {
        const fileInput = document.getElementById('docxFileInput');
        if (!fileInput.files || !fileInput.files[0]) {
          showToast('Please select a .docx file first.', true);
          return;
        }
        const fd = new FormData();
        fd.append('file', fileInput.files[0]);
        uploadBtn.disabled = true;
        uploadBtn.textContent = 'Uploading...';
        try {
          const data = await api(`/api/student/attempts/${attemptId}/practical-upload`, {
            method: 'POST',
            body: fd,
          });
          showToast('DOCX file uploaded successfully!');
          if (inExam && state.activeExam) {
            state.activeExam.summary = data.summary;
          } else if (state.activeReport) {
            state.activeReport.summary = data.summary;
          }
          render();
        } catch (err) {
          showToast(err.message, true);
          uploadBtn.disabled = false;
          uploadBtn.textContent = 'Upload DOCX File';
        }
      };
    }

    const practicalSubmitBtn = document.getElementById('practicalSubmitBtn');
    if (practicalSubmitBtn) {
      practicalSubmitBtn.onclick = () => openSubmitConfirmModal();
    }
  }

  function openSubmitConfirmModal() {
    const exam = state.activeExam;
    const attemptedCount = Object.keys(exam.answers).filter(
      (k) => exam.answers[k] !== null && exam.answers[k] !== undefined
    ).length;
    const unanswered = 40 - attemptedCount;

    modalRoot.innerHTML = `
      <div class="modal-backdrop">
        <div class="modal-box" style="max-width:480px;">
          <h2 class="card-title">Confirm Exam Submission</h2>
          <p class="muted">Once submitted, your MCQ answers will be locked and graded automatically.</p>
          <ul style="font-size:14px; padding-left:20px;">
            <li>Attempted MCQs: <strong>${attemptedCount} / 40</strong></li>
            <li>Unanswered MCQs: <strong>${unanswered}</strong></li>
            <li>Practical DOCX File: <strong>${exam.summary.practicalFileName ? escapeHtml(exam.summary.practicalFileName) : 'Not uploaded yet'}</strong></li>
          </ul>
          ${
            !exam.summary.practicalFileName
              ? `<div class="alert alert-amber">Tip: You have not uploaded a DOCX file yet. You can still upload it in Section 3 before submitting (or from your Result page before the examiner grades).</div>`
              : ''
          }
          <div style="display:flex; justify-content:flex-end; gap:10px; margin-top:16px;">
            <button class="btn btn-outline" id="cancelSubmitModal">Continue Exam</button>
            <button class="btn btn-emerald" id="confirmSubmitExam">Submit MCQ Exam &amp; View Result</button>
          </div>
        </div>
      </div>
    `;
    document.getElementById('cancelSubmitModal').onclick = () => {
      modalRoot.innerHTML = '';
    };
    document.getElementById('confirmSubmitExam').onclick = async () => {
      modalRoot.innerHTML = '';
      await submitActiveExam(false);
    };
  }

  async function submitActiveExam(isAuto) {
    if (!state.activeExam) return;
    const attemptId = state.activeExam.summary.id;
    stopExamTimer();
    try {
      const report = await api(`/api/student/attempts/${attemptId}/submit`, { method: 'POST' });
      state.activeExam = null;
      state.activeReport = report;
      state.reportFilter = 'all';
      state.view = 'report';
      if (!isAuto) showToast('MCQ Exam submitted & automatically graded!');
      render();
    } catch (err) {
      showToast(err.message, true);
    }
  }

  async function loadReport(attemptId, targetView = 'report') {
    try {
      const url =
        state.auth.role === 'admin'
          ? `/api/admin/attempts/${attemptId}`
          : `/api/student/attempts/${attemptId}/report`;
      const data = await api(url);
      state.activeReport = { summary: data.summary, items: data.items };
      state.reportFilter = 'all';
      state.view = targetView;
      render();
    } catch (err) {
      showToast(err.message, true);
    }
  }

  function renderReportView() {
    const { summary, items } = state.activeReport;
    const filter = state.reportFilter;
    const filteredItems = items.filter((item) => {
      if (filter === 'correct') return item.isCorrect;
      if (filter === 'wrong') return item.isAnswered && !item.isCorrect;
      if (filter === 'unanswered') return !item.isAnswered;
      return true;
    });

    appRoot.innerHTML = `
      <div style="display:flex; align-items:center; justify-content:space-between; gap:12px; flex-wrap:wrap; margin-bottom:18px;">
        <div>
          <h2 class="card-title" style="margin-bottom:2px;">Exam Result &amp; Answer Report (Attempt #${summary.id})</h2>
          <div class="muted">${escapeHtml(summary.studentName)} (${escapeHtml(summary.rollNumber)}) &bull; Submitted ${escapeHtml(formatDate(summary.submittedAt))}</div>
        </div>
        <div style="display:flex; gap:8px; flex-wrap:wrap;">
          <button class="btn btn-outline" id="backFromReportBtn">&larr; Back</button>
          <button class="btn btn-primary" id="openPrintCardBtn">Printable Result Card</button>
        </div>
      </div>

      <div class="grid-5" style="margin-bottom:20px;">
        <div class="stat-card">
          <div class="stat-label">Section 1: Shortcuts</div>
          <div class="stat-value">${summary.section1Score} <span style="font-size:14px;color:var(--text-muted);">/ 20</span></div>
        </div>
        <div class="stat-card">
          <div class="stat-label">Section 2: Theory</div>
          <div class="stat-value">${summary.section2Score} <span style="font-size:14px;color:var(--text-muted);">/ 40</span></div>
        </div>
        <div class="stat-card">
          <div class="stat-label">MCQ Subtotal</div>
          <div class="stat-value">${summary.mcqScore} <span style="font-size:14px;color:var(--text-muted);">/ 60</span></div>
          <div class="muted">${summary.correctCount} Correct &bull; ${summary.wrongCount} Wrong</div>
        </div>
        <div class="stat-card">
          <div class="stat-label">Section 3: Practical</div>
          <div class="stat-value">${summary.practicalStatus === 'graded' ? `${summary.practicalScore} <span style="font-size:14px;color:var(--text-muted);">/ 40</span>` : 'Pending'}</div>
          <div class="muted">${summary.practicalStatus === 'graded' ? 'Graded by Examiner' : 'Awaiting Examiner Check'}</div>
        </div>
        <div class="stat-card">
          <div class="stat-label">Final Total</div>
          <div class="stat-value">${summary.totalScore} <span style="font-size:14px;color:var(--text-muted);">/ 100</span></div>
          <div class="muted">${summary.practicalStatus === 'graded' ? `${summary.result} &bull; Grade ${summary.grade}` : 'MCQ Only So Far'}</div>
        </div>
      </div>

      ${
        state.auth.role === 'student' && summary.practicalStatus !== 'graded'
          ? `<div style="margin-bottom:20px;">${renderPracticalSectionHtml(summary, false)}</div>`
          : ''
      }

      <div class="card">
        <div style="display:flex; align-items:center; justify-content:space-between; gap:12px; flex-wrap:wrap; margin-bottom:14px;">
          <h3 class="card-title" style="margin:0;">Correct &amp; Wrong Answers Report (40 Questions)</h3>
          <div class="section-pills">
            <button class="section-pill ${filter === 'all' ? 'active' : ''}" data-rep-filter="all">All (${items.length})</button>
            <button class="section-pill ${filter === 'correct' ? 'active' : ''}" data-rep-filter="correct">Correct (${summary.correctCount})</button>
            <button class="section-pill ${filter === 'wrong' ? 'active' : ''}" data-rep-filter="wrong">Wrong (${summary.wrongCount})</button>
            <button class="section-pill ${filter === 'unanswered' ? 'active' : ''}" data-rep-filter="unanswered">Unanswered (${summary.unansweredCount})</button>
          </div>
        </div>

        ${filteredItems
          .map((item) => {
            const statusBadge = item.isCorrect
              ? `<span class="badge badge-green">Correct (+${item.marksAwarded})</span>`
              : item.isAnswered
              ? `<span class="badge badge-red">Wrong (0/${item.marksPossible})</span>`
              : `<span class="badge badge-slate">Unanswered (0/${item.marksPossible})</span>`;

            return `
              <div class="question-card">
                <div class="question-head">
                  <div>
                    <div class="muted" style="font-size:12px;">Question ${item.order} (${item.code}) &bull; Section ${item.section}: ${escapeHtml(item.sectionName)}</div>
                    <div class="question-title">${escapeHtml(item.prompt)}</div>
                  </div>
                  ${statusBadge}
                </div>
                <div class="options-grid">
                  ${item.options
                    .map((opt, idx) => {
                      let cls = '';
                      if (idx === item.correctIndex) cls = 'correct-opt';
                      else if (item.selectedIndex === idx && !item.isCorrect) cls = 'wrong-opt';
                      return `
                        <div class="option-label ${cls}" style="cursor:default;">
                          <span><strong>${String.fromCharCode(65 + idx)}.</strong> ${escapeHtml(opt)}</span>
                          ${idx === item.correctIndex ? '<span class="badge badge-green" style="margin-left:auto;">Correct Answer</span>' : ''}
                          ${item.selectedIndex === idx && !item.isCorrect ? '<span class="badge badge-red" style="margin-left:auto;">Your Answer</span>' : ''}
                          ${item.selectedIndex === idx && item.isCorrect ? '<span class="badge badge-blue" style="margin-left:auto;">Your Answer</span>' : ''}
                        </div>
                      `;
                    })
                    .join('')}
                </div>
              </div>
            `;
          })
          .join('')}
      </div>
    `;

    document.getElementById('backFromReportBtn').onclick = () => {
      if (state.auth.role === 'admin') loadAdminDashboard();
      else loadStudentDashboard();
    };
    document.getElementById('openPrintCardBtn').onclick = () => {
      state.view = 'print-card';
      render();
    };
    document.querySelectorAll('[data-rep-filter]').forEach((btn) => {
      btn.onclick = () => {
        state.reportFilter = btn.getAttribute('data-rep-filter');
        renderReportView();
      };
    });
    if (state.auth.role === 'student' && summary.practicalStatus !== 'graded') {
      bindPracticalHandlers(summary.id, false);
    }
  }

  function renderPrintCardView() {
    const { summary } = state.activeReport;
    const isGraded = summary.practicalStatus === 'graded';

    appRoot.innerHTML = `
      <div class="no-print" style="max-width:860px; margin:0 auto 16px; display:flex; justify-content:space-between; align-items:center; gap:10px; flex-wrap:wrap;">
        <button class="btn btn-outline" id="backToReportBtn">&larr; Back to Answer Report</button>
        <button class="btn btn-primary" id="printNowBtn">Print / Save PDF Result Card</button>
      </div>

      <section class="result-sheet">
        <div class="sheet-header">
          <div style="display:flex; align-items:center; gap:14px;">
            <div class="brand-logo" style="width:54px; height:54px; font-size:20px;">NG</div>
            <div>
              <h1 style="margin:0; font-size:22px; color:#1e3a8a;">NextGen AI Institute</h1>
              <div style="font-size:14px; color:#475569; font-weight:600;">MS Word Online Examination &ndash; Official Result Card</div>
            </div>
          </div>
          <div style="text-align:right;">
            <div style="font-size:12px; color:#64748b;">Attempt ID</div>
            <div style="font-weight:800; font-size:16px;">#NG-${String(summary.id).padStart(4, '0')}</div>
          </div>
        </div>

        <div class="sheet-meta">
          <div><strong>Student Name:</strong> ${escapeHtml(summary.studentName)}</div>
          <div><strong>Roll Number:</strong> ${escapeHtml(summary.rollNumber)}</div>
          <div><strong>Exam Date:</strong> ${escapeHtml(formatDate(summary.submittedAt || summary.startedAt))}</div>
          <div><strong>MCQ Attempted:</strong> ${summary.attemptedCount} / 40 (${summary.correctCount} Correct)</div>
        </div>

        <table>
          <thead>
            <tr>
              <th>Examination Section</th>
              <th>Assessment Mode</th>
              <th>Maximum Marks</th>
              <th>Marks Obtained</th>
            </tr>
          </thead>
          <tbody>
            <tr>
              <td><strong>Section 1: Shortcut Keys</strong></td>
              <td>20 MCQs (&times; 1 Mark)</td>
              <td>20</td>
              <td><strong>${summary.section1Score}</strong></td>
            </tr>
            <tr>
              <td><strong>Section 2: MS Word Theory</strong></td>
              <td>20 MCQs (&times; 2 Marks)</td>
              <td>40</td>
              <td><strong>${summary.section2Score}</strong></td>
            </tr>
            <tr>
              <td><strong>Section 3: Practical Examination</strong></td>
              <td>DOCX Document &amp; 8 Tasks</td>
              <td>40</td>
              <td><strong>${isGraded ? summary.practicalScore : 'Pending Review'}</strong></td>
            </tr>
            <tr style="background:#eff6ff; font-size:15px;">
              <td colspan="2"><strong>Grand Total</strong></td>
              <td><strong>100</strong></td>
              <td><strong>${summary.totalScore} / 100</strong></td>
            </tr>
          </tbody>
        </table>

        <div class="grid-3" style="margin-top:18px;">
          <div class="stat-card" style="background:#f8fafc;">
            <div class="stat-label">Percentage</div>
            <div class="stat-value" style="font-size:20px;">${isGraded ? `${summary.percentage}%` : 'Pending'}</div>
          </div>
          <div class="stat-card" style="background:#f8fafc;">
            <div class="stat-label">Grade</div>
            <div class="stat-value" style="font-size:20px;">${escapeHtml(summary.grade)}</div>
          </div>
          <div class="stat-card" style="background:#f8fafc;">
            <div class="stat-label">Final Result</div>
            <div class="stat-value" style="font-size:20px; color:${summary.result === 'PASS' ? 'var(--emerald)' : summary.result === 'FAIL' ? 'var(--danger)' : 'var(--amber)'};">
              ${escapeHtml(summary.result)}
            </div>
          </div>
        </div>

        ${
          summary.practicalRemarks
            ? `<div style="margin-top:16px; padding:12px 14px; border:1px solid var(--border); border-radius:8px; background:#f8fafc;">
                <strong>Examiner Remarks:</strong> ${escapeHtml(summary.practicalRemarks)}
              </div>`
            : ''
        }

        <div class="sheet-signatures">
          <div class="sig-line">Student Signature</div>
          <div class="sig-line">Authorized Examiner (${escapeHtml(summary.gradedBy || 'NextGen AI Institute')})</div>
        </div>
      </section>
    `;

    document.getElementById('backToReportBtn').onclick = () => {
      state.view = 'report';
      render();
    };
    document.getElementById('printNowBtn').onclick = () => window.print();
  }

  async function loadAdminDashboard() {
    stopExamTimer();
    const data = await api('/api/admin/overview');
    state.adminOverview = data;
    state.view = 'admin-dashboard';
    render();
  }

  function renderAdminDashboard() {
    const { stats, attempts, students } = state.adminOverview;
    const filter = state.adminFilter;
    const search = state.adminSearch.trim().toLowerCase();

    const filteredAttempts = attempts.filter((a) => {
      if (filter === 'pending' && !(a.status === 'submitted' && a.practicalStatus === 'pending')) return false;
      if (filter === 'graded' && a.practicalStatus !== 'graded') return false;
      if (search) {
        const matchName = a.studentName.toLowerCase().includes(search);
        const matchRoll = a.rollNumber.toLowerCase().includes(search);
        if (!matchName && !matchRoll) return false;
      }
      return true;
    });

    appRoot.innerHTML = `
      <div style="display:flex; align-items:center; justify-content:space-between; gap:12px; flex-wrap:wrap; margin-bottom:18px;">
        <div>
          <h2 class="card-title" style="margin-bottom:2px;">Examiner &amp; Admin Dashboard</h2>
          <div class="muted">Inspect practical DOCX uploads, award 40 practical marks, and manage student results.</div>
        </div>
        <div style="display:flex; align-items:center; gap:10px; flex-wrap:wrap;">
          <a class="btn btn-outline btn-sm" href="/api/admin/export-csv">Download All Records (CSV / Excel)</a>
          <div class="tabs" style="margin:0;">
            <button class="tab-btn ${state.adminTab === 'attempts' ? 'active' : ''}" data-admin-tab="attempts">Exam Submissions</button>
            <button class="tab-btn ${state.adminTab === 'students' ? 'active' : ''}" data-admin-tab="students">Students (${students.length})</button>
          </div>
        </div>
      </div>

      <div class="grid-5" style="margin-bottom:20px;">
        <div class="stat-card">
          <div class="stat-label">Registered Students</div>
          <div class="stat-value">${stats.totalStudents}</div>
        </div>
        <div class="stat-card">
          <div class="stat-label">Total Attempts</div>
          <div class="stat-value">${stats.totalAttempts}</div>
        </div>
        <div class="stat-card">
          <div class="stat-label">Pending Practicals</div>
          <div class="stat-value" style="color:var(--amber);">${stats.pendingPractical}</div>
        </div>
        <div class="stat-card">
          <div class="stat-label">Graded Results</div>
          <div class="stat-value" style="color:var(--emerald);">${stats.gradedPractical}</div>
        </div>
        <div class="stat-card">
          <div class="stat-label">Avg Final Score</div>
          <div class="stat-value">${stats.averageFinalScore} <span style="font-size:14px;color:var(--text-muted);">/ 100</span></div>
        </div>
      </div>

      ${
        state.adminTab === 'attempts'
          ? `
        <div class="card">
          <div style="display:flex; align-items:center; justify-content:space-between; gap:12px; flex-wrap:wrap; margin-bottom:14px;">
            <div class="section-pills">
              <button class="section-pill ${filter === 'all' ? 'active' : ''}" data-admin-filter="all">All Attempts</button>
              <button class="section-pill ${filter === 'pending' ? 'active' : ''}" data-admin-filter="pending">Pending Practical (${stats.pendingPractical})</button>
              <button class="section-pill ${filter === 'graded' ? 'active' : ''}" data-admin-filter="graded">Graded (${stats.gradedPractical})</button>
            </div>
            <input class="form-control" id="adminSearchInput" style="max-width:260px;" placeholder="Search name or roll no..." value="${escapeHtml(state.adminSearch)}" />
          </div>

          <div class="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>ID</th>
                  <th>Student</th>
                  <th>Roll No</th>
                  <th>MCQ (/60)</th>
                  <th>DOCX File</th>
                  <th>Practical (/40)</th>
                  <th>Total (/100)</th>
                  <th>Action</th>
                </tr>
              </thead>
              <tbody>
                ${
                  filteredAttempts.length === 0
                    ? `<tr><td colspan="8" class="muted" style="text-align:center;">No matching exam attempts found.</td></tr>`
                    : filteredAttempts
                        .map(
                          (a) => `
                        <tr>
                          <td><strong>#${a.id}</strong></td>
                          <td>${escapeHtml(a.studentName)}</td>
                          <td><code>${escapeHtml(a.rollNumber)}</code></td>
                          <td>${a.status === 'submitted' ? `<strong>${a.mcqScore}</strong> / 60` : '<span class="badge badge-blue">In Progress</span>'}</td>
                          <td>${a.practicalFileName ? `<span class="badge badge-green">${escapeHtml(a.practicalFileName)}</span>` : '<span class="badge badge-slate">None</span>'}</td>
                          <td>${a.practicalStatus === 'graded' ? `<strong>${a.practicalScore}</strong> / 40` : '<span class="badge badge-amber">Pending</span>'}</td>
                          <td><strong>${a.status === 'submitted' ? `${a.totalScore} / 100` : '—'}</strong></td>
                          <td>
                            <div style="display:flex; gap:6px; flex-wrap:wrap;">
                              <button class="btn btn-primary btn-sm" data-grade-id="${a.id}">${a.practicalStatus === 'graded' ? 'Edit Grade' : 'Check & Grade'}</button>
                              ${a.status === 'submitted' ? `<button class="btn btn-outline btn-sm" data-admin-report="${a.id}">Report</button>` : ''}
                            </div>
                          </td>
                        </tr>
                      `
                        )
                        .join('')
                }
              </tbody>
            </table>
          </div>
        </div>
      `
          : `
        <div class="grid-2">
          <div class="card">
            <h3 class="card-title">Add New Student</h3>
            <form id="adminAddStudentForm">
              <div class="form-group">
                <label class="form-label">Student Name</label>
                <input class="form-control" name="name" required />
              </div>
              <div class="form-group">
                <label class="form-label">Roll Number</label>
                <input class="form-control" name="rollNumber" placeholder="e.g. NG-102" required />
              </div>
              <div class="form-group">
                <label class="form-label">Initial Password</label>
                <input class="form-control" type="password" name="password" minlength="4" required />
              </div>
              <button class="btn btn-emerald" type="submit">Add Student</button>
            </form>
          </div>
          <div class="card">
            <h3 class="card-title">Registered Students</h3>
            <div class="table-wrap">
              <table>
                <thead>
                  <tr>
                    <th>Roll No</th>
                    <th>Name</th>
                    <th>Registered</th>
                  </tr>
                </thead>
                <tbody>
                  ${students
                    .map(
                      (s) => `
                    <tr>
                      <td><code>${escapeHtml(s.rollNumber)}</code></td>
                      <td>${escapeHtml(s.name)}</td>
                      <td>${escapeHtml(formatDate(s.createdAt))}</td>
                    </tr>
                  `
                    )
                    .join('')}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      `
      }
    `;

    document.querySelectorAll('[data-admin-tab]').forEach((btn) => {
      btn.onclick = () => {
        state.adminTab = btn.getAttribute('data-admin-tab');
        renderAdminDashboard();
      };
    });
    document.querySelectorAll('[data-admin-filter]').forEach((btn) => {
      btn.onclick = () => {
        state.adminFilter = btn.getAttribute('data-admin-filter');
        renderAdminDashboard();
      };
    });

    const searchInput = document.getElementById('adminSearchInput');
    if (searchInput) {
      searchInput.oninput = (e) => {
        state.adminSearch = e.target.value;
        renderAdminDashboard();
        const el = document.getElementById('adminSearchInput');
        if (el) {
          el.focus();
          el.setSelectionRange(el.value.length, el.value.length);
        }
      };
    }

    document.querySelectorAll('[data-grade-id]').forEach((btn) => {
      btn.onclick = () => openAdminGradeView(Number(btn.getAttribute('data-grade-id')));
    });
    document.querySelectorAll('[data-admin-report]').forEach((btn) => {
      btn.onclick = () => loadReport(Number(btn.getAttribute('data-admin-report')), 'report');
    });

    const addForm = document.getElementById('adminAddStudentForm');
    if (addForm) {
      addForm.onsubmit = async (e) => {
        e.preventDefault();
        const fd = new FormData(addForm);
        try {
          await api('/api/admin/students', {
            method: 'POST',
            body: { name: fd.get('name'), rollNumber: fd.get('rollNumber'), password: fd.get('password') },
          });
          showToast('Student added successfully.');
          await loadAdminDashboard();
        } catch (err) {
          showToast(err.message, true);
        }
      };
    }
  }

  async function openAdminGradeView(attemptId) {
    try {
      const data = await api(`/api/admin/attempts/${attemptId}`);
      const breakdown = {};
      for (const task of state.practicalTasks) {
        breakdown[task.id] =
          data.summary.practicalBreakdown && data.summary.practicalBreakdown[task.id] !== undefined
            ? data.summary.practicalBreakdown[task.id]
            : 0;
      }
      state.adminGrading = {
        summary: data.summary,
        items: data.items,
        docxInspection: data.docxInspection,
        breakdown,
        remarks: data.summary.practicalRemarks || '',
      };
      state.view = 'admin-grade';
      render();
    } catch (err) {
      showToast(err.message, true);
    }
  }

  function renderAdminGradeView() {
    const { summary, docxInspection, breakdown, remarks } = state.adminGrading;
    const sumPractical = Object.values(breakdown).reduce((acc, v) => acc + Number(v || 0), 0);

    appRoot.innerHTML = `
      <div style="display:flex; align-items:center; justify-content:space-between; gap:12px; flex-wrap:wrap; margin-bottom:18px;">
        <div>
          <h2 class="card-title" style="margin-bottom:2px;">Examiner Practical Grading &ndash; Attempt #${summary.id}</h2>
          <div class="muted">${escapeHtml(summary.studentName)} (${escapeHtml(summary.rollNumber)}) &bull; MCQ Score: <strong>${summary.mcqScore} / 60</strong></div>
        </div>
        <div style="display:flex; gap:8px;">
          <button class="btn btn-outline" id="backToAdminBtn">&larr; Back to Dashboard</button>
          ${summary.status === 'submitted' ? `<button class="btn btn-outline" id="viewStudentPrintBtn">View Result Card</button>` : ''}
        </div>
      </div>

      <div class="grid-2" style="align-items:start;">
        <div class="card">
          <h3 class="card-title">Submitted DOCX Practical File</h3>
          ${
            summary.practicalFileName
              ? `
            <div class="alert alert-green">
              <strong>File:</strong> ${escapeHtml(summary.practicalFileName)} (${formatBytes(summary.practicalFileSize)})<br/>
              <strong>Uploaded:</strong> ${escapeHtml(formatDate(summary.practicalUploadedAt))}
            </div>
            <a class="btn btn-primary" href="/api/admin/attempts/${summary.id}/practical-file">Download Submitted DOCX</a>

            ${
              docxInspection && docxInspection.valid
                ? `
              <div style="margin-top:18px; padding-top:14px; border-top:1px solid var(--border);">
                <h4 style="margin:0 0 10px;">Automated DOCX Quick-Inspector</h4>
                <div class="grid-2" style="gap:8px; font-size:13px;">
                  <div><strong>Paragraphs:</strong> ${docxInspection.paragraphCount ?? 0}</div>
                  <div><strong>Tables:</strong> ${docxInspection.tableCount ?? 0}</div>
                  <div><strong>Images / Drawings:</strong> ${docxInspection.imageCount ?? 0}</div>
                  <div><strong>Page Number Field:</strong> ${docxInspection.hasPageNumberField ? 'Yes' : 'Not detected'}</div>
                  <div><strong>Fonts Detected:</strong> ${escapeHtml((docxInspection.fonts || []).join(', ') || 'Default')}</div>
                  <div><strong>Sizes (pt):</strong> ${escapeHtml((docxInspection.fontSizesPt || []).join(', ') || 'Default')}</div>
                  <div><strong>Alignments:</strong> ${escapeHtml((docxInspection.alignments || []).join(', ') || 'Default')}</div>
                  <div><strong>Bold Formatting:</strong> ${docxInspection.hasBold ? 'Yes' : 'Not detected'}</div>
                </div>
                ${
                  docxInspection.paragraphs && docxInspection.paragraphs.length
                    ? `
                  <div style="margin-top:12px;">
                    <div class="muted" style="font-size:12px; margin-bottom:4px;">Extracted Text Preview:</div>
                    <div style="background:var(--surface-alt); border:1px solid var(--border); border-radius:8px; padding:10px; max-height:200px; overflow-y:auto; font-size:13px;">
                      ${docxInspection.paragraphs.map((p) => `<p style="margin:0 0 6px;">${escapeHtml(p)}</p>`).join('')}
                    </div>
                  </div>
                `
                    : ''
                }
              </div>
            `
                : ''
            }
          `
              : `<div class="alert alert-amber">This student has not uploaded a DOCX file yet.</div>`
          }

          <div style="margin-top:18px; padding-top:14px; border-top:1px solid var(--border);">
            <h4 style="margin:0 0 8px;">Student Self-Checklist Status</h4>
            ${state.practicalTasks
              .map(
                (t) => `
              <div style="display:flex; justify-content:space-between; font-size:13px; padding:4px 0; border-bottom:1px solid #f1f5f9;">
                <span>${escapeHtml(t.title)}</span>
                <span>${summary.practicalChecklist && summary.practicalChecklist[t.id] ? '<span class="badge badge-green">Checked</span>' : '<span class="badge badge-slate">Unchecked</span>'}</span>
              </div>
            `
              )
              .join('')}
          </div>
        </div>

        <div class="card">
          <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:12px;">
            <h3 class="card-title" style="margin:0;">Award Practical Marks (40)</h3>
            <span class="badge badge-blue" id="practicalLiveTotal">Total: ${sumPractical} / 40</span>
          </div>
          ${
            summary.status !== 'submitted'
              ? `<div class="alert alert-amber">Student exam is still in progress. You can grade practicals once submitted.</div>`
              : `
            <form id="gradePracticalForm">
              ${state.practicalTasks
                .map(
                  (task) => `
                <div class="checklist-item">
                  <div style="flex:1; font-size:13.5px; font-weight:600;">${escapeHtml(task.title)}</div>
                  <div style="display:flex; align-items:center; gap:6px;">
                    <input
                      type="number"
                      class="form-control"
                      style="width:74px; padding:6px 8px;"
                      min="0"
                      max="${task.maxMarks}"
                      step="0.5"
                      data-task-score="${task.id}"
                      value="${breakdown[task.id]}"
                    />
                    <span class="muted">/ ${task.maxMarks}</span>
                  </div>
                </div>
              `
                )
                .join('')}

              <div class="form-group" style="margin-top:14px;">
                <label class="form-label" for="examinerRemarks">Examiner Remarks (shown on Result Card)</label>
                <textarea class="form-control" id="examinerRemarks" rows="3" placeholder="e.g. Good formatting, table and alignment verified.">${escapeHtml(remarks)}</textarea>
              </div>

              <div style="display:flex; justify-content:space-between; align-items:center; margin-top:14px; gap:10px; flex-wrap:wrap;">
                <button class="btn btn-outline btn-sm" type="button" id="awardFullMarksBtn">Set All Full (40/40)</button>
                <button class="btn btn-emerald" type="submit">Save Practical Marks &amp; Publish Result</button>
              </div>
            </form>
          `
          }
        </div>
      </div>
    `;

    document.getElementById('backToAdminBtn').onclick = () => loadAdminDashboard();
    const printBtn = document.getElementById('viewStudentPrintBtn');
    if (printBtn) {
      printBtn.onclick = () => {
        state.activeReport = { summary: state.adminGrading.summary, items: state.adminGrading.items };
        state.view = 'print-card';
        render();
      };
    }

    const updateTotalDisplay = () => {
      const total = Object.values(state.adminGrading.breakdown).reduce((a, b) => a + Number(b || 0), 0);
      const badge = document.getElementById('practicalLiveTotal');
      if (badge) badge.textContent = `Total: ${total} / 40`;
    };

    document.querySelectorAll('[data-task-score]').forEach((input) => {
      input.oninput = () => {
        const tid = input.getAttribute('data-task-score');
        let val = Number(input.value);
        if (Number.isNaN(val)) val = 0;
        if (val < 0) val = 0;
        if (val > 5) val = 5;
        state.adminGrading.breakdown[tid] = val;
        updateTotalDisplay();
      };
    });

    const fullBtn = document.getElementById('awardFullMarksBtn');
    if (fullBtn) {
      fullBtn.onclick = () => {
        for (const t of state.practicalTasks) {
          state.adminGrading.breakdown[t.id] = t.maxMarks;
        }
        document.querySelectorAll('[data-task-score]').forEach((inp) => {
          inp.value = 5;
        });
        updateTotalDisplay();
      };
    }

    const form = document.getElementById('gradePracticalForm');
    if (form) {
      form.onsubmit = async (e) => {
        e.preventDefault();
        const remarksVal = document.getElementById('examinerRemarks').value;
        try {
          const res = await api(`/api/admin/attempts/${summary.id}/grade-practical`, {
            method: 'POST',
            body: {
              breakdown: state.adminGrading.breakdown,
              remarks: remarksVal,
            },
          });
          state.adminGrading.summary = res.summary;
          showToast(`Practical marks saved (${res.summary.practicalScore}/40). Final Total: ${res.summary.totalScore}/100!`);
          renderAdminGradeView();
        } catch (err) {
          showToast(err.message, true);
        }
      };
    }
  }

  function render() {
    renderTopbar();
    if (!state.auth.authenticated || state.view === 'auth') {
      renderAuthView();
    } else if (state.view === 'student-dashboard') {
      renderStudentDashboard();
    } else if (state.view === 'exam') {
      renderExamView();
    } else if (state.view === 'report') {
      renderReportView();
    } else if (state.view === 'print-card') {
      renderPrintCardView();
    } else if (state.view === 'admin-dashboard') {
      renderAdminDashboard();
    } else if (state.view === 'admin-grade') {
      renderAdminGradeView();
    }
  }

  brandHome.onclick = () => {
    if (!state.auth.authenticated) return;
    if (state.view === 'exam') return;
    if (state.auth.role === 'student') loadStudentDashboard();
    else loadAdminDashboard();
  };

  async function bootstrap() {
    try {
      const [cfg, me] = await Promise.all([api('/api/config'), api('/api/auth/me')]);
      state.config = cfg.examConfig;
      state.practicalTasks = cfg.practicalTasks;
      if (me.authenticated) {
        state.auth = me;
        if (me.role === 'student') await loadStudentDashboard();
        else await loadAdminDashboard();
      } else {
        state.view = 'auth';
        render();
      }
    } catch (err) {
      appRoot.innerHTML = `<div class="alert alert-danger">Failed to initialize portal: ${escapeHtml(err.message)}</div>`;
    }
  }

  bootstrap();
})();
