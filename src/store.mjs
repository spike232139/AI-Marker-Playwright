import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';

export class Store {
  constructor(dir, { identityClaimTtlMs = 120000 } = {}) {
    this.dir = path.resolve(dir); fs.mkdirSync(this.dir, { recursive: true });
    this.db = new DatabaseSync(path.join(this.dir, 'history.sqlite'));
    this.historySnapshots = new Map();
    this.db.exec('PRAGMA busy_timeout=5000');
    this.db.exec('CREATE TABLE IF NOT EXISTS records (id TEXT PRIMARY KEY, state TEXT NOT NULL, data TEXT NOT NULL, updated TEXT NOT NULL)');
    this.db.exec('CREATE INDEX IF NOT EXISTS idx_records_updated ON records(updated DESC); CREATE INDEX IF NOT EXISTS idx_records_state_updated ON records(state, updated DESC); CREATE INDEX IF NOT EXISTS idx_records_preset_name ON records(json_extract(data, \'$.presetName\'))');
    this.db.exec('CREATE TABLE IF NOT EXISTS store_metadata (key TEXT PRIMARY KEY, value TEXT NOT NULL); CREATE TABLE IF NOT EXISTS submission_numbers (sequence INTEGER PRIMARY KEY AUTOINCREMENT, record_id TEXT NOT NULL UNIQUE); CREATE TABLE IF NOT EXISTS identity_claims (identity TEXT PRIMARY KEY, owner TEXT NOT NULL, expires_at INTEGER NOT NULL); CREATE INDEX IF NOT EXISTS idx_identity_claims_expiry ON identity_claims(expires_at)');
    this.identityClaimTtlMs = Math.max(100, Math.floor(Number(identityClaimTtlMs) || 120000));
    this.insertIdentityClaim = this.db.prepare('INSERT INTO identity_claims(identity,owner,expires_at) VALUES(?,?,?) ON CONFLICT(identity) DO NOTHING');
    this.renewIdentityClaimStatement = this.db.prepare('UPDATE identity_claims SET expires_at=? WHERE identity=? AND owner=? AND expires_at>?');
    this.releaseIdentityClaimStatement = this.db.prepare('DELETE FROM identity_claims WHERE identity=? AND owner=?');
    this.deleteExpiredIdentityClaims = this.db.prepare('DELETE FROM identity_claims WHERE expires_at<=?');
    this.db.prepare('INSERT OR IGNORE INTO store_metadata(key,value) VALUES(?,?)').run('submissionPrefix',crypto.randomBytes(4).toString('hex').toUpperCase());
    this.submissionPrefix=this.db.prepare('SELECT value FROM store_metadata WHERE key=?').get('submissionPrefix').value;
    this.selectById = this.db.prepare('SELECT data FROM records WHERE id = ?');
    this.selectRecordsByPreset = this.db.prepare("SELECT data FROM records WHERE json_extract(data, '$.presetName') = ? ORDER BY updated DESC");
    this.selectCorrectionRecords = this.db.prepare(`
      SELECT data FROM records
      WHERE json_extract(data, '$.presetName') = ?
        AND (
          json_type(data, '$.originalResult') IS NOT NULL
          OR (json_type(data, '$.correctionReason') = 'text' AND json_extract(data, '$.correctionReason') != '')
        )
      ORDER BY updated DESC
    `);
    this.findSubmissionNumber = this.db.prepare('SELECT sequence FROM submission_numbers WHERE record_id=?');
    this.insertSubmissionNumber = this.db.prepare('INSERT INTO submission_numbers(record_id) VALUES(?)');
    this.upsertRecord = this.db.prepare('INSERT INTO records VALUES(?,?,?,?) ON CONFLICT(id) DO UPDATE SET state=excluded.state,data=excluded.data,updated=excluded.updated');
    try {
      this.transaction(() => this.backfillSubmissionNumbers());
    } catch(error) { this.db.close();throw error; }
  }
  transaction(write) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = write();
      this.db.exec('COMMIT');
      return result;
    } catch(error) { this.db.exec('ROLLBACK');throw error; }
  }
  backfillSubmissionNumbers() {
    // Only repair missing or inconsistent numbers; leave settled history untouched.
    const rows = this.db.prepare(`
      SELECT r.id,r.data FROM records r
      LEFT JOIN submission_numbers n ON n.record_id=r.id
      WHERE r.state='submitted' AND (
        n.sequence IS NULL OR json_extract(r.data,'$.submissionNumber') IS NOT n.sequence
        OR json_extract(r.data,'$.submissionCode') IS NOT (? || '-' || printf('%06d',n.sequence))
      )
      ORDER BY coalesce(json_extract(r.data,'$.time'),r.updated),r.id
    `).all(this.submissionPrefix);
    const update = this.db.prepare('UPDATE records SET data=? WHERE id=?');
    for (const row of rows) {
      const record = JSON.parse(row.data);
      this.assignSubmissionNumber(record);
      update.run(JSON.stringify(record),row.id);
    }
  }
  assignSubmissionNumber(record) {
    let row=this.findSubmissionNumber.get(record.id);
    if(!row && record.state!=='submitted')return;
    if(!row) {
      const inserted=this.insertSubmissionNumber.run(record.id);
      row={sequence:Number(inserted.lastInsertRowid)};
    }
    record.submissionNumber=row.sequence;
    record.submissionCode=`${this.submissionPrefix}-${String(row.sequence).padStart(6,'0')}`;
  }
  save(record) {
    const saved={...record};
    this.transaction(() => {
      this.assignSubmissionNumber(saved);
      this.upsertRecord.run(saved.id, saved.state, JSON.stringify(saved), new Date().toISOString());
    });
    if(saved.submissionCode) {
      record.submissionCode=saved.submissionCode;
      record.submissionNumber=saved.submissionNumber;
    }
  }
  claimIdentity(identity, owner) {
    if (typeof identity !== 'string' || !identity || typeof owner !== 'string' || !owner) throw Error('答卷占用参数无效');
    return this.transaction(() => {
      const now = Date.now();
      this.deleteExpiredIdentityClaims.run(now);
      const result = this.insertIdentityClaim.run(identity, owner, now + this.identityClaimTtlMs);
      return Number(result.changes) === 1;
    });
  }
  renewIdentityClaim(identity, owner) {
    if (typeof identity !== 'string' || !identity || typeof owner !== 'string' || !owner) return false;
    const now = Date.now();
    const result = this.renewIdentityClaimStatement.run(now + this.identityClaimTtlMs, identity, owner, now);
    return Number(result.changes) === 1;
  }
  releaseIdentityClaim(identity, owner) {
    if (typeof identity !== 'string' || !identity || typeof owner !== 'string' || !owner) return false;
    return Number(this.releaseIdentityClaimStatement.run(identity, owner).changes) === 1;
  }
  records() { return this.db.prepare('SELECT data FROM records ORDER BY updated DESC').all().map(r => JSON.parse(r.data)); }
  recordsByPreset(presetName) {
    if (typeof presetName !== 'string' || !presetName) return [];
    return this.selectRecordsByPreset.all(presetName).map(row => JSON.parse(row.data));
  }
  correctionRecords(presetName) {
    if (typeof presetName !== 'string' || !presetName) return [];
    return this.selectCorrectionRecords.all(presetName).map(row => JSON.parse(row.data));
  }
  getById(id) {
    if (typeof id !== 'string' || !id) return null;
    const row = this.selectById.get(id);
    return row ? JSON.parse(row.data) : null;
  }
  hasStates(states) {
    if (!Array.isArray(states) || !states.length) return false;
    const placeholders = states.map(() => '?').join(',');
    return !!this.db.prepare(`SELECT 1 FROM records WHERE state IN (${placeholders}) LIMIT 1`).get(...states);
  }
  hasIdentityInStates(identity, states) {
    if (typeof identity !== 'string' || !identity || !Array.isArray(states) || !states.length) return false;
    const placeholders = states.map(() => '?').join(',');
    return !!this.db.prepare(`SELECT 1 FROM records WHERE state IN (${placeholders}) AND json_extract(data,'$.identity') = ? LIMIT 1`).get(...states, identity);
  }
  historyPage({ page = 1, pageSize = 50, state = '', search = '', arbitrated = false, corrected = false, alerted = false, gradingIssues = false, cursor } = {}) {
    page = Math.max(1, Math.floor(Number(page) || 1));
    pageSize = Math.min(200, Math.max(1, Math.floor(Number(pageSize) || 50)));
    search = String(search || '');
    const clauses = [], params = [];
    if (state) { clauses.push('state = ?'); params.push(state); }
    if (search) {
      const escaped = String(search).replace(/[\\%_]/g, '\\$&').toLowerCase();
      const fields=['submissionCode','submissionNumber','presetName','result.studentAnswer','result.comment','correctionReason','snapshot.legacyTaskId','snapshot.paperId','snapshot.pageContext.examId','snapshot.networkTopic.scanRecordId','snapshot.networkTopic.student.userCode','snapshot.networkTopic.student.userId','snapshot.networkTopic.student.name'];
      clauses.push(`lower(${fields.map(field=>`coalesce(json_extract(data,'$.${field}'),'')`).join(" || ' ' || ")}) LIKE ? ESCAPE '\\'`); params.push(`%${escaped}%`);
    }
    if (arbitrated) clauses.push("(json_extract(data,'$.result.dualEval.result') = 'arbitration' OR json_extract(data,'$.result.recognitionArbitration') IS NOT NULL OR json_extract(data,'$.originalResult.dualEval.result') = 'arbitration' OR json_extract(data,'$.originalResult.recognitionArbitration') IS NOT NULL)");
    if (corrected) clauses.push("((json_extract(data,'$.correctionReason') IS NOT NULL AND json_extract(data,'$.correctionReason') != '') OR (json_extract(data,'$.originalResult.score') IS NOT NULL AND json_extract(data,'$.result.score') IS NOT json_extract(data,'$.originalResult.score')))");
    if (alerted) clauses.push("(json_array_length(coalesce(json_extract(data,'$.result.policyAudit.issues'),'[]')) > 0 OR json_array_length(coalesce(json_extract(data,'$.result.gradingIssues'),'[]')) > 0 OR (json_extract(data,'$.result.formatWarning') IS NOT NULL AND json_extract(data,'$.result.formatWarning') != ''))");
    if (gradingIssues) clauses.push("(json_array_length(coalesce(json_extract(data,'$.result.gradingIssues'),'[]')) > 0)");
    if (cursor !== undefined) {
      const query = { pageSize, state: String(state || ''), search, arbitrated: Boolean(arbitrated), corrected: Boolean(corrected), alerted: Boolean(alerted), gradingIssues: Boolean(gradingIssues) };
      const now = Date.now();
      for (const [id, snapshot] of this.historySnapshots) if (now - snapshot.createdAt > 15 * 60 * 1000) this.historySnapshots.delete(id);
      let snapshotId, snapshot;
      if (cursor === 'first') {
        if (page !== 1) throw Error('历史分页游标与页码不匹配，请重新查询');
        const ids = this.db.prepare('SELECT rowid FROM records' + (clauses.length ? ' WHERE ' + clauses.join(' AND ') : '') + ' ORDER BY updated DESC,rowid DESC').all(...params).map(row => row.rowid);
        snapshotId = crypto.randomBytes(16).toString('hex');
        snapshot = { ids, query, createdAt: now };
        while (this.historySnapshots.size >= 8) this.historySnapshots.delete(this.historySnapshots.keys().next().value);
        this.historySnapshots.set(snapshotId, snapshot);
      } else {
        let payload;
        try { payload = JSON.parse(Buffer.from(String(cursor), 'base64url').toString('utf8')); } catch {}
        const valid = payload?.version === 1 && typeof payload.snapshotId === 'string' && Number.isSafeInteger(payload.page) && payload.page === page && JSON.stringify(payload.query) === JSON.stringify(query);
        if (!valid) throw Error('历史分页游标无效，请重新查询');
        snapshotId = payload.snapshotId;
        snapshot = this.historySnapshots.get(snapshotId);
        if (!snapshot || JSON.stringify(snapshot.query) !== JSON.stringify(query)) throw Error('历史分页快照已过期，请重新查询');
      }
      const total = snapshot.ids.length;
      const totalPages = Math.max(1, Math.ceil(total / pageSize));
      const start = (page - 1) * pageSize;
      const pageIds = snapshot.ids.slice(start, start + pageSize);
      const rows = pageIds.length
        ? this.db.prepare('SELECT rowid,data FROM records WHERE rowid IN (' + pageIds.map(() => '?').join(',') + ')').all(...pageIds)
        : [];
      const recordsByRowid = new Map(rows.map(row => [row.rowid, JSON.parse(row.data)]));
      const items = pageIds.map(id => recordsByRowid.get(id)).filter(Boolean);
      let nextCursor = null;
      if (page < totalPages) {
        nextCursor = Buffer.from(JSON.stringify({ version: 1, snapshotId, page: page + 1, query })).toString('base64url');
      }
      const currentCursor = cursor === 'first'
        ? Buffer.from(JSON.stringify({ version: 1, snapshotId, page, query })).toString('base64url')
        : cursor;
      return { items, total, page, pageSize, totalPages, currentCursor, nextCursor };
    }
    const where = clauses.length ? ` WHERE ${clauses.join(' AND ')}` : '';
    const total = this.db.prepare(`SELECT COUNT(*) AS count FROM records${where}`).get(...params).count;
    const totalPages = Math.max(1, Math.ceil(total / pageSize));
    page = Math.min(page, totalPages);
    const rows = this.db.prepare(`SELECT data FROM records${where} ORDER BY updated DESC LIMIT ? OFFSET ?`).all(...params, pageSize, (page - 1) * pageSize);
    return { items: rows.map(r => JSON.parse(r.data)), total, page, pageSize, totalPages };
  }
  log(event, details = {}) { fs.appendFileSync(path.join(this.dir, 'events.jsonl'), JSON.stringify({ time: new Date().toISOString(), event, ...details }) + '\n'); }
  async images(id, images) {
    const dir = path.join(this.dir, 'images', id); fs.mkdirSync(dir, { recursive: true });
    return images.map((img, i) => { const file = path.join(dir, `${i}.bin`); fs.writeFileSync(file, img.buffer); return file; });
  }
  close() { this.db.close(); }
}
export function importSettings(input) {
  const unwrap = value => typeof value === 'string' ? JSON.parse(value) : value;
  if (input.version === 1 && typeof input.active === 'string' && input.presets) return input;
  const presets = unwrap(input.presets), providers = unwrap(input.providers), workflows = unwrap(input.workflows);
  if (!presets?.list || !providers?.providers) throw Error('不是可识别的油猴配置导出文件');
  const workflowMap = {};
  for (const [name, workflow] of Object.entries(workflows?.workflows || workflows?.list || {})) {
    workflowMap[workflow.id || name] = structuredClone(workflow);
    if (workflowMap[workflow.id || name].dualEval?.enabled && !workflowMap[workflow.id || name].dualEval.questionType) workflowMap[workflow.id || name].dualEval.questionType = 'subjective';
  }
    const providerMap=Object.fromEntries(Object.entries(providers.providers).map(([name,provider])=>[name,{...provider,protocol:provider.protocol || 'chat',models:Array.isArray(provider.models)?provider.models:Object.keys(provider.models || {}),modelMetadata:provider.modelMetadata || (!Array.isArray(provider.models)?provider.models:{})}]));
    return { version: 1, active: presets.active, presets: presets.list, bindings: presets.bindings || {}, providers: providerMap,
    workflows: workflowMap, browser: { url: 'https://www.zhixue.com/', headless: false },
    platform: { verified: false }, notifications: { sound: true, popup: true, volume: 0.6 }, mode: 'trial', requestBudget: 6, gradingTimeoutMs: 600000 };
}
export function loadSettings(file) {
  const config = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (config.version !== 1 || !config.presets || !config.providers || !config.workflows) throw Error('配置结构无效');
  return config;
}
