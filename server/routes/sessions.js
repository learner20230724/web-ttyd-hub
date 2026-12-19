const express = require('express');
const { matchesThread, currentThread } = require('../services/session-identity');
const files = require('../services/session-files');
const contentResponse = require('../services/content-response');
const { getProjects, resolveProject } = require('../services/codex-projects');
const { readTranscript, sendTranscript } = require('../services/codex-transcript');
const { history, pathKey } = require('../services/codex-history');

module.exports = function (sessionManager) {
  const router = express.Router();
  const sendContent = contentResponse.create();
  const replacedSession = () => Object.assign(new Error('会话已更换，请重新读取'), { status:409 });
  const contentScope = (req, view) => {
    const name = req.params.name, generation = sessionManager.getSession(name).createdAt || '';
    const requested = req.headers['x-ttyd-generation'];
    if (requested !== undefined && requested !== generation) throw replacedSession();
    const thread = currentThread(sessionManager.getSession(name));
    if (req.headers['x-ttyd-thread'] !== undefined && req.headers['x-ttyd-thread'] !== (thread || '')) throw replacedSession();
    return JSON.stringify([name, generation, view, thread]);
  };
  const requireIdentity = req => {
    if (req.headers['x-ttyd-generation'] !== (sessionManager.getSession(req.params.name).createdAt || '')) throw replacedSession();
    contentScope(req, 'mutation');
  };
  const images = sessionManager.activity?.images || new (require('../services/session-images').SessionImages)();
  router.post('/:name/files', async (req, res) => {
    try {
      requireIdentity(req);
      if (req.headers['content-type'] !== 'application/octet-stream') throw new Error('文件上传格式无效');
      files.checkSize(Number(req.headers['content-length']));
      const session = sessionManager.getSession(req.params.name);
      const scope = contentScope(req, 'files');
      if (req.headers['x-ttyd-thread'] !== (currentThread(session) || '')) throw replacedSession();
      const saved = await files.save(session, req.query.name, req.iterator({ destroyOnReturn: false }), () => {
        if (session !== sessionManager.getSession(req.params.name) || scope !== contentScope(req, 'files')) throw replacedSession();
      });
      res.status(201).json(saved);
    } catch (err) {
      req.resume();
      res.status(err.status || 400).json({ error: err.message });
    }
  });
  router.post('/:name/images', express.raw({ type: ['image/*', 'application/octet-stream'], limit: '20mb' }), async (req, res) => {
    try {
      contentScope(req, 'images');
      const session = sessionManager.getSession(req.params.name);
      if (session.status !== 'running' || (session.shell !== 'codex' && !session.activity?.detected)) throw new Error('请在运行中的 Codex 会话中添加图片');
      res.json(await images.save(session, req.body));
    } catch (err) { res.status(err.status || 400).json({ error: err.message }); }
  });
  router.get('/:name/images/:id', async (req, res) => {
    try {
      const session = sessionManager.getSession(req.params.name);
      if (req.query.generation !== undefined && req.query.generation !== session.createdAt) {
        return res.set('Cache-Control', 'no-store').sendStatus(404);
      }
      const filename = images.filename(session, req.params.id);
      res.set({ 'Cache-Control': 'private, max-age=31536000, immutable', 'X-Content-Type-Options': 'nosniff' });
      res.sendFile(filename, error => { if (error && !res.headersSent) res.set('Cache-Control', 'no-store').status(404).end(); });
    } catch { res.set('Cache-Control', 'no-store').status(404).end(); }
  });
  router.post('/:name/images/:id/remove-from-input', async (req, res) => {
    try {
      requireIdentity(req);
      const session = sessionManager.getSession(req.params.name);
      if (session.status !== 'running' || !(session.shell === 'codex' || session.activity?.detected)) throw replacedSession();
      images.filename(session, req.params.id);
      const { slot, count, insertedAt, handle } = req.body;
      if (!Number.isSafeInteger(slot) || !Number.isSafeInteger(count) || slot < 1 || count < slot ||
          !Number.isFinite(Date.parse(insertedAt))) throw new Error('图片草稿位置无效');
      res.json(await sessionManager.input(session.name, { removeImage: { id: req.params.id, slot, count, insertedAt, handle } }));
    } catch (err) { res.status(err.status || 400).json({ error: err.message }); }
  });
  const resumeLocks = new Map();
  router.get('/codex-usage', async (req, res) => {
    res.set('Cache-Control', 'no-store');
    try { res.json(await sessionManager.activity.usage.read(req.query.refresh === '1')); }
    catch { res.status(503).json({ error: '暂时无法读取账号额度，请稍后刷新' }); }
  });
  router.get('/:name/questions', async (req, res) => {
    res.set('Cache-Control', 'no-store');
    try { sessionManager.getSession(req.params.name); res.json(await sessionManager.activity.questions.read(req.params.name)); }
    catch { res.status(400).json({ error: '无法读取此会话的追问' }); }
  });
  router.post('/:name/questions/:id/respond', async (req, res) => {
    res.set('Cache-Control', 'no-store');
    try { res.json(await sessionManager.activity.questions.respond(req.params.name, req.params.id, req.body)); }
    catch (err) { res.status(err.status || 503).json({ error: err.status ? err.message : '追问连接暂不可用，请查看全文确认当前状态' }); }
  });
  router.get('/diagnostics', (_req, res) => {
    res.set('Cache-Control', 'no-store');
    res.json({ build: require('../services/build-version'), epoch: sessionManager.activity?.epoch, sessions: sessionManager.list().map(s => ({ name: s.name, createdAt: s.createdAt, revision: s.activityRevision, verifiedAt: s.verifiedAt, available: s.activity?.available, phase: s.activity?.phase, reason: s.observationReason || null })) });
  });
  router.get('/shells', (req, res) => {
    res.json({ shells: sessionManager.getShells(), platform: process.platform });
  });

  router.get('/projects', async (req, res) => {
    res.set('Cache-Control', 'no-store');
    try {
      const result = await getProjects();
      if (process.env.HUB_CODEX_YOLO === '1') result.unrestricted = true;
      res.json(result);
    }
    catch { res.status(500).json({ error: '无法读取项目列表，请稍后刷新' }); }
  });

  router.get('/codex-history', async (req, res) => {
    res.set('Cache-Control', 'no-store');
    try {
      const cwd = await resolveProject(req.query.cwd);
      const q = typeof req.query.q === 'string' ? req.query.q.slice(0, 200).toLowerCase() : '';
      const offset = Number(req.query.offset || 0);
      if (!Number.isSafeInteger(offset) || offset < 0) throw new Error('无效的分页位置');
      const rows = (await history().load()).filter(x => pathKey(x.cwd) === pathKey(cwd) && (!q || `${x.title} ${x.id}`.toLowerCase().includes(q)));
      const sessions = rows.slice(offset, offset + 50).map(({ rolloutPath, ...row }) => {
        const linked = sessionManager.list().find(x => x.shell === 'codex' && x.cwd && pathKey(x.cwd) === pathKey(cwd) &&
          matchesThread(x, row.id) && (!x.expiresAt || Date.parse(x.expiresAt) > Date.now()));
        return { ...row, hubSession: linked ? { name: linked.name, status: linked.status, archived: !!linked.archivedAt } : null };
      });
      res.json({ sessions, total: rows.length, nextOffset: offset + sessions.length < rows.length ? offset + sessions.length : null });
    } catch (err) { res.status(err.status || 400).json({ error: err.message }); }
  });

  router.get('/codex-history/:id/transcript', async (req, res) => {
    res.set('Cache-Control', 'no-store');
    try {
      const row = await history().thread(await resolveProject(req.query.cwd), req.params.id);
      const page = await readTranscript(row.rolloutPath, row.id, req.query, row.fileIdentity);
      await sendTranscript(req, res, page);
    } catch (err) { res.status(err.status || 400).json({ error: err.code ? '无法读取会话文件' : err.message }); }
  });

  router.get('/codex-history/:id', async (req, res) => {
    res.set('Cache-Control', 'no-store');
    try { res.json(await history().preview(await resolveProject(req.query.cwd), req.params.id)); }
    catch (err) { res.status(err.status || 400).json({ error: err.message }); }
  });

  router.get('/', (req, res) => {
    res.set('Cache-Control', 'no-store');
    res.json({ build: require('../services/build-version'), stateEpoch: sessionManager.activity?.epoch, sessions: sessionManager.list(), shared: sessionManager.sync?.snapshot() });
  });

  router.post('/sync', (req, res) => {
    res.set('Cache-Control', 'no-store');
    try {
      if (['pin', 'move'].includes(req.body?.type) && !req.body.opId) throw Object.assign(new Error('请刷新页面后重试'), { status: 409 });
      res.json(sessionManager.sync.apply(req.body));
    }
    catch (err) { res.status(err.status || 400).json({ error: err.message }); }
  });

  router.post('/', async (req, res) => {
    try {
      const { name, shell, cwd, resumeThreadId } = req.body;
      if (resumeThreadId) {
        const options = await require('../services/codex-launch').launchOptions(shell, cwd, resumeThreadId);
        const key = `${pathKey(options.cwd)}:${options.resumeThreadId}`;
        if (!resumeLocks.has(key)) {
          const task = Promise.resolve().then(async () => {
            const existing = sessionManager.list().find(x => x.shell === 'codex' && x.cwd && pathKey(x.cwd) === pathKey(options.cwd) &&
              matchesThread(x, options.resumeThreadId) && (!x.expiresAt || Date.parse(x.expiresAt) > Date.now()));
            if (existing) {
              if (existing.archivedAt) sessionManager.restoreArchived(existing.name);
              if (existing.status !== 'running') await sessionManager.restart(existing.name);
              return sessionManager.serialize(sessionManager.getSession(existing.name));
            }
            return sessionManager.create(name, shell, options.cwd, options.resumeThreadId);
          });
          resumeLocks.set(key, task);
        }
        const task = resumeLocks.get(key);
        try { return res.json(await task); }
        finally { if (resumeLocks.get(key) === task) resumeLocks.delete(key); }
      }
      const session = await sessionManager.create(name, shell, cwd);
      res.status(201).json(session);
    } catch (err) {
      res.status(err.status || 400).json({ error: err.message });
    }
  });

  router.get('/:name/history', async (req, res) => {
    res.set('Cache-Control', 'no-store');
    try {
      const scope = contentScope(req, 'history');
      const data = await sessionManager.history(req.params.name);
      // A deleted/recreated session must not reuse the previous generation's
      // body even if the request was already capturing its terminal output.
      if (scope !== contentScope(req, 'history')) throw replacedSession();
      const current = sessionManager.getSession(req.params.name);
      res.set('X-TTYD-State', Buffer.from(JSON.stringify({ name: current.name, createdAt: current.createdAt, codexThreadId: currentThread(current), stateEpoch: current.stateEpoch, activityRevision: current.activityRevision, verifiedAt: current.verifiedAt, activity: current.activity && { ...current.activity, ...(current.activity.error ? { error: String(current.activity.error).slice(0, 256) } : {}) } })).toString('base64url'));
      sendContent(req, res, data, scope);
    } catch (err) {
      res.status(err.status || 400).json({ error: err.message });
    }
  });

  router.get('/:name/mobile', async (req, res) => {
    res.set('Cache-Control', 'no-store');
    try {
      const full = req.query.view === 'full';
      const scope = contentScope(req, full ? 'full' : 'answer');
      const data = req.query.before !== undefined && !full ? await sessionManager.activity.earlier(req.params.name, req.query.before) : await sessionManager.mobile(req.params.name, full, req.query);
      if (scope !== contentScope(req, full ? 'full' : 'answer')) throw replacedSession();
      const current = sessionManager.getSession(req.params.name);
      res.set('X-TTYD-State', Buffer.from(JSON.stringify({ name: current.name, createdAt: current.createdAt, codexThreadId: currentThread(current), stateEpoch: current.stateEpoch, activityRevision: current.activityRevision, verifiedAt: current.verifiedAt, activity: current.activity && { ...current.activity, ...(current.activity.error ? { error: String(current.activity.error).slice(0, 256) } : {}) } })).toString('base64url'));
      if (full && data.after) await sendTranscript(req, res, data);
      else sendContent(req, res, data, scope);
    }
    catch (err) { res.status(err.status || 400).json({ error: err.message }); }
  });
  router.post('/:name/input', async (req, res) => {
    try {
      const scope = contentScope(req, 'input');
      const session = sessionManager.getSession(req.params.name);
      const paths = await images.resolveUploads(session, req.body.images);
      let text = req.body.text;
      if (req.body.files !== undefined) {
        requireIdentity(req);
        if (req.headers['x-ttyd-thread'] !== (currentThread(session) || '')) throw replacedSession();
        if (req.body.key != null && req.body.key !== 'Enter') throw new Error('附件需要随消息发送');
        text = files.prompt(text, await files.resolve(session, req.body.files));
      }
      if (session !== sessionManager.getSession(req.params.name) || scope !== contentScope(req, 'input')) throw replacedSession();
      const receivedAfter = new Date().toISOString();
      const result = await sessionManager.input(req.params.name, { text, key: req.body.key, images: paths });
      res.json({ ...result, receivedAfter, threadId: currentThread(session) });
    }
    catch (err) { res.status(err.status || 400).json({ error: err.message }); }
  });

  router.patch('/:name', (req, res) => {
    try {
      requireIdentity(req);
      res.json(sessionManager.rename(req.params.name, req.body.name));
    } catch (err) {
      res.status(err.status || 400).json({ error: err.message });
    }
  });

  router.post('/:name/stop', (req, res) => {
    try {
      requireIdentity(req);
      const session = sessionManager.stop(req.params.name);
      res.json(session);
    } catch (err) {
      res.status(err.status || 400).json({ error: err.message });
    }
  });

  router.post('/:name/restart', async (req, res) => {
    try {
      requireIdentity(req);
      const session = await sessionManager.restart(req.params.name);
      res.json(session);
    } catch (err) {
      res.status(err.status || 400).json({ error: err.message });
    }
  });

  router.post('/:name/restore', (req, res) => {
    try { requireIdentity(req); res.json(sessionManager.restoreArchived(req.params.name)); }
    catch (err) { res.status(err.status || 400).json({ error: err.message }); }
  });
  router.delete('/:name/permanent', async (req, res) => {
    try {
      requireIdentity(req);
      if (!sessionManager.getSession(req.params.name).archivedAt) throw new Error('请先将会话移入归档');
      res.json(await sessionManager.remove(req.params.name));
    } catch (err) { res.status(err.status || 400).json({ error: err.message }); }
  });

  router.delete('/:name', async (req, res) => {
    try {
      requireIdentity(req);
      const result = sessionManager.archive(req.params.name);
      res.json(result);
    } catch (err) {
      res.status(err.status || 400).json({ error: err.message });
    }
  });

  return router;
};
