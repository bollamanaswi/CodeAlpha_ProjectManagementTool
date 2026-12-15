require('dotenv').config();
const fs = require('fs');
const path = require('path');
const http = require('http');
const express = require('express');
const session = require('express-session');
const SQLiteStore = require('connect-sqlite3')(session);
const Database = require('better-sqlite3');
const bcrypt = require('bcryptjs');
const crypto = require('crypto');
const nodemailer = require('nodemailer');
const rateLimit = require('express-rate-limit');
const helmet = require('helmet');
const { Server } = require('socket.io');

const app = express();
const server = http.createServer(app);
const io = new Server(server);
const PORT = process.env.PORT || 3000;
const dataDir = path.join(__dirname, 'data');
fs.mkdirSync(dataDir, { recursive: true });
const db = new Database(path.join(dataDir, 'projects.sqlite'));
db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');
db.exec(`
CREATE TABLE IF NOT EXISTS users (id INTEGER PRIMARY KEY, username TEXT UNIQUE NOT NULL, email TEXT UNIQUE NOT NULL, password_hash TEXT NOT NULL, created_at TEXT DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE IF NOT EXISTS projects (id INTEGER PRIMARY KEY, name TEXT NOT NULL, description TEXT DEFAULT '', owner_id INTEGER NOT NULL REFERENCES users(id), created_at TEXT DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE IF NOT EXISTS project_members (project_id INTEGER REFERENCES projects(id) ON DELETE CASCADE, user_id INTEGER REFERENCES users(id) ON DELETE CASCADE, role TEXT DEFAULT 'member', PRIMARY KEY(project_id,user_id));
CREATE TABLE IF NOT EXISTS tasks (id INTEGER PRIMARY KEY, project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE, title TEXT NOT NULL, description TEXT DEFAULT '', status TEXT NOT NULL DEFAULT 'todo', priority TEXT NOT NULL DEFAULT 'medium', assignee_id INTEGER REFERENCES users(id) ON DELETE SET NULL, due_date TEXT, creator_id INTEGER NOT NULL REFERENCES users(id), created_at TEXT DEFAULT CURRENT_TIMESTAMP, updated_at TEXT DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE IF NOT EXISTS comments (id INTEGER PRIMARY KEY, task_id INTEGER NOT NULL REFERENCES tasks(id) ON DELETE CASCADE, user_id INTEGER NOT NULL REFERENCES users(id), body TEXT NOT NULL, created_at TEXT DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE IF NOT EXISTS notifications (id INTEGER PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE, project_id INTEGER REFERENCES projects(id) ON DELETE CASCADE, task_id INTEGER REFERENCES tasks(id) ON DELETE CASCADE, message TEXT NOT NULL, is_read INTEGER DEFAULT 0, created_at TEXT DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE IF NOT EXISTS password_resets (
  id INTEGER PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash TEXT NOT NULL UNIQUE,
  expires_at INTEGER NOT NULL,
  created_at TEXT DEFAULT CURRENT_TIMESTAMP
);
`);
const sessionMiddleware = session({
  store: new SQLiteStore({ db: 'sessions.sqlite', dir: dataDir }),
  secret: process.env.SESSION_SECRET || 'local-development-secret-change-this-before-deploying',
  resave: false, saveUninitialized: false,
  cookie: { httpOnly: true, sameSite: 'lax', secure: process.env.NODE_ENV === 'production', maxAge: 7 * 86400000 }
});
app.use(helmet({ contentSecurityPolicy: false }));
app.use(express.json({ limit: '100kb' }));
app.use(express.urlencoded({ extended: false }));
app.use(sessionMiddleware);
app.use(express.static(path.join(__dirname, 'public')));
io.engine.use(sessionMiddleware);

const one = (sql, ...args) => db.prepare(sql).get(...args);
const all = (sql, ...args) => db.prepare(sql).all(...args);
const run = (sql, ...args) => db.prepare(sql).run(...args);
const clean = value => typeof value === 'string' ? value.trim() : '';

const passwordResetLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 5,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many password reset requests. Please try again later.' }
});

const mailConfigured = Boolean(
  process.env.SMTP_HOST &&
  process.env.SMTP_USER &&
  process.env.SMTP_PASS &&
  process.env.FROM_EMAIL
);

const mailer = mailConfigured ? nodemailer.createTransport({
  host: process.env.SMTP_HOST,
  port: Number(process.env.SMTP_PORT || 587),
  secure: String(process.env.SMTP_SECURE || 'false').toLowerCase() === 'true',
  auth: {
    user: process.env.SMTP_USER,
    pass: process.env.SMTP_PASS
  }
}) : null;

function auth(req, res, next) { if (!req.session.userId) return res.status(401).json({ error: 'Please log in to continue.' }); next(); }
function member(projectId, userId) { return !!one('SELECT 1 FROM project_members WHERE project_id=? AND user_id=?', projectId, userId); }
function isManager(projectId, userId) { return !!one('SELECT 1 FROM projects WHERE id=? AND owner_id=?', projectId, userId); }
function taskForUser(taskId, userId) {
  return one(`SELECT t.*, p.name project_name FROM tasks t JOIN projects p ON p.id=t.project_id JOIN project_members m ON m.project_id=p.id WHERE t.id=? AND m.user_id=?`, taskId, userId);
}
function notify(userId, projectId, taskId, message) {
  run('INSERT INTO notifications(user_id,project_id,task_id,message) VALUES(?,?,?,?)', userId, projectId, taskId, message);
  io.to(`user:${userId}`).emit('notification', { message, taskId, projectId });
}
function boardPayload(projectId) {
  return {
    project: one('SELECT p.*, u.username owner_name FROM projects p JOIN users u ON u.id=p.owner_id WHERE p.id=?', projectId),
    members: all('SELECT u.id,u.username,m.role FROM project_members m JOIN users u ON u.id=m.user_id WHERE m.project_id=? ORDER BY u.username', projectId),
    tasks: all(`SELECT t.*, u.username assignee_name, c.username creator_name,
      (SELECT COUNT(*) FROM comments x WHERE x.task_id=t.id) comment_count
      FROM tasks t LEFT JOIN users u ON u.id=t.assignee_id JOIN users c ON c.id=t.creator_id WHERE t.project_id=? ORDER BY t.created_at DESC`, projectId)
  };
}
function emitBoard(projectId, event = 'board:changed') { io.to(`project:${projectId}`).emit(event, boardPayload(projectId)); }

app.get('/api/me', (req, res) => res.json({ user: req.session.userId ? one('SELECT id,username,email FROM users WHERE id=?', req.session.userId) : null }));
app.post('/api/register', async (req, res) => {
  const username = clean(req.body.username).toLowerCase(); const email = clean(req.body.email).toLowerCase(); const password = req.body.password || '';
  if (!/^[a-z0-9_]{3,24}$/.test(username) || !/^\S+@\S+\.\S+$/.test(email) || password.length < 8) return res.status(400).json({ error: 'Use a 3–24 character username, valid email, and password with at least 8 characters.' });
  try { const info = run('INSERT INTO users(username,email,password_hash) VALUES(?,?,?)', username, email, await bcrypt.hash(password, 12)); req.session.userId = info.lastInsertRowid; res.json({ user: { id: info.lastInsertRowid, username, email } }); }
  catch (e) { res.status(409).json({ error: 'That username or email is already registered.' }); }
});
app.post('/api/login', async (req, res) => {
  const key = clean(req.body.identity).toLowerCase(); const user = one('SELECT * FROM users WHERE username=? OR email=?', key, key);
  if (!user || !(await bcrypt.compare(req.body.password || '', user.password_hash))) return res.status(401).json({ error: 'Username/email or password is incorrect.' });
  req.session.userId = user.id; res.json({ user: { id: user.id, username: user.username, email: user.email } });
});

app.post('/api/forgot-password', passwordResetLimiter, async (req, res) => {
  const genericMessage = 'If an account with that email exists, a password reset link has been sent.';
  const email = clean(req.body.email).toLowerCase();

  if (!/^\\S+@\\S+\\.\\S+$/.test(email)) {
    return res.json({ message: genericMessage });
  }

  const user = one('SELECT id, email FROM users WHERE email=?', email);
  if (!user) return res.json({ message: genericMessage });

  if (!mailer) {
    console.error('Password reset email is not configured. Set SMTP_HOST, SMTP_USER, SMTP_PASS and FROM_EMAIL in .env.');
    return res.status(503).json({ error: 'Email service is not configured yet. Please ask the project administrator to configure SMTP settings.' });
  }

  const token = crypto.randomBytes(32).toString('hex');
  const tokenHash = crypto.createHash('sha256').update(token).digest('hex');
  const expiresAt = Date.now() + 30 * 60 * 1000;

  run('DELETE FROM password_resets WHERE user_id=?', user.id);
  run('INSERT INTO password_resets(user_id, token_hash, expires_at) VALUES(?,?,?)',
    user.id, tokenHash, expiresAt);

  const appUrl = (process.env.APP_URL || `http://localhost:${PORT}`).replace(/\/$/, '');
  const resetLink = `${appUrl}/?token=${encodeURIComponent(token)}`;

  try {
    await mailer.sendMail({
      from: process.env.FROM_EMAIL,
      to: user.email,
      subject: 'Reset your Projectly password',
      text: `We received a request to reset your Projectly password. This link expires in 30 minutes: ${resetLink}\n\nIf you did not request this, you can ignore this email.`,
      html: `<p>We received a request to reset your Projectly password.</p><p><a href="${resetLink}">Reset your password</a></p><p>This link expires in 30 minutes. If you did not request this, you can ignore this email.</p>`
    });
    return res.json({ message: genericMessage });
  } catch (error) {
    run('DELETE FROM password_resets WHERE user_id=?', user.id);
    console.error('Could not send password reset email:', error.message);
    return res.status(503).json({ error: 'The password reset email could not be sent. Please check the email settings and try again.' });
  }
});

app.post('/api/reset-password', passwordResetLimiter, async (req, res) => {
  const token = clean(req.body.token);
  const password = typeof req.body.password === 'string' ? req.body.password : '';

  if (!/^[a-f0-9]{64}$/i.test(token) || password.length < 8) {
    return res.status(400).json({ error: 'The reset link is invalid or expired, or the password is too short.' });
  }

  const tokenHash = crypto.createHash('sha256').update(token).digest('hex');
  const reset = one(
    'SELECT user_id FROM password_resets WHERE token_hash=? AND expires_at>?',
    tokenHash,
    Date.now()
  );

  if (!reset) {
    return res.status(400).json({ error: 'This password reset link is invalid or has expired. Request a new one.' });
  }

  const passwordHash = await bcrypt.hash(password, 12);
  const completeReset = db.transaction(() => {
    run('UPDATE users SET password_hash=? WHERE id=?', passwordHash, reset.user_id);
    run('DELETE FROM password_resets WHERE user_id=?', reset.user_id);
  });
  completeReset();

  return res.json({ message: 'Your password has been reset. You can now log in with your new password.' });
});

app.post('/api/logout', auth, (req, res) => req.session.destroy(() => res.json({ ok: true })));
app.get('/api/projects', auth, (req, res) => res.json({ projects: all(`SELECT p.*,m.role,(SELECT COUNT(*) FROM tasks t WHERE t.project_id=p.id) task_count FROM projects p JOIN project_members m ON m.project_id=p.id WHERE m.user_id=? ORDER BY p.created_at DESC`, req.session.userId) }));
app.post('/api/projects', auth, (req, res) => {
  const name = clean(req.body.name).slice(0, 80); if (!name) return res.status(400).json({ error: 'Project name is required.' });
  const info = run('INSERT INTO projects(name,description,owner_id) VALUES(?,?,?)', name, clean(req.body.description).slice(0, 500), req.session.userId);
  run("INSERT INTO project_members(project_id,user_id,role) VALUES(?,?,'owner')", info.lastInsertRowid, req.session.userId);
  res.status(201).json(boardPayload(info.lastInsertRowid));
});
app.get('/api/projects/:id', auth, (req, res) => { const id = Number(req.params.id); if (!member(id, req.session.userId)) return res.status(403).json({ error: 'You are not a member of this project.' }); res.json(boardPayload(id)); });
app.post('/api/projects/:id/members', auth, (req, res) => {
  const id = Number(req.params.id); const project = one('SELECT * FROM projects WHERE id=?', id);
  if (!project || project.owner_id !== req.session.userId) return res.status(403).json({ error: 'Only the project owner can add members.' });
  const username = clean(req.body.username).toLowerCase(); const user = one('SELECT * FROM users WHERE username=?', username);
  if (!user) return res.status(404).json({ error: 'No user found with that username. Ask them to register first.' });
  try { run("INSERT INTO project_members(project_id,user_id) VALUES(?,?)", id, user.id); } catch { return res.status(409).json({ error: 'That person is already on the project.' }); }
  notify(user.id, id, null, `You were added to ${project.name}`); emitBoard(id); res.json(boardPayload(id));
});
app.post('/api/projects/:id/tasks', auth, (req, res) => {
  const projectId = Number(req.params.id); if (!isManager(projectId, req.session.userId)) return res.status(403).json({ error: 'Only the project manager can create tasks.' });
  const title = clean(req.body.title).slice(0, 120); if (!title) return res.status(400).json({ error: 'Task title is required.' });
  const status = ['todo','doing','done'].includes(req.body.status) ? req.body.status : 'todo'; const priority = ['low','medium','high'].includes(req.body.priority) ? req.body.priority : 'medium';
  let assigneeId = req.body.assigneeId ? Number(req.body.assigneeId) : null; if (assigneeId && !member(projectId, assigneeId)) return res.status(400).json({ error: 'Assignee must be a project member.' });
  const info = run('INSERT INTO tasks(project_id,title,description,status,priority,assignee_id,due_date,creator_id) VALUES(?,?,?,?,?,?,?,?)', projectId, title, clean(req.body.description).slice(0, 2000), status, priority, assigneeId, clean(req.body.dueDate) || null, req.session.userId);
  if (assigneeId && assigneeId !== req.session.userId) notify(assigneeId, projectId, info.lastInsertRowid, `A task was assigned to you: ${title}`);
  emitBoard(projectId); res.status(201).json(boardPayload(projectId));
});
app.patch('/api/tasks/:id', auth, (req, res) => {
  const task = taskForUser(Number(req.params.id), req.session.userId);
  if (!task) return res.status(404).json({ error: 'Task not found.' });
  const manager = isManager(task.project_id, req.session.userId);
  if (!manager) {
    if (task.assignee_id !== req.session.userId) return res.status(403).json({ error: 'Team members can update only their own assigned tasks.' });
    if (Object.keys(req.body).some(key => key !== 'status')) return res.status(403).json({ error: 'Team members can only change task status.' });
    if (!['todo', 'doing', 'done'].includes(req.body.status)) return res.status(400).json({ error: 'Choose a valid task status.' });
    run('UPDATE tasks SET status=?,updated_at=CURRENT_TIMESTAMP WHERE id=?', req.body.status, task.id);
  } else {
    const title = req.body.title === undefined ? task.title : clean(req.body.title).slice(0, 120);
    if (!title) return res.status(400).json({ error: 'Task title is required.' });
    const status = req.body.status && ['todo','doing','done'].includes(req.body.status) ? req.body.status : task.status;
    const priority = req.body.priority && ['low','medium','high'].includes(req.body.priority) ? req.body.priority : task.priority;
    const assignee = req.body.assigneeId === undefined ? task.assignee_id : (req.body.assigneeId ? Number(req.body.assigneeId) : null);
    if (assignee && !member(task.project_id, assignee)) return res.status(400).json({ error: 'Assignee must be a project member.' });
    run('UPDATE tasks SET title=?,description=?,status=?,priority=?,assignee_id=?,due_date=?,updated_at=CURRENT_TIMESTAMP WHERE id=?', title, req.body.description === undefined ? task.description : clean(req.body.description).slice(0, 2000), status, priority, assignee, req.body.dueDate === undefined ? task.due_date : (clean(req.body.dueDate) || null), task.id);
    if (assignee && assignee !== task.assignee_id && assignee !== req.session.userId) notify(assignee, task.project_id, task.id, `A task was assigned to you: ${title}`);
  }
  emitBoard(task.project_id); res.json(boardPayload(task.project_id));
});
app.delete('/api/tasks/:id', auth, (req, res) => {
  const task = taskForUser(Number(req.params.id), req.session.userId);
  if (!task) return res.status(404).json({ error: 'Task not found.' });
  if (!isManager(task.project_id, req.session.userId)) return res.status(403).json({ error: 'Only the project manager can delete tasks.' });
  run('DELETE FROM tasks WHERE id=?', task.id); emitBoard(task.project_id); res.json(boardPayload(task.project_id));
});
app.delete('/api/projects/:id/members/:userId', auth, (req, res) => {
  const projectId = Number(req.params.id), userId = Number(req.params.userId);
  if (!isManager(projectId, req.session.userId)) return res.status(403).json({ error: 'Only the project manager can remove team members.' });
  if (userId === req.session.userId) return res.status(400).json({ error: 'The manager cannot remove themselves.' });
  if (!member(projectId, userId)) return res.status(404).json({ error: 'Team member not found.' });
  run('DELETE FROM project_members WHERE project_id=? AND user_id=?', projectId, userId);
  run('UPDATE tasks SET assignee_id=NULL WHERE project_id=? AND assignee_id=?', projectId, userId);
  emitBoard(projectId); res.json(boardPayload(projectId));
});
app.get('/api/tasks/:id/comments', auth, (req, res) => { const task = taskForUser(Number(req.params.id), req.session.userId); if (!task) return res.status(404).json({ error: 'Task not found.' }); res.json({ comments: all('SELECT c.*,u.username FROM comments c JOIN users u ON u.id=c.user_id WHERE task_id=? ORDER BY c.created_at', task.id) }); });
app.post('/api/tasks/:id/comments', auth, (req, res) => {
  const task = taskForUser(Number(req.params.id), req.session.userId); if (!task) return res.status(404).json({ error: 'Task not found.' });
  const body = clean(req.body.body).slice(0, 1500); if (!body) return res.status(400).json({ error: 'Comment cannot be empty.' });
  const info = run('INSERT INTO comments(task_id,user_id,body) VALUES(?,?,?)', task.id, req.session.userId, body);
  const comment = one('SELECT c.*,u.username FROM comments c JOIN users u ON u.id=c.user_id WHERE c.id=?', info.lastInsertRowid);
  const assignee = task.assignee_id; if (assignee && assignee !== req.session.userId) notify(assignee, task.project_id, task.id, `New comment on ${task.title}`);
  io.to(`project:${task.project_id}`).emit('comment:added', { taskId: task.id, comment }); emitBoard(task.project_id); res.status(201).json({ comment });
});
app.get('/api/notifications', auth, (req, res) => res.json({ notifications: all('SELECT * FROM notifications WHERE user_id=? ORDER BY created_at DESC LIMIT 30', req.session.userId) }));
app.post('/api/notifications/read', auth, (req, res) => { run('UPDATE notifications SET is_read=1 WHERE user_id=?', req.session.userId); res.json({ ok: true }); });

io.on('connection', socket => {
  const userId = socket.request.session?.userId; if (!userId) return socket.disconnect(true);
  socket.join(`user:${userId}`);
  socket.on('project:join', id => { const projectId = Number(id); if (member(projectId, userId)) socket.join(`project:${projectId}`); });
  socket.on('project:leave', id => socket.leave(`project:${Number(id)}`));
});
app.get('*', (req, res) => res.sendFile(path.join(__dirname, 'public', 'index.html')));
server.listen(PORT, () => console.log(`Projectly is running at http://localhost:${PORT}`));