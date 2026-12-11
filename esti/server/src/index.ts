import express, { Request, Response, NextFunction } from 'express';
import cors from 'cors';
import mysql from 'mysql2/promise';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import fs from 'fs';
import path from 'path';
import { randomInt } from 'crypto';

const app = express();
app.use(cors(), express.json({ limit: '8mb' }));
fs.mkdirSync('uploads', { recursive: true });
// ---- Live push (Server-Sent Events): each logged-in browser keeps one open connection and the server pushes events the moment they happen ----
const live = new Map<number, Set<Response>>();
const send = (r: Response, ev: string, data: any = {}) => { try { r.write(`event: ${ev}\ndata: ${JSON.stringify(data)}\n\n`); } catch { /* connection already closed */ } };
const pushUser = (id: number, ev: string, data?: any) => live.get(id)?.forEach(r => send(r, ev, data));
const pushAll = (ev: string, data?: any) => live.forEach(set => set.forEach(r => send(r, ev, data)));
// After every successful change (POST/PUT/DELETE) tell every open screen to reload its data, so all three portals stay in sync instantly.
app.use((rq, rs, next) => {
  if (rq.method !== 'GET') rs.on('finish', () => { if (rs.statusCode < 400 && !rq.path.startsWith('/api/notifications') && rq.path !== '/api/login') pushAll('refresh'); });
  next();
});
const cfg = { host: 'localhost', user: 'root', password: '' }; // XAMPP defaults
const db = mysql.createPool({ ...cfg, database: 'esti', charset: 'utf8mb4' });
const SCHEMA: string[] = ["CREATE TABLE IF NOT EXISTS users(id INT AUTO_INCREMENT PRIMARY KEY, role ENUM('student','teacher','admin') NOT NULL, login_id VARCHAR(30) NOT NULL, email VARCHAR(100) NOT NULL UNIQUE, password_hash VARCHAR(100) NOT NULL, full_name VARCHAR(100) DEFAULT '', UNIQUE(role,login_id))", "CREATE TABLE IF NOT EXISTS enrollments(id INT AUTO_INCREMENT PRIMARY KEY, student_id INT NOT NULL, type ENUM('new','old') NOT NULL, semester ENUM('1st','2nd') NOT NULL, school_year VARCHAR(9) DEFAULT '2026-2027', full_name VARCHAR(100), course VARCHAR(60), year_level VARCHAR(20), contact VARCHAR(30), status ENUM('pending','enrolled','rejected') DEFAULT 'pending', created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP, FOREIGN KEY(student_id) REFERENCES users(id))", "CREATE TABLE IF NOT EXISTS grades(id INT AUTO_INCREMENT PRIMARY KEY, student_id INT NOT NULL, subject VARCHAR(80) NOT NULL, semester VARCHAR(10), score VARCHAR(10) DEFAULT '', status ENUM('passed','failed','incomplete','missing') NOT NULL, teacher_id INT, updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP, FOREIGN KEY(student_id) REFERENCES users(id))", "CREATE TABLE IF NOT EXISTS completions(id INT AUTO_INCREMENT PRIMARY KEY, grade_id INT NOT NULL, student_id INT NOT NULL, note VARCHAR(255), status ENUM('open','resolved') DEFAULT 'open', created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP, FOREIGN KEY(grade_id) REFERENCES grades(id))", "CREATE TABLE IF NOT EXISTS announcements(id INT AUTO_INCREMENT PRIMARY KEY, body VARCHAR(500), created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP)", "CREATE TABLE IF NOT EXISTS documents(id INT AUTO_INCREMENT PRIMARY KEY, student_id INT NOT NULL, kind VARCHAR(60), name VARCHAR(120), file VARCHAR(160), status ENUM('pending','approved','rejected') DEFAULT 'pending', created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP)"];
const SCHEMA2: string[] = [
  "ALTER TABLE users ADD COLUMN IF NOT EXISTS student_type ENUM('new','old') NULL",
  "CREATE TABLE IF NOT EXISTS subjects(id INT AUTO_INCREMENT PRIMARY KEY, code VARCHAR(20) NOT NULL, name VARCHAR(100) NOT NULL, course VARCHAR(60) DEFAULT '', year_level VARCHAR(20) NOT NULL, semester ENUM('1st','2nd') NOT NULL, units INT DEFAULT 3)",
  "CREATE TABLE IF NOT EXISTS enrollment_subjects(enrollment_id INT NOT NULL, subject_id INT NOT NULL, PRIMARY KEY(enrollment_id, subject_id))",
  "ALTER TABLE grades ADD COLUMN IF NOT EXISTS subject_id INT NULL",
  "ALTER TABLE subjects MODIFY semester ENUM('1st','2nd','Summer') NOT NULL",
  "ALTER TABLE enrollments MODIFY semester ENUM('1st','2nd','Summer') NOT NULL",
  "ALTER TABLE subjects ADD COLUMN IF NOT EXISTS counted TINYINT(1) NOT NULL DEFAULT 1",
  "ALTER TABLE subjects ADD COLUMN IF NOT EXISTS lab INT NOT NULL DEFAULT 0",
  "UPDATE subjects SET lab=0 WHERE lab<>0 AND NOT (year_level='4th Year' AND semester='2nd')",
  "UPDATE subjects SET lab=6 WHERE code='UBPR 426' AND year_level='4th Year' AND semester='2nd' AND lab=0",
  "ALTER TABLE users ADD COLUMN IF NOT EXISTS process_open TINYINT(1) NOT NULL DEFAULT 0",
  "ALTER TABLE users ADD COLUMN IF NOT EXISTS process_started DATETIME NULL",
  "ALTER TABLE completions ADD COLUMN IF NOT EXISTS teacher_note VARCHAR(255) NULL",
  "ALTER TABLE completions ADD COLUMN IF NOT EXISTS decision VARCHAR(10) NULL",
  "ALTER TABLE documents ADD COLUMN IF NOT EXISTS remark VARCHAR(255) NULL",
  "ALTER TABLE users ADD COLUMN IF NOT EXISTS email_verified TINYINT(1) NOT NULL DEFAULT 1",
  "ALTER TABLE users ADD COLUMN IF NOT EXISTS verify_token VARCHAR(64) NULL",
  "ALTER TABLE users ADD COLUMN IF NOT EXISTS student_no VARCHAR(20) NULL",
  "CREATE UNIQUE INDEX IF NOT EXISTS uq_student_no ON users(student_no)",
  "CREATE TABLE IF NOT EXISTS courses(id INT AUTO_INCREMENT PRIMARY KEY, name VARCHAR(100) NOT NULL UNIQUE)",
  "INSERT IGNORE INTO courses(name) VALUES('Bachelor of Science in Tourism Management')",
  "UPDATE subjects SET course='Bachelor of Science in Tourism Management' WHERE course=''",
  "ALTER TABLE documents ADD COLUMN IF NOT EXISTS reupload TINYINT(1) NOT NULL DEFAULT 0",
  "UPDATE documents SET kind='PSA Birth Certificate' WHERE kind='Birth certificate'",
  "ALTER TABLE enrollments ADD COLUMN IF NOT EXISTS info TEXT NULL",
  "ALTER TABLE enrollments ADD COLUMN IF NOT EXISTS remark VARCHAR(255) NULL",
  "ALTER TABLE enrollments ADD COLUMN IF NOT EXISTS fee DECIMAL(10,2) NULL",
  "ALTER TABLE enrollments ADD COLUMN IF NOT EXISTS paid TINYINT(1) NOT NULL DEFAULT 0",
  "CREATE TABLE IF NOT EXISTS notifications(id INT AUTO_INCREMENT PRIMARY KEY, user_id INT NOT NULL, body VARCHAR(255) NOT NULL, is_read TINYINT(1) NOT NULL DEFAULT 0, created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP)",
  "CREATE TABLE IF NOT EXISTS settings(k VARCHAR(40) PRIMARY KEY, v VARCHAR(100) NOT NULL)",
  "INSERT IGNORE INTO settings(k,v) VALUES('enrollment_open','1'),('school_year','2026-2027')",
  // email is no longer verified: mark every existing account as OK
  "UPDATE users SET email_verified=1, verify_token=NULL WHERE email_verified=0",
  // payment receipt + confirmation email tracking
  "ALTER TABLE enrollments ADD COLUMN IF NOT EXISTS paid_at DATETIME NULL",
  "ALTER TABLE enrollments ADD COLUMN IF NOT EXISTS receipt_no VARCHAR(30) NULL",
  "ALTER TABLE enrollments ADD COLUMN IF NOT EXISTS confirmation_sent TINYINT(1) NOT NULL DEFAULT 0",
  // give already-paid enrollments a receipt number too
  "DROP INDEX IF EXISTS uq_receipt_no ON enrollments",
  // payments: many payments per enrollment (cash, e-wallet, bank transfer...), voided instead of deleted
  "CREATE TABLE IF NOT EXISTS payments(id INT AUTO_INCREMENT PRIMARY KEY, enrollment_id INT NOT NULL, amount DECIMAL(10,2) NOT NULL, method VARCHAR(20) NOT NULL, ref VARCHAR(60) NOT NULL DEFAULT '', receipt_no VARCHAR(30) NULL, paid_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP, received_by INT NULL, voided TINYINT(1) NOT NULL DEFAULT 0, void_reason VARCHAR(120) NULL, FOREIGN KEY(enrollment_id) REFERENCES enrollments(id))",
  "CREATE UNIQUE INDEX IF NOT EXISTS uq_pay_receipt ON payments(receipt_no)",
  "CREATE TABLE IF NOT EXISTS payment_proofs(id INT AUTO_INCREMENT PRIMARY KEY, enrollment_id INT NOT NULL, student_id INT NOT NULL, name VARCHAR(120), file VARCHAR(160), note VARCHAR(120) NULL, created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP, FOREIGN KEY(enrollment_id) REFERENCES enrollments(id))",
  "ALTER TABLE payment_proofs ADD COLUMN IF NOT EXISTS sender_name VARCHAR(60) NULL",
  "ALTER TABLE payment_proofs ADD COLUMN IF NOT EXISTS sender_number VARCHAR(20) NULL",
  "ALTER TABLE payment_proofs ADD COLUMN IF NOT EXISTS amount DECIMAL(10,2) NULL",
  // enrollments that were already marked paid get one cash payment record, so nothing is lost
  "INSERT INTO payments(enrollment_id,amount,method,ref,paid_at) SELECT e.id, e.fee, 'Cash', '', COALESCE(e.paid_at, e.created_at) FROM enrollments e WHERE e.paid=1 AND e.fee>0 AND NOT EXISTS (SELECT 1 FROM payments p WHERE p.enrollment_id=e.id)",
  "UPDATE payments p JOIN enrollments e ON e.id=p.enrollment_id SET p.receipt_no=CONCAT('PR-',LEFT(e.school_year,4),'-',LPAD(p.id,6,'0')) WHERE p.receipt_no IS NULL",
  "UPDATE enrollments e SET e.receipt_no=(SELECT p.receipt_no FROM payments p WHERE p.enrollment_id=e.id AND p.voided=0 ORDER BY p.id DESC LIMIT 1) WHERE e.paid=1 AND e.fee>0",
  // e-payment submissions: method, reference number and a verification status
  "ALTER TABLE payment_proofs ADD COLUMN IF NOT EXISTS method VARCHAR(20) NULL",
  "ALTER TABLE payment_proofs ADD COLUMN IF NOT EXISTS ref VARCHAR(40) NULL",
  "ALTER TABLE payment_proofs ADD COLUMN IF NOT EXISTS status ENUM('pending','verified','rejected') NOT NULL DEFAULT 'pending'",
  "ALTER TABLE payment_proofs ADD COLUMN IF NOT EXISTS remark VARCHAR(255) NULL",
  // date the student was officially enrolled (shown in Records); older enrolled rows are back-filled
  "ALTER TABLE enrollments ADD COLUMN IF NOT EXISTS enrolled_at TIMESTAMP NULL DEFAULT NULL",
  "UPDATE enrollments SET enrolled_at=COALESCE(paid_at, created_at) WHERE status='enrolled' AND enrolled_at IS NULL",
  "INSERT IGNORE INTO settings(k,v) VALUES('registration_fee','500')",
  // enrollment round: goes up by 1 every time the admin re-opens a closed enrollment period; a student who is enrolled stays locked until the next round
  "INSERT IGNORE INTO settings(k,v) VALUES('enrollment_round','1')",
  // teachers: the admin approves each teacher and assigns the subjects they handle
  "ALTER TABLE users ADD COLUMN IF NOT EXISTS approved TINYINT(1) NOT NULL DEFAULT 1",
  "CREATE TABLE IF NOT EXISTS teacher_subjects(teacher_id INT NOT NULL, subject_id INT NOT NULL, assigned_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP, PRIMARY KEY(teacher_id, subject_id))",
  // name_ok=0: the teacher still has to type the name that the admin listed
  "ALTER TABLE users ADD COLUMN IF NOT EXISTS name_ok TINYINT(1) NOT NULL DEFAULT 1",
  "UPDATE users SET name_ok=0 WHERE role='teacher' AND password_hash=''",
  "ALTER TABLE users ADD COLUMN IF NOT EXISTS last_year VARCHAR(20) NULL",
  "ALTER TABLE users ADD COLUMN IF NOT EXISTS last_sem VARCHAR(10) NULL",
  // COG requests: a student asks the subject teacher to post a grade in the COG
  "CREATE TABLE IF NOT EXISTS cog_requests(id INT AUTO_INCREMENT PRIMARY KEY, student_id INT NOT NULL, subject_id INT NOT NULL, semester ENUM('1st','2nd','Summer') NOT NULL, note VARCHAR(255) NULL, status ENUM('open','resolved') NOT NULL DEFAULT 'open', decision VARCHAR(10) NULL, teacher_note VARCHAR(255) NULL, teacher_id INT NULL, created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP)",
  "CREATE INDEX IF NOT EXISTS ix_cogreq_subject ON cog_requests(subject_id, status)",
  "ALTER TABLE enrollments ADD COLUMN IF NOT EXISTS round_no INT NOT NULL DEFAULT 1",
  // live notifications: the type of each notification (welcome, success, warn, pay, grade, announce, summary, info) and the last login (for the welcome message)
  "ALTER TABLE notifications ADD COLUMN IF NOT EXISTS kind VARCHAR(20) NOT NULL DEFAULT 'info'",
  "ALTER TABLE users ADD COLUMN IF NOT EXISTS last_login DATETIME NULL",
  "UPDATE users SET last_login=NOW() WHERE last_login IS NULL AND (full_name<>'' OR student_type IS NOT NULL)",
  // indexes: keep the lists fast when there are many students
  "CREATE INDEX IF NOT EXISTS ix_notif_user ON notifications(user_id, id)",
  "CREATE INDEX IF NOT EXISTS ix_enr_student ON enrollments(student_id, id)",
  "CREATE INDEX IF NOT EXISTS ix_grades_student ON grades(student_id)",
  "CREATE INDEX IF NOT EXISTS ix_docs_student ON documents(student_id, kind)"];
// Creates the database and all tables automatically on start.
(async () => {
  const c = await mysql.createConnection(cfg);
  await c.query('CREATE DATABASE IF NOT EXISTS esti CHARACTER SET utf8mb4');
  await c.end();
  for (const x of SCHEMA) await db.query(x);
  const [cols] = await db.query("SELECT COUNT(*) n FROM information_schema.columns WHERE table_schema='esti' AND table_name='users' AND column_name='process_open'") as any;
  const had = Number(cols[0].n) > 0;
  for (const x of SCHEMA2) await db.query(x);
  // First run of this version: students who already chose a type and are not enrolled yet keep their process open.
  if (!had) await db.query(`UPDATE users u SET process_open=1, process_started='2000-01-01' WHERE student_type IS NOT NULL AND COALESCE((SELECT status FROM enrollments e WHERE e.student_id=u.id ORDER BY e.id DESC LIMIT 1),'none')<>'enrolled'`);
  console.log('Database ready.');
})().catch(e => console.error('DB setup failed (is MySQL running in XAMPP?):', e.message));
const SECRET = process.env.JWT_SECRET || 'esti-change-me'; // set JWT_SECRET in production
if (SECRET === 'esti-change-me') console.warn('WARNING: using the default JWT secret. Set the JWT_SECRET environment variable before going live.');
const PASSING = 75; // a grade of 75 or above is passing; below 75 is failed
const REQUIRED_DOCS = ['PSA Birth Certificate', '2x2 ID photo', 'Good moral certificate', 'Form 138 (Senior High School Report Card)', 'Form 137 (Permanent Record)'];
// Latest status of each document kind for a student (a replaced document supersedes the old one).
const docStatus = async (sid: number) => { const m: Record<string, string> = {}; for (const d of await q('SELECT kind,status FROM documents WHERE student_id=? ORDER BY id DESC', [sid])) if (!(d.kind in m)) m[d.kind] = d.status; return m; };
const outcome = (st: string, sc: any) => { const v = parseFloat(sc); return (st === 'passed' || st === 'failed') && !isNaN(v) ? (v >= PASSING ? 'passed' : 'failed') : st; };
// A subject counts by its LATEST grade row only, so a retaken or re-posted subject no longer blocks the student forever.
const LATEST = `g.id = (SELECT MAX(g2.id) FROM grades g2 WHERE g2.student_id=g.student_id AND g2.subject_id <=> g.subject_id AND (g.subject_id IS NOT NULL OR g2.subject = g.subject))`;
const latestGrades = (sid: number) => q(`SELECT g.subject, g.status FROM grades g WHERE g.student_id=? AND ${LATEST}`, [sid]);
// Valid score: empty, or a number from 0 to 100.
const badScore = (v: any) => { const t = String(v ?? '').trim(); if (t === '') return false; const n = Number(t); return isNaN(n) || n < 0 || n > 100; };
type Rq = Request & { u?: { id: number; role: string } };
// This system is for one program only.
const COURSE = 'Bachelor of Science in Tourism Management';
const q = async (sql: string, p: any[] = []) => (await db.query(sql, p))[0] as any[];
// Units: "3" counts toward totals; "(3)" is shown in brackets and is NOT added to the total.
const parseUnits = (v: any) => { const m = String(v ?? '').trim().match(/^(?:(\d{1,2})|\((\d{1,2})\))$/); return m ? { units: Number(m[1] ?? m[2]), counted: m[1] !== undefined ? 1 : 0 } : null; };
const parseLab = (v: any) => { const n = Number(v === '' || v == null ? 0 : v); return Number.isInteger(n) && n >= 0 && n <= 20 ? n : null; };
// Look up an admin-offered subject; grades keep a readable label ("CODE — Name") so the COG and COR still work.
const pickSubject = async (id: any) => { const [s] = await q('SELECT id, code, name FROM subjects WHERE id=?', [Number(id) || 0]); return s ? { id: s.id, label: `${s.code} — ${s.name}`.slice(0, 80) } : null; };
// The enrollment that belongs to the student's current process (or the last finished one when no process is open).
const currentEnrollment = async (id: number) => {
  const [u] = await q('SELECT process_open, process_started FROM users WHERE id=?', [id]);
  const [e] = await q('SELECT * FROM enrollments WHERE student_id=? ORDER BY id DESC LIMIT 1', [id]);
  if (!e) return null;
  if (u?.process_open && u.process_started && new Date(e.created_at) < new Date(u.process_started)) return null;
  return e;
};
// kind: welcome | success | warn | pay | grade | announce | summary | info (the portal shows a matching icon). Saved in MySQL AND pushed live to the user's open screen.
const notify = async (userId: number, body: string, kind = 'info') => {
  const text = body.slice(0, 250);
  const r: any = (await db.query('INSERT INTO notifications(user_id, body, kind) VALUES(?,?,?)', [userId, text, kind]))[0];
  pushUser(userId, 'notify', { id: r.insertId, body: text, kind, is_read: 0, created_at: new Date().toISOString() });
};
const notifyRole = async (role: string, body: string, kind = 'info') => { for (const u of await q('SELECT id FROM users WHERE role=?', [role])) await notify(u.id, body, kind); };
const money = (v: any) => Math.round(Number(v) * 100); // compare amounts in centavos
const EPAY = ['ES-PAY', 'D-WALLET']; // e-payment channels the school accepts
const PAY_METHODS = [...EPAY, 'Cash', 'Bank transfer', 'Other'];
const round = async () => Number(await setting('enrollment_round')) || 1;
// True while the student is already enrolled in the CURRENT enrollment round. Only closing and re-opening enrollment starts a new round.
const isLocked = async (sid: number) => (await q("SELECT id FROM enrollments WHERE student_id=? AND status='enrolled' AND round_no>=? LIMIT 1", [sid, await round()])).length > 0;
const regFee = async () => { const v = Number(await setting('registration_fee')); return v > 0 ? v : 500; };
// What the student sees on an enrollment: active payments, total paid, and uploaded proofs.
const attachPay = async (e: any) => {
  e.payments = await q(`SELECT p.id,p.amount,p.method,p.ref,p.receipt_no,p.paid_at,
    (SELECT pp.sender_name FROM payment_proofs pp WHERE p.method<>'Cash' AND pp.enrollment_id=p.enrollment_id AND pp.method=p.method AND pp.ref=p.ref ORDER BY pp.id DESC LIMIT 1) AS sender_name,
    (SELECT pp.sender_number FROM payment_proofs pp WHERE p.method<>'Cash' AND pp.enrollment_id=p.enrollment_id AND pp.method=p.method AND pp.ref=p.ref ORDER BY pp.id DESC LIMIT 1) AS sender_number,
    (SELECT COALESCE(NULLIF(u.full_name,''),u.login_id) FROM users u WHERE u.id=p.received_by) AS received_by_name
    FROM payments p WHERE p.enrollment_id=? AND p.voided=0 ORDER BY p.id`, [e.id]);
  e.paid_total = e.payments.reduce((t: number, p: any) => t + Number(p.amount), 0);
  e.proofs = await q('SELECT id,name,note,method,ref,status,remark,created_at,sender_name,sender_number,amount,CHAR_LENGTH(file)>0 AS has_file FROM payment_proofs WHERE enrollment_id=? ORDER BY id', [e.id]);
};
// Recompute "paid" from the payment records (fee 0 = no payment required = paid).
async function syncPaid(id: number) {
  const [e] = await q('SELECT fee FROM enrollments WHERE id=?', [id]);
  const [t] = await q('SELECT COALESCE(SUM(amount),0) AS s FROM payments WHERE enrollment_id=? AND voided=0', [id]);
  const [last] = await q('SELECT receipt_no, paid_at FROM payments WHERE enrollment_id=? AND voided=0 ORDER BY id DESC LIMIT 1', [id]);
  const full = e?.fee != null && money(t.s) >= money(e.fee);
  await q('UPDATE enrollments SET paid=?, paid_at=?, receipt_no=? WHERE id=?', [full ? 1 : 0, full ? (last?.paid_at ?? new Date()) : null, full ? (last?.receipt_no ?? null) : null, id]);
  return { full, total: Number(t.s) };
}
const setting = async (k: string) => (await q('SELECT v FROM settings WHERE k=?', [k]))[0]?.v as string | undefined;
// ---- Which term may the student enroll in? ----
const YL = ['1st Year', '2nd Year', '3rd Year', '4th Year'];
type Term = { yearLevel: string; semester: string };
const termNo = (yl: string, sem: string) => YL.indexOf(yl) * 2 + (sem === '2nd' ? 1 : 0); // 1st sem = even number, 2nd sem = odd number
const firstName = (full: string) => { const t = String(full || '').trim(), a = t.includes(',') ? t.split(',')[1].trim() : t; return a.split(/\s+/)[0] || t; };
// A NEW student always starts at 1st Year, 1st semester. An OLD student continues after the last term found in the records:
// the latest enrolled term, or the furthest term that has a grade in the COG. Summer never moves the student up a year.
// If nothing can be found, allowed is empty and the student may choose the term (the old behaviour), so nobody is ever stuck.
async function nextTerms(id: number, type: string): Promise<{ allowed: Term[]; source: string; graduated: boolean }> {
  if (type !== 'old') return { allowed: [{ yearLevel: '1st Year', semester: '1st' }], source: 'new', graduated: false };
  const a = await q("SELECT year_level, semester FROM enrollments WHERE student_id=? AND status='enrolled' AND semester IN ('1st','2nd')", [id]);
  const b = await q("SELECT s.year_level, s.semester FROM grades g JOIN subjects s ON s.id=g.subject_id WHERE g.student_id=? AND s.semester IN ('1st','2nd')", [id]);
  const last = [...a, ...b].filter(x => YL.includes(x.year_level)).map(x => termNo(x.year_level, x.semester)).reduce((m, n) => Math.max(m, n), -1);
  if (last < 0) return { allowed: [], source: 'manual', graduated: false };
  if (last >= YL.length * 2 - 1) return { allowed: [], source: 'graduated', graduated: true };
  const n = last + 1, allowed: Term[] = [{ yearLevel: YL[n >> 1], semester: n % 2 ? '2nd' : '1st' }];
  if (last % 2 === 1) allowed.push({ yearLevel: YL[last >> 1], semester: 'Summer' }); // after a 2nd semester, a Summer term of the same year is possible
  return { allowed, source: a.length ? 'enrollment' : 'cog', graduated: false };
}
// The COG of an old student must cover the last term taken: the last enrollment in the portal, or the term the student declared.
async function cogTerm(sid: number) {
  // Enrolled for the current period: that semester is still ongoing, so there is no COG yet.
  if (await isLocked(sid)) return { year: '', sem: '', fromEnrollment: true, pending: true, subjects: [] as any[], missing: 0 };
  const [e] = await q("SELECT id, year_level, semester FROM enrollments WHERE student_id=? AND status='enrolled' ORDER BY id DESC LIMIT 1", [sid]);
  const [u] = await q('SELECT last_year, last_sem FROM users WHERE id=?', [sid]);
  const year = e ? e.year_level : u?.last_year || '', sem = e ? e.semester : u?.last_sem || '';
  let subjects = e ? await q('SELECT s.id, s.code, s.name, s.year_level, s.semester FROM enrollment_subjects es JOIN subjects s ON s.id=es.subject_id WHERE es.enrollment_id=? ORDER BY s.code', [e.id]) : [];
  if (!subjects.length && year) subjects = await q('SELECT id, code, name, year_level, semester FROM subjects WHERE year_level=? AND semester=? ORDER BY code', [year, sem]);
  const graded = new Map((await q('SELECT subject_id, status FROM grades WHERE student_id=? ORDER BY id', [sid])).map(r => [Number(r.subject_id), String(r.status)] as [number, string]));
  const open = new Set((await q("SELECT subject_id FROM cog_requests WHERE student_id=? AND status='open'", [sid])).map(r => Number(r.subject_id)));
  const taught = new Set((await q('SELECT ts.subject_id FROM teacher_subjects ts JOIN users u ON u.id=ts.teacher_id AND u.approved=1')).map(r => Number(r.subject_id)));
  const list = subjects.map(s => ({ ...s, graded: graded.has(Number(s.id)), result: graded.get(Number(s.id)) || '', requested: open.has(Number(s.id)), taught: taught.has(Number(s.id)) }));
  return { year, sem, fromEnrollment: !!e, subjects: list, missing: list.filter(s => !s.graded).length };
}
const termDone = async (sid: number) => { const t = await cogTerm(sid); return t.subjects.length > 0 && !t.missing; };
const isCleared = async (sid: number) => { const g = await latestGrades(sid); return g.length > 0 && g.every(x => x.status === 'passed') && await termDone(sid); };
// Teacher helpers: a teacher may only work with the subjects the admin assigned.
const canTeach = async (tid: number, subjectId: any) => !!Number(subjectId) && (await q('SELECT 1 FROM teacher_subjects WHERE teacher_id=? AND subject_id=?', [tid, Number(subjectId)])).length > 0;
const teachersOf = async (subjectId: number) => (await q("SELECT u.id FROM teacher_subjects ts JOIN users u ON u.id=ts.teacher_id WHERE ts.subject_id=? AND u.role='teacher' AND u.approved=1", [subjectId])).map(r => Number(r.id));
const teacherSubjects = (tid: number) => q('SELECT s.id,s.code,s.name,s.year_level,s.semester,s.units,s.counted FROM teacher_subjects ts JOIN subjects s ON s.id=ts.subject_id WHERE ts.teacher_id=? ORDER BY s.year_level,s.semester,s.code', [tid]);
const MINE = (tid: number) => `(SELECT subject_id FROM teacher_subjects WHERE teacher_id=${Number(tid)})`; // SQL list of a teacher's subject ids
const WELCOME: Record<string, string> = {
  student: 'Welcome to ESTI, new student! Your account is ready. Log in, enter your full name, then choose whether you are a new or an old student to start your enrollment.',
  teacher: 'Welcome to ESTI, teacher! Log in and enter your full name. The Registrar will approve your account and assign the subjects you handle.',
  admin: 'Welcome to ESTI, admin! You can review enrollments, verify payments, manage subjects and post announcements.' };
// One "to do" notification on every login (the old one is replaced, so the list never fills up).
async function loginSummary(u: any) {
  try {
    const n = async (sql: string, p: any[] = []) => Number((await q(sql, p))[0].n), bits: string[] = [];
    if (u.role === 'admin') {
      const e = await n("SELECT COUNT(*) n FROM enrollments WHERE status='pending'"), d = await n("SELECT COUNT(*) n FROM documents WHERE status='pending'"), p = await n("SELECT COUNT(*) n FROM payment_proofs WHERE status='pending'");
      if (e) bits.push(`${e} enrollment(s) pending`); if (d) bits.push(`${d} document(s) to review`); if (p) bits.push(`${p} payment(s) to verify`);
    } else if (u.role === 'teacher') {
      const c = await n(`SELECT COUNT(*) n FROM completions c JOIN grades g ON g.id=c.grade_id WHERE c.status='open' AND g.subject_id IN ${MINE(u.id)}`);
      const r = await n(`SELECT COUNT(*) n FROM cog_requests WHERE status='open' AND subject_id IN ${MINE(u.id)}`);
      if (c) bits.push(`${c} completion form(s) waiting for your review`); if (r) bits.push(`${r} COG request(s) waiting for your grade`);
    } else if (u.process_open) {
      if (u.student_type === 'new') { const ds = await docStatus(u.id), rej = REQUIRED_DOCS.filter(k => ds[k] === 'rejected').length; if (rej) bits.push(`${rej} rejected document(s) to upload again`); }
      else { const bad = (await latestGrades(u.id)).filter(x => x.status !== 'passed').length; if (bad) bits.push(`${bad} subject(s) need a completion form`); }
      const en = await currentEnrollment(u.id);
      if (en?.status === 'pending' && en.fee != null && Number(en.fee) > 0 && !en.paid) bits.push('your registration fee is not paid yet');
    }
    await q("DELETE FROM notifications WHERE user_id=? AND kind='summary'", [u.id]);
    if (bits.length) await notify(u.id, 'To do: ' + bits.join(' · ') + '.', 'summary');
  } catch (e: any) { console.error('Login summary failed:', e.message); }
}

// authed: login + role check only (used by the teacher profile routes, which must work before the admin approves the teacher).
const authed = (...roles: string[]) => (rq: Rq, rs: Response, next: NextFunction) => {
  try {
    rq.u = jwt.verify((rq.headers.authorization || '').slice(7), SECRET) as any;
    if (roles.length && !roles.includes(rq.u!.role)) return rs.sendStatus(403);
    next();
  } catch { rs.sendStatus(401); }
};
// guard: same, and a teacher must also be approved by the admin.
const guard = (...roles: string[]) => async (rq: Rq, rs: Response, next: NextFunction) => {
  try {
    rq.u = jwt.verify((rq.headers.authorization || '').slice(7), SECRET) as any;
    if (roles.length && !roles.includes(rq.u!.role)) return rs.sendStatus(403);
    if (roles.length && rq.u!.role === 'teacher') {
      const [t] = await q('SELECT approved, name_ok FROM users WHERE id=?', [rq.u!.id]);
      if (t && !t.name_ok) return rs.status(403).json({ error: 'Please enter your full name first.' });
      if (!t || !t.approved) return rs.status(403).json({ error: 'Your teacher account is waiting for the Registrar’s approval.' });
    }
  } catch { return rs.sendStatus(401); }
  next();
};
const run = (f: (rq: Rq, rs: Response) => Promise<any>) => (rq: Rq, rs: Response) =>
  f(rq, rs).catch(e => (console.error(e.message), rs).status(500).json({ error: e.code === 'ER_DUP_ENTRY' ? 'That ID or email is already registered.' : 'Something went wrong.' }));

// ---- Email (optional): settings are read from server/mail.json ----
let nodemailer: any; try { nodemailer = require('nodemailer'); } catch { /* optional package */ }
let mailCfg: any = null; try { mailCfg = JSON.parse(fs.readFileSync(path.resolve('mail.json'), 'utf8').replace(/^\uFEFF/, '')); } catch { /* no file */ }
if (!mailCfg && process.env.SMTP_HOST) mailCfg = { host: process.env.SMTP_HOST, port: Number(process.env.SMTP_PORT || 587), user: process.env.SMTP_USER, pass: process.env.SMTP_PASS, from: process.env.MAIL_FROM, serverUrl: process.env.SERVER_URL };
const mailOn = !!(nodemailer && mailCfg?.host && mailCfg?.user && mailCfg?.pass);
const mailer = mailOn ? nodemailer.createTransport({ host: mailCfg.host, port: Number(mailCfg.port || 587), secure: Number(mailCfg.port) === 465, auth: { user: mailCfg.user, pass: mailCfg.pass } }) : null;
const SERVER_URL = mailCfg?.serverUrl || 'http://localhost:4000';
const mailStatus = () => mailOn ? 'ON' : !nodemailer ? 'OFF – the nodemailer package is not installed.' : 'OFF – mail.json is missing or incomplete.';
console.log('Email: ' + mailStatus());
const hx = (t: string) => String(t).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' } as Record<string, string>)[c]);
const mailHtml = (title: string, body: string, link = '', label = '') => `<div style="font-family:Georgia,serif;max-width:520px;margin:auto;border:2px solid #7a1427;border-radius:10px;overflow:hidden"><div style="background:#7a1427;color:#fff;padding:14px 18px"><b>Educational Systems Technological Institute</b><br><small>Enrollment Portal</small></div><div style="padding:18px"><h3 style="color:#4a0a17;margin-top:0">${hx(title)}</h3><p>${hx(body)}</p>${link ? `<p><a href="${link}" style="background:#7a1427;color:#fff;padding:10px 16px;border-radius:6px;text-decoration:none">${hx(label)}</a></p>` : ''}<p style="color:#777;font-size:12px">This is an automatic message. Please do not reply.</p></div></div>`;
const sendMail = (to: string, subject: string, title: string, body: string, link = '', label = '') =>
  mailer.sendMail({ from: mailCfg.from || mailCfg.user, to, subject, text: body + (link ? '\n\n' + link : ''), html: mailHtml(title, body, link, label) });
app.get('/api/mail/status', guard('admin'), run(async (_, rs) => rs.json({ on: mailOn, status: mailStatus() })));
app.post('/api/mail/test', guard('admin'), run(async (rq, rs) => {
  if (!mailOn) return rs.status(400).json({ error: 'Email is not turned on. ' + mailStatus() });
  const [u] = await q('SELECT email FROM users WHERE id=?', [rq.u!.id]);
  try { await sendMail(u.email, 'ESTI Enrollment Portal: test email', 'Test email', 'Email is working. Students will receive their enrollment confirmation (COR, COG and payment receipt) at their registered email address.'); }
  catch (e: any) { return rs.status(502).json({ error: 'The test email failed: ' + e.message }); }
  rs.json({ ok: true, to: u.email });
}));

// ---- Enrollment Confirmation email: COR + COG + payment receipt, all built from MySQL ----
const SEM_ORDER = ['1st', '2nd', 'Summer'];
const semT = (s: string) => s === 'Summer' ? 'Summer' : s + ' semester';
const peso = (n: any) => '₱' + Number(n).toFixed(2);
const TH = 'style="border:1px solid #999;padding:6px 8px;background:#f3e3e0;text-align:left;font-size:12px"';
const TD = 'style="border:1px solid #999;padding:6px 8px;font-size:13px"';
const mt = (head: string[], rows: string[][], foot: string[] = []) =>
  `<table style="border-collapse:collapse;width:100%;margin:8px 0 16px"><tr>${head.map(h => `<th ${TH}>${hx(h)}</th>`).join('')}</tr>${rows.map(r => `<tr>${r.map(c => `<td ${TD}>${hx(c)}</td>`).join('')}</tr>`).join('')}${foot.length ? `<tr>${foot.map(c => `<td ${TD}><b>${hx(c)}</b></td>`).join('')}</tr>` : ''}</table>`;
const sec = (t: string) => `<h3 style="color:#7a1427;border-bottom:2px solid #7a1427;padding-bottom:4px;margin:24px 0 6px">${hx(t)}</h3>`;

async function sendEnrollmentEmail(enrollmentId: number, force = false): Promise<boolean> {
  if (!mailOn) return false;
  const [e] = await q('SELECT * FROM enrollments WHERE id=?', [enrollmentId]);
  if (!e || e.status !== 'enrolled' || (e.confirmation_sent && !force)) return false;
  const [u] = await q('SELECT login_id, email, full_name, student_no FROM users WHERE id=?', [e.student_id]);
  if (!u?.email) return false;
  const subs = await q('SELECT s.code,s.name,s.units,s.counted,s.lab FROM enrollment_subjects es JOIN subjects s ON s.id=es.subject_id WHERE es.enrollment_id=? ORDER BY s.code', [enrollmentId]);
  const grades = (await q('SELECT subject,semester,score,status FROM grades WHERE student_id=? ORDER BY id', [e.student_id]))
    .sort((a, b) => SEM_ORDER.indexOf(a.semester) - SEM_ORDER.indexOf(b.semester));
  const name = e.full_name || u.full_name || u.login_id, no = u.student_no || u.login_id;
  const lab = e.year_level === '4th Year' && e.semester === '2nd';
  const units = subs.reduce((t: number, s: any) => t + (s.counted ? Number(s.units) : 0), 0);
  const labs = subs.reduce((t: number, s: any) => t + Number(s.lab || 0), 0);
  const passed = grades.filter(g => g.status === 'passed').length;
  const nums = grades.map(g => parseFloat(g.score)).filter(v => !isNaN(v));
  const avg = nums.length ? (nums.reduce((s, v) => s + v, 0) / nums.length).toFixed(2) : '—';
  const who = `<p style="font-size:14px;line-height:1.6;margin:6px 0">Name: <b>${hx(name)}</b><br>Student No.: <b>${hx(no)}</b><br>Course: ${hx(e.course)} · ${hx(e.year_level)}<br>${hx(semT(e.semester))} · SY ${hx(e.school_year)}</p>`;
  const cor = mt(['Code', 'Subject', ...(lab ? ['Lab'] : []), 'Units'],
    subs.map((s: any) => [s.code, s.name, ...(lab ? [String(s.lab || '—')] : []), s.counted ? String(s.units) : `(${s.units})`]),
    ['', 'Total', ...(lab ? [String(labs)] : []), String(units)]);
  const cog = grades.length ? sec('Certificate of Grades (COG)') + mt(['Subject', 'Semester', 'Grade', 'Remarks'],
    grades.map(g => [g.subject, semT(g.semester), g.score || '—', String(g.status).toUpperCase()]))
    + `<p style="font-size:13px">Subjects: <b>${grades.length}</b> · Passed: <b>${passed}</b> · Average grade: <b>${avg}</b></p>` : '';
  const pays = await q('SELECT amount,method,ref,receipt_no,paid_at FROM payments WHERE enrollment_id=? AND voided=0 ORDER BY id', [enrollmentId]);
  const paidTotal = pays.reduce((t: number, p: any) => t + Number(p.amount), 0);
  const receipt = e.fee != null && Number(e.fee) > 0 && pays.length
    ? mt(['Receipt No.', 'Date paid', 'Method', 'Reference', 'Amount'], pays.map((p: any) => [p.receipt_no || '—', new Date(p.paid_at).toLocaleDateString('en-PH'), p.method, p.ref || '—', peso(p.amount)]), ['', '', '', 'Total paid', peso(paidTotal)])
      + `<p style="font-size:13px">Assessed fee: <b>${peso(e.fee)}</b> · Balance: <b>${peso(Math.max(0, Number(e.fee) - paidTotal))}</b></p>`
    : '<p style="font-size:13px">No payment was required for this enrollment.</p>';
  const html = `<div style="font-family:Georgia,serif;max-width:680px;margin:auto;border:2px solid #7a1427;border-radius:10px;overflow:hidden"><div style="background:#7a1427;color:#fff;padding:14px 18px"><b>Educational Systems Technological Institute</b><br><small>Murallon, Boac, Marinduque · Enrollment Portal</small></div><div style="padding:18px">
<h2 style="color:#4a0a17;margin-top:0">Enrollment Confirmation</h2>
<p>Congratulations, <b>${hx(name)}</b>! You are now <b>officially enrolled</b> for the ${hx(semT(e.semester))}, SY ${hx(e.school_year)}. Below are your copies of the documents for this enrollment. Please keep this email.</p>
${sec('Certificate of Registration (Registration Form)')}${who}${cor}${cog}${sec('Payment Receipt')}${receipt}
<p style="color:#777;font-size:12px">System-generated copy from the ESTI Enrollment Portal. Signed copies are issued by the Registrar’s office. This is an automatic message. Please do not reply.</p></div></div>`;
  await mailer!.sendMail({ from: mailCfg.from || mailCfg.user, to: u.email, subject: 'ESTI Enrollment Confirmation: You are officially enrolled',
    text: `Congratulations ${name}! You are officially enrolled for the ${semT(e.semester)}, SY ${e.school_year}. Student No.: ${no}. Please open this email in a mail app that supports HTML to see your COR, COG and payment receipt.`, html });
  await q('UPDATE enrollments SET confirmation_sent=1 WHERE id=?', [enrollmentId]);
  return true;
}
app.post('/api/enrollments/:id/resend', guard('admin'), run(async (rq, rs) => {
  if (!mailOn) return rs.status(400).json({ error: 'Email is not turned on. ' + mailStatus() });
  try { if (!(await sendEnrollmentEmail(Number(rq.params.id), true))) return rs.status(400).json({ error: 'Only an enrolled student with an email address can receive the confirmation.' }); }
  catch (e: any) { return rs.status(502).json({ error: 'The email failed: ' + e.message }); }
  rs.json({ ok: true });
}));

// ---- Auth ----
// Same name = same spelling. Capital letters, punctuation, accents, word order and middle initials are ignored.
const words = (n: any) => String(n || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
const nameKey = (n: any) => words(n).filter(w => w.length > 1).sort().join(' ');
const sameName = (listed: any, typed: any) => {
  const left = words(listed), extra: string[] = [];
  for (const w of words(typed)) { const i = left.indexOf(w); if (i < 0) extra.push(w); else left.splice(i, 1); }
  // a middle initial on one side may match the full middle name on the other
  for (const w of extra) {
    const i = left.findIndex(l => (l.length === 1 || w.length === 1) && l[0] === w[0]);
    if (i < 0 && w.length === 1 && !words(listed).some(l => l.length === 1)) continue; // admin listed no initial: ignore the typed one
    if (i < 0) return false; // the admin did not list this word
    left.splice(i, 1);
  }
  return left.every(l => l.length === 1) && words(typed).filter(w => w.length > 1).length >= 2; // only the listed initial may be left out
};
app.post('/api/register', run(async (rq, rs) => {
  const { role, loginId, password } = rq.body, email = String(rq.body.email || '').trim();
  if (!['student', 'teacher', 'admin'].includes(role) || !/^[\w-]{4,30}$/.test(loginId) || (password || '').length < 8)
    return rs.status(400).json({ error: 'Check your ID (4–30 characters) and password (8+ characters).' });
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return rs.status(400).json({ error: 'Please enter a valid email address.' });
  if (role === 'teacher') {
    // A teacher can only create an account for a Teacher ID that the admin added. The name is asked after login.
    const [t] = await q("SELECT id, password_hash FROM users WHERE role='teacher' AND login_id=?", [loginId]);
    if (!t) return rs.status(403).json({ error: 'This Teacher ID is not in the Registrar’s list. Please ask the Registrar to add you.' });
    if (t.password_hash) return rs.status(409).json({ error: 'That Teacher ID already has an account. Please log in.' });
    const [r]: any = await db.query("UPDATE users SET email=?, password_hash=? WHERE id=? AND password_hash=''", [email, await bcrypt.hash(password, 10), t.id]);
    if (!r.affectedRows) return rs.status(409).json({ error: 'That Teacher ID already has an account. Please log in.' });
    await notify(t.id, 'Welcome to ESTI! Log in and enter your full name to see your subjects.', 'welcome');
    await notifyRole('admin', `Teacher ID ${loginId} created an account.`, 'info');
    return rs.json({ ok: true });
  }
  if (role === 'admin') {
    // Admin accounts cannot be self-created. Allowed: the very first admin, a correct STAFF_CODE, or ALLOW_STAFF_SIGNUP=1 (temporary).
    const [{ n }] = await q("SELECT COUNT(*) n FROM users WHERE role='admin'");
    const firstAdmin = role === 'admin' && Number(n) === 0;
    const codeOk = !!process.env.STAFF_CODE && String(rq.body.code || '') === process.env.STAFF_CODE;
    if (!firstAdmin && !codeOk && process.env.ALLOW_STAFF_SIGNUP !== '1')
      return rs.status(403).json({ error: 'Teacher and admin accounts are created by the Registrar.' });
  }
  const ins: any = (await db.query('INSERT INTO users(role,login_id,email,password_hash,email_verified,approved) VALUES(?,?,?,?,1,?)', [role, loginId, email, await bcrypt.hash(password, 10), 1]))[0];
  await notify(ins.insertId, WELCOME[role], 'welcome');
  if (role !== 'admin') await notifyRole('admin', `New ${role} account created: ${loginId}.`, 'info');
  rs.json({ ok: true });
}));
app.post('/api/login', run(async (rq, rs) => {
  const { role, password } = rq.body, loginId = String(rq.body.loginId || '').trim();
  if (!loginId || !password) return rs.status(400).json({ error: 'Please enter your ID and password.' });
  const found = await q('SELECT * FROM users WHERE login_id=?', [loginId]);
  const u = found.find(x => x.role === role);
  if (!u) {
    const other = found[0]?.role as string | undefined;
    return rs.status(404).json({ error: other ? `This ID is registered as a ${other} account. Please select the ${other[0].toUpperCase() + other.slice(1)} tab to log in.` : 'No account was found with this ID. Please create an account first.' });
  }
  if (!u.password_hash) return rs.status(403).json({ error: 'You do not have a password yet. Please create your account first using your Teacher ID.' });
  if (!(await bcrypt.compare(String(password), u.password_hash))) return rs.status(401).json({ error: 'Incorrect password. Please try again.' });
  if (u.role === 'teacher' && !u.name_ok) u.full_name = ''; // do not reveal the listed name before it is confirmed
  const first = !u.last_login;
  await q('UPDATE users SET last_login=NOW() WHERE id=?', [u.id]);
  await loginSummary(u);
  rs.json({ token: jwt.sign({ id: u.id, role: u.role }, SECRET, { expiresIn: '12h' }), name: u.full_name || u.login_id, role: u.role, first, nick: u.full_name ? firstName(u.full_name) : '' });
}));

app.get('/api/announcements', guard(), run(async (_, rs) => rs.json(await q('SELECT * FROM announcements ORDER BY id DESC LIMIT 5'))));

// ---- Settings and notifications ----
app.get('/api/settings', run(async (_, rs) => rs.json({ enrollment_open: (await setting('enrollment_open')) === '1', school_year: (await setting('school_year')) || '2026-2027', registration_fee: await regFee() })));
app.put('/api/settings', guard('admin'), run(async (rq, rs) => {
  const y = String(rq.body.schoolYear || '').trim();
  if (!/^\d{4}-\d{4}$/.test(y)) return rs.status(400).json({ error: 'Enter the school year like 2026-2027.' });
  const was = (await setting('enrollment_open')) === '1', now = !!rq.body.open;
  await q('REPLACE INTO settings(k,v) VALUES(?,?),(?,?)', ['enrollment_open', now ? '1' : '0', 'school_year', y]);
  if (!was && now) await q('REPLACE INTO settings(k,v) VALUES(?,?)', ['enrollment_round', String(await round() + 1)]); // closed -> open again = a new enrollment round, enrolled students are unlocked
  if (was !== now) for (const r of ['student', 'teacher']) await notifyRole(r, now ? `Enrollment is now open for SY ${y}.` : 'Enrollment is now closed.', 'announce');
  rs.json({ ok: true });
}));
app.get('/api/notifications', guard(), run(async (rq, rs) => rs.json(await q('SELECT id,body,kind,is_read,created_at FROM notifications WHERE user_id=? ORDER BY id DESC LIMIT 30', [rq.u!.id]))));
// The open connection of the browser. The login token is sent in the Authorization header (never in the URL).
app.get('/api/live', guard(), (rq: Rq, rs: Response) => {
  rs.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache, no-transform', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
  rs.write('retry: 3000\n\n');
  const id = rq.u!.id;
  if (!live.has(id)) live.set(id, new Set());
  live.get(id)!.add(rs);
  const ping = setInterval(() => { try { rs.write(': ping\n\n'); } catch { /* closed */ } }, 25000); // keeps the connection alive
  rq.on('close', () => { clearInterval(ping); live.get(id)?.delete(rs); if (!live.get(id)?.size) live.delete(id); });
});
app.post('/api/notifications/read', guard(), run(async (rq, rs) => { await q('UPDATE notifications SET is_read=1 WHERE user_id=?', [rq.u!.id]); rs.json({ ok: true }); }));

// ---- Courses ----
app.get('/api/courses', guard(), run(async (_, rs) => rs.json(await q('SELECT * FROM courses ORDER BY name'))));
// ---- Student ----
app.get('/api/me/grades', guard('student'), run(async (rq, rs) => rs.json(await q(
  `SELECT g.*, (SELECT COUNT(*) FROM completions c WHERE c.grade_id=g.id AND c.status='open') AS requested FROM grades g WHERE student_id=? ORDER BY id`, [rq.u!.id]))));
app.get('/api/me/completions', guard('student'), run(async (rq, rs) => rs.json(await q(
  `SELECT c.id,c.note,c.status,c.decision,c.teacher_note,c.created_at,g.subject,g.status AS grade_status,g.score FROM completions c JOIN grades g ON g.id=c.grade_id WHERE c.student_id=? ORDER BY c.id DESC`, [rq.u!.id]))));
app.put('/api/me/name', guard('student'), run(async (rq, rs) => {
  const n = String(rq.body.fullName || '').trim().replace(/\s+/g, ' ');
  if (n.length < 5 || n.length > 100) return rs.status(400).json({ error: 'Please enter your full name.' });
  const [before] = await q('SELECT full_name FROM users WHERE id=?', [rq.u!.id]);
  await q('UPDATE users SET full_name=? WHERE id=?', [n, rq.u!.id]);
  if (!before?.full_name) await notify(rq.u!.id, `Nice to meet you, ${firstName(n)}! Your profile is saved. Next, choose whether you are a new or an old student.`, 'welcome');
  rs.json({ ok: true });
}));
// The term the student may enroll in (new: 1st Year 1st sem; old: the term after the last one in the records).
app.get('/api/me/term', guard('student'), run(async (rq, rs) => rs.json(await nextTerms(rq.u!.id, (await q('SELECT student_type FROM users WHERE id=?', [rq.u!.id]))[0]?.student_type))));
app.get('/api/me/profile', guard('student'), run(async (rq, rs) => rs.json({ ...(await q('SELECT login_id, full_name, student_type, student_no, process_open FROM users WHERE id=?', [rq.u!.id]))[0], locked: await isLocked(rq.u!.id) })));
app.get('/api/me/enrollments', guard('student'), run(async (rq, rs) => {
  // Only the COR and receipt of the current enrollment are shown. Older ones stay in the database for the Registrar.
  const cur = await currentEnrollment(rq.u!.id);
  const rows = cur && cur.status === 'enrolled' && Number(cur.round_no) >= Number(await round()) ? [cur] : [];
  for (const e of rows) { e.subjects = await q('SELECT s.code,s.name,s.units,s.counted,s.lab FROM enrollment_subjects es JOIN subjects s ON s.id=es.subject_id WHERE es.enrollment_id=?', [e.id]); await attachPay(e); }
  rs.json(rows);
}));
app.get('/api/me/enrollment', guard('student'), run(async (rq, rs) => {
  const e = await currentEnrollment(rq.u!.id);
  if (!e) return rs.json(null);
  e.subjects = await q('SELECT s.code,s.name,s.units,s.counted,s.lab FROM enrollment_subjects es JOIN subjects s ON s.id=es.subject_id WHERE es.enrollment_id=?', [e.id]);
  await attachPay(e);
  rs.json(e);
}));
app.put('/api/me/type', guard('student'), run(async (rq, rs) => {
  if (!['new', 'old'].includes(rq.body.type)) return rs.sendStatus(400);
  if (await isLocked(rq.u!.id)) return rs.status(403).json({ error: 'You are already enrolled for this enrollment period. You can enroll again when the Registrar opens enrollment again.' });
  const [u] = await q('SELECT process_open FROM users WHERE id=?', [rq.u!.id]);
  if (u?.process_open) return rs.status(409).json({ error: 'Your enrollment process is already in progress. You may choose again once you are enrolled.' });
  const [was] = await q("SELECT id FROM enrollments WHERE student_id=? AND status='enrolled' LIMIT 1", [rq.u!.id]);
  if (was && rq.body.type === 'new') return rs.status(403).json({ error: 'You are already enrolled, so you are an old student.' });
  await q('UPDATE users SET student_type=?, process_open=1, process_started=NOW() WHERE id=?', [rq.body.type, rq.u!.id]); rs.json({ ok: true });
}));
app.get('/api/subjects', guard(), run(async (_, rs) => rs.json(await q('SELECT * FROM subjects ORDER BY year_level, semester, code'))));
app.post('/api/subjects', guard('admin'), run(async (rq, rs) => { const b = rq.body; b.course = COURSE; if ((await q('SELECT id FROM subjects WHERE LOWER(TRIM(name))=LOWER(?)', [String(b.name || '').trim()])).length) return rs.status(409).json({ error: 'This subject name already exists. The same subject name cannot be added twice.' }); const u = parseUnits(b.units ?? 3); if (!u) return rs.status(400).json({ error: 'Units must be a number like 3, or (3) if it should not be added to the total.' }); const lab = (b.yearLevel === '4th Year' && b.semester === '2nd') ? parseLab(b.lab) : 0; if (lab === null) return rs.status(400).json({ error: 'Laboratory must be a whole number from 0 to 20.' }); await q('INSERT INTO subjects(code,name,course,year_level,semester,units,counted,lab) VALUES(?,?,?,?,?,?,?,?)', [String(b.code || '').trim(), String(b.name || '').trim(), b.course || '', b.yearLevel, b.semester, u.units, u.counted, lab]); rs.json({ ok: true }); }));
app.put('/api/subjects/:id', guard('admin'), run(async (rq, rs) => {
  const b = rq.body, u = parseUnits(b.units), code = String(b.code || '').trim(), name = String(b.name || '').trim();
  if (!code || !name) return rs.status(400).json({ error: 'Please enter the subject code and name.' });
  if (!u) return rs.status(400).json({ error: 'Units must be a number like 3, or (3) if it should not be added to the total.' });
  if (!['1st Year', '2nd Year', '3rd Year', '4th Year'].includes(b.yearLevel) || !['1st', '2nd', 'Summer'].includes(b.semester)) return rs.status(400).json({ error: 'Please choose a valid year level and semester.' });
  if ((await q('SELECT id FROM subjects WHERE LOWER(TRIM(name))=LOWER(?) AND id<>?', [name, rq.params.id])).length) return rs.status(409).json({ error: 'This subject name already exists. The same subject name cannot be used twice.' });
  const lab = (b.yearLevel === '4th Year' && b.semester === '2nd') ? parseLab(b.lab) : 0; if (lab === null) return rs.status(400).json({ error: 'Laboratory must be a whole number from 0 to 20.' });
  await q('UPDATE subjects SET code=?, name=?, course=?, year_level=?, semester=?, units=?, counted=?, lab=? WHERE id=?', [code, name, COURSE, b.yearLevel, b.semester, u.units, u.counted, lab, rq.params.id]);
  await q('UPDATE grades SET subject=? WHERE subject_id=?', [`${code} — ${name}`.slice(0, 80), rq.params.id]); // keep COG labels in sync
  rs.json({ ok: true });
}));
app.put('/api/subjects/:id/units', guard('admin'), run(async (rq, rs) => { const u = parseUnits(rq.body.units); if (!u) return rs.status(400).json({ error: 'Units must be a number like 3, or (3) if it should not be added to the total.' }); await q('UPDATE subjects SET units=?, counted=? WHERE id=?', [u.units, u.counted, rq.params.id]); rs.json({ ok: true }); }));
app.delete('/api/subjects/:id', guard('admin'), run(async (rq, rs) => { if ((await q('SELECT subject_id FROM enrollment_subjects WHERE subject_id=? LIMIT 1', [rq.params.id])).length || (await q('SELECT id FROM grades WHERE subject_id=? LIMIT 1', [rq.params.id])).length) return rs.status(409).json({ error: 'This subject is already used in enrollments or grades, so it cannot be deleted. Edit it instead.' }); await q('DELETE FROM subjects WHERE id=?', [rq.params.id]); rs.json({ ok: true }); }));
app.post('/api/enroll', guard('student'), run(async (rq, rs) => {
  const b = rq.body, id = rq.u!.id;
  if ((await setting('enrollment_open')) !== '1') return rs.status(403).json({ error: 'Enrollment is currently closed. Please wait for the Registrar’s announcement.' });
  const year = (await setting('school_year')) || '2026-2027', info = b.info || {};
  const [me] = await q('SELECT student_type, process_open FROM users WHERE id=?', [id]);
  if (!me?.student_type || !me.process_open) return rs.status(400).json({ error: 'Please choose whether you are a new or an old student first.' });
  if ((await q(`SELECT id FROM enrollments WHERE student_id=? AND (status='pending' OR (status='enrolled' AND semester=? AND school_year=?))`, [id, b.semester, year])).length) return rs.status(409).json({ error: 'You already have an enrollment on file for this semester.' });
  if (me.student_type === 'old') {
    const gr = await latestGrades(id);
    if (!gr.length) return rs.status(403).json({ error: 'Your COG has no posted grades yet. You cannot proceed to enrollment.' });
    const bad = gr.filter(x => x.status !== 'passed');
    if (bad.length) return rs.status(403).json({ error: 'Your COG is not cleared. Complete these subjects first: ' + bad.map(x => x.subject).join(', ') });
    if (!await termDone(id)) return rs.status(403).json({ error: 'Your COG is incomplete. Every subject of your last semester needs a grade.' });
  } else {
    if ((await q("SELECT id FROM enrollments WHERE student_id=? AND status='enrolled' LIMIT 1", [id])).length) return rs.status(403).json({ error: 'You are already enrolled, so you must enroll as an old student.' });
    const ds = await docStatus(id);
    const missing = REQUIRED_DOCS.filter(k => !ds[k] || ds[k] === 'rejected');
    if (missing.length) return rs.status(403).json({ error: 'Please submit your required documents first: ' + missing.join(', ') });
  }
  b.course = COURSE;
  const term = await nextTerms(id, me.student_type);
  if (term.graduated) return rs.status(403).json({ error: 'Our records show that you already finished every year level of the program. Please contact the Registrar.' });
  if (!YL.includes(b.yearLevel) || !['1st', '2nd', 'Summer'].includes(b.semester)) return rs.status(400).json({ error: 'Please choose a valid year level and semester.' });
  if (term.allowed.length && !term.allowed.some(t => t.yearLevel === b.yearLevel && t.semester === b.semester))
    return rs.status(400).json({ error: `Based on your records you can only enroll in ${term.allowed.map(t => `${t.yearLevel}, ${semT(t.semester)}`).join(' or ')}.` });
  if (me.student_type === 'new') {
    const need = ['birthDate', 'sex', 'address', 'guardian', 'guardianContact', 'prevSchool', 'strand', 'yearGraduated', 'lrn'];
    if (need.some(k => !String(info[k] || '').trim())) return rs.status(400).json({ error: 'Please complete all personal and school information.' });
  }
  const ids: number[] = Array.from(new Set((Array.isArray(b.subjectIds) ? b.subjectIds : []).map(Number).filter(Boolean)));
  if (!ids.length) return rs.status(400).json({ error: 'Please select at least one subject.' });
  if ((await q("SELECT id FROM subjects WHERE id IN (?) AND semester=? AND year_level=? AND (course='' OR course=?)", [ids, b.semester, b.yearLevel, b.course])).length !== ids.length) return rs.status(400).json({ error: 'One or more selected subjects are not offered for your course, year level and semester.' });
  const r: any = (await db.query('INSERT INTO enrollments(student_id,type,semester,school_year,full_name,course,year_level,contact,info) VALUES(?,?,?,?,?,?,?,?,?)', [id, me.student_type, b.semester, year, b.fullName, b.course, b.yearLevel, b.contact, JSON.stringify(info)]))[0];
  for (const sid of ids) await q('INSERT INTO enrollment_subjects(enrollment_id,subject_id) VALUES(?,?)', [r.insertId, sid]);
  const reg = await regFee();
  await q('UPDATE enrollments SET fee=? WHERE id=?', [reg.toFixed(2), r.insertId]); // registration fee is assessed automatically
  await notify(id, `Your enrollment form for ${b.yearLevel}, ${semT(b.semester)} was submitted.`, 'success');
  await notify(id, `Your registration fee is ${peso(reg)}. Pay through ES-PAY or D-WALLET, in the Enrollment tab.`, 'pay');
  await q('UPDATE users SET full_name=? WHERE id=?', [b.fullName, id]);
  await notifyRole('admin', `${b.fullName} (${me.student_type} student) submitted an enrollment form for ${b.yearLevel}, ${semT(b.semester)}.`);
  rs.json({ ok: true });
}));
app.post('/api/completions', guard('student'), run(async (rq, rs) => {
  const [g] = await q("SELECT g.status, g.teacher_id, g.subject, g.subject_id, COALESCE(NULLIF(u.full_name,''),u.login_id) AS name FROM grades g JOIN users u ON u.id=g.student_id WHERE g.id=? AND g.student_id=?", [rq.body.gradeId, rq.u!.id]);
  if (!g || g.status === 'passed') return rs.status(400).json({ error: 'This subject does not need completion.' });
  if ((await q(`SELECT id FROM completions WHERE grade_id=? AND status='open'`, [rq.body.gradeId])).length) return rs.status(409).json({ error: 'You already requested this subject.' });
  await q('INSERT INTO completions(grade_id,student_id,note) VALUES(?,?,?)', [rq.body.gradeId, rq.u!.id, rq.body.note || '']);
  const msg = `${g.name} submitted a completion form for ${g.subject}.`;
  const tl = await teachersOf(Number(g.subject_id)); // only the teachers assigned to this subject are told
  if (tl.length) for (const t of tl) await notify(t, msg, 'info'); else await notifyRole('admin', `${msg} No teacher is assigned to this subject yet.`, 'warn');
  await notify(rq.u!.id, `Your completion form for ${g.subject} was sent to your teacher.`, 'success');
  rs.json({ ok: true });
}));

// ---- Teacher ----
app.get('/api/students', guard('teacher', 'admin'), run(async (_, rs) => rs.json(await q(
  `SELECT u.id, u.login_id, u.email, u.student_type, u.student_no, u.process_open, COALESCE(NULLIF(u.full_name,''),u.login_id) AS name,
   (SELECT COUNT(*) FROM grades g WHERE g.student_id=u.id AND ${LATEST}) AS total,
   (SELECT COUNT(*) FROM grades g WHERE g.student_id=u.id AND g.status<>'passed' AND ${LATEST}) AS issues,
   (SELECT COUNT(*) FROM documents d WHERE d.student_id=u.id AND d.status='approved' AND d.id=(SELECT MAX(d2.id) FROM documents d2 WHERE d2.student_id=d.student_id AND d2.kind=d.kind)) AS docs_ok,
   (SELECT status FROM enrollments e WHERE e.student_id=u.id ORDER BY e.id DESC LIMIT 1) AS enroll_status,
   (SELECT course FROM enrollments e2 WHERE e2.student_id=u.id ORDER BY e2.id DESC LIMIT 1) AS course
   FROM users u WHERE u.role='student' ORDER BY name`))));
app.put('/api/grades/:id', guard('teacher'), run(async (rq, rs) => {
  const b = rq.body, sj = await pickSubject(b.subjectId ?? b.subject_id);
  if (!sj) return rs.status(400).json({ error: 'Please select a subject from the list.' });
  if (badScore(b.score)) return rs.status(400).json({ error: 'The grade must be a number from 0 to 100.' });
  const [old] = await q('SELECT student_id, subject_id FROM grades WHERE id=?', [rq.params.id]); if (!old) return rs.sendStatus(404);
  if (!(await canTeach(rq.u!.id, old.subject_id)) || !(await canTeach(rq.u!.id, sj.id))) return rs.status(403).json({ error: 'You can only edit grades of the subjects assigned to you by the Registrar.' });
  const was = await isCleared(old.student_id);
  await q('UPDATE grades SET subject_id=?, subject=?, semester=?, score=?, status=?, teacher_id=? WHERE id=?', [sj.id, sj.label, b.semester, b.score || '', outcome(b.status, b.score), rq.u!.id, rq.params.id]);
  await notify(old.student_id, `Your grade for ${sj.label} was updated in your COG.`, 'grade');
  if (!was && await isCleared(old.student_id)) await notify(old.student_id, 'Your COG is now cleared. You may proceed to enrollment.', 'success');
  rs.json({ ok: true });
}));
app.post('/api/students/:id/reset', guard('admin'), run(async (rq, rs) => {
  const [e] = await q('SELECT status FROM enrollments WHERE student_id=? ORDER BY id DESC LIMIT 1', [rq.params.id]);
  if (e?.status === 'pending') return rs.status(409).json({ error: 'This student has a pending enrollment. Enroll or reject it first.' });
  await q("UPDATE users SET process_open=0 WHERE id=? AND role='student'", [rq.params.id]); rs.json({ ok: true });
}));
app.get('/api/grades', guard('teacher', 'admin'), run(async (rq, rs) => {
  const mine = rq.u!.role === 'teacher' ? new Set(await q('SELECT subject_id FROM teacher_subjects WHERE teacher_id=?', [rq.u!.id]).then(r => r.map(x => Number(x.subject_id)))) : null;
  const rows = await q(`SELECT g.*, u.login_id, COALESCE(NULLIF(u.full_name,''),u.login_id) AS name FROM grades g JOIN users u ON u.id=g.student_id ORDER BY g.id DESC`);
  rs.json(rows.map(g => ({ ...g, can_edit: mine ? mine.has(Number(g.subject_id)) : false }))); // can_edit: the grade belongs to one of the teacher's subjects
}));
app.post('/api/grades', guard('teacher'), run(async (rq, rs) => {
  const b = rq.body, sj = await pickSubject(b.subjectId);
  if (!sj) return rs.status(400).json({ error: 'Please select a subject from the list.' });
  if (badScore(b.score)) return rs.status(400).json({ error: 'The grade must be a number from 0 to 100.' });
  if (!(await canTeach(rq.u!.id, sj.id))) return rs.status(403).json({ error: 'You can only post grades for the subjects assigned to you by the Registrar.' });
  const was = await isCleared(Number(b.studentId));
  await q('INSERT INTO grades(student_id,subject_id,subject,semester,score,status,teacher_id) VALUES(?,?,?,?,?,?,?)', [b.studentId, sj.id, sj.label, b.semester, b.score || '', outcome(b.status, b.score), rq.u!.id]);
  await notify(Number(b.studentId), `A grade for ${sj.label} was posted to your COG.`, 'grade');
  if (!was && await isCleared(Number(b.studentId))) await notify(Number(b.studentId), 'Your COG is now cleared. You may proceed to enrollment.', 'success');
  rs.json({ ok: true });
}));
app.get('/api/completions', guard('teacher', 'admin'), run(async (rq, rs) => {
  const t = rq.u!.role === 'teacher';
  rs.json(await q(`SELECT c.*, g.subject, g.semester, g.score AS grade_score, g.status AS grade_status, COALESCE(NULLIF(u.full_name,''),u.login_id) AS name FROM completions c JOIN grades g ON g.id=c.grade_id JOIN users u ON u.id=c.student_id ${t ? `WHERE g.subject_id IN ${MINE(rq.u!.id)}` : ''} ORDER BY c.status, c.id DESC`));
}));
app.put('/api/completions/:id', guard('teacher'), run(async (rq, rs) => {
  const [c] = await q(`SELECT c.grade_id, c.student_id, g.subject_id FROM completions c JOIN grades g ON g.id=c.grade_id WHERE c.id=? AND c.status='open'`, [rq.params.id]);
  if (!c) return rs.status(404).json({ error: 'This request was already handled.' });
  if (!(await canTeach(rq.u!.id, c.subject_id))) return rs.status(403).json({ error: 'This completion form is for a subject that is not assigned to you.' });
  const remark = String(rq.body.remark || '').slice(0, 250);
  let decision = 'declined', result = 'unchanged', wasCleared = false;
  if (rq.body.decision === 'approve') {
    if (!String(rq.body.score ?? '').trim()) return rs.status(400).json({ error: 'Please enter the completed grade.' });
    result = outcome('passed', rq.body.score);
    wasCleared = await isCleared(c.student_id);
    await q('UPDATE grades SET status=?, score=?, teacher_id=? WHERE id=?', [result, String(rq.body.score), rq.u!.id, c.grade_id]);
    if (result === 'passed') decision = 'approved';
  }
  await q(`UPDATE completions SET status='resolved', decision=?, teacher_note=? WHERE id=?`, [decision, remark, rq.params.id]);
  await notify(c.student_id, `Your completion form was ${decision}.${remark ? ' Remarks: ' + remark : ''}`, decision === 'approved' ? 'success' : 'warn');
  if (decision === 'approved' && !wasCleared && await isCleared(c.student_id)) await notify(c.student_id, 'Your COG is now cleared. You may proceed to enrollment.', 'success');
  rs.json({ ok: true, result });
}));

// ---- Teacher profile (works even before the admin approves the teacher) ----
app.get('/api/teacher/me', authed('teacher'), run(async (rq, rs) => {
  const [u] = await q("SELECT login_id, email, IF(name_ok, full_name, '') AS full_name, approved FROM users WHERE id=?", [rq.u!.id]);
  rs.json({ ...u, approved: !!u.approved, subjects: await teacherSubjects(rq.u!.id) });
}));
app.put('/api/teacher/name', authed('teacher'), run(async (rq, rs) => {
  const n = String(rq.body.fullName || '').trim().replace(/\s+/g, ' ');
  if (n.length < 5 || n.length > 100) return rs.status(400).json({ error: 'Please enter your full name.' });
  const [before] = await q('SELECT full_name, approved, login_id, name_ok FROM users WHERE id=?', [rq.u!.id]);
  if (before && !before.name_ok) {
    if (!sameName(before.full_name, n)) return rs.status(400).json({ error: 'This name does not match the Registrar’s list for your Teacher ID. Check the spelling or ask the Registrar.' });
    await q('UPDATE users SET name_ok=1 WHERE id=?', [rq.u!.id]); // keep the name as the admin typed it
    return rs.json({ ok: true });
  }
  await q('UPDATE users SET full_name=? WHERE id=?', [n, rq.u!.id]);
  if (!before?.full_name) {
    await notify(rq.u!.id, before?.approved ? `Nice to meet you, ${firstName(n)}! Your profile is saved.` : `Nice to meet you, ${firstName(n)}! Your profile is saved. Please wait for the Registrar to approve your account and assign your subjects.`, 'welcome');
    if (!before?.approved) await notifyRole('admin', `Teacher ${n} (${before?.login_id}) is waiting for approval. Open Teachers to approve and assign subjects.`, 'warn');
  }
  rs.json({ ok: true });
}));

// ---- Admin: teachers and their subjects ----
app.get('/api/teachers', guard('admin'), run(async (_, rs) => {
  const rows = await q(`SELECT id, login_id, IF(password_hash='', '', email) AS email, password_hash<>'' AS registered, full_name, approved FROM users WHERE role='teacher' ORDER BY approved, id DESC`);
  const ts = await q(`SELECT ts.teacher_id, s.id, s.code, s.name FROM teacher_subjects ts JOIN subjects s ON s.id=ts.subject_id ORDER BY s.code`);
  rs.json(rows.map(r => ({ ...r, approved: !!r.approved, registered: !!r.registered, subjects: ts.filter(t => t.teacher_id === r.id).map(t => ({ id: t.id, code: t.code, name: t.name })) })));
}));
app.post('/api/teachers', guard('admin'), run(async (rq, rs) => {
  const b = rq.body, loginId = String(b.loginId || '').trim(), name = String(b.fullName || '').trim().replace(/\s+/g, ' ');
  if (!/^[\w-]{4,30}$/.test(loginId)) return rs.status(400).json({ error: 'Check the teacher ID (4–30 letters, numbers or dashes).' });
  if (name.length < 5 || name.length > 100) return rs.status(400).json({ error: 'Please enter the teacher’s full name.' });
  const all = await q("SELECT full_name FROM users WHERE role='teacher'");
  if (all.some(t => nameKey(t.full_name) === nameKey(name))) return rs.status(409).json({ error: 'This teacher is already in the list.' });
  // No email or password yet: the teacher sets them when creating the account (email is a unique placeholder until then).
  const ins: any = (await db.query("INSERT INTO users(role,login_id,email,password_hash,full_name,email_verified,approved,name_ok) VALUES('teacher',?,?,'',?,1,1,0)", [loginId, 'pending:' + loginId, name]))[0];
  rs.json({ ok: true, id: ins.insertId });
}));
app.put('/api/teachers/:id/subjects', guard('admin'), run(async (rq, rs) => {
  const tid = Number(rq.params.id), [t] = await q("SELECT id FROM users WHERE id=? AND role='teacher'", [tid]);
  if (!t) return rs.sendStatus(404);
  const ids: number[] = Array.from(new Set((Array.isArray(rq.body.subjectIds) ? rq.body.subjectIds : []).map(Number).filter(Boolean)));
  if (ids.length && (await q('SELECT id FROM subjects WHERE id IN (?)', [ids])).length !== ids.length) return rs.status(400).json({ error: 'One or more selected subjects no longer exist.' });
  const before = (await q('SELECT subject_id FROM teacher_subjects WHERE teacher_id=?', [tid])).map(r => Number(r.subject_id));
  const con = await db.getConnection();
  try { await con.beginTransaction(); await con.query('DELETE FROM teacher_subjects WHERE teacher_id=?', [tid]); for (const sid of ids) await con.query('INSERT INTO teacher_subjects(teacher_id,subject_id) VALUES(?,?)', [tid, sid]); await con.commit(); }
  catch (e) { await con.rollback(); throw e; } finally { con.release(); }
  if (before.slice().sort().join() !== ids.slice().sort().join()) await notify(tid, ids.length ? `The Registrar updated your assigned subjects. You now handle ${ids.length} subject(s). See My Subjects.` : 'The Registrar removed all your assigned subjects.', 'info');
  rs.json({ ok: true });
}));
app.put('/api/teachers/:id/approval', guard('admin'), run(async (rq, rs) => {
  const ok = rq.body.approved ? 1 : 0, [t] = await q("SELECT id FROM users WHERE id=? AND role='teacher'", [rq.params.id]);
  if (!t) return rs.sendStatus(404);
  await q('UPDATE users SET approved=? WHERE id=?', [ok, rq.params.id]);
  await notify(Number(rq.params.id), ok ? 'The Registrar approved your teacher account. Check My Subjects for the subjects assigned to you.' : 'Your teacher account was deactivated by the Registrar.', ok ? 'success' : 'warn');
  rs.json({ ok: true });
}));

// ---- COG requests: the student asks the subject teacher to post a grade ----
app.get('/api/me/requestable-subjects', guard('student'), run(async (rq, rs) => rs.json((await cogTerm(rq.u!.id)).subjects.filter(x => !x.graded && !x.requested && x.taught))));
// Send the COG requests of the previous semester automatically. A declined subject is not sent again by itself.
const sending = new Set<number>(); // prevents double requests when two loads arrive together
async function autoRequest(id: number) {
  if (sending.has(id)) return;
  sending.add(id);
  try {
    const [me] = await q("SELECT COALESCE(NULLIF(full_name,''),login_id) AS n, student_type FROM users WHERE id=?", [id]);
    if (me?.student_type !== 'old' || await isLocked(id)) return; // enrolled this round: that semester is not finished yet
    for (const x of (await cogTerm(id)).subjects) {
      if (x.graded || !x.taught || (await q('SELECT id FROM cog_requests WHERE student_id=? AND subject_id=?', [id, x.id])).length) continue;
      await q("INSERT INTO cog_requests(student_id,subject_id,semester,note) VALUES(?,?,?,'')", [id, x.id, x.semester]);
      for (const t of await teachersOf(Number(x.id))) await notify(t, `${me.n} needs a COG grade for ${x.code} ${x.name}.`, 'info');
    }
  } finally { sending.delete(id); }
}
app.get('/api/me/cog-term', guard('student'), run(async (rq, rs) => { await autoRequest(rq.u!.id); rs.json(await cogTerm(rq.u!.id)); }));
app.put('/api/me/cog-term', guard('student'), run(async (rq, rs) => {
  const { year, sem } = rq.body, id = rq.u!.id;
  if (!['1st Year', '2nd Year', '3rd Year', '4th Year'].includes(year) || !['1st', '2nd', 'Summer'].includes(sem)) return rs.status(400).json({ error: 'Please choose the year level and semester.' });
  if ((await q('SELECT id FROM cog_requests WHERE student_id=? UNION SELECT id FROM grades WHERE student_id=?', [id, id])).length) return rs.status(409).json({ error: 'You can no longer change this. Please ask the Registrar.' });
  await q('UPDATE users SET last_year=?, last_sem=? WHERE id=?', [year, sem, id]); rs.json({ ok: true });
}));
app.get('/api/me/cog-requests', guard('student'), run(async (rq, rs) => rs.json(await q(
  `SELECT r.id, r.semester, r.note, r.status, r.decision, r.teacher_note, r.created_at, s.code, s.name FROM cog_requests r JOIN subjects s ON s.id=r.subject_id WHERE r.student_id=? ORDER BY r.id DESC`, [rq.u!.id]))));
app.post('/api/cog-requests', guard('student'), run(async (rq, rs) => {
  const b = rq.body, sj = await pickSubject(b.subjectId), id = rq.u!.id;
  if (!sj || !(await cogTerm(id)).subjects.some(x => Number(x.id) === Number(sj.id))) return rs.status(400).json({ error: 'Please select one of the subjects of your last semester.' });
  if (!['1st', '2nd', 'Summer'].includes(b.semester)) return rs.status(400).json({ error: 'Please choose a semester.' });
  if ((await q('SELECT id FROM grades WHERE student_id=? AND subject_id=? LIMIT 1', [id, sj.id])).length) return rs.status(409).json({ error: 'This subject already has a grade in your COG. If it is not passed, send a Completion Form instead.' });
  if ((await q("SELECT id FROM cog_requests WHERE student_id=? AND subject_id=? AND status='open'", [id, sj.id])).length) return rs.status(409).json({ error: 'You already sent a COG request for this subject.' });
  const tl = await teachersOf(sj.id);
  if (!tl.length) return rs.status(409).json({ error: 'No teacher is assigned to this subject yet. Please contact the Registrar.' });
  await q('INSERT INTO cog_requests(student_id,subject_id,semester,note) VALUES(?,?,?,?)', [id, sj.id, b.semester, String(b.note || '').slice(0, 250)]);
  const [me] = await q("SELECT COALESCE(NULLIF(full_name,''),login_id) AS n FROM users WHERE id=?", [id]);
  for (const t of tl) await notify(t, `${me.n} sent a COG request for ${sj.label}.`, 'info');
  await notify(id, `Your COG request for ${sj.label} was sent to your subject teacher.`, 'success');
  rs.json({ ok: true });
}));
app.get('/api/cog-requests', guard('teacher', 'admin'), run(async (rq, rs) => {
  const t = rq.u!.role === 'teacher';
  rs.json(await q(`SELECT r.*, (SELECT g.id FROM grades g WHERE g.student_id=r.student_id AND g.subject_id=r.subject_id ORDER BY g.id DESC LIMIT 1) AS grade_id, (SELECT g.score FROM grades g WHERE g.student_id=r.student_id AND g.subject_id=r.subject_id ORDER BY g.id DESC LIMIT 1) AS grade_score, (SELECT g.status FROM grades g WHERE g.student_id=r.student_id AND g.subject_id=r.subject_id ORDER BY g.id DESC LIMIT 1) AS grade_status, s.code, s.name AS subject_name, COALESCE(NULLIF(u.full_name,''),u.login_id) AS name, u.login_id FROM cog_requests r JOIN subjects s ON s.id=r.subject_id JOIN users u ON u.id=r.student_id ${t ? `WHERE r.subject_id IN ${MINE(rq.u!.id)}` : ''} ORDER BY r.status, r.id DESC`));
}));
app.put('/api/cog-requests/:id', guard('teacher'), run(async (rq, rs) => {
  const [r] = await q("SELECT * FROM cog_requests WHERE id=? AND status='open'", [rq.params.id]);
  if (!r) return rs.status(404).json({ error: 'This request was already handled.' });
  if (!(await canTeach(rq.u!.id, r.subject_id))) return rs.status(403).json({ error: 'This COG request is for a subject that is not assigned to you.' });
  const b = rq.body, remark = String(b.remark || '').trim().slice(0, 250), sj = await pickSubject(r.subject_id);
  if (!sj) return rs.status(400).json({ error: 'The subject of this request no longer exists.' });
  if (b.decision === 'decline') {
    if (!remark) return rs.status(400).json({ error: 'Please write the reason for declining.' });
    await q("UPDATE cog_requests SET status='resolved', decision='declined', teacher_note=?, teacher_id=? WHERE id=?", [remark, rq.u!.id, r.id]);
    await notify(r.student_id, `Your COG request for ${sj.label} was declined. Remarks: ${remark}`, 'warn');
    return rs.json({ ok: true });
  }
  if (badScore(b.score)) return rs.status(400).json({ error: 'The grade must be a number from 0 to 100.' });
  if (!['passed', 'failed', 'incomplete', 'missing'].includes(b.status)) return rs.status(400).json({ error: 'Please choose the result.' });
  if ((b.status === 'passed' || b.status === 'failed') && !String(b.score ?? '').trim()) return rs.status(400).json({ error: 'Please enter the grade.' });
  const was = await isCleared(r.student_id);
  await q('INSERT INTO grades(student_id,subject_id,subject,semester,score,status,teacher_id) VALUES(?,?,?,?,?,?,?)', [r.student_id, sj.id, sj.label, r.semester, b.score || '', outcome(b.status, b.score), rq.u!.id]);
  await q("UPDATE cog_requests SET status='resolved', decision='posted', teacher_note=?, teacher_id=? WHERE id=?", [remark, rq.u!.id, r.id]);
  await notify(r.student_id, `Your grade for ${sj.label} was posted to your COG.${remark ? ' Remarks: ' + remark : ''}`, 'grade');
  if (!was && await isCleared(r.student_id)) await notify(r.student_id, 'Your COG is now cleared. You may proceed to enrollment.', 'success');
  rs.json({ ok: true });
}));

// ---- Admin ----
app.get('/api/enrollments', guard('admin'), run(async (_, rs) => rs.json(await q(
  `SELECT e.*, u.login_id, u.student_no, (SELECT COUNT(*) FROM grades g WHERE g.student_id=e.student_id AND g.status<>'passed' AND ${LATEST}) AS issues, (SELECT COUNT(*) FROM grades g WHERE g.student_id=e.student_id AND ${LATEST}) AS cog_total, (SELECT COUNT(*) FROM documents d WHERE d.student_id=e.student_id AND d.status='approved' AND d.id=(SELECT MAX(d2.id) FROM documents d2 WHERE d2.student_id=d.student_id AND d2.kind=d.kind)) AS docs_ok, (SELECT COALESCE(SUM(p.amount),0) FROM payments p WHERE p.enrollment_id=e.id AND p.voided=0) AS paid_total, (SELECT GROUP_CONCAT(s.code SEPARATOR ', ') FROM enrollment_subjects es JOIN subjects s ON s.id=es.subject_id WHERE es.enrollment_id=e.id) AS subjects FROM enrollments e JOIN users u ON u.id=e.student_id ORDER BY e.id DESC`))));
app.put('/api/enrollments/:id', guard('admin'), run(async (rq, rs) => {
  const status = rq.body.status, remark = String(rq.body.remark || '').trim().slice(0, 250);
  if (!['pending', 'enrolled', 'rejected'].includes(status)) return rs.sendStatus(400);
  if (status === 'rejected' && !remark) return rs.status(400).json({ error: 'Please write the reason for rejection.' });
  const [e] = await q('SELECT student_id,type,fee,paid,status FROM enrollments WHERE id=?', [rq.params.id]);
  if (!e) return rs.sendStatus(404);
  // An enrolled student is already saved in the records: it cannot be re-enrolled, rejected or changed.
  if (e.status === 'enrolled') return status === 'enrolled' ? rs.json({ ok: true, alreadyEnrolled: true }) : rs.status(409).json({ error: 'This student is already enrolled and saved in the records. It can no longer be changed.' });
  if (status === 'enrolled') {
    if (e.fee == null) return rs.status(409).json({ error: 'Assess the fee first. Enter 0 if no payment is required.' });
    if (!e.paid) return rs.status(409).json({ error: 'The payment of this student is not complete yet. Record the full payment first.' });
    if (e.type === 'new') {
      const ds = await docStatus(e.student_id);
      if (REQUIRED_DOCS.some(k => ds[k] !== 'approved')) return rs.status(409).json({ error: 'Approve all required documents of this new student first.' });
    } else {
      const gr = await latestGrades(e.student_id);
      if (!gr.length || gr.some(g => g.status !== 'passed') || !await termDone(e.student_id)) return rs.status(409).json({ error: 'The COG of this old student is not cleared. Every subject must be passed first.' });
    }
  }
  let assigned = '';
  if (status === 'enrolled') {
    const [u] = await q('SELECT student_no FROM users WHERE id=?', [e.student_id]);
    if (!u.student_no) {
      let no = String(rq.body.studentNo || '').trim();
      if (no) {
        if (!/^[\w-]{4,20}$/.test(no)) return rs.status(400).json({ error: 'The student number must be 4–20 letters, numbers or dashes.' });
        if ((await q('SELECT id FROM users WHERE student_no=?', [no])).length) return rs.status(409).json({ error: 'That student number is already assigned to another student.' });
      } else {
        const yr = ((await setting('school_year')) || '2026-2027').slice(0, 4);
        const [r] = await q("SELECT MAX(CAST(SUBSTRING_INDEX(student_no,'-',-1) AS UNSIGNED)) AS m FROM users WHERE student_no LIKE ?", [yr + '-%']);
        no = `${yr}-${String((r?.m || 0) + 1).padStart(5, '0')}`;
      }
      await q('UPDATE users SET student_no=? WHERE id=?', [no, e.student_id]); assigned = no;
    }
  }
  await q('UPDATE enrollments SET status=?, remark=? WHERE id=?', [status, status === 'rejected' ? remark : null, rq.params.id]);
  if (status === 'enrolled') await q('UPDATE enrollments SET enrolled_at=NOW(), round_no=? WHERE id=?', [await round(), rq.params.id]); // saved to the permanent record
  await notify(e.student_id, status === 'enrolled' ? `Congratulations! You are officially enrolled.${assigned ? ' Your student number is ' + assigned + '.' : ''}${mailOn ? ' Your COR, COG and payment receipt were also sent to your email.' : ''}` : status === 'rejected' ? 'Your enrollment was rejected. Reason: ' + remark : 'Your enrollment status was updated.', status === 'enrolled' ? 'success' : status === 'rejected' ? 'warn' : 'info');
  const [last] = await q('SELECT id FROM enrollments WHERE student_id=? ORDER BY id DESC LIMIT 1', [e.student_id]);
  // Enrolled = the student's process is finished (they may choose new/old again). Rejected = the process stays open.
  if (last?.id === Number(rq.params.id)) await q('UPDATE users SET process_open=? WHERE id=?', [status === 'enrolled' ? 0 : 1, e.student_id]);
  if (status === 'enrolled') await q("UPDATE users SET student_type='old' WHERE id=?", [e.student_id]); // after the first enrollment a student is always an old student
  if (status === 'enrolled') sendEnrollmentEmail(Number(rq.params.id)).catch(err => console.error('Confirmation email failed:', err.message)); // never blocks or fails the enrollment
  rs.json({ ok: true });
}));
app.put('/api/enrollments/:id/fee', guard('admin'), run(async (rq, rs) => {
  const raw = String(rq.body.fee ?? '').trim(), fee = Number(raw);
  if (raw === '' || isNaN(fee) || fee < 0) return rs.status(400).json({ error: 'Enter the assessed fee. Enter 0 if no payment is required.' });
  const id = Number(rq.params.id), reg = await regFee();
  if (money(fee) !== 0 && money(fee) !== money(reg)) return rs.status(400).json({ error: `The registration fee is fixed at ${peso(reg)}. Enter 0 only to waive it.` });
  const [e] = await q('SELECT student_id,status FROM enrollments WHERE id=?', [id]); if (!e) return rs.sendStatus(404);
  if (e.status === 'enrolled') return rs.status(409).json({ error: 'This student is already enrolled. The fee can no longer be changed.' });
  const [t] = await q('SELECT COALESCE(SUM(amount),0) AS s FROM payments WHERE enrollment_id=? AND voided=0', [id]);
  if (money(fee) < money(t.s)) return rs.status(409).json({ error: `The fee cannot be lower than the payments already received (₱${Number(t.s).toFixed(2)}). Void a payment first.` });
  await q('UPDATE enrollments SET fee=? WHERE id=?', [fee.toFixed(2), id]);
  await syncPaid(id);
  await notify(e.student_id, fee > 0 ? `Your registration fee is ₱${fee.toFixed(2)}. Pay through ES-PAY or D-WALLET, in the Enrollment tab. The Registrar will verify your payment.` : 'Your registration fee was waived. No payment is required.', 'pay');
  rs.json({ ok: true });
}));
// Record one payment against an enrollment. Used by the cashier form and when the admin verifies an e-payment.
async function recordPayment(id: number, method: string, ref: string, amount: number, by: number): Promise<{ err?: string; code?: number; receipt?: string }> {
  if (!PAY_METHODS.includes(method)) return { err: 'Please choose a payment method.', code: 400 };
  if (method !== 'Cash' && !ref) return { err: `Please enter the ${method} reference number.`, code: 400 };
  if (!(amount > 0)) return { err: 'Enter the amount received.', code: 400 };
  const [e] = await q('SELECT student_id,fee,status,school_year FROM enrollments WHERE id=?', [id]); if (!e) return { err: 'Enrollment not found.', code: 404 };
  if (e.status === 'rejected') return { err: 'This enrollment was rejected.', code: 409 };
  if (e.fee == null || money(e.fee) === 0) return { err: 'Assess a fee above ₱0 first.', code: 400 };
  if (method !== 'Cash' && (await q('SELECT id FROM payments WHERE method=? AND ref=? AND voided=0', [method, ref])).length) return { err: `This ${method} reference number was already recorded.`, code: 409 };
  const [t] = await q('SELECT COALESCE(SUM(amount),0) AS s FROM payments WHERE enrollment_id=? AND voided=0', [id]);
  const balance = money(e.fee) - money(t.s);
  if (balance <= 0) return { err: 'This enrollment is already fully paid.', code: 409 };
  if (money(amount) > balance) return { err: `The amount is more than the balance (₱${(balance / 100).toFixed(2)}).`, code: 400 };
  const r: any = (await db.query('INSERT INTO payments(enrollment_id,amount,method,ref,received_by) VALUES(?,?,?,?,?)', [id, amount.toFixed(2), method, ref, by]))[0];
  const receipt = `PR-${String(e.school_year).slice(0, 4)}-${String(r.insertId).padStart(6, '0')}`;
  await q('UPDATE payments SET receipt_no=? WHERE id=?', [receipt, r.insertId]);
  const s2 = await syncPaid(id), left = (money(e.fee) - money(s2.total)) / 100;
  await notify(e.student_id, s2.full ? `Your payment of ₱${amount.toFixed(2)} was verified (Receipt No. ${receipt}). Your registration fee is fully paid.` : `Your payment of ₱${amount.toFixed(2)} was received (Receipt No. ${receipt}). Remaining balance: ₱${left.toFixed(2)}.`, 'pay');
  return { receipt };
}
app.post('/api/enrollments/:id/payments', guard('admin'), run(async (rq, rs) => {
  const r = await recordPayment(Number(rq.params.id), String(rq.body.method || ''), String(rq.body.ref || '').trim().slice(0, 60), Number(rq.body.amount), rq.u!.id);
  if (r.err) return rs.status(r.code || 400).json({ error: r.err });
  rs.json({ ok: true, receipt: r.receipt });
}));
app.get('/api/enrollments/:id/payments', guard('admin'), run(async (rq, rs) => rs.json({
  payments: await q('SELECT id,amount,method,ref,receipt_no,paid_at,voided,void_reason FROM payments WHERE enrollment_id=? ORDER BY id', [rq.params.id]),
  proofs: await q('SELECT id,name,note,method,ref,status,remark,created_at,sender_name,sender_number,amount,CHAR_LENGTH(file)>0 AS has_file FROM payment_proofs WHERE enrollment_id=? ORDER BY id', [rq.params.id]) })));
app.put('/api/payments/:id/void', guard('admin'), run(async (rq, rs) => {
  const reason = String(rq.body.reason || '').trim().slice(0, 120);
  if (!reason) return rs.status(400).json({ error: 'Please write the reason for voiding this payment.' });
  const [p] = await q('SELECT p.id,p.enrollment_id,p.voided,e.status,e.student_id FROM payments p JOIN enrollments e ON e.id=p.enrollment_id WHERE p.id=?', [rq.params.id]);
  if (!p || p.voided) return rs.status(404).json({ error: 'Payment not found.' });
  if (p.status === 'enrolled') return rs.status(409).json({ error: 'This student is already enrolled. The payment can no longer be voided.' });
  await q('UPDATE payments SET voided=1, void_reason=? WHERE id=?', [reason, p.id]);
  await syncPaid(p.enrollment_id);
  await notify(p.student_id, 'A payment record on your enrollment was voided by the Registrar. Reason: ' + reason, 'warn');
  rs.json({ ok: true });
}));
// Student submits an e-payment (ES-PAY, D-WALLET) with the reference number and a screenshot. The admin verifies it against the school account.
// The student no longer types a reference number: the system issues one (ESP / DWL + 10 digits) and prints it on the official receipt.
async function newRef(method: string): Promise<string> {
  const prefix = method === 'ES-PAY' ? 'ESP' : 'DWL';
  for (let i = 0; i < 20; i++) {
    const r = prefix + String(randomInt(0, 1e10)).padStart(10, '0');
    if (!(await q('SELECT id FROM payment_proofs WHERE ref=?', [r])).length && !(await q('SELECT id FROM payments WHERE ref=?', [r])).length) return r;
  }
  throw new Error('Could not create a reference number. Please try again.');
}
app.post('/api/me/payment-proof', guard('student'), run(async (rq, rs) => {
  const method = String(rq.body.method || ''), name = String(rq.body.name || 'proof').slice(0, 120);
  let ref = '';
  if (method !== 'Cash' && !EPAY.includes(method)) return rs.status(400).json({ error: 'Please choose a payment method.' });
  const [e] = await q('SELECT id,fee,paid,status FROM enrollments WHERE id=? AND student_id=?', [Number(rq.body.enrollmentId) || 0, rq.u!.id]);
  if (!e || e.status !== 'pending') return rs.status(400).json({ error: 'You can only submit a payment for a pending enrollment.' });
  if (e.fee == null || money(e.fee) === 0 || e.paid) return rs.status(400).json({ error: 'No payment is due for this enrollment.' });
  if ((await q("SELECT id FROM payment_proofs WHERE enrollment_id=? AND status='pending'", [e.id])).length) return rs.status(409).json({ error: 'Your previous payment is still waiting for verification. Please wait for the Registrar.' });
  const cash = method === 'Cash', sNum = cash ? '' : String(rq.body.senderNumber || '').trim(), amt = Number(rq.body.amount);
  let sName = String(rq.body.senderName || '').trim().slice(0, 60);
  if (cash) { const [u] = await q("SELECT COALESCE(NULLIF(full_name,''),login_id) AS n FROM users WHERE id=?", [rq.u!.id]); sName = String(u?.n || '').slice(0, 60); }
  if (!sName || (!cash && !/^09\d{9}$/.test(sNum))) return rs.status(400).json({ error: 'Enter your account name and 11-digit account number.' });
  const [got] = await q('SELECT COALESCE(SUM(amount),0) AS s FROM payments WHERE enrollment_id=? AND voided=0', [e.id]);
  if (!(amt > 0) || money(amt) > money(e.fee) - money(got.s)) return rs.status(400).json({ error: 'Enter the amount you paid. It cannot be more than your balance.' });
  if (Number((await q('SELECT COUNT(*) n FROM payment_proofs WHERE enrollment_id=?', [e.id]))[0].n) >= 8) return rs.status(409).json({ error: 'You reached the maximum number of submissions. Please contact the Registrar.' });
  if (method !== 'Cash') ref = await newRef(method);
  // Cash needs a photo of the cashier's receipt. E-wallet payments are checked by the Registrar against the reference number, so no image is needed.
  let file = '';
  if (method === 'Cash') {
    const m = String(rq.body.data || '').match(/^data:(image\/(?:png|jpeg));base64,([\s\S]+)$/);
    if (!m) return rs.status(400).json({ error: 'Please upload a JPEG or PNG photo of your receipt.' });
    const buf = Buffer.from(m[2], 'base64');
    if (!buf.length || buf.length > 4e6) return rs.status(400).json({ error: 'The file must be under 4 MB.' });
    file = `${Date.now()}-proof-${e.id}${m[1] === 'image/png' ? '.png' : '.jpg'}`;
    fs.writeFileSync(path.join('uploads', file), buf);
  }
  const ins: any = await q('INSERT INTO payment_proofs(enrollment_id,student_id,name,file,note,method,ref,status,sender_name,sender_number,amount) VALUES(?,?,?,?,?,?,?,?,?,?,?)', [e.id, rq.u!.id, method === 'Cash' ? name : 'No receipt image', file, ref, method, ref, 'pending', sName, sNum, amt.toFixed(2)]);
  // E-wallet (ES-PAY, D-WALLET): confirmed automatically. A payment record and official receipt are created right away, no Registrar check.
  // Only Cash stays 'pending' until the Registrar verifies it.
  if (!cash) {
    const r = await recordPayment(e.id, method, ref, amt, 0);
    if (r.err) { await q('DELETE FROM payment_proofs WHERE id=?', [ins.insertId]); return rs.status(r.code || 400).json({ error: r.err }); }
    await q("UPDATE payment_proofs SET status='verified', remark=NULL WHERE id=?", [ins.insertId]);
    const [w] = await q("SELECT COALESCE(NULLIF(full_name,''),login_id) AS n FROM users WHERE id=?", [rq.u!.id]);
    await notifyRole('admin', `${w.n} paid ₱${amt.toFixed(2)} by ${method} (Ref. ${ref}). Confirmed automatically (Receipt No. ${r.receipt}).`);
    return rs.json({ ok: true, ref, receipt: r.receipt });
  }
  const [who] = await q("SELECT COALESCE(NULLIF(full_name,''),login_id) AS n FROM users WHERE id=?", [rq.u!.id]);
  await notifyRole('admin', `${who.n} submitted a ${method} payment${ref ? ` (Ref. ${ref})` : ''} for verification.`, 'pay');
  await notify(rq.u!.id, 'Your cash payment receipt was submitted. The Registrar will verify it soon.', 'pay');
  rs.json({ ok: true, ref });
}));
// Admin confirms the e-payment really arrived: a payment record and an official receipt number are created.
app.post('/api/payment-proofs/:id/verify', guard('admin'), run(async (rq, rs) => {
  const [p] = await q('SELECT * FROM payment_proofs WHERE id=?', [rq.params.id]);
  if (!p) return rs.sendStatus(404);
  if (p.status !== 'pending') return rs.status(409).json({ error: 'This submission was already handled.' });
  if (!p.method || (p.method !== 'Cash' && !p.ref)) return rs.status(400).json({ error: 'This is an older upload without a method or reference number. Use "Record payment" instead.' });
  const [e] = await q('SELECT fee FROM enrollments WHERE id=?', [p.enrollment_id]);
  const [t] = await q('SELECT COALESCE(SUM(amount),0) AS s FROM payments WHERE enrollment_id=? AND voided=0', [p.enrollment_id]);
  const amount = p.amount != null ? Number(p.amount) : (money(e.fee) - money(t.s)) / 100;
  const r = await recordPayment(p.enrollment_id, p.method, p.ref, amount, rq.u!.id);
  if (r.err) return rs.status(r.code || 400).json({ error: r.err });
  await q("UPDATE payment_proofs SET status='verified', remark=NULL WHERE id=?", [p.id]);
  rs.json({ ok: true, receipt: r.receipt });
}));
app.put('/api/payment-proofs/:id/reject', guard('admin'), run(async (rq, rs) => {
  const reason = String(rq.body.reason || '').trim().slice(0, 200);
  if (!reason) return rs.status(400).json({ error: 'Please write the reason (for example: reference number not found, wrong amount).' });
  const [p] = await q('SELECT id,student_id,method,ref,status FROM payment_proofs WHERE id=?', [rq.params.id]);
  if (!p) return rs.sendStatus(404);
  if (p.status !== 'pending') return rs.status(409).json({ error: 'This submission was already handled.' });
  await q("UPDATE payment_proofs SET status='rejected', remark=? WHERE id=?", [reason, p.id]);
  await notify(p.student_id, `Your ${p.method || ''} payment (Ref. ${p.ref || '—'}) could not be verified. Reason: ${reason}. Please submit it again.`, 'warn');
  rs.json({ ok: true });
}));
// School e-payment accounts shown to students, and the registration fee.
app.get('/api/payment-info', guard('student', 'admin'), run(async (_, rs) => {
  const accounts = [];
  for (const m of EPAY) { const [name = '', number = ''] = String((await setting('acct_' + m)) || '').split('|'); accounts.push({ method: m, name: name || 'ESTI Registrar (Demo)', number: number || (m === 'ES-PAY' ? '0900 000 0001' : '0900 000 0002') }); }
  rs.json({ fee: await regFee(), accounts });
}));
app.put('/api/payment-info', guard('admin'), run(async (rq, rs) => {
  const fee = Number(rq.body.fee);
  if (!(fee > 0) || fee > 100000) return rs.status(400).json({ error: 'Enter the registration fee, for example 500.' });
  const list: any[] = Array.isArray(rq.body.accounts) ? rq.body.accounts : [];
  for (const a of list) {
    if (!EPAY.includes(a.method)) continue;
    const name = String(a.name || '').trim().replace(/\|/g, ' ').slice(0, 60), number = String(a.number || '').trim().replace(/\|/g, ' ').slice(0, 30);
    await q('REPLACE INTO settings(k,v) VALUES(?,?)', ['acct_' + a.method, name || number ? `${name}|${number}` : '']);
  }
  await q('REPLACE INTO settings(k,v) VALUES(?,?)', ['registration_fee', String(fee)]);
  rs.json({ ok: true });
}));
app.get('/api/payment-proofs/:id/file', guard('student', 'admin'), run(async (rq, rs) => {
  const [d] = await q('SELECT * FROM payment_proofs WHERE id=?', [rq.params.id]);
  if (!d || !d.file || (rq.u!.role === 'student' && d.student_id !== rq.u!.id)) return rs.sendStatus(404);
  rs.sendFile(path.resolve('uploads', d.file));
}));
app.post('/api/announcements', guard('admin'), run(async (rq, rs) => { if (!String(rq.body.body || '').trim() || String(rq.body.body).length > 500) return rs.status(400).json({ error: 'Write an announcement of up to 500 characters.' }); await q('INSERT INTO announcements(body) VALUES(?)', [rq.body.body]); for (const r of ['student', 'teacher']) await notifyRole(r, 'Announcement: ' + String(rq.body.body).slice(0, 220), 'announce'); rs.json({ ok: true }); }));

// ---- Documents ----
app.get('/api/required-docs', guard(), run(async (_, rs) => rs.json(REQUIRED_DOCS)));
app.get('/api/me/documents', guard('student'), run(async (rq, rs) => rs.json(await q('SELECT id,kind,name,status,remark,reupload FROM documents WHERE student_id=? ORDER BY id DESC', [rq.u!.id]))));
app.post('/api/documents', guard('student'), run(async (rq, rs) => {
  const { kind, name, data } = rq.body;
  if (!REQUIRED_DOCS.includes(kind)) return rs.status(400).json({ error: 'Unknown document type.' });
  const [last] = await q('SELECT status, reupload FROM documents WHERE student_id=? AND kind=? ORDER BY id DESC LIMIT 1', [rq.u!.id, kind]);
  if (last && last.status === 'approved' && !last.reupload) return rs.status(409).json({ error: 'This document is already approved. Please contact the Registrar if you need to replace it.' });
  const dm = String(data || '').match(/^data:(image\/(?:png|jpeg|webp)|application\/pdf);base64,([\s\S]+)$/);
  if (!dm) return rs.status(400).json({ error: 'Please upload a JPG, PNG, WEBP or PDF file.' });
  const buf = Buffer.from(dm[2], 'base64');
  if (!buf.length || buf.length > 4e6) return rs.status(400).json({ error: 'The file must be under 4 MB.' });
  const dext = ({ 'image/png': '.png', 'image/jpeg': '.jpg', 'image/webp': '.webp', 'application/pdf': '.pdf' } as Record<string, string>)[dm[1]];
  const file = Date.now() + '-' + String(name).replace(/[^\w-]/g, '_').slice(0, 60) + dext;
  fs.writeFileSync(path.join('uploads', file), buf);
  await q('INSERT INTO documents(student_id,kind,name,file) VALUES(?,?,?,?)', [rq.u!.id, kind, name, file]);
  const [who] = await q("SELECT COALESCE(NULLIF(full_name,''),login_id) AS n FROM users WHERE id=?", [rq.u!.id]);
  await notifyRole('admin', `${who.n} uploaded: ${kind}.`);
  await notify(rq.u!.id, `Your ${kind} was uploaded. The Registrar will review it.`, 'success');
  rs.json({ ok: true });
}));
app.get('/api/documents', guard('admin'), run(async (_, rs) => rs.json(await q(
  `SELECT d.id,d.student_id,d.kind,d.name,d.status,d.remark,d.reupload,COALESCE(NULLIF(u.full_name,''),u.login_id) AS student FROM documents d JOIN users u ON u.id=d.student_id ORDER BY d.id DESC`))));
app.put('/api/documents/:id', guard('admin'), run(async (rq, rs) => {
  const status = rq.body.status, remark = String(rq.body.remark || '').trim().slice(0, 250);
  if (!['approved', 'rejected', 'pending'].includes(status)) return rs.sendStatus(400);
  if (status === 'rejected' && !remark) return rs.status(400).json({ error: 'Please write the reason for rejection.' });
  const [d] = await q('SELECT student_id,kind FROM documents WHERE id=?', [rq.params.id]);
  if (!d) return rs.sendStatus(404);
  await q('UPDATE documents SET status=?, remark=?, reupload=0 WHERE id=?', [status, status === 'rejected' ? remark : null, rq.params.id]); // a fresh decision closes any pending "new copy" request
  if (status !== 'pending') {
    await notify(d.student_id, status === 'approved' ? `Your ${d.kind} was approved.` : `Your ${d.kind} was rejected. Reason: ${remark}`, status === 'approved' ? 'success' : 'warn');
    if (status === 'approved') { const ds = await docStatus(d.student_id); if (REQUIRED_DOCS.every(k => ds[k] === 'approved')) await notify(d.student_id, 'All of your required documents are approved. The Registrar can enroll you once your enrollment form and payment are complete.', 'success'); }
  }
  rs.json({ ok: true });
}));
app.put('/api/documents/:id/reupload', guard('admin'), run(async (rq, rs) => {
  const remark = String(rq.body.remark || '').trim().slice(0, 250);
  if (!remark) return rs.status(400).json({ error: 'Please write the reason for requesting a new copy.' });
  const [d] = await q('SELECT student_id,kind,status FROM documents WHERE id=?', [rq.params.id]);
  if (!d || d.status !== 'approved') return rs.status(400).json({ error: 'A new copy can only be requested for an approved document.' });
  await q('UPDATE documents SET reupload=1, remark=? WHERE id=?', [remark, rq.params.id]);
  await notify(d.student_id, `The Registrar asked you to upload a new copy of your ${d.kind}. Reason: ${remark}`, 'warn');
  rs.json({ ok: true });
}));
app.get('/api/documents/:id/file', guard('student', 'admin'), run(async (rq, rs) => {
  const [d] = await q('SELECT * FROM documents WHERE id=?', [rq.params.id]);
  if (!d || !d.file || (rq.u!.role === 'student' && d.student_id !== rq.u!.id)) return rs.sendStatus(404);
  rs.sendFile(path.resolve('uploads', d.file));
}));

// ---- Dashboard (numbers come straight from MySQL) ----
app.get('/api/dashboard', guard(), run(async (rq, rs) => {
  const n = async (sql: string, p: any[] = []) => Number((await q(sql, p))[0].n);
  const id = rq.u!.id, role = rq.u!.role;
  if (role === 'student') return rs.json({
    type: (await q('SELECT IF(process_open, student_type, NULL) AS t FROM users WHERE id=?', [id]))[0]?.t || null,
    docsSubmitted: await n(`SELECT COUNT(DISTINCT kind) n FROM documents WHERE student_id=? AND status<>'rejected'`, [id]),
    total: await n(`SELECT COUNT(*) n FROM grades g WHERE g.student_id=? AND ${LATEST}`, [id]),
    passed: await n(`SELECT COUNT(*) n FROM grades g WHERE g.student_id=? AND g.status='passed' AND ${LATEST}`, [id]),
    issues: await n(`SELECT COUNT(*) n FROM grades g WHERE g.student_id=? AND g.status<>'passed' AND ${LATEST}`, [id]),
    docsApproved: await n(`SELECT COUNT(*) n FROM documents WHERE student_id=? AND status='approved'`, [id]),
    openRequests: await n(`SELECT COUNT(*) n FROM completions WHERE student_id=? AND status='open'`, [id]),
    enrollment: await currentEnrollment(id) });
  if (role === 'teacher') return rs.json({
    students: await n(`SELECT COUNT(*) n FROM users WHERE role='student'`),
    subjects: await n(`SELECT COUNT(*) n FROM teacher_subjects WHERE teacher_id=?`, [id]),
    grades: await n(`SELECT COUNT(*) n FROM grades WHERE subject_id IN ${MINE(id)}`),
    completions: await n(`SELECT COUNT(*) n FROM completions c JOIN grades g ON g.id=c.grade_id WHERE c.status='open' AND g.subject_id IN ${MINE(id)}`),
    cogRequests: await n(`SELECT COUNT(*) n FROM cog_requests WHERE status='open' AND subject_id IN ${MINE(id)}`),
    failed: await n(`SELECT COUNT(*) n FROM grades WHERE status='failed' AND subject_id IN ${MINE(id)}`) });
  rs.json({
    students: await n(`SELECT COUNT(*) n FROM users WHERE role='student'`),
    pending: await n(`SELECT COUNT(*) n FROM enrollments WHERE status='pending'`),
    enrolled: await n(`SELECT COUNT(*) n FROM enrollments WHERE status='enrolled'`),
    docsPending: await n(`SELECT COUNT(*) n FROM documents WHERE status='pending'`),
    teachersPending: await n(`SELECT COUNT(*) n FROM users WHERE role='teacher' AND approved=0`) });
}));

app.listen(4000, () => console.log('ESTI API on http://localhost:4000'));
