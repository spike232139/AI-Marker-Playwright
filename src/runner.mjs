import crypto from 'node:crypto';
import { validateConfig, calculate } from './domain.mjs';
import { grade } from './models.mjs';
import { detectBlank, blankReferenceWarning } from './blank.mjs';
import { selectFewShotCorrections } from './correction-feedback.mjs';

function isRepeatedModelProgress(previous, current) {
  return previous && (current.status === 'requesting' || current.status === 'retrying')
    && previous.status === current.status && previous.attempt === current.attempt
    && previous.provider === current.provider && previous.model === current.model
    && previous.startedAt === current.startedAt
    && (!current.message || previous.message === current.message);
}

export class Runner {
  constructor(platform, store, settings, review, modelGrade = grade, coordinator) {
    Object.assign(this, { platform, store, settings, review, modelGrade, coordinator }); this.controller = new AbortController(); this.count = 0;
  }
  pause() { this.controller.abort(Error('用户暂停')); }
  async run() {
    const signal = this.controller.signal;
    let previous, record, release, releaseIdentityClaim, buildRecordTiming;
    try {
      if (this.store.hasStates ? this.store.hasStates(['filling', 'submitting', 'uncertain']) : this.store.records().some(r => ['filling', 'submitting', 'uncertain'].includes(r.state))) throw Error('存在填分或提交状态不明的历史记录；先人工核对，不自动重跑');
      while (!signal.aborted) {
        record = undefined;
        buildRecordTiming = undefined;
        const snapshot = await this.platform.ready(previous, signal, this.settings.mode !== 'trial', true);
        if (!snapshot) { this.store.log('completed'); return { count: this.count, completed:true, reason: '本题阅卷完成，请在网站选择留在当前题或切换下一题；切题后核对评分方案再开始。' }; }
        const presetName = this.settings.taskScopedConfig ? this.settings.active : this.settings.bindings?.[snapshot.taskId] || this.settings.active;
        if (previous && previous.taskId !== snapshot.taskId && (this.settings.taskScopedConfig || !this.settings.bindings?.[snapshot.taskId])) throw Error('任务已切换，尚未绑定适用方案，已暂停');
        const config = structuredClone(this.settings.presets[presetName]);
        if (!config) throw Error('当前任务没有适用方案');
        validateConfig(config);
        if (config.scoring?.units?.length && config.scoring.units.length !== snapshot.units.length) throw Error('方案评分单元与页面不一致');
        release?.(); release = this.coordinator?.acquire(snapshot.identity, this.store);
        releaseIdentityClaim?.();
        releaseIdentityClaim = undefined;
        let assertIdentityClaim = () => {};
        if (typeof this.store.claimIdentity === 'function') {
          const claimOwner = crypto.randomUUID();
          if (!this.store.claimIdentity(snapshot.identity, claimOwner)) throw Error('另一并发任务正在处理同一答卷，已暂停');
          const claimTtlMs = this.store.identityClaimTtlMs || 120000;
          const loseClaim = () => {
            if (!this.controller.signal.aborted) this.controller.abort(Error('答卷占用已失效，阅卷已暂停；请检查提交状态后重试'));
          };
          const renewClaim = () => {
            try {
              if (!this.store.renewIdentityClaim(snapshot.identity, claimOwner)) loseClaim();
            } catch { loseClaim(); }
          };
          const renewalTimer = setInterval(renewClaim, Math.max(10, Math.floor(claimTtlMs / 3)));
          renewalTimer.unref?.();
          releaseIdentityClaim = () => {
            clearInterval(renewalTimer);
            this.store.releaseIdentityClaim(snapshot.identity, claimOwner);
          };
          assertIdentityClaim = () => {
            signal.throwIfAborted();
            if (!this.store.renewIdentityClaim(snapshot.identity, claimOwner)) {
              loseClaim();
              signal.throwIfAborted();
            }
          };
        }
        const hasIdentityInStates = states => this.store.hasIdentityInStates
          ? this.store.hasIdentityInStates(snapshot.identity, states)
          : this.store.records().some(r => r.identity === snapshot.identity && states.includes(r.state));
        if (hasIdentityInStates(['submitted'])) throw Error('当前答卷已提交过，禁止重复处理');
        if (hasIdentityInStates(['filled'])) throw Error('当前答卷已有“已填分”记录。请到历史记录核实网站提交状态；如尚未提交，确认“还没提交”后才可重新评分。');
        if (hasIdentityInStates(['filling', 'submitting', 'uncertain'])) throw Error('当前答卷存在填分或提交状态不明的历史记录；先人工核对，不自动重跑');
        const paperStartedAt = Date.now();
        let imageLoadMs = 0, blankDetectMs = 0, gradingMs = 0, reviewWaitMs = 0, submitMs = 0, gradingPhaseStartedAt = 0;
        record = { id: crypto.randomUUID(), identity: snapshot.identity, taskId: snapshot.taskId, presetName, configHash: crypto.createHash('sha256').update(JSON.stringify(config)).digest('hex'), snapshot, mode: this.settings.mode || 'trial', state: 'loading', time: new Date(paperStartedAt).toISOString() };
        buildRecordTiming = (finished = false) => {
          const now = Date.now();
          const effectiveGradingMs = gradingMs || (gradingPhaseStartedAt > 0 ? Math.max(0, now - gradingPhaseStartedAt) : 0);
          const activeDurationMs = imageLoadMs + blankDetectMs + effectiveGradingMs + submitMs;
          const fallbackModels = Object.values(record?.modelProgress || {})
            .filter(p => p && p.role && p.model)
            .map(p => ({
              role: p.role,
              provider: p.provider || '',
              model: p.model,
              status: p.status || 'unknown',
              durationMs: Number.isFinite(p.durationMs)
                ? p.durationMs
                : (p.startedAt ? Math.max(0, now - new Date(p.startedAt).getTime()) : 0),
              ...(Number.isInteger(p.attempt) ? { attempts: p.attempt } : {})
            }));
          const models = Array.isArray(record?.result?.timing?.models) && record.result.timing.models.length
            ? record.result.timing.models
            : fallbackModels;
          return {
            startedAt: record.time,
            ...(finished ? { completedAt: new Date(now).toISOString() } : {}),
            imageLoadMs,
            ...(blankDetectMs > 0 ? { blankDetectMs } : {}),
            gradingMs: effectiveGradingMs,
            ...(reviewWaitMs > 0 ? { reviewWaitMs } : {}),
            ...(submitMs > 0 ? { submitMs } : {}),
            activeDurationMs,
            totalDurationMs: Math.max(activeDurationMs, now - paperStartedAt),
            models
          };
        };
        if (!config.calibrationExamples && typeof this.store.records === 'function') {
          const corrections = typeof this.store.correctionRecords === 'function'
            ? this.store.correctionRecords(presetName)
            : this.store.records();
          const examples = selectFewShotCorrections(corrections, presetName);
          if (examples.length) config.calibrationExamples = examples;
        }
        this.store.save(record); this.store.log('loading', { id: record.id });
        const imgStartedAt = Date.now();
        const images = await this.platform.images(snapshot, signal);
        record.imageFiles = await this.store.images(record.id, images);
        imageLoadMs = Math.max(0, Date.now() - imgStartedAt);
        record.imageHashes = images.map(i => i.hash); record.state = 'grading'; this.store.save(record);
        let result;
        if (config.blankDetection?.enabled) {
          const blankStartedAt = Date.now();
          const warning = blankReferenceWarning(config.blankDetection.reference, images.length, config.blankDetection.threshold);
          if (warning) {
            record.blankDetection = { isBlank: false, skipped: true, warning };
            this.store.log('blank-detection-skipped', { id: record.id, warning });
          } else record.blankDetection = await detectBlank(images, config.blankDetection.reference, config.blankDetection.threshold);
          blankDetectMs = Math.max(0, Date.now() - blankStartedAt);
        }
        if (record.blankDetection?.isBlank) result = { score: 0, studentAnswer: '', comment: '范本空白检测：请确认', subScores: (config.scoring?.units || []).map(u => ({ label: u.label, score: 0 })) };
        else {
          gradingPhaseStartedAt = Date.now();
          result = await this.modelGrade(config, this.settings, images.map(i => i.data), signal, progress=>{
            record.modelProgress ||= {};
            const prev = record.modelProgress[progress.role];
            const current = {
              ...(prev?.startedAt ? { startedAt: prev.startedAt } : {}),
              ...progress
            };
            if (isRepeatedModelProgress(prev, current)) return;
            record.modelProgress[progress.role] = current;
            this.store.save(record);
            this.store.log('model-progress',{id:record.id,...progress});
          });
          gradingMs = Number.isFinite(result?.timing?.gradingDurationMs)
            ? result.timing.gradingDurationMs
            : Math.max(0, Date.now() - gradingPhaseStartedAt);
          gradingPhaseStartedAt = 0;
        }
        signal.throwIfAborted();
        record.result = calculate(result, config);
        record.timing = buildRecordTiming(false);
        record.state = 'review'; this.store.save(record);
        const needsReview = record.blankDetection?.isBlank || record.blankDetection?.skipped ||
          record.result.formatWarning ||
          (record.result.recognitionWarning && !['arbitration', 'three-way-consensus'].includes(record.result.recognitionDecision));
        const reviewMode = this.settings.mode === 'unattended' && !needsReview
          ? 'unattended'
          : needsReview ? 'trial' : this.settings.mode || 'trial';
        const reviewStartedAt = Date.now();
        const reviewCancelled = Promise.withResolvers();
        const abortReview = () => reviewCancelled.resolve();
        signal.addEventListener('abort', abortReview, { once: true });
        let decision;
        try {
          signal.throwIfAborted();
          decision = await Promise.race([this.review(record, reviewMode), reviewCancelled.promise]);
        } finally {
          signal.removeEventListener('abort', abortReview);
        }
        reviewWaitMs = Math.max(0, Date.now() - reviewStartedAt);
        signal.throwIfAborted();
        if (decision === 'stop') { record.timing = buildRecordTiming(true); record.state = 'paused'; this.store.save(record); return { count: this.count, reason: '用户停止，评分已保存' }; }
        const submitStartedAt = Date.now();
        const scores = Array.isArray(record.result.subScores) && record.result.subScores.length ? record.result.subScores.map(s => s.score) : [record.result.score];
        assertIdentityClaim();
        record.state = 'filling'; this.store.save(record);
        await this.platform.fill(snapshot, scores);
        signal.throwIfAborted();
        if (decision === 'fill') { submitMs = Math.max(0, Date.now() - submitStartedAt); record.timing = buildRecordTiming(true); record.state = 'filled'; this.store.save(record); return { count: this.count, reason: '已填分，等待用户在网站提交' }; }
        const manualTest = this.platform.options?.manualSubmissionTest && this.settings.mode === 'trial' && Number.isInteger(this.settings.batchLimit) && this.settings.batchLimit >= 0 && !!snapshot.networkTopic;
        if ((!this.platform.options?.verified && !manualTest) || !snapshot.strongIdentity || !this.platform.options.submitResponseUrlPattern) throw Error('尚未实测答卷标识和提交响应；已保存评分，请先使用只填分模式');
        assertIdentityClaim();
        record.state = 'submitting'; this.store.save(record);
        record.receipt = await this.platform.submit(snapshot, scores, { manualTest });
        submitMs = Math.max(0, Date.now() - submitStartedAt);
        record.timing = buildRecordTiming(true);
        record.state = 'submitted'; this.store.save(record);
        const submitted = record;
        record = undefined;
        buildRecordTiming = undefined;
        this.count++; this.store.log('submitted', { id: submitted.id, count: this.count, activeDurationMs: submitted.timing.activeDurationMs, gradingMs: submitted.timing.gradingMs });
        previous = snapshot;
        if (this.settings.batchLimit && this.count >= this.settings.batchLimit) return { count: this.count, reason: '达到本次批阅数量限制' };
      }
    } catch (error) {
      if (record && error.modelResponse) record.modelResponse = error.modelResponse;
      if (record && error.modelRequestFailure) record.modelRequestFailure = error.modelRequestFailure;
      if (record) {
        if (buildRecordTiming) record.timing = buildRecordTiming(true);
        record.state = ['filling', 'submitting'].includes(record.state) ? 'uncertain' : record.state === 'submitted' ? 'submitted' : 'paused';
        record.error = error.message;
        this.store.save(record);
      }
      this.store.log('paused', { reason: error.message });
      await this.platform.diagnostic(error.message);
      return { count: this.count, reason: error.message, paused: true };
    } finally {
      releaseIdentityClaim?.();
      release?.();
    }
  }
}
